const leadService = require('../services/leadService');
const agentService = require('../services/agentService');
const { getAgentIdCondition } = agentService;

function sanitizeLeadForItinerary(leadDoc) {
  if (!leadDoc) return leadDoc;
  const leadObj = typeof leadDoc.toObject === 'function' ? leadDoc.toObject() : { ...leadDoc };
  const leadIdStr = leadObj.id || leadObj._id?.toString() || '';
  return {
    id: leadIdStr,
    _id: leadObj._id,
    leadId: leadObj.leadId,
    name: leadObj.name || 'Unnamed Lead',
    notes: leadObj.notes || [],
    status: leadObj.status || 'Fresh Leads',
    leadLevel: leadObj.leadLevel || null,
    peopleTravellingLevel: leadObj.peopleTravellingLevel || null,
    origin: leadObj.origin || '',
    destination: leadObj.destination || '',
    product: leadObj.product || '',
    agentIds: leadObj.agentIds || [],
    createdAt: leadObj.createdAt,
    updatedAt: leadObj.updatedAt,
    // Sensitive fields redacted
    phone: '',
    mailId: '',
    age: null,
    leadSource: '',
    travelDate: '',
    numberOfPersons: null,
    labels: leadObj.labels || [],
    dates: { startDate: null, dueDate: null, reminderDate: null },
    bookingDetails: {},
    booking: {},
    callLogs: [],
    trips: []
  };
}

async function getLeads(req, res) {
  try {
    const agentIdCondition = await getAgentIdCondition(req.user);
    const { page, limit, search, status, product, level, leadLevel, peopleTravellingLevel, peopleLevel, sortBy, filterAgent, pagination } = req.query;

    const result = await leadService.getLeads(agentIdCondition, {
      page: page ? parseInt(page) : 1,
      limit: limit ? parseInt(limit) : 50,
      search: search || '',
      status: status || '',
      product: product || '',
      leadLevel: leadLevel || level || '',
      peopleTravellingLevel: peopleTravellingLevel || peopleLevel || '',
      sortBy: sortBy || 'newest',
      filterAgent: req.user.isAdmin ? (filterAgent || '') : '',
      pagination: pagination === 'true' ? true : false
    });

    // If pagination was disabled, result is an array
    if (Array.isArray(result)) {
      if (req.user.isItinerary) {
        return res.json(result.map(sanitizeLeadForItinerary));
      }
      return res.json(result);
    }

    if (req.user.isItinerary) {
      return res.json({
        ...result,
        leads: result.leads.map(sanitizeLeadForItinerary)
      });
    }

    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
}

async function getLeadCounts(req, res) {
  try {
    const agentIdCondition = await getAgentIdCondition(req.user);
    const { scopedAgentFilter, filterAgent } = req.query;
    const counts = await leadService.getLeadCounts(agentIdCondition, {
      scopedAgentFilter: scopedAgentFilter || filterAgent || ''
    });
    // Cache privately in the browser for 10s; serve stale for 30s while revalidating.
    // The Dashboard calls this endpoint on every filter change and after every assignment,
    // so short-lived caching prevents duplicate invocations within the same user session.
    res.set('Cache-Control', 'private, max-age=10, stale-while-revalidate=30');
    res.set('Vary', 'Authorization');
    res.json(counts);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
}

async function createLead(req, res) {
  try {
    if (req.user.isItinerary) {
      return res.status(403).json({ error: "Forbidden: Itinerary Team members cannot create leads" });
    }
    const { name, phone, age, origin, destination, leadSource, mailId, product, leadLevel } = req.body;
    const result = await leadService.createLead(name, phone, age, origin, destination, leadSource, mailId, product, req.user, leadLevel);
    
    res.status(201).json(result);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
}

async function updateLead(req, res) {
  try {
    if (req.user.isItinerary) {
      return res.status(403).json({ error: "Forbidden: Itinerary Team members cannot update lead details" });
    }
    const { id } = req.params;
    const { name, phone, age, origin, destination, leadSource, mailId, product, travelDate, numberOfPersons, noOfPax, leadLevel } = req.body;
    const agentIdCondition = await getAgentIdCondition(req.user);
    const numPersons = numberOfPersons !== undefined ? numberOfPersons : noOfPax;
    const result = await leadService.updateLead(id, name, phone, age, origin, destination, leadSource, mailId, product, agentIdCondition, travelDate, numPersons, leadLevel);
    res.json(result);
  } catch (error) {
    if (error.message === "Lead not found or unauthorized") {
      return res.status(403).json({ error: "Forbidden: Not assigned to you" });
    }
    res.status(400).json({ error: error.message });
  }
}

async function assignLead(req, res) {
  try {
    if (!req.user.isAdmin) {
      return res.status(403).json({ error: "Forbidden: Admin access only" });
    }
    const { id } = req.params;
    const { agentIds } = req.body;
    const result = await leadService.assignLead(id, agentIds);
    res.json(result);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
}

async function addNote(req, res) {
  try {
    const { id } = req.params;
    const { text, imageUrl } = req.body;
    const agentIdCondition = await getAgentIdCondition(req.user);
    const result = await leadService.addNote(id, text, req.user.userId, imageUrl, agentIdCondition);
    if (req.user.isItinerary) {
      return res.status(201).json(sanitizeLeadForItinerary(result));
    }
    res.status(201).json(result);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
}

async function deleteNote(req, res) {
  try {
    const { id, noteId } = req.params;
    const agentIdCondition = await getAgentIdCondition(req.user);
    const result = await leadService.deleteNote(id, noteId, req.user.userId, req.user.isAdmin, agentIdCondition);
    if (req.user.isItinerary) {
      return res.json(sanitizeLeadForItinerary(result));
    }
    res.json(result);
  } catch (error) {
    if (error.message === "Unauthorized to delete this note") {
      return res.status(403).json({ error: error.message });
    }
    if (error.message === "Note not found" || error.message === "Lead not found") {
      return res.status(404).json({ error: error.message });
    }
    res.status(400).json({ error: error.message });
  }
}

async function getLead(req, res) {
  try {
    const { id } = req.params;
    const agentIdCondition = await getAgentIdCondition(req.user);
    const lead = await leadService.getLeadById(id, agentIdCondition);
    if (req.user.isItinerary) {
      return res.json(sanitizeLeadForItinerary(lead));
    }
    res.json(lead);
  } catch (error) {
    res.status(404).json({ error: error.message });
  }
}

async function updateLabels(req, res) {
  try {
    if (req.user.isItinerary) return res.status(403).json({ error: "Forbidden: Itinerary Team members cannot modify lead labels" });
    const { id } = req.params;
    const { labels } = req.body;
    const agentIdCondition = await getAgentIdCondition(req.user);
    const result = await leadService.updateLabels(id, labels, agentIdCondition);
    res.json(result);
  } catch (error) {
    if (error.message === "Lead not found or unauthorized") {
      return res.status(403).json({ error: "Forbidden: Not assigned to you" });
    }
    res.status(400).json({ error: error.message });
  }
}

async function updateDates(req, res) {
  try {
    if (req.user.isItinerary) return res.status(403).json({ error: "Forbidden: Itinerary Team members cannot modify lead dates" });
    const { id } = req.params;
    const { startDate, dueDate } = req.body;
    const agentIdCondition = await getAgentIdCondition(req.user);
    const result = await leadService.updateDates(id, { startDate, dueDate }, agentIdCondition);
    res.json(result);
  } catch (error) {
    if (error.message === "Lead not found or unauthorized") {
      return res.status(403).json({ error: "Forbidden: Not assigned to you" });
    }
    res.status(400).json({ error: error.message });
  }
}

async function updateReminder(req, res) {
  try {
    if (req.user.isItinerary) return res.status(403).json({ error: "Forbidden: Itinerary Team members cannot modify reminders" });
    const { id } = req.params;
    const { reminderDate } = req.body;
    const agentIdCondition = await getAgentIdCondition(req.user);
    const result = await leadService.updateReminder(id, reminderDate, agentIdCondition);
    res.json(result);
  } catch (error) {
    if (error.message === "Lead not found or unauthorized") {
      return res.status(403).json({ error: "Forbidden: Not assigned to you" });
    }
    res.status(400).json({ error: error.message });
  }
}

async function updateStatus(req, res) {
  try {
    const { id } = req.params;
    const { status } = req.body;
    const normalizedStatus = typeof status === 'string' ? status.trim() : '';
    if (req.user.isItinerary && normalizedStatus === 'Booked') {
      return res.status(403).json({ error: "Forbidden: Itinerary Team members cannot mark leads as Booked" });
    }
    const agentIdCondition = await getAgentIdCondition(req.user);
    const result = await leadService.updateStatus(id, status, agentIdCondition, req.user);
    if (req.user.isItinerary) {
      return res.json(sanitizeLeadForItinerary(result));
    }
    res.json(result);
  } catch (error) {
    if (error.message === "Lead not found or unauthorized") {
      return res.status(403).json({ error: "Forbidden: Not assigned to you" });
    }
    res.status(400).json({ error: error.message });
  }
}

async function bookLead(req, res) {
  try {
    if (req.user.isItinerary) return res.status(403).json({ error: "Forbidden: Itinerary Team members cannot book leads" });
    const { id } = req.params;
    const { bookingDetails } = req.body;
    const agentIdCondition = await getAgentIdCondition(req.user);
    const result = await leadService.bookLead(id, bookingDetails, agentIdCondition, req.user);
    res.json(result);
  } catch (error) {
    if (error.message === "Lead not found or unauthorized") {
      return res.status(403).json({ error: "Forbidden: Not assigned to you" });
    }
    res.status(400).json({ error: error.message });
  }
}

async function updateBooking(req, res) {
  try {
    if (req.user.isItinerary) return res.status(403).json({ error: "Forbidden: Itinerary Team members cannot modify booking info" });
    const { id } = req.params;
    const { totalDial, dailyDial, connected, talkTime, dailyTalkTime, firstCall, lastCall, logDate } = req.body;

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

    const cleanTalkTime = normalizeTalkTime(talkTime);
    if (talkTime !== undefined && talkTime !== null && String(talkTime).trim() !== '' && cleanTalkTime === null) {
      return res.status(400).json({ error: "Invalid talkTime format. Expected MM:SS or HH:MM:SS (e.g. 15:30 or 120:30)" });
    }

    const cleanDailyTalkTime = normalizeTalkTime(dailyTalkTime);
    if (dailyTalkTime !== undefined && dailyTalkTime !== null && String(dailyTalkTime).trim() !== '' && cleanDailyTalkTime === null) {
      return res.status(400).json({ error: "Invalid dailyTalkTime format. Expected MM:SS or HH:MM:SS (e.g. 05:30)" });
    }

    const agentIdCondition = await getAgentIdCondition(req.user);
    const result = await leadService.updateBooking(id, { totalDial, dailyDial, connected, talkTime: cleanTalkTime, dailyTalkTime: cleanDailyTalkTime, firstCall, lastCall, logDate }, agentIdCondition);
    res.json(result);
  } catch (error) {
    if (error.message === "Lead not found or unauthorized") {
      return res.status(403).json({ error: "Forbidden: Not assigned to you" });
    }
    res.status(400).json({ error: error.message });
  }
}

async function updateLeadLevel(req, res) {
  try {
    if (req.user.isItinerary) {
      return res.status(403).json({ error: 'Forbidden: Itinerary Team members cannot modify lead level' });
    }
    const { id } = req.params;
    const { leadLevel } = req.body;
    const agentIdCondition = await getAgentIdCondition(req.user);
    const result = await leadService.updateLeadLevel(id, leadLevel, agentIdCondition);
    res.json(result);
  } catch (error) {
    if (error.message === 'Lead not found or unauthorized') {
      return res.status(403).json({ error: 'Forbidden: Not assigned to you' });
    }
    res.status(400).json({ error: error.message });
  }
}

async function updatePeopleTravellingLevel(req, res) {
  try {
    if (req.user.isItinerary) {
      return res.status(403).json({ error: 'Forbidden: Itinerary Team members cannot modify lead level' });
    }
    const { id } = req.params;
    const { peopleTravellingLevel } = req.body;
    const agentIdCondition = await getAgentIdCondition(req.user);
    const result = await leadService.updatePeopleTravellingLevel(id, peopleTravellingLevel, agentIdCondition);
    res.json(result);
  } catch (error) {
    if (error.message === 'Lead not found or unauthorized') {
      return res.status(403).json({ error: 'Forbidden: Not assigned to you' });
    }
    res.status(400).json({ error: error.message });
  }
}

module.exports = {
  getLeads,
  getLeadCounts,
  createLead,
  updateLead,
  assignLead,
  addNote,
  deleteNote,
  getLead,
  updateLabels,
  updateDates,
  updateReminder,
  updateStatus,
  updateLeadLevel,
  updatePeopleTravellingLevel,
  bookLead,
  updateBooking
};

