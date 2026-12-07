const Lead = require('../models/Lead');
const User = require('../models/User');
const GlobalConfig = require('../models/GlobalConfig');
const Booking = require('../models/Booking');
const { connectBookingDB } = require('../db/bookingDb');
const { formatDoc, isStrictObjectId } = require('../utils/helpers');
const { ensureCurrentMonthMetrics, recordBookingForAgents } = require('./agentService');
const mongoose = require('mongoose');
const crypto = require('crypto');
const { generateBookingId, generatePaymentId } = require('../controllers/bookingController');

// ---------------------------------------------------------------------------
const STATUS_HISTORY_LIMIT = 15;

/**
 * Build a status history entry for atomic $push into Lead.statusHistory.
 */
function buildStatusHistoryEntry(fromStatus, toStatus, user) {
  return {
    fromStatus: fromStatus ?? null,
    toStatus,
    changedBy: {
      id: user && (user.userId || user.id) ? String(user.userId || user.id) : '',
      name: (user && user.name) ? String(user.name) : 'System'
    },
    changedAt: new Date()
  };
}

// In-memory TTL cache for getLeadCounts aggregation results.
// The $facet aggregation is the most expensive query in the app. Since counts
// only change when leads are created, assigned, or status-changed, a 30-second
// cache is safe and reduces Atlas load significantly.
// ---------------------------------------------------------------------------
// Valid lead level values (L1 = within 7d, L2 = within 15d, L3 = within 30d, L4 = 1-3mo, L5 = exploring)
const VALID_LEAD_LEVELS = ['L1', 'L2', 'L3', 'L4', 'L5'];
const VALID_PEOPLE_TRAVELLING_LEVELS = ['2_people', 'solo_person', '7-9_people', '7-10_people', '3-4_people', '5-6_people', '10+_people'];

const _countsCache = new Map(); // key: JSON string → { data, expiresAt }
const COUNTS_CACHE_TTL_MS = 30_000; // 30 seconds
const COUNTS_CACHE_MAX_ENTRIES = 1_000;

function _getCachedCounts(key) {
  const entry = _countsCache.get(key);
  if (entry && Date.now() < entry.expiresAt) return entry.data;
  _countsCache.delete(key);
  return null;
}

function _setCachedCounts(key, data) {
  const now = Date.now();
  for (const [cacheKey, entry] of _countsCache) {
    if (now >= entry.expiresAt) _countsCache.delete(cacheKey);
  }
  while (_countsCache.size >= COUNTS_CACHE_MAX_ENTRIES) {
    const oldestKey = _countsCache.keys().next().value;
    if (oldestKey === undefined) break;
    _countsCache.delete(oldestKey);
  }
  _countsCache.set(key, { data, expiresAt: now + COUNTS_CACHE_TTL_MS });
}

// Call this whenever a lead is mutated so the next counts fetch is fresh.
function _invalidateCountsCache() {
  _countsCache.clear();
}

/**
 * Shared helper: fetches bookings from the Booking collection and merges them
 * with any legacy trips already embedded on lead documents. Deduplicates by
 * bookingId. Works for both single leads and arrays of leads.
 *
 * @param {Array} formattedLeads – array of formatted lead objects (from formatDoc)
 * @returns {Promise<void>} – mutates each lead's `.trips` in place
 */
async function stitchBookingsForLeads(formattedLeads) {
  if (!formattedLeads || formattedLeads.length === 0) return;

  try {
    // Ensure secondary booking database connection is ready before querying
    await connectBookingDB();

    const leadIdSet = new Set();
    formattedLeads.forEach(l => {
      if (l._id) leadIdSet.add(l._id.toString());
      if (l.id) {
        leadIdSet.add(l.id.toString());
        // Also add numeric form so Booking.find matches both '1631' (string) and 1631 (number)
        const numId = Number(l.id);
        if (!isNaN(numId)) leadIdSet.add(numId);
      }
      if (l.leadId !== undefined && l.leadId !== null) {
        leadIdSet.add(l.leadId.toString());
        const numId = Number(l.leadId);
        if (!isNaN(numId)) leadIdSet.add(numId);
      }
    });

    const leadIds = Array.from(leadIdSet);
    const bookings = leadIds.length > 0 ? await Booking.find({ leadId: { $in: leadIds } }).lean() : [];

    const bookingsMap = {};
    bookings.forEach(b => {
      const bKey = b.leadId ? b.leadId.toString() : null;
      if (bKey) {
        if (!bookingsMap[bKey]) bookingsMap[bKey] = [];
        bookingsMap[bKey].push(b);
      }
    });

    formattedLeads.forEach(l => {
      const possibleKeys = [
        l._id ? l._id.toString() : null,
        l.id ? l.id.toString() : null,
        l.leadId !== undefined && l.leadId !== null ? l.leadId.toString() : null
      ].filter(Boolean);

      let matchedBookings = [];
      possibleKeys.forEach(key => {
        if (bookingsMap[key]) {
          matchedBookings = matchedBookings.concat(bookingsMap[key]);
        }
      });

      const legacyTrips = Array.isArray(l.trips) ? l.trips : [];
      const seen = new Set();
      const mergedTrips = [];

      matchedBookings.forEach(b => {
        const bId = b.bookingId || (b._id && b._id.toString());
        if (bId && !seen.has(bId.toString())) {
          seen.add(bId.toString());
          mergedTrips.push(b);
        }
      });

      legacyTrips.forEach(t => {
        if (t && typeof t === 'object') {
          const tId = t.bookingId || (t._id && t._id.toString()) || t.id;
          if (!tId || !seen.has(tId.toString())) {
            if (tId) seen.add(tId.toString());
            mergedTrips.push(t);
          }
        }
      });

      l.trips = mergedTrips;
    });
  } catch (err) {
    console.error('Failed to fetch and stitch bookings:', err);
    formattedLeads.forEach(l => { l.trips = []; });
  }
}

const INACTIVE_STATUSES = ['Booked', 'Booked Leads', 'Rejected Leads', 'Rejected', 'Future Leads', 'Future', 'Non Responding Leads', 'Non Responding'];

async function getLeads(agentIdCondition = undefined, options = {}) {
  const {
    page = 1,
    limit = 50,
    search = '',
    status = '',
    product = '',
    leadLevel = '',
    peopleTravellingLevel = '',
    sortBy = 'newest',
    filterAgent = '',
    pagination = true
  } = options;

  let query = {};

  // 1. Agent scope condition (enforces security for non-admins)
  if (agentIdCondition !== undefined) {
    if (Array.isArray(agentIdCondition)) {
      query.agentIds = { $in: agentIdCondition };
    } else {
      query.agentIds = agentIdCondition;
    }
  }

  // 2. Specific filterAgent from dashboard (for admins)
  if (filterAgent && filterAgent !== 'all') {
    if (filterAgent === 'unassigned') {
      // If a specific non-fresh pipeline status was selected (e.g. Interested, Prospect, Booked, etc.),
      // all of those leads are assigned to agents. Restricting to unassigned (which was just the dashboard
      // default state) returns 0 results. Only enforce unassigned when viewing all/any or Fresh Leads.
      // Normalize both "Fresh" and "Fresh Leads" to the same canonical Fresh check
      // so the unassigned filter path stays active for either spelling.
      const normalizedStatus = status === 'Fresh' ? 'Fresh Leads' : status;
      const isSpecificNonFreshStatus = normalizedStatus && normalizedStatus !== 'all' && normalizedStatus !== 'any' && normalizedStatus !== 'Fresh Leads';
      if (!isSpecificNonFreshStatus) {
        query.$or = [{ agentIds: { $exists: false } }, { agentIds: [] }, { agentIds: null }];
      }
    } else if (filterAgent === 'assigned') {
      query.agentIds = { $exists: true, $not: { $size: 0 } };
    } else {
      query.agentIds = filterAgent;
    }
  }

  // 3. Search query — uses indexed phone prefix search for numeric queries
  // and bounded, escaped regex for partial nonnumeric searches (names, destinations, origins, etc.)
  const trimmedSearch = typeof search === 'string' ? search.trim().slice(0, 100) : '';
  const hasSearch = trimmedSearch.length > 0;
  if (hasSearch) {
    const isPhoneSearch = /^\d+$/.test(trimmedSearch); // all digits = phone search
    if (isPhoneSearch) {
      // Phone prefix search — uses the unique phone index efficiently
      query.phone = { $regex: `^${trimmedSearch}` };
    } else {
      // Bounded escaped regex preserves partial word/prefix matching across text fields
      const escaped = trimmedSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      query.$or = [
        { name: regex },
        { origin: regex },
        { destination: regex },
        { mailId: regex },
        { product: regex }
      ];
    }
  }

  // 4. Status filter
  if (status && status !== 'all' && status !== 'any') {
    const rawStatuses = String(status).split(',').map(item => item.trim()).filter(Boolean);
    const targetStatuses = [];
    for (const s of rawStatuses) {
      const withSuffix = s.endsWith(' Leads') ? s : `${s} Leads`;
      const withoutSuffix = s.endsWith(' Leads') ? s.slice(0, -6).trim() : s;
      targetStatuses.push(s, withSuffix, withoutSuffix);
    }
    const uniqueStatuses = Array.from(new Set(targetStatuses));
    if (uniqueStatuses.length === 1) {
      query.status = uniqueStatuses[0];
    } else {
      query.status = { $in: uniqueStatuses };
    }
  } else if (pagination === true && status !== 'any' && !hasSearch) {
    // When viewing 'all' statuses on the paginated dashboard without search, only show active pipeline leads
    // (excludes Booked, Rejected, Future, and Non Responding).
    // When pagination is false (used by mobile app sync and full lead fetches), return all leads so the app can store and filter them locally.
    query.status = { $nin: INACTIVE_STATUSES };
  }

  // 5. Product filter
  if (product && product !== 'all') {
    query.product = product;
  }

  // 5b. Lead Level filter (L1, L2, L3, L4, L5, or none)
  const targetLeadLevel = (leadLevel || '').trim().toUpperCase();
  if (targetLeadLevel && targetLeadLevel !== 'ALL') {
    if (targetLeadLevel === 'NONE' || targetLeadLevel === 'UNSPECIFIED') {
      query.leadLevel = { $in: [null, ''] };
    } else {
      query.leadLevel = targetLeadLevel;
    }
  }

  // 5c. People Travelling Level filter ('2_people', 'solo_person', '7-9_people', '3-4_people', '5-6_people', '10+_people', or none)
  const targetPeopleLevel = (peopleTravellingLevel || '').trim().toLowerCase();
  if (targetPeopleLevel && targetPeopleLevel !== 'all') {
    if (targetPeopleLevel === 'none' || targetPeopleLevel === 'unspecified') {
      query.peopleTravellingLevel = { $in: [null, ''] };
    } else if (targetPeopleLevel === '7-9_people' || targetPeopleLevel === '7-10_people') {
      query.peopleTravellingLevel = { $in: ['7-9_people', '7-10_people'] };
    } else {
      query.peopleTravellingLevel = targetPeopleLevel;
    }
  }

  // 6. Sort mapping
  const sortMap = {
    newest: { createdAt: -1 },
    oldest: { createdAt: 1 },
    'name-asc': { name: 1 },
    'name-desc': { name: -1 }
  };
  const sortOrder = sortMap[sortBy] || { createdAt: -1 };

  const parsedPage = Math.max(1, parseInt(page) || 1);
  const parsedLimit = Math.max(1, Math.min(100, parseInt(limit) || 50));
  const skip = (parsedPage - 1) * parsedLimit;

  // If pagination is disabled (used by mobile app), return lead documents without heavy secondary DB stitching
  if (pagination === false) {
    const rawLeads = await Lead.Model.find(query)
      .select('-notes -trips -bookingDetails -statusHistory')
      .sort(sortOrder)
      .lean();
    return rawLeads.map(formatDoc);
  }

  const [leads, totalCount] = await Promise.all([
    Lead.Model.find(query)
      .select('-notes -callLogs -trips -booking -bookingDetails -statusHistory')
      .sort(sortOrder)
      .skip(skip)
      .limit(parsedLimit)
      .lean(),
    Lead.Model.countDocuments(query)
  ]);

  const formattedLeads = leads.map(formatDoc);

  return {
    leads: formattedLeads,
    totalCount,
    page: parsedPage,
    totalPages: Math.ceil(totalCount / parsedLimit) || 1,
    limit: parsedLimit
  };
}

async function getLeadCounts(agentIdCondition = undefined, options = {}) {
  const { scopedAgentFilter = '' } = options;

  // Serve from cache if available
  const cacheKey = JSON.stringify({ agentIdCondition, scopedAgentFilter });
  const cached = _getCachedCounts(cacheKey);
  if (cached) return cached;

  const baseQuery = {};
  if (agentIdCondition !== undefined) {
    if (Array.isArray(agentIdCondition)) {
      baseQuery.agentIds = { $in: agentIdCondition };
    } else {
      baseQuery.agentIds = agentIdCondition;
    }
  }

  const inactiveStatuses = INACTIVE_STATUSES;

  let scopedAgentMatch = {};
  if (scopedAgentFilter && scopedAgentFilter !== 'all') {
    if (scopedAgentFilter === 'unassigned') {
      scopedAgentMatch = {
        $or: [{ agentIds: { $exists: false } }, { agentIds: [] }, { agentIds: null }]
      };
    } else if (scopedAgentFilter === 'assigned') {
      scopedAgentMatch = {
        agentIds: { $type: 'array', $ne: [] }
      };
    } else {
      scopedAgentMatch = { agentIds: scopedAgentFilter };
    }
  }

  const [facetResult] = await Lead.Model.aggregate([
    { $match: baseQuery },
    {
      $facet: {
        statusCounts: [
          { $group: { _id: '$status', count: { $sum: 1 } } }
        ],
        productCounts: [
          { $match: { status: { $nin: inactiveStatuses } } },
          { $group: { _id: '$product', count: { $sum: 1 } } }
        ],
        scopedProductCounts: [
          { $match: { status: { $nin: inactiveStatuses }, ...scopedAgentMatch } },
          { $group: { _id: '$product', count: { $sum: 1 } } }
        ],
        agentCounts: [
          { $match: { status: { $nin: inactiveStatuses }, agentIds: { $exists: true, $ne: [] } } },
          { $unwind: '$agentIds' },
          { $group: { _id: '$agentIds', count: { $sum: 1 } } }
        ],
        agentTotalCounts: [
          { $match: { agentIds: { $exists: true, $ne: [] } } },
          { $unwind: '$agentIds' },
          { $group: { _id: '$agentIds', count: { $sum: 1 } } }
        ],
        levelCounts: [
          { $match: { status: { $nin: inactiveStatuses } } },
          { $group: { _id: '$leadLevel', count: { $sum: 1 } } }
        ],
        scopedLevelCounts: [
          { $match: { status: { $nin: inactiveStatuses }, ...scopedAgentMatch } },
          { $group: { _id: '$leadLevel', count: { $sum: 1 } } }
        ],
        totalCount: [
          { $count: 'count' }
        ],
        activeCount: [
          { $match: { status: { $nin: inactiveStatuses } } },
          { $count: 'count' }
        ],
        unassignedCount: [
          {
            $match: {
              status: { $nin: inactiveStatuses },
              $or: [{ agentIds: { $exists: false } }, { agentIds: [] }, { agentIds: null }]
            }
          },
          { $count: 'count' }
        ]
      }
    }
  ]);

  const statusCounts = {};
  (facetResult?.statusCounts || []).forEach(({ _id, count }) => {
    const raw = (_id || 'Fresh Leads').trim();
    const canonical = raw.endsWith(' Leads') ? raw : `${raw} Leads`;
    const shortAlias = raw.endsWith(' Leads') ? raw.slice(0, -6).trim() : raw;
    statusCounts[canonical] = (statusCounts[canonical] || 0) + count;
    if (shortAlias && shortAlias !== canonical) {
      statusCounts[shortAlias] = (statusCounts[shortAlias] || 0) + count;
    }
  });

  const productCounts = {};
  (facetResult?.productCounts || []).forEach(({ _id, count }) => {
    if (_id) productCounts[_id] = count;
  });

  const scopedProductCounts = {};
  (facetResult?.scopedProductCounts || []).forEach(({ _id, count }) => {
    if (_id) scopedProductCounts[_id] = count;
  });

  const levelCounts = {};
  (facetResult?.levelCounts || []).forEach(({ _id, count }) => {
    if (_id) levelCounts[_id] = count;
    else levelCounts['none'] = count;
  });

  const scopedLevelCounts = {};
  (facetResult?.scopedLevelCounts || []).forEach(({ _id, count }) => {
    if (_id) scopedLevelCounts[_id] = count;
    else scopedLevelCounts['none'] = count;
  });

  const agentCounts = {};
  (facetResult?.agentCounts || []).forEach(({ _id, count }) => {
    if (_id !== null && _id !== undefined) {
      agentCounts[String(_id)] = count;
    }
  });

  const agentTotalCounts = {};
  (facetResult?.agentTotalCounts || []).forEach(({ _id, count }) => {
    if (_id !== null && _id !== undefined) {
      agentTotalCounts[String(_id)] = count;
    }
  });

  const totalCount = facetResult?.totalCount?.[0]?.count || 0;
  const activeCount = facetResult?.activeCount?.[0]?.count || 0;
  const unassignedCount = facetResult?.unassignedCount?.[0]?.count || 0;

  const result = {
    totalLeads: totalCount,
    allActiveCount: activeCount,
    unassignedCount,
    assignedCount: Math.max(0, activeCount - unassignedCount),
    statusCounts,
    productCounts,
    scopedProductCounts,
    levelCounts,
    scopedLevelCounts,
    agentCounts,
    agentTotalCounts
  };

  _setCachedCounts(cacheKey, result);
  return result;
}

async function createLead(name, phone, age, origin, destination, leadSource, mailId, product, createdByUser, leadLevel) {
  _invalidateCountsCache();
  if (!phone) {
    throw new Error("Phone number is required");
  }

  const cleanPhone = phone.replace(/\s+/g, '');
  if (!/^\d{10}$/.test(cleanPhone)) {
    throw new Error("Phone number must be exactly 10 digits with no spaces");
  }

  // Validate and normalize leadLevel if provided
  let normalizedLevel = null;
  if (leadLevel !== undefined && leadLevel !== null && String(leadLevel).trim() !== '') {
    normalizedLevel = String(leadLevel).trim().toUpperCase();
    if (!VALID_LEAD_LEVELS.includes(normalizedLevel)) {
      throw new Error(`Invalid lead level. Must be one of: ${VALID_LEAD_LEVELS.join(', ')}`);
    }
  }

  // Run all pre-flight reads in parallel instead of sequentially
  const [existingPhone, existingMail, creatorUser] = await Promise.all([
    Lead.Model.findOne({ phone: cleanPhone }).select('_id').lean(),
    mailId ? Lead.Model.findOne({ mailId }).select('_id').lean() : null,
    (createdByUser && createdByUser.userId && mongoose.Types.ObjectId.isValid(createdByUser.userId))
      ? (User.Model || User).findById(createdByUser.userId).select('name email').lean()
      : null
  ]);

  if (existingPhone) {
    throw new Error("A lead with this phone number already exists.");
  }

  if (mailId && existingMail) {
    throw new Error("A lead with this email already exists.");
  }

  let createdBy = { name: '', email: '' };
  if (creatorUser) {
    createdBy.name = creatorUser.name || '';
    createdBy.email = creatorUser.email || '';
  }

  const lead = {
    name: name ? name.trim() || 'NA' : 'NA',
    phone: cleanPhone,
    age: age ? Number(age) : undefined,
    origin: origin || '',
    destination: destination || '',
    leadSource: leadSource || '',
    product: product || '',
    leadLevel: normalizedLevel,
    agentIds: [],
    notes: [],
    statusHistory: [
      buildStatusHistoryEntry(null, 'Fresh Leads', createdByUser ? {
        userId: createdByUser.userId,
        name: createdBy.name || createdByUser.name || 'Agent'
      } : null)
    ],
    createdBy
  };

  if (mailId && mailId.trim() !== '') {
    lead.mailId = mailId.trim();
  }

  let result;
  try {
    result = await Lead.insertLead(lead);
  } catch (error) {
    if (error.code === 11000) {
      if (error.keyPattern && error.keyPattern.phone) {
        throw new Error("A lead with this phone number already exists.");
      }
      if (error.keyPattern && error.keyPattern.mailId) {
        throw new Error("A lead with this email already exists.");
      }
    }
    throw error;
  }
  const newLead = await Lead.findById(result.insertedId);
  return formatDoc(newLead);
}

async function updateLead(id, name, phone, age, origin, destination, leadSource, mailId, product, agentIdCondition, travelDate, numberOfPersons, leadLevel) {
  const existingLead = await Lead.findById(id);
  if (!existingLead) {
    throw new Error("Lead not found or unauthorized");
  }

  const finalPhone = phone !== undefined ? phone : existingLead.phone;
  if (!finalPhone) {
    throw new Error("Phone number is required");
  }

  const cleanPhone = finalPhone.replace(/\s+/g, '');
  if (!/^\d{10}$/.test(cleanPhone)) {
    throw new Error("Phone number must be exactly 10 digits with no spaces");
  }

  const updatePayload = {
    name: name !== undefined ? (name ? name.trim() || 'NA' : 'NA') : (existingLead.name || 'NA'),
    phone: cleanPhone,
    age: age !== undefined ? (age ? Number(age) : undefined) : existingLead.age,
    origin: origin !== undefined ? origin : (existingLead.origin || ''),
    destination: destination !== undefined ? destination : (existingLead.destination || ''),
    leadSource: leadSource !== undefined ? leadSource : (existingLead.leadSource || ''),
    product: product !== undefined ? product : (existingLead.product || '')
  };

  if (travelDate !== undefined) {
    if (travelDate === null || String(travelDate).trim() === '') {
      updatePayload.travelDate = '';
    } else {
      const strDate = String(travelDate).trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(strDate)) {
        throw new Error("Invalid travel date format. Must be a valid YYYY-MM-DD date.");
      }
      const [y, m, d] = strDate.split('-').map(Number);
      const dateObj = new Date(Date.UTC(y, m - 1, d));
      if (dateObj.getUTCFullYear() !== y || dateObj.getUTCMonth() + 1 !== m || dateObj.getUTCDate() !== d) {
        throw new Error("Invalid travel date. Date does not exist in calendar.");
      }
      updatePayload.travelDate = strDate;
    }
  }
  if (numberOfPersons !== undefined) {
    if (numberOfPersons === null || String(numberOfPersons).trim() === '') {
      updatePayload.numberOfPersons = null;
    } else {
      const numVal = Number(numberOfPersons);
      if (!Number.isSafeInteger(numVal) || numVal < 1) {
        throw new Error("Number of persons must be a positive integer (at least 1).");
      }
      updatePayload.numberOfPersons = numVal;
    }
  }

  if (leadLevel !== undefined) {
    if (leadLevel === null || String(leadLevel).trim() === '') {
      updatePayload.leadLevel = null;
    } else {
      const normalizedLevel = String(leadLevel).trim().toUpperCase();
      if (!VALID_LEAD_LEVELS.includes(normalizedLevel)) {
        throw new Error(`Invalid lead level. Must be one of: ${VALID_LEAD_LEVELS.join(', ')} (or empty to clear)`);
      }
      updatePayload.leadLevel = normalizedLevel;
    }
  }

  const finalMailId = mailId !== undefined ? mailId : existingLead.mailId;
  if (finalMailId && finalMailId.trim() !== '') {
    updatePayload.mailId = finalMailId.trim();
  } else if (mailId !== undefined && (!finalMailId || finalMailId.trim() === '')) {
    updatePayload.$unset = { mailId: 1 };
  }

  let result;
  try {
    result = await Lead.updateLead(id, updatePayload, agentIdCondition);
  } catch (error) {
    if (error.code === 11000) {
      if (error.keyPattern && error.keyPattern.phone) {
        throw new Error("A lead with this phone number already exists.");
      }
      if (error.keyPattern && error.keyPattern.mailId) {
        throw new Error("A lead with this email already exists.");
      }
      throw new Error("A lead with this phone number or email already exists.");
    }
    throw error;
  }

  if (!result) {
    throw new Error("Lead not found or unauthorized");
  }

  _invalidateCountsCache();

  return await getLeadById(id, agentIdCondition);
}

async function assignLead(id, agentIds) {
  _invalidateCountsCache();
  const updateVal = Array.isArray(agentIds) ? agentIds : (agentIds ? [agentIds] : []);
  
  // Enforce single agent assignment
  if (updateVal.length > 1) {
    throw new Error("A lead can only be assigned to one agent at a time.");
  }

  // Verify all agents are verified before assigning — fetch concurrently
  if (updateVal.length > 0) {
    const agentDocs = await Promise.all(
      updateVal.map(agentId => {
        if (!agentId || !mongoose.Types.ObjectId.isValid(agentId)) return null;
        return (User.Model || User).findById(agentId).select('name isVerified status isAdmin').lean();
      })
    );
    for (let i = 0; i < updateVal.length; i++) {
      const agent = agentDocs[i];
      const agentId = updateVal[i];
      if (!agent) {
        throw new Error(`Agent with ID ${agentId} not found`);
      }
      if (!agent.isVerified) {
        throw new Error(`Cannot assign lead to unverified agent: ${agent.name}`);
      }
      if (agent.status !== 'Active') {
        throw new Error(`Cannot assign lead to inactive agent: ${agent.name}`);
      }
      if (agent.isAdmin) {
        throw new Error(`Cannot assign lead to an admin user: ${agent.name}`);
      }
    }
  }

  const existingLead = await Lead.findById(id);
  if (!existingLead) {
    throw new Error("Lead not found");
  }

  const currentAgents = (existingLead.agentIds || []).map(String).sort();
  const nextAgents = updateVal.map(String).sort();
  const isAgentChanged = currentAgents.length !== nextAgents.length || currentAgents.some((val, idx) => val !== nextAgents[idx]);

  const updateDoc = { agentIds: updateVal };
  if (isAgentChanged) {
    updateDoc.booking = {
      totalDial: 0,
      dailyDial: 0,
      connected: 0,
      talkTime: '0:0',
      dailyTalkTime: '0:0',
      firstCall: null,
      lastCall: null
    };
    updateDoc.callLogs = [];
  }

  const result = await Lead.updateLead(id, updateDoc);

  if (!result) {
    throw new Error("Lead not found");
  }

  return await getLeadById(id);
}

async function addNote(id, text, userId, imageUrl, agentIdCondition) {
  if ((!text || !text.trim()) && !imageUrl) {
    throw new Error("Note text or image is required");
  }

  const lead = await Lead.findById(id);
  if (!lead) {
    throw new Error("Lead not found");
  }
  
  if (agentIdCondition !== undefined) {
    const isAuthorized = Array.isArray(agentIdCondition)
      ? (lead.agentIds || []).some(id => agentIdCondition.includes(id))
      : (lead.agentIds || []).includes(agentIdCondition);
    if (!isAuthorized) {
      throw new Error("Lead not found or unauthorized");
    }
  }

  let author = 'System/Admin';
  if (userId) {
    const user = await User.findById(userId);
    if (user) {
      author = user.name;
    }
  }

  const newNote = {
    id: new mongoose.Types.ObjectId().toString(),
    text: (text || '').trim(),
    timestamp: new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }),
    author,
    authorId: userId || null,
    imageUrl: imageUrl || null
  };

  const result = await Lead.pushNote(id, newNote, agentIdCondition);
  if (!result) {
    throw new Error("Lead not found or unauthorized");
  }
  return await getLeadById(id, agentIdCondition);
}

async function deleteNote(id, noteId, userId, isAdmin, agentIdCondition) {
  const lead = await Lead.findById(id);
  if (!lead) {
    throw new Error("Lead not found");
  }
  
  if (agentIdCondition !== undefined) {
    const isAuthorized = Array.isArray(agentIdCondition)
      ? (lead.agentIds || []).some(id => agentIdCondition.includes(id))
      : (lead.agentIds || []).includes(agentIdCondition);
    if (!isAuthorized) {
      throw new Error("Lead not found or unauthorized");
    }
  }

  const note = lead.notes.find(n => n.id === noteId || (n._id && n._id.toString() === noteId));
  if (!note) {
    throw new Error("Note not found");
  }

  if (!isAdmin && (!note.authorId || note.authorId !== userId)) {
    throw new Error("Unauthorized to delete this note");
  }

  const result = await Lead.deleteNote(id, noteId, agentIdCondition);
  if (!result) {
    throw new Error("Lead not found or unauthorized");
  }
  return await getLeadById(id, agentIdCondition);
}

async function getLeadById(id, agentIdCondition = undefined, options = {}) {
  const { withBookings = true } = options;

  const lead = await Lead.findById(id);
  if (!lead) {
    throw new Error("Lead not found");
  }

  if (agentIdCondition !== undefined) {
    const isAuthorized = Array.isArray(agentIdCondition)
      ? (lead.agentIds || []).some(id => agentIdCondition.includes(id))
      : (lead.agentIds || []).includes(agentIdCondition);
    if (!isAuthorized) {
      throw new Error("Lead not found or unauthorized");
    }
  }

  const formattedLead = formatDoc(lead);

  // Only stitch bookings when the caller needs them (e.g., GET lead detail).
  // Mutations that don't touch bookings (note/label/reminder/status updates)
  // pass { withBookings: false } to skip this extra DB round-trip.
  if (withBookings) {
    await stitchBookingsForLeads([formattedLead]);
  }

  return formattedLead;
}

async function updateLabels(id, labels, agentIdCondition) {
  const result = await Lead.updateLead(id, { labels: labels || [] }, agentIdCondition);
  if (!result) {
    throw new Error("Lead not found or unauthorized");
  }
  return await getLeadById(id, agentIdCondition);
}

async function updateDates(id, dates, agentIdCondition) {
  const updateData = {};
  if (dates.startDate !== undefined) {
    if (dates.startDate) {
      const startDate = new Date(dates.startDate);
      if (isNaN(startDate.getTime())) {
        throw new Error("Invalid start date");
      }
      updateData['dates.startDate'] = startDate;
    } else {
      updateData['dates.startDate'] = null;
    }
  }
  if (dates.dueDate !== undefined) {
    if (dates.dueDate) {
      const dueDate = new Date(dates.dueDate);
      if (isNaN(dueDate.getTime())) {
        throw new Error("Invalid due date");
      }
      updateData['dates.dueDate'] = dueDate;
    } else {
      updateData['dates.dueDate'] = null;
    }
  }
  const result = await Lead.updateLead(id, updateData, agentIdCondition);
  if (!result) {
    throw new Error("Lead not found or unauthorized");
  }
  return await getLeadById(id, agentIdCondition);
}

async function updateReminder(id, reminderDate, agentIdCondition) {
  let parsedDate = null;
  if (reminderDate) {
    parsedDate = new Date(reminderDate);
    if (isNaN(parsedDate.getTime())) {
      throw new Error("Invalid reminder date");
    }
  }
  const result = await Lead.updateLead(id, { 'dates.reminderDate': parsedDate }, agentIdCondition);
  if (!result) {
    throw new Error("Lead not found or unauthorized");
  }
  return await getLeadById(id, agentIdCondition);
}

async function updateStatus(id, status, agentIdCondition, changedByUser = null) {
  _invalidateCountsCache();
  let validStatuses = [
    'Fresh Leads', 'Interested Leads', 'Pre Prospect Leads', 'Prospect Leads', 
    'Booked', 'Rejected Leads', 'Future Leads', 'Non Responding Leads', 
    'Itinerary Required', 'Itinerary Updated', 'B2B Leads'
  ];
  try {
    const config = await GlobalConfig.findOne({ key: 'GLOBAL_SETTINGS' });
    if (config && Array.isArray(config.statuses) && config.statuses.length > 0) {
      validStatuses = config.statuses;
    }
  } catch (err) {
    console.error("Error fetching global config statuses in updateStatus:", err);
  }

  const trimmedStatus = typeof status === 'string' ? status.trim() : '';
  if (!trimmedStatus || !validStatuses.includes(trimmedStatus)) {
    throw new Error(`Invalid status. Must be one of: ${validStatuses.join(', ')}`);
  }

  const existingLead = await Lead.findById(id);
  if (!existingLead) {
    throw new Error("Lead not found or unauthorized");
  }

  const updateData = { status: trimmedStatus };
  const currentStatus = existingLead.status || 'Fresh Leads';
  if (currentStatus !== trimmedStatus) {
    updateData.$push = {
      statusHistory: {
        $each: [buildStatusHistoryEntry(currentStatus, trimmedStatus, changedByUser)],
        $slice: -STATUS_HISTORY_LIMIT
      }
    };
  }

  const result = await Lead.updateLead(id, updateData, agentIdCondition);
  if (!result) {
    throw new Error("Lead not found or unauthorized");
  }
  return await getLeadById(id, agentIdCondition);
}

async function bookLead(id, bookingDetails, agentIdCondition, changedByUser = null) {
  _invalidateCountsCache();
  const existingLead = await Lead.findById(id);
  if (!existingLead) {
    throw new Error("Lead not found or unauthorized");
  }

  if (!bookingDetails || typeof bookingDetails !== 'object') {
    throw new Error("Invalid booking details");
  }

  const hasPaxField = bookingDetails.noOfPax !== undefined || bookingDetails.adults !== undefined || bookingDetails.numberOfPersons !== undefined;
  if (!hasPaxField) {
    throw new Error("Passenger count ('noOfPax', 'adults', or 'numberOfPersons') is required for booking.");
  }

  const requiredFields = [
    'fullName', 'emailId', 'contactNumber', 'emergencyContactNumber',
    'packageName', 'startDate', 'endDate', 'totalAmount', 'paidAmount', 'dueAmount'
  ];

  const numericFields = ['totalAmount', 'paidAmount', 'dueAmount'];
  const dateFields = ['startDate', 'endDate'];

  for (const field of requiredFields) {
    const val = bookingDetails[field];
    if (val === undefined || val === null || (typeof val === 'string' && val.trim() === '')) {
      throw new Error(`The field '${field}' is required for booking.`);
    }

    if (numericFields.includes(field)) {
      const num = Number(val);
      if (!Number.isFinite(num)) {
        throw new Error(`The field '${field}' must be a valid finite number.`);
      }
    }

    if (dateFields.includes(field)) {
      const d = new Date(val);
      if (isNaN(d.getTime())) {
        throw new Error(`The field '${field}' must be a valid date.`);
      }
    }
  }

  const trimString = (val) => (typeof val === 'string' ? val.trim() : String(val || ''));
  const fullName = trimString(bookingDetails.fullName);
  const packageName = trimString(bookingDetails.packageName);
  const contactNumber = trimString(bookingDetails.contactNumber);
  const emailId = trimString(bookingDetails.emailId);
  const emergencyContactNumber = trimString(bookingDetails.emergencyContactNumber);
  const tripIdInput = trimString(bookingDetails.tripId);

  const startDate = new Date(bookingDetails.startDate);
  const endDate = new Date(bookingDetails.endDate);

  const totalAmount = Number(bookingDetails.totalAmount);
  const paidAmount = Number(bookingDetails.paidAmount);

  const rawChildren = bookingDetails.children !== undefined ? Number(bookingDetails.children) : 0;
  const numChildren = (!isNaN(rawChildren) && rawChildren >= 0) ? rawChildren : 0;

  const rawAdults = bookingDetails.adults !== undefined ? Number(bookingDetails.adults) : (bookingDetails.noOfPax !== undefined ? Number(bookingDetails.noOfPax) : (bookingDetails.numberOfPersons !== undefined ? Number(bookingDetails.numberOfPersons) : undefined));
  let numAdults;
  if (rawAdults !== undefined && !isNaN(rawAdults) && rawAdults >= 0) {
    numAdults = rawAdults;
  } else {
    numAdults = numChildren > 0 ? 0 : 1;
  }
  if (numAdults === 0 && numChildren === 0) {
    numAdults = 1;
  }
  const noOfPax = numAdults + numChildren;

  const sanitizedBookingDetails = {
    ...bookingDetails,
    fullName,
    packageName,
    contactNumber,
    emailId,
    emergencyContactNumber,
    startDate,
    endDate,
    totalAmount,
    paidAmount,
    dueAmount,
    noOfPax,
    adults: numAdults,
    children: numChildren
  };

  // Create or update standalone Booking document in ft_booking_system
  const bookingId = bookingDetails.bookingId || (await generateBookingId());
  const paymentId = bookingDetails.paymentId || (await generatePaymentId());
  const transactionId = bookingDetails.transactionId || ('TXN-' + crypto.randomUUID().replace(/-/g, '').substring(0, 8).toUpperCase());

  const assignedAgents = (Array.isArray(existingLead.agentIds) && existingLead.agentIds.length > 0)
    ? existingLead.agentIds
    : [];

  const rawCreatedByUser = (agentIdCondition && !Array.isArray(agentIdCondition))
    ? agentIdCondition
    : (Array.isArray(agentIdCondition) && agentIdCondition[0]) || (assignedAgents[0] || null);

  let createdByUser = null;
  if (rawCreatedByUser) {
    if (!isStrictObjectId(rawCreatedByUser)) {
      throw new Error("Invalid createdBy user ID");
    }
    createdByUser = new mongoose.Types.ObjectId(rawCreatedByUser);
  }

  const newBooking = new Booking({
    bookingId,
    paymentId,
    leadId: existingLead._id.toString(),
    startDate,
    endDate,
    packageName,
    location: bookingDetails.location || existingLead.destination || 'N/A',
    totalAmount,
    paidAmount,
    dueAmount,
    transactionId,
    screenshot: bookingDetails.screenshot || '',
    travellerName: fullName || existingLead.name || 'Traveller',
    travellerEmail: emailId || existingLead.mailId || 'traveller@example.com',
    travellerPhone: contactNumber || existingLead.phone,
    status: 'Booked',
    tripStatus: 'Booked',
    assignedTo: assignedAgents,
    createdBy: createdByUser,
    adults: numAdults,
    children: numChildren
  });

  const updateData = {
    status: 'Booked'
  };

  if (existingLead.status !== 'Booked') {
    updateData.$push = {
      statusHistory: {
        $each: [buildStatusHistoryEntry(existingLead.status || 'Fresh Leads', 'Booked', changedByUser)],
        $slice: -STATUS_HISTORY_LIMIT
      }
    };
  }

  if (fullName) updateData.name = fullName;
  if (packageName) updateData.product = packageName;

  let result;
  try {
    result = await Lead.updateLead(id, updateData, agentIdCondition);
  } catch (error) {
    if (error.code === 11000) {
      if (error.keyPattern && error.keyPattern.phone) {
        throw new Error("A lead with this phone number already exists.");
      }
      if (error.keyPattern && error.keyPattern.mailId) {
        throw new Error("A lead with this email already exists.");
      }
      throw new Error("A lead with this phone number or email already exists.");
    }
    throw error;
  }
  if (!result) {
    throw new Error("Lead not found or unauthorized");
  }

  try {
    await newBooking.save();
  } catch (saveError) {
    if (saveError.code === 11000) {
      const isTxn = (saveError.keyPattern && saveError.keyPattern.transactionId) || (saveError.errmsg && saveError.errmsg.includes('transactionId')) || (saveError.message && saveError.message.includes('transactionId'));
      const isBkg = (saveError.keyPattern && saveError.keyPattern.bookingId) || (saveError.errmsg && saveError.errmsg.includes('bookingId')) || (saveError.message && saveError.message.includes('bookingId'));
      const isPay = (saveError.keyPattern && saveError.keyPattern.paymentId) || (saveError.errmsg && saveError.errmsg.includes('paymentId')) || (saveError.message && saveError.message.includes('paymentId'));

      if (isTxn) throw new Error('Transaction ID must be unique across all bookings.');
      if (isBkg) throw new Error('Booking ID must be unique.');
      if (isPay) throw new Error('Payment ID must be unique.');
      throw new Error('A booking with this unique key already exists.');
    }
    throw saveError;
  }

  // Increment booking count & targetCompleted for assigned agents if lead was not previously booked
  if (existingLead.status !== 'Booked' && Array.isArray(existingLead.agentIds) && existingLead.agentIds.length > 0) {
    const totalAmount = Number(bookingDetails.totalAmount) || 0;
    await recordBookingForAgents(existingLead.agentIds, totalAmount);
  }

  return await getLeadById(id, agentIdCondition);
}

async function updateBooking(id, bookingData, agentIdCondition) {
  // Build the ownership-aware query up front so that no mutation happens
  // before authorization is confirmed (fixes: unassigned agent could persist
  // changes before the controller's 403 response).
  let baseQuery = {};
  const strId = id?.toString?.() || id;
  if (mongoose.Types.ObjectId.isValid(strId) && typeof strId === 'string' && strId.length === 24) {
    baseQuery._id = strId;
  } else {
    const numId = Number(strId);
    if (!isNaN(numId)) {
      baseQuery.leadId = numId;
    } else {
      throw new Error('Lead not found');
    }
  }
  if (agentIdCondition !== undefined) {
    if (Array.isArray(agentIdCondition)) {
      baseQuery.agentIds = { $in: agentIdCondition };
    } else {
      baseQuery.agentIds = agentIdCondition;
    }
  }

  // Pre-validate dates once before the retry loop
  let parsedFirstCall = undefined;
  if (bookingData.firstCall !== undefined) {
    if (bookingData.firstCall && String(bookingData.firstCall).trim() !== '') {
      const d = new Date(bookingData.firstCall);
      if (isNaN(d.getTime())) throw new Error('Invalid firstCall date');
      parsedFirstCall = d;
    } else {
      parsedFirstCall = null;
    }
  }

  let parsedLastCall = undefined;
  if (bookingData.lastCall !== undefined) {
    if (bookingData.lastCall && String(bookingData.lastCall).trim() !== '') {
      const d = new Date(bookingData.lastCall);
      if (isNaN(d.getTime())) throw new Error('Invalid lastCall date');
      parsedLastCall = d;
    } else {
      parsedLastCall = null;
    }
  }

  // Validate and normalize talkTime and dailyTalkTime format (e.g. MM:SS, HH:MM:SS, numbers/seconds)
  const normalizeTalkTime = (val) => {
    if (val === undefined || val === null) return undefined;
    if (typeof val === 'number') {
      if (!Number.isFinite(val) || val <= 0) return '0:00';
      const m = Math.floor(val / 60);
      const s = Math.floor(val % 60);
      return `${m}:${String(s).padStart(2, '0')}`;
    }
    const str = String(val).trim();
    if (str === '' || str === '0') return '0:00';
    if (/^\d+$/.test(str)) {
      const num = Number(str);
      const m = Math.floor(num / 60);
      const s = Math.floor(num % 60);
      return `${m}:${String(s).padStart(2, '0')}`;
    }
    if (/^\d+(:[0-5]?\d){1,2}$/.test(str)) {
      return str;
    }
    return null;
  };

  if (bookingData.talkTime !== undefined && bookingData.talkTime !== null && String(bookingData.talkTime).trim() !== '') {
    const norm = normalizeTalkTime(bookingData.talkTime);
    if (norm === null) {
      throw new Error('Invalid talkTime format. Expected MM:SS or HH:MM:SS (e.g. 15:30 or 120:30)');
    }
    bookingData.talkTime = norm;
  }
  if (bookingData.dailyTalkTime !== undefined && bookingData.dailyTalkTime !== null && String(bookingData.dailyTalkTime).trim() !== '') {
    const norm = normalizeTalkTime(bookingData.dailyTalkTime);
    if (norm === null) {
      throw new Error('Invalid dailyTalkTime format. Expected MM:SS or HH:MM:SS (e.g. 05:30)');
    }
    bookingData.dailyTalkTime = norm;
  }

  const { Model: LeadModel } = require('../models/Lead');
  const MAX_RETRIES = 5;

  // Optimistic concurrency loop with conflict retry:
  // Ensures concurrent saves from the same snapshot do not overwrite
  // higher counters or the latest todayDate callLogs entry.
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    // 1. Fetch fresh lead snapshot with ownership check baked into the query
    const lead = await LeadModel.findOne(baseQuery);
    if (!lead) {
      // Distinguish between "not found" and "unauthorized" so callers can
      // return the correct HTTP status code (404 vs 403).
      const exists = await LeadModel.findOne(
        Object.fromEntries(Object.entries(baseQuery).filter(([k]) => k !== 'agentIds'))
      );
      throw new Error(exists ? 'Lead not found or unauthorized' : 'Lead not found');
    }

    const currentBooking = lead.booking || {};

    const currentTotalDial = Number(currentBooking.totalDial) || 0;
    const incomingTotalDial = bookingData.totalDial !== undefined ? (Number(bookingData.totalDial) || 0) : undefined;
    let totalDial = incomingTotalDial !== undefined ? Math.max(incomingTotalDial, currentTotalDial) : currentTotalDial;

    // Day-scope: determine whether the last recorded call was today in IST.
    // If the last call was yesterday (or earlier), today's dailyDial baseline MUST start
    // at 0, not at yesterday's count. Without this, Math.max(incoming, current) would lock
    // in yesterday's stale count and dailyDial would accumulate cumulatively across days.
    const todayDateForReset = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const lastCallISTDate = currentBooking.lastCall
      ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(currentBooking.lastCall))
      : null;
    const lastCallWasToday = lastCallISTDate === todayDateForReset;
    const dayBaseDailyDial = lastCallWasToday ? (Number(currentBooking.dailyDial) || 0) : 0;

    const incomingDailyDial = bookingData.dailyDial !== undefined ? (Number(bookingData.dailyDial) || 0) : undefined;
    let dailyDial = incomingDailyDial !== undefined ? Math.max(incomingDailyDial, dayBaseDailyDial) : dayBaseDailyDial;

    const currentConnected = Number(currentBooking.connected) || 0;
    const incomingConnected = bookingData.connected !== undefined ? (Number(bookingData.connected) || 0) : undefined;
    let connected = incomingConnected !== undefined ? Math.max(incomingConnected, currentConnected) : currentConnected;

    const dailyTalkTime = bookingData.dailyTalkTime !== undefined ? (bookingData.dailyTalkTime || '0:0') : (currentBooking.dailyTalkTime || '0:0');
    let talkTime = bookingData.talkTime !== undefined ? (bookingData.talkTime || '0:0') : (currentBooking.talkTime || '0:0');
    const isZero = (v) => !v || v === '0:0' || v === '0:00' || v === '00:00' || v === '0';
    if (bookingData.talkTime === undefined && isZero(talkTime) && !isZero(dailyTalkTime)) {
      talkTime = dailyTalkTime;
    }

    if (!isZero(dailyTalkTime)) {
      dailyDial = Math.max(dailyDial, 1);
      totalDial = Math.max(totalDial, dailyDial, 1);
      connected = Math.max(connected, 1);
    }

    let firstCall = parsedFirstCall !== undefined ? parsedFirstCall : (currentBooking.firstCall || null);
    let lastCall = parsedLastCall !== undefined ? parsedLastCall : (currentBooking.lastCall || null);

    // Auto-initialize firstCall and lastCall ONLY if they were not already present and talkTime is nonzero
    if (!isZero(bookingData.talkTime) || !isZero(bookingData.dailyTalkTime)) {
      if (!firstCall) {
        firstCall = new Date();
      }
      if (!lastCall) {
        lastCall = new Date();
      }
    }

    // 3. Manage callLogs for the target date in IST (Asia/Kolkata)
    const todayDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const targetDate = (bookingData.logDate && typeof bookingData.logDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(bookingData.logDate.trim()))
      ? bookingData.logDate.trim()
      : todayDate;

    // Build clean, deduplicated map of callLogs by date
    const logsMap = new Map();
    for (const log of (lead.callLogs || [])) {
      if (log && log.date) {
        const existing = logsMap.get(log.date);
        if (!existing || (log.dailyDial || 0) > (existing.dailyDial || 0)) {
          logsMap.set(log.date, {
            date: log.date,
            dailyDial: log.dailyDial || 0,
            dailyTalkTime: log.dailyTalkTime || '0:0'
          });
        }
      }
    }

    const existingTargetLog = logsMap.get(targetDate);
    const resolvedTargetDailyDial = (targetDate === todayDate)
      ? Math.max(dailyDial, existingTargetLog ? (existingTargetLog.dailyDial || 0) : 0)
      : (existingTargetLog ? (existingTargetLog.dailyDial || 0) : 1);

    const finalTargetDailyDial = (resolvedTargetDailyDial === 0 && !isZero(dailyTalkTime))
      ? 1
      : resolvedTargetDailyDial;

    const resolvedTargetTalkTime = (bookingData.dailyTalkTime !== undefined)
      ? dailyTalkTime
      : (existingTargetLog?.dailyTalkTime || '0:0');

    logsMap.set(targetDate, {
      date: targetDate,
      dailyDial: finalTargetDailyDial,
      dailyTalkTime: resolvedTargetTalkTime
    });

    const newCallLogs = Array.from(logsMap.values());

    // Check if the freshly-loaded database state already has these identical values
    const isIdentical =
      totalDial === currentTotalDial &&
      dailyDial === currentDailyDial &&
      connected === currentConnected &&
      talkTime === (currentBooking.talkTime || '0:0') &&
      dailyTalkTime === (currentBooking.dailyTalkTime || '0:0') &&
      (firstCall ? new Date(firstCall).getTime() : null) === (currentBooking.firstCall ? new Date(currentBooking.firstCall).getTime() : null) &&
      (lastCall ? new Date(lastCall).getTime() : null) === (currentBooking.lastCall ? new Date(currentBooking.lastCall).getTime() : null) &&
      existingTargetLog &&
      existingTargetLog.dailyDial === finalTargetDailyDial &&
      existingTargetLog.dailyTalkTime === resolvedTargetTalkTime;

    if (isIdentical) {
      return await getLeadById(id, agentIdCondition);
    }

    // 4. Optimistic concurrency check using updatedAt in the query.
    // If another concurrent request updated the lead, updatedAt in DB changed,
    // causing findOneAndUpdate to return null and trigger a conflict retry.
    const conflictQuery = (attempt === MAX_RETRIES - 1 || !lead.updatedAt)
      ? { ...baseQuery }
      : { ...baseQuery, updatedAt: lead.updatedAt };

    const updatedLead = await LeadModel.findOneAndUpdate(
      conflictQuery,
      {
        $set: {
          booking: { totalDial, dailyDial, connected, talkTime, dailyTalkTime, firstCall, lastCall },
          callLogs: newCallLogs
        }
      },
      { returnDocument: 'after' }
    );

    if (updatedLead) {
      return await getLeadById(id, agentIdCondition);
    }
    // Conflict detected: document was modified concurrently. Retrying with fresh snapshot!
  }

  return await getLeadById(id, agentIdCondition);
}

async function updateLeadLevel(id, level, agentIdCondition) {
  // Normalize: allow lowercase (l1 -> L1) or empty string to clear
  let normalizedLevel = null;
  if (level !== undefined && level !== null && String(level).trim() !== '') {
    normalizedLevel = String(level).trim().toUpperCase();
    if (!VALID_LEAD_LEVELS.includes(normalizedLevel)) {
      throw new Error(`Invalid lead level. Must be one of: ${VALID_LEAD_LEVELS.join(', ')} (or empty to clear)`);
    }
  }

  const result = await Lead.updateLead(id, { leadLevel: normalizedLevel }, agentIdCondition);
  if (!result) {
    throw new Error('Lead not found or unauthorized');
  }
  _invalidateCountsCache();
  return await getLeadById(id, agentIdCondition);
}

async function updatePeopleTravellingLevel(id, level, agentIdCondition) {
  let normalizedLevel = null;
  if (level !== undefined && level !== null && String(level).trim() !== '') {
    normalizedLevel = String(level).trim().toLowerCase();
    if (!VALID_PEOPLE_TRAVELLING_LEVELS.includes(normalizedLevel)) {
      throw new Error(`Invalid people travelling level. Must be one of: ${VALID_PEOPLE_TRAVELLING_LEVELS.join(', ')} (or empty to clear)`);
    }
  }
  const result = await Lead.updateLead(id, { peopleTravellingLevel: normalizedLevel }, agentIdCondition);
  if (!result) throw new Error('Lead not found or unauthorized');
  return await getLeadById(id, agentIdCondition);
}

module.exports = {
  getLeads,
  getLeadCounts,
  createLead,
  updateLead,
  assignLead,
  addNote,
  deleteNote,
  getLeadById,
  updateLabels,
  updateDates,
  updateReminder,
  updateStatus,
  updateLeadLevel,
  updatePeopleTravellingLevel,
  bookLead,
  updateBooking,
  invalidateCountsCache: _invalidateCountsCache,
  buildStatusHistoryEntry,
  STATUS_HISTORY_LIMIT
};
