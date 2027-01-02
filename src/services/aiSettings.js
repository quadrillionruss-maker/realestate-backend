// aiSettings.js — whether this workspace has switched the AI features on.
//
// re_org_settings.ai_enabled (migrations/138), FALSE by default. Asked by
// aiUsage.takeModelCall, which sits in front of every model call that carries workspace
// data, and by the one feature with its own daily limit (salesVelocityService.narration).
//
// Anything short of a clear "true" is off: no settings row, the column not there yet, or a
// read that failed. Off costs a rule-based answer; on by mistake sends a workspace's data
// to a third party it did not agree to.

const { supabaseAdmin } = require('../middleware/orgContext');

async function isEnabled(orgId) {
  if (!orgId) return false;
  try {
    const { data, error } = await supabaseAdmin
      .from('re_org_settings')
      .select('ai_enabled')
      .eq('organization_id', orgId)
      .maybeSingle();
    if (error) throw error;
    return data?.ai_enabled === true;
  } catch (err) {
    console.warn('[ai-settings] could not read the AI switch; treating it as off:', err.message);
    return false;
  }
}

async function setEnabled(orgId, enabled) {
  const { error } = await supabaseAdmin
    .from('re_org_settings')
    .upsert({ organization_id: orgId, ai_enabled: enabled === true }, { onConflict: 'organization_id' });
  if (error) throw error;
  return { ai_enabled: enabled === true };
}

module.exports = { isEnabled, setEnabled };
