// portalLinkRequestService.js — "my link has expired, can I have a new one?"
//
// An expired or revoked portal link used to end at "contact your developer's
// sales office". This lets the buyer ask in one tap, without a password, without
// working email delivery, and without this endpoint ever telling a stranger who
// is or is not a buyer.
//
// ── How a request is identified ───────────────────────────────────────────
// By the OLD LINK ITSELF. The page already holds it; it is sent as the bearer
// header exactly like every other portal call. It is verified for signature,
// algorithm and audience (so only a token this service issued for a buyer is
// ever believed) but with expiry ignored — being expired is the whole point —
// and without the revocation check, because a revoked link is also a reason to
// ask. The buyer is then the customer named inside it. Nothing the caller types
// identifies anyone: no phone, no email, no name. That is what removes the
// enumeration problem — there is no input a stranger can vary to learn whether a
// buyer exists — and why a typed-in lookup was rejected as an alternative.
//
// ── What the caller is told ───────────────────────────────────────────────
// Always the same thing, whether the token was genuine, forged, garbage, for a
// buyer who has since been erased, or already requested today. The route answers
// before any of the work below runs, and `handle` never throws, so neither the
// response body nor its timing depends on the outcome.
//
// ── What it does for staff ────────────────────────────────────────────────
//   * files one task ("Portal link requested — <name> (#id8)"), assigned to the
//     buyer's sales rep when there is one, unassigned otherwise. The queue's
//     open-AI-task uniqueness (uniq_re_tasks_open_ai_title) means a buyer who
//     taps the button five times has one open task; a request is also ignored if
//     the buyer already has one from the last 24 hours, whatever became of it;
//   * sends a push to the owner and sales directors;
//   * sends a best-effort email to the workspace owner. Resend is sandboxed to
//     deliver only to its own owner's address (CLAUDE.md), which is exactly why
//     the owner is the one who is emailed — and why this can never be allowed to
//     fail the request. It is wrapped, and the request is already answered.
//   * writes an audit entry with a short id, never a name.
// Staff then send a fresh link the usual way (buyer drawer → Copy for WhatsApp
// or Email). This service issues no link and sends none to the buyer.

const jwt = require('jsonwebtoken');
const env = require('../config/env');
const { supabaseAdmin } = require('../middleware/orgContext');
const { PORTAL_AUDIENCE } = require('./portalService');
const { auditSystem } = require('./auditService');

const COOLDOWN_MS = 24 * 60 * 60 * 1000;

// The one sentence every caller gets.
const LINK_REQUEST_MESSAGE =
  'If this link belonged to a buyer account, your developer\'s sales office has been told and will send you a new one.';

const shortId = (id) => String(id).slice(0, 8);

// → { cid, org, v, exp } for a token this service issued for a buyer, expired or
// not; null for anything else. Never throws.
function readOldLink(token) {
  if (!token) return null;
  try {
    const claims = jwt.verify(token, env.jwt.secret, {
      algorithms: ['HS256'],
      audience: PORTAL_AUDIENCE,
      ignoreExpiration: true,
    });
    return claims && claims.cid && claims.org ? claims : null;
  } catch (err) {
    return null;
  }
}

async function ownerContact(orgId) {
  const { data: team } = await supabaseAdmin.from('teams').select('owner_id').eq('id', orgId).maybeSingle();
  const ownerId = team?.owner_id || orgId; // a solo workspace: the org id IS the owner
  const { data: owner } = await supabaseAdmin.from('users').select('id, email').eq('id', ownerId).maybeSingle();
  return owner || null;
}

async function handleInner(token) {
  const claims = readOldLink(token);
  if (!claims) return { filed: false, why: 'not_a_buyer_link' };

  const { data: customer } = await supabaseAdmin
    .from('re_customers')
    .select('id, organization_id, full_name, phone, portal_token_version, anonymised_at, erasure_partial_at')
    .eq('id', claims.cid)
    .maybeSingle();
  if (!customer || customer.organization_id !== claims.org) return { filed: false, why: 'unknown_buyer' };
  // An erased buyer's links were revoked on purpose; there is nobody to send one to.
  if (customer.anonymised_at || customer.erasure_partial_at) return { filed: false, why: 'erased' };

  const orgId = customer.organization_id;
  const title = `Portal link requested — ${customer.full_name} (#${shortId(customer.id)})`;

  const since = new Date(Date.now() - COOLDOWN_MS).toISOString();
  const { data: recent } = await supabaseAdmin
    .from('re_tasks').select('id').eq('organization_id', orgId).eq('title', title).gte('created_at', since).limit(1);
  if ((recent || []).length) return { filed: false, why: 'cooldown' };

  const revoked = Number(customer.portal_token_version || 0) !== Number(claims.v || 0);
  const expired = claims.exp ? claims.exp * 1000 < Date.now() : false;
  const state = revoked ? 'had been revoked' : expired ? 'had expired' : 'still works';

  let assignedTo = null;
  try {
    assignedTo = (await require('./messageService').assignedRepUser(orgId, customer.id))?.id || null;
  } catch (err) { /* unassigned is fine */ }

  const { data: task, error: taskErr } = await supabaseAdmin
    .from('re_tasks')
    .insert({
      organization_id: orgId,
      title,
      notes: `${customer.full_name} asked, from the buyer portal, for a new link. Their previous link ${state}.`
        + (revoked ? ' It was revoked, so confirm who is asking before you send a new one.' : '')
        + ' Open the buyer and use "Copy for WhatsApp" or "Email link".'
        + (customer.phone ? ` Phone on file: ${customer.phone}.` : ''),
      assigned_to: assignedTo,
      source: 'ai',
    })
    .select('id')
    .single();
  if (taskErr) {
    // Already one open for this buyer (23505) — exactly the dedupe wanted.
    if (taskErr.code === '23505') return { filed: false, why: 'already_open' };
    throw taskErr;
  }

  await auditSystem({
    orgId,
    actorKind: 'portal',
    action: 'portal.link_requested',
    entityType: 're_customers',
    entityId: customer.id,
    summary: `Buyer #${shortId(customer.id)} asked for a new portal link (previous link ${state})`,
    metadata: { task_id: task.id, revoked, expired },
  });

  // Push — best effort.
  try {
    await require('./pushService').notifyByRole(orgId, ['owner', 'sales_director'], {
      title: 'A buyer asked for a new portal link',
      body: `${customer.full_name}'s link ${state}. A task is waiting.`,
      url: '/#/tasks',
    });
  } catch (err) {
    console.warn('[link-request] push failed:', err.message);
  }

  // Email the workspace owner — best effort, and the one step that must never
  // matter to anything.
  try {
    const owner = await ownerContact(orgId);
    if (owner?.email) {
      const notify = require('./notificationService');
      await notify.sendEmail({
        orgId,
        to: owner.email,
        subject: 'A buyer asked for a new portal link',
        html: notify.emailShell({
          heading: 'A buyer asked for a new portal link',
          intro: `${customer.full_name} opened a portal link that ${state} and asked for a new one. A task has been added to your list.`,
          ctaLabel: env.appUrl ? 'Open Archta' : undefined,
          ctaUrl: env.appUrl ? `${env.appUrl}/#/tasks` : undefined,
        }),
        text: `${customer.full_name} opened a portal link that ${state} and asked for a new one. A task has been added to your list.`,
        template: 'portal_link_request',
        relatedType: 're_customers',
        relatedId: customer.id,
      });
    }
  } catch (err) {
    console.warn('[link-request] owner email failed:', err.message);
  }

  return { filed: true, task_id: task.id };
}

// Never throws and never rejects: the caller has already been answered.
async function handle(token) {
  try {
    return await handleInner(token);
  } catch (err) {
    console.warn('[link-request] could not file a request:', err.message);
    return { filed: false, why: 'error' };
  }
}

module.exports = { handle, readOldLink, LINK_REQUEST_MESSAGE };
