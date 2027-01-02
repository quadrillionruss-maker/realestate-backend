// aiUsage.js — the stored daily allowance of AI model calls per workspace (#19, C2-M5).
//
// takeModelCall(orgId, kind) is asked immediately before a call to the model. It counts
// the call in re_ai_usage through re_ai_usage_take (migrations/124), one statement, so two
// processes cannot both take the last call. It answers:
//
//   { allowed: true }                          make the call
//   { allowed: false, reason: 'ai_off' }       the workspace has not switched AI features on
//                                              (services/aiSettings.js); nothing is counted
//   { allowed: false, reason: 'daily_cap' }    today's allowance for this kind is used up
//   { allowed: false, reason: 'unavailable' }  the count could not be taken (a database
//                                              error): fail closed, the rule-based answer
//                                              is used; a transient outage must not
//                                              uncap AI spend
//
// One exception fails OPEN: migrations/124 not applied yet (the function does not exist).
// Every AI feature would otherwise go rule-based on the day this code deploys, which is
// worse than one more day uncapped. It is logged once per process.
//
// It never throws: callers sit inside features that must still answer.

const { supabaseAdmin } = require('../middleware/orgContext');
const { lagosDateOf } = require('../utils/lagosTime');
const { AI_DAILY_CAPS } = require('../config/aiCaps');
const aiSettings = require('./aiSettings');

let warnedMissing = false;

function isMissingFunction(err) {
  return err?.code === 'PGRST202' || err?.code === '42883';
}

async function takeModelCall(orgId, kind, { now = new Date() } = {}) {
  const limit = AI_DAILY_CAPS[kind];
  if (!limit) {
    // A caller naming a kind with no allowance is a bug; refuse rather than uncap it.
    console.warn(`[ai-usage] no daily allowance is defined for "${kind}"; the model is not called`);
    return { allowed: false, reason: 'unavailable' };
  }
  if (!orgId) return { allowed: false, reason: 'unavailable' };
  if (!(await aiSettings.isEnabled(orgId))) return { allowed: false, reason: 'ai_off' };
  try {
    const { data, error } = await supabaseAdmin.rpc('re_ai_usage_take', {
      p_org: orgId, p_kind: kind, p_day: lagosDateOf(now), p_limit: limit,
    });
    if (error) {
      if (isMissingFunction(error)) {
        if (!warnedMissing) {
          warnedMissing = true;
          console.warn('[ai-usage] migrations/124 is not applied: AI calls are not counted until it is');
        }
        return { allowed: true, uncounted: true };
      }
      throw error;
    }
    if (data === null || data === undefined) return { allowed: false, reason: 'daily_cap' };
    return { allowed: true, used: Number(data), limit };
  } catch (err) {
    console.warn(`[ai-usage] could not count a ${kind} call; using the rule-based answer:`, err.message);
    return { allowed: false, reason: 'unavailable' };
  }
}

module.exports = { takeModelCall, AI_DAILY_CAPS };
