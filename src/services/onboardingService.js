// onboardingService.js — SECTION 23, a workspace's own setup checklist.
//
// Computed entirely from data that already exists — no new table, so there
// is nothing here to fall out of sync with the workspace actually doing the
// thing each step describes. One function, two callers: the operator's own
// dashboard (routes/dashboard.js, always the caller's own req.orgId) and the
// platform admin's Workspaces tab (routes/admin.js, any org by id) — sharing
// it means the two screens can never disagree about what "done" means.

const { supabaseAdmin, supabaseRaw } = require('../middleware/orgContext');

const STEPS = [
  { key: 'project_created', label: 'Create your first project' },
  { key: 'units_added', label: 'Add units to a project' },
  { key: 'buyer_added', label: 'Add a buyer' },
  { key: 'reservation_created', label: 'Reserve a unit for a buyer' },
  { key: 'payment_recorded', label: 'Record a payment' },
  { key: 'branding_configured', label: 'Set your company name and branding' },
  { key: 'team_invited', label: 'Invite a team member' },
  { key: 'brief_generated', label: 'Generate your first daily brief' },
];

async function checklist(orgId) {
  const results = await Promise.all([
    supabaseAdmin.from('re_projects').select('id', { count: 'exact', head: true }).eq('organization_id', orgId),
    supabaseAdmin.from('re_units').select('id', { count: 'exact', head: true }).eq('organization_id', orgId),
    supabaseAdmin.from('re_customers').select('id', { count: 'exact', head: true }).eq('organization_id', orgId),
    supabaseAdmin.from('re_reservations').select('id', { count: 'exact', head: true }).eq('organization_id', orgId),
    supabaseAdmin.from('re_payments').select('id', { count: 'exact', head: true }).eq('organization_id', orgId).is('voided_at', null),
    supabaseAdmin.from('re_org_settings').select('company_name, logo_url').eq('organization_id', orgId).maybeSingle(),
    // An invitation is the action this step asks the owner to take. A pending
    // invite must count here; otherwise the checklist appears broken until a
    // recipient creates an account and accepts it. The owner's membership is
    // included too, so a team needs at least two non-removed rows to finish.
    supabaseRaw.from('team_members').select('id', { count: 'exact', head: true }).eq('team_id', orgId).in('status', ['active', 'invited']),
    supabaseAdmin.from('re_ai_briefs').select('id', { count: 'exact', head: true }).eq('organization_id', orgId),
  ]);

  const failed = results.find((result) => result.error);
  if (failed) throw failed.error;

  // A team's logo upload (routes/settings.js POST /logo) writes
  // teams.logo_url, not re_org_settings — the same fallback GET /settings
  // applies. Only asked when the settings row has none; a solo workspace has
  // no teams row, and a lookup error here just means "no team logo".
  let teamLogoUrl = null;
  if (!ownLogo(results[5].data?.logo_url)) {
    const { data: team } = await supabaseAdmin.from('teams').select('logo_url').eq('id', orgId).maybeSingle();
    teamLogoUrl = ownLogo(team?.logo_url) ? team.logo_url : null;
  }

  const [
    { count: projectCount },
    { count: unitCount },
    { count: buyerCount },
    { count: reservationCount },
    { count: paymentCount },
    { data: settings },
    { count: memberOrInviteCount },
    { count: briefCount },
  ] = results;

  return buildChecklist({
    projectCount, unitCount, buyerCount, reservationCount, paymentCount,
    settings, memberOrInviteCount, briefCount, teamLogoUrl,
  });
}

// Audit C2-L9: only a logo in our own public-assets bucket counts — any other is
// never shown, so it does not make branding "configured".
function ownLogo(url) {
  return require('./documentStorage').isOwnPublicAssetUrl(url);
}

function buildChecklist({
  projectCount, unitCount, buyerCount, reservationCount, paymentCount,
  settings, memberOrInviteCount, briefCount, teamLogoUrl = null,
}) {
  // OB-1 — registration already fills company_name from the sign-up form's
  // "Company" field, so a name alone ticked this step on every brand-new
  // workspace before anyone had touched branding. Done means a non-empty
  // company name AND a saved logo.
  const filled = (v) => Boolean(v && String(v).trim());
  const done = {
    project_created: Boolean(projectCount),
    units_added: Boolean(unitCount),
    buyer_added: Boolean(buyerCount),
    reservation_created: Boolean(reservationCount),
    payment_recorded: Boolean(paymentCount),
    branding_configured: filled(settings?.company_name) && Boolean((ownLogo(settings?.logo_url) && settings.logo_url) || teamLogoUrl),
    team_invited: Number(memberOrInviteCount || 0) > 1,
    brief_generated: Boolean(briefCount),
  };

  const steps = STEPS.map((step) => ({ ...step, done: done[step.key] }));
  return {
    steps,
    completed_count: steps.filter((s) => s.done).length,
    total_count: steps.length,
  };
}

module.exports = { checklist, buildChecklist, STEPS };
