const Lead = require('../models/Lead');
const GlobalConfig = require('../models/GlobalConfig');
const { invalidateCountsCache } = require('../services/leadService');
const mongoose = require('mongoose');
const crypto = require('crypto');

function sanitizePhone(rawPhone) {
  if (!rawPhone) return '';
  // Convert to string and extract all numeric digits (strips 'p:', '+91', spaces, hyphens, etc.)
  const digits = String(rawPhone).replace(/\D/g, '');
  // Take last 10 digits
  return digits.slice(-10);
}

// Safely parse passenger count from inputs like "3-4_people" -> 4, "solo_person" -> 1, "2_people" -> 2
function parsePax(raw) {
  if (!raw && raw !== 0) return null;
  const str = String(raw).trim().toLowerCase();
  if (str.includes('solo') || str.includes('single')) return 1;
  const rangeMatch = str.match(/(\d+)\s*(?:[-–—]|to)\s*(\d+)/i);
  if (rangeMatch) {
    return Number(rangeMatch[2]); // Return upper bound of range (e.g. 4 for "3-4", 10 for "7-10")
  }
  const match = str.match(/\d+/);
  return match ? Number(match[0]) : null;
}

// Parse travel timeline from Google Sheets form answers into CRM lead levels:
// L1 = within 7 days, L2 = within 15 days, L3 = within 30 days, L4 = 1-3 months later, L5 = just exploring
function parseLeadLevel(raw) {
  if (!raw) return null;
  // Normalize Unicode dashes (en-dash \u2013, em-dash \u2014, minus \u2212, hyphen) to standard '-'
  // and underscores/whitespace to single space
  const str = String(raw)
    .trim()
    .toLowerCase()
    .replace(/[\u2010-\u2015\u2212\-]+/g, '-')
    .replace(/[_\s]+/g, ' ');

  // Direct level values (case-insensitive)
  if (/^l1$/.test(str)) return 'L1';
  if (/^l2$/.test(str)) return 'L2';
  if (/^l3$/.test(str)) return 'L3';
  if (/^l4$/.test(str)) return 'L4';
  if (/^l5$/.test(str)) return 'L5';

  // L1: within 7 days
  if (/7\s*days?|within\s*7|one\s*week|this\s*week/.test(str)) return 'L1';

  // L2: within 15 days
  if (/15\s*days?|within\s*15|two\s*weeks?/.test(str)) return 'L2';

  // L3: within 30 days / 1 month
  if (/30\s*days?|within\s*30|within\s*1?\s*month|this\s*month/.test(str)) return 'L3';

  // L4: 1-3 months later / 1 to 3 months / within months / months later
  if (/1\s*[-to\s]+\s*3\s*months?|months?\s*later|few\s*months?|next\s*(?:few\s*)?months?|within\s*(?:2|3)\s*months?/.test(str)) return 'L4';

  // L5: just exploring / not sure yet
  if (/just\s*explor|only\s*explor|explor|not\s*sure|no\s*plan|researching|maybe|someday/.test(str)) return 'L5';

  return null;
}

// Parse passenger count from Google Sheets form answers into CRM peopleTravellingLevel:
// Options: 'solo_person', '2_people', '3-4_people', '5-6_people', '7-9_people', '10+_people'
function parsePeopleTravellingLevel(raw) {
  if (!raw && raw !== 0) return null;
  const str = String(raw)
    .trim()
    .toLowerCase()
    .replace(/[\u2010-\u2015\u2212\-]+/g, '-')
    .replace(/[_\s]+/g, ' ');

  // Direct canonical enum keys
  if (/^solo(?:_person)?$/.test(str) || /^single$/.test(str)) return 'solo_person';
  if (/^2(?:_people)?$/.test(str) || /^two$/.test(str)) return '2_people';
  if (/^3[-_]4(?:_people)?$/.test(str)) return '3-4_people';
  if (/^5[-_]6(?:_people)?$/.test(str)) return '5-6_people';
  if (/^7[-_]9(?:_people)?$/.test(str) || /^7[-_]10(?:_people)?$/.test(str)) return '7-9_people';
  if (/^10\+(?:_people)?$/.test(str) || /^10_plus(?:_people)?$/.test(str)) return '10+_people';

  // Semantic pattern matching
  if (/\b(?:solo|single)\b/.test(str)) return 'solo_person';
  if (/\b(?:10\+|10\s*plus|more\s*than\s*10|>=\s*10|10\s*or\s*more|10\s*to\s*\d{2,})\b/.test(str)) return '10+_people';
  if (/\b(?:7\s*[-to\s]+\s*9|7\s*[-to\s]+\s*10)\b/.test(str)) return '7-9_people';
  if (/\b(?:5\s*[-to\s]+\s*6)\b/.test(str)) return '5-6_people';
  if (/\b(?:3\s*[-to\s]+\s*4)\b/.test(str)) return '3-4_people';
  if (/\b(?:2\s*people|2\s*persons?|two\s*people|two\s*persons?|couple)\b/.test(str)) return '2_people';

  // Multi-part passenger counts (e.g., "2 adults, 1 child", "2 adults + 2 kids")
  const adultsMatch = str.match(/(\d+)\s*(?:adults?|grown[- ]?ups?)/i);
  const childrenMatch = str.match(/(\d+)\s*(?:children|childs?|kids?)/i);
  if (adultsMatch || childrenMatch) {
    const adults = adultsMatch ? Number(adultsMatch[1]) : 0;
    const children = childrenMatch ? Number(childrenMatch[1]) : 0;
    const total = adults + children;
    if (total === 1) return 'solo_person';
    if (total === 2) return '2_people';
    if (total >= 3 && total <= 4) return '3-4_people';
    if (total >= 5 && total <= 6) return '5-6_people';
    if (total >= 7 && total <= 9) return '7-9_people';
    if (total >= 10) return '10+_people';
  }

  // Exact single digit parsing fallback
  const numMatch = str.match(/\d+/);
  if (numMatch) {
    const num = Number(numMatch[0]);
    if (num === 1) return 'solo_person';
    if (num === 2) return '2_people';
    if (num >= 3 && num <= 4) return '3-4_people';
    if (num >= 5 && num <= 6) return '5-6_people';
    if (num >= 7 && num <= 9) return '7-9_people';
    if (num >= 10) return '10+_people';
  }

  return null;
}

// Dynamically extract destination from product or package name by stripping package suffixes
function extractDestination(productOrRawDestination) {
  if (!productOrRawDestination) return '';
  const str = String(productOrRawDestination).trim();
  const lower = str.toLowerCase();

  if (lower === 'others') return 'Others';
  if (lower === 'adventure activities') return 'Rishikesh';

  // Automatically strips package words like Package, Trek, Trip, Tour, Activities
  const cleaned = str
    .replace(/\b(package|trip|tour|trek|activities|expedition|backpacking|getaway|holiday|vacation|itinerary|explorer)\b/gi, '')
    .replace(/[-_–—]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return cleaned || str;
}

// Dynamically check and map product against products available in GlobalConfig
async function resolveProductFromConfig(inputProduct, allowCreate = false) {
  let availableProducts = [
    "Meghalaya Package",
    "Hampta Pass Trek",
    "Rishikesh Activities",
    "Spiti Package",
    "Ladakh Package",
    "Kerala Trip"
  ];

  try {
    const config = await GlobalConfig.findOne({ key: 'GLOBAL_SETTINGS' });
    if (config && Array.isArray(config.products) && config.products.length > 0) {
      availableProducts = config.products;
    }
  } catch (err) {
    console.warn('Error fetching GlobalConfig for products:', err.message);
  }

  if (!inputProduct) {
    return { resolved: availableProducts[0] || 'Kerala Trip', matched: true };
  }

  const raw = String(inputProduct).trim();

  // 1. Exact match (case-insensitive)
  const exactMatch = availableProducts.find(p => p.toLowerCase() === raw.toLowerCase());
  if (exactMatch) return { resolved: exactMatch, matched: true };

  // 2. Substring match (e.g., "Kerala" -> "Kerala Trip", "Meghalaya" -> "Meghalaya Package")
  const subMatch = availableProducts.find(p => {
    const pLow = p.toLowerCase();
    const rawLow = raw.toLowerCase();
    return pLow.includes(rawLow) || rawLow.includes(pLow);
  });
  if (subMatch) return { resolved: subMatch, matched: true };

  // 3. Dynamic root keyword matching for any tour package
  for (const p of availableProducts) {
    const cleanP = extractDestination(p).toLowerCase();
    const cleanRaw = extractDestination(raw).toLowerCase();
    if (cleanP && cleanRaw && (cleanP.includes(cleanRaw) || cleanRaw.includes(cleanP))) {
      return { resolved: p, matched: true };
    }
  }

  // 4. If user confirmed creating a new product
  if (allowCreate) {
    try {
      await GlobalConfig.findOneAndUpdate(
        { key: 'GLOBAL_SETTINGS' },
        { 
          $setOnInsert: { key: 'GLOBAL_SETTINGS' },
          $addToSet: { products: raw }
        },
        { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
      );
      return { resolved: raw, matched: true, newlyCreated: true };
    } catch (err) {
      console.warn('Error adding new product to GlobalConfig:', err.message);
    }
  }

  // Not found in GlobalConfig
  return { resolved: raw, matched: false, availableProducts };
}

async function processSingleLead(data) {
  const {
    name,
    phone,
    email,
    mailId,
    origin,
    destination,
    leadSource,
    product,
    allowCreateProduct,
    travelDate,
    numberOfPersons,
    pax,
    notes,
    // Three separate travel-preference fields from Google Sheets form
    leavingWhen,        // "When are you planning to leave?"
    numberOfPeople,     // "How many people?"
    daysInDestination,  // "How many days do you want to spend in Kerala/Meghalaya?"
    tripDetails,        // Legacy merged field (kept for backward compat)
    platform,
    campaignName,
    adName,
    leadLevel,          // Direct level value (L1/L2/L3/L4) — or auto-parsed from leavingWhen
    peopleTravellingLevel // Direct people level value — or auto-parsed from numberOfPeople/numberOfPersons/pax
  } = data;

  const cleanPhone = sanitizePhone(phone);
  if (!cleanPhone || !/^\d{10}$/.test(cleanPhone)) {
    return {
      success: false,
      error: `Invalid phone number "${phone || ''}". Expected at least 10 valid digits.`
    };
  }

  // Resolve product against GlobalConfig products
  const productResult = await resolveProductFromConfig(product, Boolean(allowCreateProduct));
  if (!productResult.matched && !allowCreateProduct) {
    return {
      success: false,
      productNotFound: true,
      product: product ? String(product).trim() : '',
      availableProducts: productResult.availableProducts,
      error: `Product "${product || ''}" does not match any existing product in CRM Global Settings.`
    };
  }
  const resolvedProduct = productResult.resolved;
  const cleanEmail = (mailId || email || '').trim();

  // Extract numeric pax safely (e.g. "3-4_people" -> 4, "solo_person" -> 1, "2_people" -> 2)
  let parsedPax = parsePax(numberOfPeople) || parsePax(numberOfPersons) || parsePax(pax);

  // Auto-detect destination dynamically if omitted, or clean up any full package name passed as destination
  let finalDestination = destination ? String(destination).trim() : '';
  if (!finalDestination && resolvedProduct) {
    finalDestination = extractDestination(resolvedProduct);
  } else if (finalDestination) {
    finalDestination = extractDestination(finalDestination);
  }

  // Check if lead with this phone already exists
  const existingLead = await Lead.Model.findOne({ phone: cleanPhone });
  if (existingLead) {
    // For duplicate leads, add new inquiry notes without overwriting anything
    const dupNow = new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });
    const dupNotes = [];
    if (leavingWhen && String(leavingWhen).trim())
      dupNotes.push(`When are you planning to leave? ${String(leavingWhen).trim()}`);
    if (numberOfPeople && String(numberOfPeople).trim())
      dupNotes.push(`How many people? ${String(numberOfPeople).trim()}`);
    if (daysInDestination && String(daysInDestination).trim())
      dupNotes.push(`How many days? ${String(daysInDestination).trim()}`);
    if (!dupNotes.length && (tripDetails || notes))
      dupNotes.push(`Preferences: ${tripDetails || notes}`);

    if (dupNotes.length) {
      try {
        await Lead.pushNote(existingLead._id, {
          id: new mongoose.Types.ObjectId().toString(),
          text: dupNotes.join('\n'),
          timestamp: dupNow,
          author: 'Form Response'
        });
      } catch (err) {
        console.warn('Could not push note to existing lead:', err.message);
      }
    }

    // If existing lead has no level set yet, try to auto-populate from this new inquiry
    const parsedLevel = parseLeadLevel(leadLevel) || parseLeadLevel(leavingWhen);
    const parsedPeopleLevel = parsePeopleTravellingLevel(peopleTravellingLevel) ||
      parsePeopleTravellingLevel(numberOfPeople) ||
      parsePeopleTravellingLevel(numberOfPersons) ||
      parsePeopleTravellingLevel(pax);

    const updateFields = {};
    if (parsedLevel && !existingLead.leadLevel) {
      updateFields.leadLevel = parsedLevel;
    }
    if (parsedPeopleLevel && !existingLead.peopleTravellingLevel) {
      updateFields.peopleTravellingLevel = parsedPeopleLevel;
    }

    if (Object.keys(updateFields).length > 0) {
      try {
        await Lead.Model.findByIdAndUpdate(existingLead._id, { $set: updateFields });
      } catch (err) {
        console.warn('Could not update levels on existing lead:', err.message);
      }
    }

    return {
      success: true,
      duplicate: true,
      leadId: existingLead.leadId,
      message: `Lead already exists in CRM (Lead ID: ${existingLead.leadId || existingLead._id})`
    };
  }

  // Create new lead
  const initialNotes = [];
  const now = new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });

  // Merge the 3 travel preference fields into notes as 3 lines
  const travelLines = [];
  if (leavingWhen && String(leavingWhen).trim()) {
    travelLines.push(`When are you planning to travel? ${String(leavingWhen).trim()}`);
  }
  if (numberOfPeople && String(numberOfPeople).trim()) {
    travelLines.push(`How many people are travelling? ${String(numberOfPeople).trim()}`);
  }
  if (daysInDestination && String(daysInDestination).trim()) {
    travelLines.push(`How many days do you want to spend? ${String(daysInDestination).trim()}`);
  }

  if (travelLines.length > 0) {
    initialNotes.push({
      id: new mongoose.Types.ObjectId().toString(),
      text: travelLines.join('\n'),
      timestamp: now,
      author: 'Form Response'
    });
  } else if (tripDetails || notes) {
    // Fallback: legacy merged tripDetails string
    initialNotes.push({
      id: new mongoose.Types.ObjectId().toString(),
      text: String(tripDetails || notes).replace(/\s*\|\s*/g, '\n'),
      timestamp: now,
      author: 'Form Response'
    });
  }

  const leadPayload = {
    name: name ? String(name).trim() || 'NA' : 'NA',
    phone: cleanPhone,
    origin: origin ? String(origin).trim() : '',
    destination: finalDestination,
    leadSource: leadSource ? String(leadSource).trim() : 'AdCampaign',
    product: resolvedProduct,
    travelDate: travelDate ? String(travelDate).trim() : '',
    numberOfPersons: null, // Kept empty per user request - pax preference is stored in notes
    agentIds: [],
    labels: [],
    status: 'Fresh Leads',
    statusHistory: [
      {
        fromStatus: null,
        toStatus: 'Fresh Leads',
        changedBy: { id: '', name: 'Google Sheets Webhook' },
        changedAt: new Date()
      }
    ],
    leadLevel: parseLeadLevel(leadLevel) || parseLeadLevel(leavingWhen) || null,
    peopleTravellingLevel: parsePeopleTravellingLevel(peopleTravellingLevel) ||
      parsePeopleTravellingLevel(numberOfPeople) ||
      parsePeopleTravellingLevel(numberOfPersons) ||
      parsePeopleTravellingLevel(pax) ||
      null,
    notes: initialNotes,
    createdBy: {
      name: 'Google Sheets Webhook',
      email: 'system@friskytrails.com'
    }
  };

  if (cleanEmail) {
    // Check if email already belongs to another lead
    const emailExists = await Lead.Model.findOne({ mailId: cleanEmail });
    if (!emailExists) {
      leadPayload.mailId = cleanEmail;
    }
  }

  const insertResult = await Lead.insertLead(leadPayload);
  if (typeof invalidateCountsCache === 'function') {
    invalidateCountsCache();
  }

  return {
    success: true,
    duplicate: false,
    leadId: insertResult.leadId,
    message: `Lead created successfully (Lead ID: ${insertResult.leadId})`
  };
}

// POST /api/leads/webhook
async function handleLeadWebhook(req, res) {
  try {
    const body = req.body;

    // Handle bulk array of leads
    if (body.leads && Array.isArray(body.leads)) {
      const results = [];
      for (const leadData of body.leads) {
        try {
          const resSingle = await processSingleLead(leadData);
          results.push(resSingle);
        } catch (singleErr) {
          results.push({ success: false, error: singleErr.message });
        }
      }
      if (typeof invalidateCountsCache === 'function') {
        invalidateCountsCache();
      }
      return res.json({
        success: true,
        processed: results.length,
        results
      });
    }

    // Handle single lead
    const result = await processSingleLead(body);
    if (!result.success && !result.duplicate) {
      return res.status(400).json(result);
    }
    return res.status(result.duplicate ? 200 : 201).json(result);
  } catch (error) {
    console.error('Webhook Lead Ingestion Error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
}

// GET or POST /api/leads/webhook/test
async function testWebhook(req, res) {
  res.json({
    success: true,
    message: 'Frisky Trails CRM Webhook is active and connected!',
    timestamp: new Date().toISOString()
  });
}

// GET /api/leads/webhook/products
async function getProductsWebhook(req, res) {
  try {
    const config = await GlobalConfig.findOne({ key: 'GLOBAL_SETTINGS' });
    const products = (config && Array.isArray(config.products) && config.products.length > 0)
      ? config.products
      : [
          "Meghalaya Package",
          "Hampta Pass Trek",
          "Rishikesh Activities",
          "Spiti Package",
          "Ladakh Package",
          "Kerala Trip"
        ];
    res.set('Cache-Control', 'private, no-store');
    return res.json({ success: true, products });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
}

// POST /api/leads/webhook/products
async function createProductWebhook(req, res) {
  try {
    const { product } = req.body;
    if (!product || !String(product).trim()) {
      return res.status(400).json({ success: false, error: 'Product name is required' });
    }
    const cleanProduct = String(product).trim();

    const config = await GlobalConfig.findOne({ key: 'GLOBAL_SETTINGS' });
    const currentProducts = (config && Array.isArray(config.products)) ? config.products : [];

    const existingMatch = currentProducts.find(p => p.toLowerCase() === cleanProduct.toLowerCase());
    if (existingMatch) {
      res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
      return res.json({
        success: true,
        alreadyExists: true,
        product: existingMatch,
        message: `Product "${existingMatch}" already exists in CRM Global Settings.`,
        products: currentProducts
      });
    }

    const updatedConfig = await GlobalConfig.findOneAndUpdate(
      { key: 'GLOBAL_SETTINGS' },
      { 
        $setOnInsert: { key: 'GLOBAL_SETTINGS' },
        $addToSet: { products: cleanProduct }
      },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    );

    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    return res.status(201).json({
      success: true,
      created: true,
      product: cleanProduct,
      message: `Product "${cleanProduct}" successfully created in CRM Global Settings.`,
      products: updatedConfig.products
    });
  } catch (error) {
    console.error('Error creating product via webhook:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
}

module.exports = {
  handleLeadWebhook,
  testWebhook,
  getProductsWebhook,
  createProductWebhook
};
