// handoverService.js — handover checklist and snagging, SECTION 11.
//
// A checklist exists once a unit is actually ready, created deliberately
// (POST /reservations/:id/handover, owner/sales_director) — marking a
// reservation 'completed' only ever PROMPTS this from the frontend
// (screens.js), it never creates one itself.
//
// ONE exception: a buyer who reports a defect on a completed, non-rental unit
// whose sales office never created a checklist. Turning them away is worse than
// recording the report, so logSnag opens a checklist on their behalf — with
// `created_by` NULL, which is the marker of "opened by a buyer, not yet taken
// over by staff". Until a staff member takes it over (`adopt: true` on the PATCH,
// which sets `created_by`), that checklist can reach NONE of the things a
// deliberate handover triggers: no Handover Certificate is generated when snags
// are fixed, it cannot be moved to `signed_off`, and so no satisfaction survey is
// sent. A buyer's own report must never be able to mint a sign-off for a handover
// nobody at the developer has performed.
const fs = require('fs');
const path = require('path');
const { supabaseAdmin } = require('../middleware/orgContext');
const { renderHtmlToPdf } = require('./pdfAdapter');
const { escapeHtml } = require('../utils/escapeHtml');
const { resolveBranding } = require('./brandingService');
const { fillPlaceholders } = require('./documentService');
const { uploadPdf, uploadPrivateMedia, createSignedUrl } = require('./documentStorage');
const { assignedRepUser } = require('./messageService');
const { audit, auditSystem } = require('./auditService');
const satisfactionSurvey = require('./satisfactionSurveyService');
const projectTimeline = require('./projectTimelineService');

const TEMPLATE_PATH = path.join(__dirname, '../templates/handover_certificate.html');
const CHECKLIST_STATUSES = ['pending', 'inspection_done', 'issues_raised', 'resolved', 'signed_off'];
const SNAG_STATUSES = ['open', 'acknowledged', 'fixed', 'disputed'];

// A buyer-opened checklist is the only kind with no creator.
const isBuyerOpened = (checklist) => Boolean(checklist) && !checklist.created_by;
// Open snags a buyer-opened checklist will hold before staff must look at it.
const MAX_OPEN_BUYER_SNAGS = 25;

// AUDIT FIX (N2) — timeZone pinned to Africa/Lagos, not the server's own
// (UTC on Render). Without it, a certificate generated in the 23:00-23:59
// UTC window — already past midnight in Lagos — printed yesterday's date.
const formatDate = (value) =>
  new Date(value).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos' });

// ── Checklist ──────────────────────────────────────────────────────────
async function createChecklist(req, reservationId, { handoverDate, keysHanded, meterReadings, documentsProvided }) {
  const { data: reservation } = await supabaseAdmin
    .from('re_reservations').select('id').eq('id', reservationId).eq('organization_id', req.orgId).maybeSingle();
  if (!reservation) return { notFound: true };

  const { data, error } = await supabaseAdmin
    .from('re_handover_checklists')
    .insert({
      organization_id: req.orgId,
      reservation_id: reservationId,
      created_by: req.userId,
      handover_date: handoverDate || null,
      keys_handed: Boolean(keysHanded),
      meter_readings: meterReadings && typeof meterReadings === 'object' ? meterReadings : {},
      documents_provided: Array.isArray(documentsProvided) ? documentsProvided : [],
    })
    .select()
    .single();
  if (error) {
    if (error.code === '23505') {
      throw Object.assign(new Error('This reservation already has a handover checklist.'), { statusCode: 409 });
    }
    throw error;
  }

  audit(req, {
    action: 'handover.checklist_created',
    entityType: 're_handover_checklists',
    entityId: data.id,
    summary: `Handover checklist created for reservation ${reservationId}`,
    metadata: { reservation_id: reservationId },
  });

  return data;
}

async function getChecklist(orgId, reservationId) {
  const { data: checklist, error } = await supabaseAdmin
    .from('re_handover_checklists')
    .select('*')
    .eq('organization_id', orgId)
    .eq('reservation_id', reservationId)
    .maybeSingle();
  if (error) throw error;
  if (!checklist) return null;

  const { data: items } = await supabaseAdmin
    .from('re_snagging_items')
    .select('*')
    .eq('checklist_id', checklist.id)
    .order('created_at', { ascending: true });

  // TASK 3 AUDIT FIX (Important #12) — photo_url is a private storage path
  // now (see logSnag), never a directly-usable URL; every caller of this
  // function (staff screens and the buyer portal alike) needs a real,
  // time-limited link, not the path itself.
  checklist.snagging_items = await Promise.all((items || []).map(async (item) => ({
    ...item,
    photo_url: item.photo_url ? await createSignedUrl(item.photo_url) : null,
  })));
  return checklist;
}

async function getChecklistById(orgId, id) {
  const { data, error } = await supabaseAdmin
    .from('re_handover_checklists')
    .select('*')
    .eq('id', id)
    .eq('organization_id', orgId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

async function updateChecklist(req, id, updates) {
  const current = await getChecklistById(req.orgId, id);
  if (!current) return { notFound: true };
  const adopting = updates.adopt === true && isBuyerOpened(current);

  // Sign-off — and the survey and timeline event that follow it — is for a
  // handover staff actually carried out. A buyer-opened checklist has to be
  // taken over first.
  if (updates.status === 'signed_off' && isBuyerOpened(current) && !adopting) {
    throw Object.assign(
      new Error('This checklist was opened from a buyer\'s snag report. Take it over before signing it off.'),
      { statusCode: 409, code: 'HANDOVER_NOT_TAKEN_OVER' }
    );
  }

  // SECTION 18 — read BEFORE the update, so the survey trigger below can
  // tell "just signed off" from "already was, this is a later edit" — the
  // whole point being it fires once, not on every subsequent save of an
  // already-signed-off checklist.
  const wasAlreadySignedOff = updates.status === 'signed_off'
    ? current.status === 'signed_off'
    : true;

  const patch = {};
  if (updates.status !== undefined) {
    if (!CHECKLIST_STATUSES.includes(updates.status)) {
      throw Object.assign(new Error(`status must be one of: ${CHECKLIST_STATUSES.join(', ')}`), { statusCode: 400 });
    }
    patch.status = updates.status;
  }
  if (updates.handover_date !== undefined) patch.handover_date = updates.handover_date || null;
  if (updates.keys_handed !== undefined) patch.keys_handed = Boolean(updates.keys_handed);
  if (updates.meter_readings !== undefined) {
    if (typeof updates.meter_readings !== 'object' || Array.isArray(updates.meter_readings)) {
      throw Object.assign(new Error('meter_readings must be an object'), { statusCode: 400 });
    }
    patch.meter_readings = updates.meter_readings;
  }
  if (updates.documents_provided !== undefined) {
    if (!Array.isArray(updates.documents_provided)) {
      throw Object.assign(new Error('documents_provided must be an array'), { statusCode: 400 });
    }
    patch.documents_provided = updates.documents_provided;
  }

  // Taking over: the staff member who does it becomes the checklist's creator of
  // record, which is what lifts the restrictions above.
  if (adopting) patch.created_by = req.userId;

  if (!Object.keys(patch).length) {
    throw Object.assign(new Error('No updatable fields provided'), { statusCode: 400 });
  }

  const { data, error } = await supabaseAdmin
    .from('re_handover_checklists')
    .update(patch)
    .eq('id', id)
    .eq('organization_id', req.orgId)
    .select()
    .maybeSingle();
  if (error) throw error;
  if (!data) return { notFound: true };

  audit(req, {
    action: 'handover.checklist_updated',
    entityType: 're_handover_checklists',
    entityId: data.id,
    summary: adopting
      ? `Handover checklist taken over from a buyer's snag report: ${Object.keys(patch).join(', ')}`
      : `Handover checklist updated: ${Object.keys(patch).join(', ')}`,
    metadata: patch,
  });

  // SECTION 18 — fires exactly once, the moment this checklist first
  // reaches 'signed_off'. Never lets a failure here turn a successful
  // checklist save into an error response — the checklist update already
  // happened and is real; a survey link that failed to send is a
  // reconcilable gap, not a reason to fail the request that got a buyer's
  // handover recorded.
  if (patch.status === 'signed_off' && !wasAlreadySignedOff) {
    try {
      await satisfactionSurvey.sendForHandover(req.orgId, data.reservation_id);
    } catch (err) {
      console.warn('[handover] could not send satisfaction survey:', err.message);
    }

    // SECTION 7 (feature expansion) — longitudinal project timeline. Same
    // "just happened" guard as the survey send just above.
    try {
      const { data: reservation } = await supabaseAdmin
        .from('re_reservations').select('customer_id, re_units(project_id), re_customers(full_name)')
        .eq('id', data.reservation_id).eq('organization_id', req.orgId).maybeSingle();
      if (reservation?.re_units?.project_id) {
        await projectTimeline.logEvent(req.orgId, reservation.re_units.project_id, 'handover', {
          reservation_id: data.reservation_id, customer_id: reservation.customer_id,
          customer_name: reservation.re_customers?.full_name || null,
        });
      }
    } catch (err) {
      console.warn('[handover] could not log a project timeline event:', err.message);
    }
  }

  return data;
}

// ── Snagging ───────────────────────────────────────────────────────────
// Portal: the buyer logs a defect. photo is optional base64 content, same
// shape as every other base64-in-JSON upload in this product (unit media,
// avatars) — no multipart middleware for a handful of images per handover.
async function logSnag(customer, reservationId, { description, photo }) {
  const trimmed = String(description || '').trim();
  if (!trimmed) throw Object.assign(new Error('description is required'), { statusCode: 400 });

  let checklist = await getChecklist(customer.organization_id, reservationId);
  let openedByBuyer = false;
  if (!checklist) {
    checklist = await openChecklistForBuyer(customer, reservationId);
    openedByBuyer = true;
  }
  if (isBuyerOpened(checklist)) {
    const open = (checklist.snagging_items || []).filter((i) => i.status !== 'fixed').length;
    if (open >= MAX_OPEN_BUYER_SNAGS) {
      throw Object.assign(
        new Error('You have reported a lot of items already. Your developer\'s sales office has been told and will be in touch about them.'),
        { statusCode: 409, code: 'SNAG_LIMIT' }
      );
    }
  }

  // TASK 3 AUDIT FIX (Important #12) — a snagging photo documents a defect
  // in this specific buyer's unit; it belongs in the private document
  // bucket, not the public media bucket floor plans use. photo_url now
  // stores a storage PATH, never a directly-usable URL — every read site
  // (getChecklist below, portalService.js's own snag read) resolves it
  // through createSignedUrl() before handing it to the frontend, same as
  // any other private document.
  let photoPath = null;
  if (photo?.content && photo?.contentType) {
    const base64 = String(photo.content).replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(base64, 'base64');
    if (buffer.length) {
      photoPath = await uploadPrivateMedia(
        `${customer.organization_id}/snags/${checklist.id}/${Date.now()}`,
        buffer,
        photo.contentType
      );
    }
  }

  const { data, error } = await supabaseAdmin
    .from('re_snagging_items')
    .insert({
      checklist_id: checklist.id,
      organization_id: customer.organization_id,
      description: trimmed,
      photo_url: photoPath,
    })
    .select()
    .single();
  if (error) throw error;

  auditSystem({
    orgId: customer.organization_id,
    actorKind: 'portal',
    actorEmail: customer.email,
    action: 'handover.snag_logged',
    entityType: 're_snagging_items',
    entityId: data.id,
    summary: `${customer.full_name} logged a snagging item`,
    metadata: { checklist_id: checklist.id, reservation_id: reservationId },
  });

  // Never let a notification failure hide that the snag itself was saved —
  // the same rule messageService.sendFromBuyer follows for a buyer message.
  try {
    const rep = await assignedRepUser(customer.organization_id, customer.id);
    // A buyer-opened checklist always needs a person to look at it, rep or not.
    if (rep || openedByBuyer) {
      await supabaseAdmin.from('re_tasks').insert({
        organization_id: customer.organization_id,
        title: `Snagging item logged — ${customer.full_name}`,
        notes: trimmed + (openedByBuyer
          ? '\n\nNo handover checklist existed for this unit, so one was opened from this report. Open the buyer\'s reservation, review it and take it over.'
          : ''),
        assigned_to: rep?.id || null,
        related_reservation_id: reservationId,
        source: 'ai',
      });
    }
  } catch (err) {
    console.warn('[handover] could not file snag task:', err.message);
  }

  // The frontend shows this snag immediately after submitting it — photo_url
  // must already be a usable (signed) URL in this response, not the raw
  // storage path just written above.
  return { ...data, photo_url: data.photo_url ? await createSignedUrl(data.photo_url) : null };
}

// A completed, non-rental unit with no checklist: record one, owned by nobody.
async function openChecklistForBuyer(customer, reservationId) {
  const { data: reservation } = await supabaseAdmin
    .from('re_reservations')
    .select('id, status, property_type')
    .eq('id', reservationId)
    .eq('organization_id', customer.organization_id)
    .eq('customer_id', customer.id)
    .maybeSingle();
  if (!reservation || reservation.status !== 'completed' || reservation.property_type === 'rental') {
    throw Object.assign(
      new Error('Snagging opens once your unit has been handed over. Please contact your developer\'s sales office.'),
      { statusCode: 409, code: 'HANDOVER_NOT_OPEN' }
    );
  }

  const { error } = await supabaseAdmin
    .from('re_handover_checklists')
    .insert({
      organization_id: customer.organization_id,
      reservation_id: reservationId,
      created_by: null,
    });
  // Someone (staff, or the buyer's other tab) created one between our read and
  // this insert — the unique index per reservation says so. Use theirs.
  if (error && error.code !== '23505') throw error;

  if (!error) {
    auditSystem({
      orgId: customer.organization_id,
      actorKind: 'portal',
      action: 'handover.checklist_opened_by_buyer',
      entityType: 're_handover_checklists',
      entityId: null,
      summary: `Handover checklist opened from buyer #${String(customer.id).slice(0, 8)}'s snag report`,
      metadata: { reservation_id: reservationId },
    });
  }

  const checklist = await getChecklist(customer.organization_id, reservationId);
  if (!checklist) throw error || new Error('Could not open a handover checklist');
  return checklist;
}

async function updateSnag(req, snagId, { status, developerResponse, fixCommittedDate }) {
  const patch = {};
  if (status !== undefined) {
    if (!SNAG_STATUSES.includes(status)) {
      throw Object.assign(new Error(`status must be one of: ${SNAG_STATUSES.join(', ')}`), { statusCode: 400 });
    }
    patch.status = status;
    if (status === 'fixed') patch.fixed_at = new Date().toISOString();
  }
  if (developerResponse !== undefined) patch.developer_response = developerResponse || null;
  if (fixCommittedDate !== undefined) patch.fix_committed_date = fixCommittedDate || null;

  if (!Object.keys(patch).length) {
    throw Object.assign(new Error('No updatable fields provided'), { statusCode: 400 });
  }

  const { data: existing } = await supabaseAdmin
    .from('re_snagging_items').select('checklist_id').eq('id', snagId).eq('organization_id', req.orgId).maybeSingle();
  if (!existing) return { notFound: true };

  const { data, error } = await supabaseAdmin
    .from('re_snagging_items')
    .update(patch)
    .eq('id', snagId)
    .eq('organization_id', req.orgId)
    .select()
    .single();
  if (error) throw error;

  audit(req, {
    action: 'handover.snag_updated',
    entityType: 're_snagging_items',
    entityId: data.id,
    summary: `Snagging item moved to ${data.status}`,
    metadata: patch,
  });

  // SECTION 11 — "When all snagging items are fixed: generate a Handover
  // Certificate PDF". Checked after every status change, not just this one,
  // since fixing the LAST open item is the one that actually crosses the
  // threshold and there is no other trigger watching for it.
  if (patch.status === 'fixed') {
    const { data: siblings } = await supabaseAdmin
      .from('re_snagging_items').select('status').eq('checklist_id', existing.checklist_id);
    const allFixed = (siblings || []).length > 0 && (siblings || []).every((s) => s.status === 'fixed');
    // Not while the checklist is still the buyer-opened one: fixing every item a
    // buyer reported is not a handover, and the certificate also sets signed_off.
    const checklist = allFixed ? await getChecklistById(req.orgId, existing.checklist_id) : null;
    if (allFixed && !isBuyerOpened(checklist)) {
      try {
        await generateHandoverCertificate(req.orgId, existing.checklist_id);
      } catch (err) {
        console.warn('[handover] could not generate certificate:', err.message);
      }
    }
  }

  return data;
}

// ── Handover Certificate ──────────────────────────────────────────────
async function generateHandoverCertificate(orgId, checklistId) {
  const { data: checklist } = await supabaseAdmin
    .from('re_handover_checklists')
    .select(`
      id, reservation_id, handover_date, keys_handed, created_by,
      re_reservations(re_customers(full_name), re_units(unit_number, re_projects(name, location)))
    `)
    .eq('id', checklistId)
    .eq('organization_id', orgId)
    .maybeSingle();
  if (!checklist) throw Object.assign(new Error('Checklist not found'), { statusCode: 404 });
  // Second line of defence behind updateSnag's own check: this function also
  // sets signed_off, so it must never run for a checklist nobody at the
  // developer has taken over.
  if (isBuyerOpened(checklist)) {
    throw Object.assign(new Error('This checklist has not been taken over by staff yet.'), { statusCode: 409, code: 'HANDOVER_NOT_TAKEN_OVER' });
  }

  const { data: items } = await supabaseAdmin
    .from('re_snagging_items').select('id').eq('checklist_id', checklistId);

  const branding = await resolveBranding(orgId);
  const reservation = checklist.re_reservations || {};
  const customer = reservation.re_customers || {};
  const unit = reservation.re_units || {};
  const project = unit.re_projects || {};

  const companyName = branding.brand_company_name || branding.company_name || branding.full_name || 'Our Company';
  // Audit C2-L9: only a file in our own public-assets bucket (brandingService.safeLogoUrl).
  const { safeLogoUrl } = require('./brandingService');
  const logoUrl = safeLogoUrl(branding.brand_logo_url) || safeLogoUrl(branding.logo_url);
  const logoBlock = logoUrl
    ? `<img src="${escapeHtml(logoUrl)}" alt="${escapeHtml(companyName)}">`
    : '';

  const html = fillPlaceholders(
    fs.readFileSync(TEMPLATE_PATH, 'utf8'),
    {
      COMPANY_NAME: companyName,
      LOGO_BLOCK: logoBlock,
      REFERENCE_NUMBER: `HANDOVER-${checklist.reservation_id.slice(0, 8).toUpperCase()}`,
      DATE: formatDate(new Date()),
      CUSTOMER_NAME: customer.full_name || 'Valued Customer',
      UNIT_NUMBER: unit.unit_number || '—',
      PROJECT_LINE: [project.name, project.location].filter(Boolean).join(', '),
      HANDOVER_DATE: checklist.handover_date ? formatDate(checklist.handover_date) : formatDate(new Date()),
      KEYS_HANDED: checklist.keys_handed ? 'Yes' : 'No',
      SNAG_COUNT: String((items || []).length),
    },
    ['LOGO_BLOCK']
  );

  const pdf = await renderHtmlToPdf(html, { orgId, branding });
  const storagePath = `${orgId}/${checklist.reservation_id}/handover_certificate-${Date.now()}.pdf`;
  await uploadPdf(storagePath, pdf);

  const { data, error } = await supabaseAdmin
    .from('re_documents')
    .insert({
      organization_id: orgId,
      reservation_id: checklist.reservation_id,
      doc_type: 'handover_certificate',
      status: 'generated',
      storage_path: storagePath,
      generated_at: new Date().toISOString(),
    })
    .select()
    .single();
  if (error) throw error;

  await supabaseAdmin
    .from('re_handover_checklists').update({ status: 'signed_off' }).eq('id', checklistId).eq('organization_id', orgId);

  auditSystem({
    orgId,
    action: 'handover.certificate_generated',
    entityType: 're_documents',
    entityId: data.id,
    summary: `Handover Certificate generated for reservation ${checklist.reservation_id} — all snagging items fixed`,
  });

  return data;
}

module.exports = {
  CHECKLIST_STATUSES, SNAG_STATUSES,
  createChecklist, getChecklist, getChecklistById, updateChecklist,
  logSnag, updateSnag, generateHandoverCertificate,
  isBuyerOpened, MAX_OPEN_BUYER_SNAGS,
};
