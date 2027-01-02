const express = require('express');
const rateLimit = require('express-rate-limit');
const { supabaseAdmin } = require('../middleware/orgContext');
const { can, requirePermission, isOwnRecordsOnly, salesRepIdsFor, inOwnBook, MATCHES_NOTHING } = require('../middleware/rbac');
const { generateDocument, getDownloadUrl, SIGNABLE_DOC_TYPES, getLegalTemplateHtml, staffSigningLink } = require('../services/documentService');
const { mapWithConcurrency } = require('../utils/concurrency');
const { audit } = require('../services/auditService');
const { stripActiveContent } = require('../utils/htmlActive');
const { isWithdrawn, withdrawnMessage } = require('../config/documentTypes');
const router = express.Router();

// #21: one line for the audit log — what reached the buyer, by channel.
function signingDeliverySummary(d) {
  if (!d) return 'not sent';
  const part = (name, status) => (status === 'sent' ? `${name} sent` : status === 'none' ? `no ${name === 'email' ? 'email' : 'phone'} on file` : `${name} not sent`);
  return `${part('email', d.email)}, ${part('WhatsApp', d.whatsapp)}`;
}

// TASK 3 AUDIT FIX (Important #6) — pdfAdapter.js renders through a real
// headless Chromium per call (Puppeteer), CPU/memory-heavy in a way list/
// download/status routes on this same file are not. Same reasoning and
// shape as briefGenerateLimiter/importLimiter: nothing but the generic
// 600/15min global budget stood between a documents.generate-level account
// and repeatedly spinning up Chromium.
const generateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.userId || req.ip,
  message: { error: 'Too many document generations. Wait a few minutes and try again.' },
});

// lease_agreement joins the enum on the same footing deed_of_assignment has
// held since v1: a real, creatable doc_type with no template yet.
// documentService.generateDocument returns { unsupported: true } for either
// today, same as it always has — this is not new behaviour, just a wider set
// of rows the "not yet" answer applies to. deed_of_assignment,
// subscriber_agreement and power_of_attorney (SECTION 8) DO now render —
// SIGNABLE_DOC_TYPES is documentService's own list of exactly those three.
const DOC_TYPES = ['allocation_letter', 'deed_of_assignment', 'lease_agreement',
  'subscriber_agreement', 'power_of_attorney', 'receipt', 'other'];
// SECTION 10 — 'superseded' is a valid status at the database level
// (migrations/043) but deliberately absent here: it is a side effect of
// regenerating a document (documentService.writeGeneratedVersion), never a
// state PATCH /:id/status should be able to set or clear by hand.
const DOC_STATUSES = ['pending', 'generated', 'sent', 'signed'];

// Documents that are a statement of money paid or owed. A role without
// financial.view (Documentation) never sees one — not in the list, not as a
// download (audit C1-M4). The contract documents (allocation letter, deed,
// subscriber agreement, power of attorney) carry the price too, but issuing
// them is Documentation's job, so they stay.
const PAYMENT_DOC_TYPES = new Set(['receipt', 'demand_letter', 'financing_letter']);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A Sales Executive's own reservation ids — documents are scoped to them
// through reservation_id, not a column of their own, so this is one extra
// read rather than a filterable column. Returns null for every other role,
// meaning "don't filter" to the two call sites below.
async function ownReservationIdsFor(req) {
  if (!isOwnRecordsOnly(req.orgRole)) return null;
  const repIds = await salesRepIdsFor(req);
  if (!repIds.length) return [];
  // A failed read used to come back as "no reservations" and an empty list —
  // a permission filter must fail loudly, never quietly (audit C1-M5).
  const { data, error } = await supabaseAdmin
    .from('re_reservations').select('id')
    .eq('organization_id', req.orgId).in('sales_rep_id', repIds);
  if (error) throw error;
  return (data || []).map((r) => r.id);
}

// The document by id, as this caller may reach it — null when it is not in
// the workspace, not in a Sales Executive's own book, or a payment document
// for a role that may not see money. Every by-id route goes through here: the
// download used to check the workspace and nothing else, so any rep could open
// a colleague's buyer's receipt by its id (audit C1-M5).
async function documentForCaller(req, id) {
  if (!UUID_RE.test(String(id || ''))) return null;
  const { data: doc, error } = await supabaseAdmin
    .from('re_documents').select('id, doc_type, reservation_id')
    .eq('id', id).eq('organization_id', req.orgId).maybeSingle();
  if (error) throw error;
  if (!doc) return null;
  if (PAYMENT_DOC_TYPES.has(doc.doc_type) && !can(req, 'financial.view')) return null;
  if (isOwnRecordsOnly(req.orgRole) && !(await inOwnBook(req, 're_reservations', doc.reservation_id))) return null;
  return doc;
}

router.get('/', requirePermission('documents.read'), async (req, res, next) => {
  try {
    let query = supabaseAdmin
      .from('re_documents')
      .select('*, re_reservations(re_customers(full_name), re_units(unit_number, project_id, re_projects(name)))')
      .eq('organization_id', req.orgId)
      .order('created_at', { ascending: false });

    const ownReservationIds = await ownReservationIdsFor(req);
    if (ownReservationIds !== null) {
      query = query.in('reservation_id', ownReservationIds.length ? ownReservationIds : [MATCHES_NOTHING]);
    }

    if (req.query.status) query = query.eq('status', req.query.status);
    if (req.query.doc_type) query = query.eq('doc_type', req.query.doc_type);
    if (req.query.reservation_id) query = query.eq('reservation_id', req.query.reservation_id);

    const { data, error } = await query;
    if (error) throw error;
    const seesMoney = can(req, 'financial.view');
    res.json(seesMoney ? data : (data || []).filter((doc) => !PAYMENT_DOC_TYPES.has(doc.doc_type)));
  } catch (e) { next(e); }
});

// "Request a document" (Sales Executive) and "raise the row I'm about to
// generate" (Documentation) are the same insert — status stays 'pending'
// either way, and POST /:id/generate below is the separate, PAPERWORK-tier
// step that actually renders it. A rep may only request one against their
// own reservation.
router.post('/', requirePermission('documents.create'), async (req, res, next) => {
  try {
    const { reservation_id, doc_type } = req.body || {};
    if (!reservation_id || !doc_type) {
      return res.status(400).json({ error: 'reservation_id and doc_type are required' });
    }
    if (!DOC_TYPES.includes(doc_type)) {
      return res.status(400).json({ error: `doc_type must be one of: ${DOC_TYPES.join(', ')}` });
    }
    if (isWithdrawn(doc_type)) return res.status(400).json({ error: withdrawnMessage(doc_type) });

    let reservationQuery = supabaseAdmin
      .from('re_reservations').select('id')
      .eq('id', reservation_id).eq('organization_id', req.orgId);
    if (isOwnRecordsOnly(req.orgRole)) {
      const repIds = await salesRepIdsFor(req);
      reservationQuery = reservationQuery.in('sales_rep_id', repIds.length ? repIds : [MATCHES_NOTHING]);
    }
    const { data: reservation } = await reservationQuery.maybeSingle();
    if (!reservation) return res.status(404).json({ error: 'Reservation not found' });

    const { data, error } = await supabaseAdmin
      .from('re_documents')
      .insert({ organization_id: req.orgId, reservation_id, doc_type })
      .select()
      .single();
    if (error) {
      // uniq_re_allocation_letter_per_reservation (migrations/005, widened
      // by 043 to "one LIVE row") blocks a second live allocation letter for
      // the same reservation — point the caller at the one that already
      // exists instead of a raw 500. superseded_at filtered to null: a
      // superseded row from an earlier version can coexist with the live
      // one now, and without this filter .maybeSingle() would find both and
      // error on more than one row.
      if (error.code === '23505') {
        const { data: existingDoc } = await supabaseAdmin
          .from('re_documents')
          .select()
          .eq('reservation_id', reservation_id)
          .eq('doc_type', doc_type)
          .is('superseded_at', null)
          .maybeSingle();
        return res.status(409).json({
          error: 'An allocation letter already exists for this reservation. Regenerate it instead of creating a new one.',
          document: existingDoc || null,
        });
      }
      throw error;
    }
    res.status(201).json(data);
  } catch (e) { next(e); }
});

// SECTION 8 — one project at a time: for every active (non-cancelled)
// reservation in the project that does not already have a live document of
// this type, create the row and render it, exactly the same two steps
// POST / then POST /:id/generate already do one at a time. Owner +
// documentation officer only (permissions.js's documents.bulkGenerate).
//
// AUDIT FIX (P4) — used to run strictly sequentially because
// generateDocument renders through a real headless Chromium PROCESS per
// call, and running several of those at once risked the whole host running
// out of memory. generateLimiter itself (40/15min) still applies, so this
// cannot be used to hammer the renderer either.
//
// Renders on the SHARED pool (pdfAdapter.js), not a pool of its own. A batch
// used to launch a second Chromium beside the shared one, which on Render's
// 512 MB plan was the difference between fitting and being killed for memory
// (audit C2-M7). On the shared pool the batch also takes only its workspace's
// share of the slots (PDF_MAX_PER_WORKSPACE), so one workspace's 200 letters
// never stop another workspace's receipts from rendering (audit C1-M10).
router.post('/bulk-generate', generateLimiter, requirePermission('documents.bulkGenerate'), async (req, res, next) => {
  try {
    const projectId = req.body?.project_id;
    const docType = req.body?.doc_type || 'allocation_letter';
    if (!projectId) return res.status(400).json({ error: 'project_id is required' });
    if (!DOC_TYPES.includes(docType)) {
      return res.status(400).json({ error: `doc_type must be one of: ${DOC_TYPES.join(', ')}` });
    }
    if (isWithdrawn(docType)) return res.status(400).json({ error: withdrawnMessage(docType) });

    const { data: reservations, error } = await supabaseAdmin
      .from('re_reservations')
      .select('id, re_units!inner(project_id)')
      .eq('organization_id', req.orgId)
      .eq('re_units.project_id', projectId)
      .neq('status', 'cancelled');
    if (error) throw error;

    if (!reservations?.length) {
      return res.json({ generated: 0, skipped: 0, failed: 0, failures: [] });
    }

    // SECTION 10 — superseded_at filtered to null: a reservation whose
    // allocation letter was regenerated (and therefore superseded) still
    // has a LIVE version, and "already has one" must be judged against
    // that, not against every version that has ever existed for it.
    const { data: existingDocs, error: existingErr } = await supabaseAdmin
      .from('re_documents')
      .select('reservation_id')
      .eq('organization_id', req.orgId)
      .eq('doc_type', docType)
      .is('superseded_at', null)
      .in('reservation_id', reservations.map((r) => r.id));
    if (existingErr) throw existingErr;
    const alreadyHas = new Set((existingDocs || []).map((d) => d.reservation_id));

    let generated = 0;
    let skipped = 0;
    const failures = [];

    await mapWithConcurrency(reservations, 3, async (reservation) => {
      if (alreadyHas.has(reservation.id)) { skipped += 1; return; }

      try {
        const { data: doc, error: createErr } = await supabaseAdmin
          .from('re_documents')
          .insert({ organization_id: req.orgId, reservation_id: reservation.id, doc_type: docType })
          .select('id')
          .single();
        if (createErr) throw createErr;

        const result = await generateDocument(req.orgId, doc.id);
        if (result.unsupported) throw new Error(`No template for "${docType}" yet.`);

        audit(req, {
          action: 'document.generated',
          entityType: 're_documents',
          entityId: doc.id,
          summary: `${docType.replace(/_/g, ' ')} generated — bulk (project)`,
          metadata: { reservation_id: reservation.id, doc_type: docType },
        });
        generated += 1;
      } catch (err) {
        failures.push({ reservation_id: reservation.id, reason: err.message });
      }
    });

    res.json({ generated, skipped, failed: failures.length, failures });
  } catch (e) { next(e); }
});

// Render the allocation letter to PDF, store it in a private Storage bucket,
// and return a short-lived signed URL. Owner, Sales Director or
// Documentation only — a Sales Executive can request a document above but
// never issues one themselves.
router.post('/:id/generate', generateLimiter, requirePermission('documents.generate'), async (req, res, next) => {
  try {
    if (!(await documentForCaller(req, req.params.id))) return res.status(404).json({ error: 'Document not found' });
    const result = await generateDocument(req.orgId, req.params.id);

    if (result.notFound) return res.status(404).json({ error: 'Document not found' });
    if (result.withdrawn) return res.status(400).json({ error: withdrawnMessage(result.docType) });
    if (result.movedCredit) {
      return res.status(409).json({
        error: 'This is credit moved from an earlier payment, not money received. The receipt is on the original payment.',
      });
    }
    if (result.unsupported) {
      return res.status(400).json({
        error: `No template for "${result.docType}" yet. Allocation letters, receipts and `
          + `subscriber's agreements are the ones that render.`,
      });
    }

    audit(req, {
      action: result.was_regeneration ? 'document.regenerated' : 'document.generated',
      entityType: 're_documents',
      // SECTION 10 — a regeneration now writes a NEW row (result.document.id
      // may differ from req.params.id, the OLD, now-superseded row) rather
      // than rewriting the one the URL named — the audit entry has to point
      // at the row that actually carries the new content.
      entityId: result.document.id,
      summary: `${result.document.doc_type.replace(/_/g, ' ')} ${result.was_regeneration ? 'regenerated' : 'generated'}`
        // SECTION 8 — a signing link only exists for the three signable
        // types (documentService.notifySigningLink), so this only appends
        // for those. #21: what actually happened, not "sent to the buyer".
        + (result.signing_url ? ` — signing link: ${signingDeliverySummary(result.signing_delivery)}` : ''),
      metadata: {
        reservation_id: result.document.reservation_id,
        doc_type: result.document.doc_type,
        previous_storage_path: result.previous_storage_path || undefined,
        superseded_document_id: result.was_regeneration ? req.params.id : undefined,
      },
      // FEATURE — system log with undo. First-time generation only — a
      // REGENERATION superseding an earlier version is a different,
      // more involved reversal (restoring the OLD version as live again)
      // than resetting a document back to 'pending', and the product spec
      // names document_generated specifically, not document_regenerated.
      reversible: !result.was_regeneration,
    });

    // signing_url is included so staff can also copy/share it directly
    // (WhatsApp Web, say) — the automatic email/WhatsApp send is
    // best-effort and a buyer with neither on file would otherwise have no
    // way to get this document at all.
    res.json({
      ...result.document, download_url: result.download_url, file_name: result.file_name || null,
      signing_url: result.signing_url || null,
      signing_delivery: result.signing_delivery || null,
    });
  } catch (e) { next(e); }
});

// Signed links expire, so the link is minted on request rather than stored.
// #21 (audit C2-M4): the signing link, for staff to send the buyer themselves (the
// automatic email can fail to reach them). Same permission and limiter as generating,
// since whoever holds the link can sign as the buyer. Audited without the link.
router.post('/:id/signing-link', generateLimiter, requirePermission('documents.generate'), async (req, res, next) => {
  try {
    if (!(await documentForCaller(req, req.params.id))) return res.status(404).json({ error: 'Document not found' });
    const result = await staffSigningLink(req.orgId, req.params.id);
    if (result.notFound) return res.status(404).json({ error: 'Document not found' });
    audit(req, {
      action: 'document.signing_link_copied',
      entityType: 're_documents',
      entityId: req.params.id,
      summary: 'Signing link issued to staff to send to the buyer',
    });
    res.json(result);
  } catch (e) { next(e); }
});

router.get('/:id/download', requirePermission('documents.download'), async (req, res, next) => {
  try {
    if (!(await documentForCaller(req, req.params.id))) return res.status(404).json({ error: 'Document not found' });
    const result = await getDownloadUrl(req.orgId, req.params.id);
    if (result.notFound) return res.status(404).json({ error: 'Document not found' });
    if (result.notGenerated) {
      return res.status(409).json({ error: 'Document has not been generated yet' });
    }
    res.json(result);
  } catch (e) { next(e); }
});

router.patch('/:id/status', requirePermission('documents.updateStatus'), async (req, res, next) => {
  try {
    const { status } = req.body || {};
    if (!DOC_STATUSES.includes(status)) {
      return res.status(400).json({ error: `status must be one of: ${DOC_STATUSES.join(', ')}` });
    }

    if (!(await documentForCaller(req, req.params.id))) return res.status(404).json({ error: 'Document not found' });
    const { data: existing, error: existingErr } = await supabaseAdmin
      .from('re_documents').select('id, doc_type, status')
      .eq('id', req.params.id).eq('organization_id', req.orgId).maybeSingle();
    if (existingErr) throw existingErr;
    if (!existing) return res.status(404).json({ error: 'Document not found' });

    const { data, error } = await supabaseAdmin
      .from('re_documents')
      .update({ status })
      .eq('id', req.params.id)
      .eq('organization_id', req.orgId)
      .select()
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Document not found' });

    // "Signed" in particular is a legally significant fact — the record
    // that a buyer countersigned. Without this, a dispute over whether a
    // letter was ever executed had nothing beyond the bare current value to
    // point to.
    audit(req, {
      action: 'document.status_changed',
      entityType: 're_documents',
      entityId: data.id,
      summary: `${existing.doc_type.replace(/_/g, ' ')} moved from ${existing.status} to ${status}`,
      metadata: { from: existing.status, to: status },
    });

    res.json(data);
  } catch (e) { next(e); }
});

// ── SECTION 8 — document template editor ────────────────────────────────────
// Owner only (settings.write) — same tier as every other piece of workspace
// configuration in routes/settings.js. Kept here rather than there because
// this is squarely about documents, not about the workspace's own identity
// or provider keys.
router.get('/templates', requirePermission('settings.write'), async (req, res, next) => {
  try {
    const { data: overrides, error } = await supabaseAdmin
      .from('re_document_templates')
      .select('doc_type, template_html, updated_at')
      .eq('organization_id', req.orgId);
    if (error) throw error;

    const byType = new Map((overrides || []).map((o) => [o.doc_type, o]));
    const templates = await Promise.all(SIGNABLE_DOC_TYPES.map(async (docType) => {
      const override = byType.get(docType);
      return {
        doc_type: docType,
        is_custom: Boolean(override),
        updated_at: override?.updated_at || null,
        template_html: override?.template_html || await getLegalTemplateHtml(req.orgId, docType),
      };
    }));

    res.json(templates);
  } catch (e) { next(e); }
});

// An empty/omitted template_html resets to the shipped default (deletes the
// override row) — same "blank clears it" convention routes/settings.js uses
// for a workspace's own provider keys.
router.put('/templates/:docType', requirePermission('settings.write'), async (req, res, next) => {
  try {
    const docType = req.params.docType;
    if (!SIGNABLE_DOC_TYPES.includes(docType)) {
      return res.status(400).json({ error: `docType must be one of: ${SIGNABLE_DOC_TYPES.join(', ')}` });
    }

    // Active content (scripts, frames, event handlers, <meta refresh>…) is removed
    // before it is stored, so what the owner sees in the editor afterwards is what
    // will render. The renderer strips it again and runs with JavaScript off and the
    // network closed regardless (pdfAdapter.js, audit C1-H1).
    const html = stripActiveContent(String(req.body?.template_html || '')).trim();

    if (!html) {
      await supabaseAdmin.from('re_document_templates')
        .delete().eq('organization_id', req.orgId).eq('doc_type', docType);
      audit(req, {
        action: 'document_template.reset',
        entityType: 're_document_templates',
        summary: `${docType.replace(/_/g, ' ')} template reset to the default`,
      });
      return res.json({ doc_type: docType, is_custom: false, template_html: await getLegalTemplateHtml(req.orgId, docType) });
    }

    // Missing the reserved {{signature_block}} token would silently strip
    // the buyer's actual signature out of the document that gets stored as
    // evidence — see documentService.buildLegalDocumentHtml. Caught here,
    // at save time, rather than discovered the day a buyer's signed PDF
    // turns out to have never carried one.
    if (!/{{\s*signature_block\s*}}/.test(html)) {
      return res.status(400).json({ error: 'The template must include a {{signature_block}} placeholder for the buyer\'s signature.' });
    }

    const { data, error } = await supabaseAdmin
      .from('re_document_templates')
      .upsert({ organization_id: req.orgId, doc_type: docType, template_html: html, updated_at: new Date().toISOString() },
        { onConflict: 'organization_id,doc_type' })
      .select()
      .single();
    if (error) throw error;

    audit(req, {
      action: 'document_template.updated',
      entityType: 're_document_templates',
      entityId: data.id,
      summary: `${docType.replace(/_/g, ' ')} template customized`,
    });

    res.json({ doc_type: docType, is_custom: true, template_html: data.template_html, updated_at: data.updated_at });
  } catch (e) { next(e); }
});

module.exports = router;
