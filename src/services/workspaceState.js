// workspaceState.js — which workspaces are archived branches (migrations/137).
//
// An archived branch keeps every row it has. What stops is the group roll-up (groupService), the
// workspace switcher and sign-in into it (middleware/auth.js), and the work nobody asked for:
// the morning job, scheduled messages and campaigns. Money already on its way (the Paystack
// webhook, receipts, a buyer's portal) is not touched.
//
// Before 137 there is no archived_at column and nothing can be archived, so the answer is "none".
const { supabaseAdmin } = require('../middleware/orgContext');

const COLUMN_MISSING = new Set(['42703', 'PGRST204']);

async function archivedWorkspaceIds() {
  const { data, error } = await supabaseAdmin.from('teams').select('id').not('archived_at', 'is', null);
  if (error) {
    if (COLUMN_MISSING.has(error.code)) return new Set();
    throw error;
  }
  return new Set((data || []).map((row) => row.id));
}

// For the background sends: a read that fails must not send on behalf of a closed branch, and
// must not stop every other workspace either. Answers an empty set and says so in the log.
async function archivedOrNone(label) {
  try {
    return await archivedWorkspaceIds();
  } catch (err) {
    console.warn(`[${label}] could not read which branches are archived:`, err.message);
    return new Set();
  }
}

module.exports = { archivedWorkspaceIds, archivedOrNone };
