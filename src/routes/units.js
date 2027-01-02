const express = require('express');
const rateLimit = require('express-rate-limit');
const { supabaseAdmin } = require('../middleware/orgContext');
const { can, requirePermission, isOwnRecordsOnly } = require('../middleware/rbac');
const { uploadMedia, MEDIA_TYPES, MAX_MEDIA_BYTES } = require('../services/documentStorage');
const { audit } = require('../services/auditService');
const { parseNaira } = require('../utils/amount');
const simpleImport = require('../services/simpleImportService');
const featureUsage = require('../services/featureUsageService');
const { requireFeature } = require('../middleware/entitlements');
const router = express.Router();

const UNIT_STATUSES = ['available', 'reserved', 'sold'];
const MAX_BULK_UNITS = 500;
const FURNISHING_STATUSES = ['unfurnished', 'semi-furnished', 'fully-furnished'];

// SECTION 6 — the fixed detail fields every listing has (migrations/032),
// shared by POST, POST /bulk and PATCH so the three don't each grow their
// own copy of the same validation.
function detailFields(body) {
  const out = {};
  if (body.description !== undefined) out.description = body.description || null;
  for (const field of ['bedrooms', 'bathrooms', 'parking_spaces', 'floor_level']) {
    if (body[field] === undefined) continue;
    if (body[field] === null || body[field] === '') { out[field] = null; continue; }
    const n = Number(body[field]);
    if (!Number.isInteger(n) || (field !== 'floor_level' && n < 0)) {
      throw Object.assign(new Error(`${field} must be a whole number${field === 'floor_level' ? '' : ' of 0 or more'}`), { statusCode: 400 });
    }
    out[field] = n;
  }
  if (body.furnishing_status !== undefined) {
    if (!FURNISHING_STATUSES.includes(body.furnishing_status)) {
      throw Object.assign(new Error(`furnishing_status must be one of: ${FURNISHING_STATUSES.join(', ')}`), { statusCode: 400 });
    }
    out.furnishing_status = body.furnishing_status;
  }
  return out;
}

// Up to 6MB per call and only the generic global limiter otherwise — that
// budget alone allows gigabytes of upload traffic from one account in 15
// minutes. Keyed per user, not per IP.
const mediaLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.userId || req.ip,
  message: { error: 'Too many uploads. Wait a few minutes and try again.' },
});

// metadata holds floor plans, photo URLs, a brochure link — whatever a
// developer wants to hang off a unit. jsonb rather than columns because every
// guess at what that list contains would be a migration.
//
// Two rules, both about a value that ends up inside a rendered document or an
// <img> in the browser: it must be an object, and any url-ish string in it
// must be https. A file: or data: URL here is a way to pull local content into
// a customer-facing page.
const MAX_METADATA_BYTES = 8 * 1024;

function sanitizeMetadata(metadata) {
  if (metadata == null) return {};
  if (typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw Object.assign(new Error('metadata must be a JSON object'), { statusCode: 400 });
  }
  if (JSON.stringify(metadata).length > MAX_METADATA_BYTES) {
    throw Object.assign(new Error('metadata is too large (8KB max)'), { statusCode: 400 });
  }

  const walk = (value) => {
    if (typeof value === 'string' && /^[a-z][a-z0-9+.-]*:/i.test(value) && !/^https:\/\//i.test(value)) {
      throw Object.assign(new Error('URLs in metadata must be https://'), { statusCode: 400 });
    }
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(metadata);

  return metadata;
}

const assertProjectInOrg = async (projectId, orgId) => {
  const { data } = await supabaseAdmin
    .from('re_projects').select('id')
    .eq('id', projectId).eq('organization_id', orgId).maybeSingle();
  return Boolean(data);
};

// Who holds each reserved or sold unit. Not for a Sales Executive, who sees the whole inventory
// but only their own buyers: a name here would be another rep's. A failed read leaves it out.
async function attachHolders(req, units) {
  if (!can(req, 'customers.read') || isOwnRecordsOnly(req.orgRole)) return;
  const taken = units.filter((u) => u.status !== 'available').map((u) => u.id);
  try {
    const byUnit = new Map();
    for (let i = 0; i < taken.length; i += 100) {
      const { data, error } = await supabaseAdmin
        .from('re_reservations').select('unit_id, status, re_customers(id, full_name)')
        .eq('organization_id', req.orgId).neq('status', 'cancelled').in('unit_id', taken.slice(i, i + 100));
      if (error) throw error;
      for (const r of data || []) if (r.re_customers) byUnit.set(r.unit_id, r.re_customers);
    }
    for (const unit of units) if (byUnit.has(unit.id)) unit.holder = byUnit.get(unit.id);
  } catch (err) {
    console.warn('[units] could not attach who holds each unit:', err.message);
  }
}

router.get('/', requirePermission('inventory.read'), async (req, res, next) => {
  try {
    // Unbounded until now. A developer running several projects over several
    // years can have thousands of units, all returned on every load of the
    // inventory screen.
    const limit = Math.min(Number(req.query.limit) || 1000, 5000);

    let query = supabaseAdmin
      .from('re_units')
      .select('*, re_projects(name)')
      .eq('organization_id', req.orgId)
      .order('unit_number')
      .limit(limit);

    if (req.query.project_id) query = query.eq('project_id', req.query.project_id);
    if (req.query.status) {
      if (!UNIT_STATUSES.includes(req.query.status)) {
        return res.status(400).json({ error: `status must be one of: ${UNIT_STATUSES.join(', ')}` });
      }
      query = query.eq('status', req.query.status);
    }

    const { data, error } = await query;
    if (error) throw error;

    // inventory.read is granted to every role, including documentation, who
    // must never see a naira figure (permissions.js's financial.view) — the
    // same rule routes/customers.js and routes/reservations.js already
    // enforce on their own list views. Nulled rather than the field being
    // omitted, so the response shape stays identical for every role and the
    // frontend doesn't need to branch on who's asking.
    if (!can(req, 'financial.view')) {
      for (const unit of data || []) unit.list_price = null;
    }

    await attachHolders(req, data || []);
    res.json(data);
  } catch (e) { next(e); }
});

router.post('/', requirePermission('inventory.write'), async (req, res, next) => {
  try {
    const { project_id, unit_number, unit_type, size_sqm, list_price, metadata } = req.body || {};
    if (!project_id || !unit_number || list_price == null) {
      return res.status(400).json({ error: 'project_id, unit_number and list_price are required' });
    }
    // utils/amount.js: a plain decimal, above zero, under the ceiling — before any lookup or write.
    const price = parseNaira(list_price, { field: 'list_price' });
    if (!(await assertProjectInOrg(project_id, req.orgId))) {
      return res.status(404).json({ error: 'Project not found' });
    }

    const { data, error } = await supabaseAdmin
      .from('re_units')
      .insert({
        organization_id: req.orgId,
        project_id,
        unit_number,
        unit_type: unit_type || null,
        size_sqm: size_sqm ?? null,
        list_price: price,
        metadata: sanitizeMetadata(metadata),
        ...detailFields(req.body || {}),
      })
      .select()
      .single();

    // 23505 = the (project_id, unit_number) uniqueness constraint.
    if (error?.code === '23505') {
      return res.status(409).json({ error: `Unit "${unit_number}" already exists in this project` });
    }
    if (error) throw error;

    // list_price here is the INITIAL price everything downstream (contract
    // value, commission, allocation letter) derives from — worth the same
    // audit trail PATCH already keeps for every price change after this one.
    audit(req, {
      action: 'unit.created',
      entityType: 're_units',
      entityId: data.id,
      summary: `Unit ${data.unit_number} created`,
      metadata: { project_id: data.project_id, list_price: data.list_price },
    });

    res.status(201).json(data);
  } catch (e) { next(e); }
});

// Bulk create — how a project's inventory actually gets entered: one paste of
// 40 units, not 40 form submissions.
// MW-1 — the CSV import wizard's units import. Body: { project_id, rows:
// [{ unit_number, block, list_price }] }. project_id is required: every unit
// belongs to a project, and the wizard asks for it in step 1. Rows are
// validated again here (simpleImportService); invalid ones and duplicates
// (a unit number already in the project, or repeated in the file) are
// skipped with a reason. The valid rows go in as ONE insert — one
// transaction. If a concurrent change makes it collide anyway, the whole
// insert is refused (409) and nothing is written.
const importLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.userId || req.ip,
  message: { error: 'Too many imports. Wait a few minutes and try again.' },
});

// Audit C2-L2: the same plan gate as the buyer import (routes/customers.js) — the wizard is one
// feature, whichever list it is importing.
router.post('/import', importLimiter, requirePermission('imports.write'), requireFeature('importWizard'), async (req, res, next) => {
  try {
    const { project_id: projectId, rows } = req.body || {};
    if (!projectId) return res.status(400).json({ error: 'project_id is required' });
    if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: 'rows must be a non-empty array' });
    if (rows.length > simpleImport.MAX_ROWS) {
      return res.status(400).json({ error: `Too many rows (${rows.length}). Split the file into batches of ${simpleImport.MAX_ROWS}.` });
    }

    const { data: project, error: projectErr } = await supabaseAdmin
      .from('re_projects').select('id, name').eq('id', projectId).eq('organization_id', req.orgId).maybeSingle();
    if (projectErr) throw projectErr;
    if (!project) return res.status(404).json({ error: 'Project not found' });

    const existing = await simpleImport.fetchAllPages((from, to) => supabaseAdmin
      .from('re_units').select('id, unit_number').eq('organization_id', req.orgId).eq('project_id', projectId)
      .order('id').range(from, to));
    const existingNumbers = new Set(existing.map((u) => String(u.unit_number || '').trim().toLowerCase()));

    const { valid, errors } = simpleImport.validateRows('units', rows, existingNumbers);
    let imported = 0;
    if (valid.length) {
      const { data, error } = await supabaseAdmin.from('re_units').insert(valid.map((v) => ({
        organization_id: req.orgId,
        project_id: projectId,
        unit_number: v.unit_number,
        block: v.block,
        list_price: v.list_price,
      }))).select('id');
      if (error?.code === '23505') {
        return res.status(409).json({ error: 'A unit number in this file was added to the project while importing. Nothing was imported — try again.' });
      }
      if (error) throw error;
      imported = data.length;
    }

    if (imported) {
      audit(req, {
        action: 'import.units',
        entityType: 're_units',
        entityId: projectId,
        summary: `Imported ${imported} units into ${project.name} (${errors.length} skipped)`,
        metadata: { project_id: projectId, imported, skipped: errors.length, wizard: true },
      });
      featureUsage.track(req.orgId, 'import_used');
    }
    res.status(imported ? 201 : 200).json({ imported, skipped: errors.length, errors });
  } catch (e) { next(e); }
});

router.post('/bulk', requirePermission('inventory.write'), async (req, res, next) => {
  try {
    const { project_id, units } = req.body || {};
    if (!project_id || !Array.isArray(units) || !units.length) {
      return res.status(400).json({ error: 'project_id and a non-empty units[] are required' });
    }
    if (units.length > MAX_BULK_UNITS) {
      return res.status(400).json({ error: `Cannot create more than ${MAX_BULK_UNITS} units in one request` });
    }
    if (!(await assertProjectInOrg(project_id, req.orgId))) {
      return res.status(404).json({ error: 'Project not found' });
    }

    // Validate the whole batch before inserting any of it, and report the
    // offending row by index — "units[7] is missing list_price" is actionable,
    // "insert failed" is not.
    const rows = [];
    for (const [index, unit] of units.entries()) {
      if (!unit || !unit.unit_number || unit.list_price == null) {
        return res.status(400).json({ error: `units[${index}] requires unit_number and list_price` });
      }
      // the offending row by index, like every other refusal in this loop (an AmountError is a 400)
      const price = parseNaira(unit.list_price, { field: `units[${index}].list_price` });
      rows.push({
        organization_id: req.orgId,
        project_id,
        unit_number: unit.unit_number,
        unit_type: unit.unit_type || null,
        size_sqm: unit.size_sqm ?? null,
        list_price: price,
        metadata: sanitizeMetadata(unit.metadata),
      });
    }

    const duplicates = rows.map((r) => r.unit_number)
      .filter((value, index, all) => all.indexOf(value) !== index);
    if (duplicates.length) {
      return res.status(400).json({ error: `Duplicate unit numbers in request: ${[...new Set(duplicates)].join(', ')}` });
    }

    const { data, error } = await supabaseAdmin.from('re_units').insert(rows).select();
    if (error?.code === '23505') {
      return res.status(409).json({ error: 'One or more unit numbers already exist in this project' });
    }
    if (error) throw error;

    // One summary entry for the whole batch, not one per row — a 40-unit
    // paste would otherwise write 40 audit rows for a single action.
    audit(req, {
      action: 'units.bulk_created',
      entityType: 're_units',
      entityId: null,
      summary: `${data.length} units created in bulk for project ${project_id}`,
      metadata: { project_id, count: data.length },
    });

    res.status(201).json(data);
  } catch (e) { next(e); }
});

// Price corrections, a floor plan added after the fact, a unit taken off the
// market. Status is deliberately NOT settable here: a unit's status follows
// its reservation (see routes/reservations.js), and letting it be set directly
// is how a sold unit gets marked available and sold a second time.
router.patch('/:id', requirePermission('inventory.write'), async (req, res, next) => {
  try {
    const { unit_number, unit_type, size_sqm, list_price, metadata } = req.body || {};
    const updates = {};
    if (unit_number !== undefined) updates.unit_number = unit_number;
    if (unit_type !== undefined) updates.unit_type = unit_type || null;
    if (size_sqm !== undefined) updates.size_sqm = size_sqm ?? null;
    if (list_price !== undefined) {
      // the same rule as creating a unit: a plain decimal above zero (a price of 0 is not a price —
      // the screen has always asked for at least 1), under the ceiling.
      updates.list_price = parseNaira(list_price, { field: 'list_price' });
    }
    if (metadata !== undefined) updates.metadata = sanitizeMetadata(metadata);
    Object.assign(updates, detailFields(req.body || {}));

    if (!Object.keys(updates).length) {
      return res.status(400).json({ error: 'No updatable fields provided' });
    }

    // list_price drives contract value, allocation-letter wording and every
    // downstream receipt/commission calculation for future reservations on
    // this unit — read before the write so a change has a from/to on record,
    // not just a new value with no history of what it replaced.
    let priorPrice;
    if (updates.list_price !== undefined) {
      const { data: before } = await supabaseAdmin
        .from('re_units').select('list_price').eq('id', req.params.id).eq('organization_id', req.orgId).maybeSingle();
      priorPrice = before?.list_price;
    }

    const { data, error } = await supabaseAdmin
      .from('re_units')
      .update(updates)
      .eq('id', req.params.id)
      .eq('organization_id', req.orgId)
      .select()
      .maybeSingle();

    if (error?.code === '23505') {
      return res.status(409).json({ error: 'Another unit in this project already has that number' });
    }
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Unit not found' });

    if (updates.list_price !== undefined && Number(priorPrice) !== Number(updates.list_price)) {
      audit(req, {
        action: 'unit.price_changed',
        entityType: 're_units',
        entityId: data.id,
        summary: `Unit ${data.unit_number} price changed from ₦${Number(priorPrice || 0).toLocaleString('en-NG')} to ₦${Number(updates.list_price).toLocaleString('en-NG')}`,
        metadata: { from: priorPrice, to: updates.list_price },
      });
    }

    res.json(data);
  } catch (e) { next(e); }
});

// Upload a floor plan or a photo.
//
// Base64 in a JSON body rather than multipart, so this needs no upload
// middleware and no new dependency for what is a handful of files per unit.
// The 33% encoding overhead is irrelevant at 6MB and the simplicity is not:
// multipart parsing is a dependency, a stream, and a class of bug, in
// exchange for nothing a developer uploading a floor plan would ever notice.
router.post('/:id/media', mediaLimiter, requirePermission('inventory.write'), async (req, res, next) => {
  try {
    const { data: unit } = await supabaseAdmin
      .from('re_units').select('id, metadata')
      .eq('id', req.params.id).eq('organization_id', req.orgId).maybeSingle();
    if (!unit) return res.status(404).json({ error: 'Unit not found' });

    const { content, content_type, kind, label } = req.body || {};
    if (!content || !content_type) {
      return res.status(400).json({ error: 'content (base64) and content_type are required' });
    }
    if (!MEDIA_TYPES[content_type]) {
      return res.status(400).json({
        error: `content_type must be one of: ${Object.keys(MEDIA_TYPES).join(', ')}`,
      });
    }
    if (!['floor_plan', 'photo', 'site_map', 'brochure'].includes(kind || 'photo')) {
      return res.status(400).json({ error: 'kind must be floor_plan, photo, site_map or brochure' });
    }

    // Strip a data: URL prefix if the browser sent one whole.
    const base64 = String(content).replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(base64, 'base64');
    if (!buffer.length) return res.status(400).json({ error: 'content is not valid base64' });
    if (buffer.length > MAX_MEDIA_BYTES) {
      return res.status(400).json({ error: 'That file is larger than 6MB.' });
    }

    const mediaKind = kind || 'photo';
    const stored = await uploadMedia(
      `${req.orgId}/units/${unit.id}/${mediaKind}-${Date.now()}`,
      buffer,
      content_type
    );

    // metadata.media is an append-only list on the unit. jsonb rather than a
    // table because what a developer wants to attach is not knowable in
    // advance, and every guess would have been a migration.
    const metadata = unit.metadata && typeof unit.metadata === 'object' ? unit.metadata : {};
    const media = Array.isArray(metadata.media) ? metadata.media : [];
    media.push({
      kind: mediaKind,
      label: label || null,
      url: stored.url,
      path: stored.path,
      uploaded_at: new Date().toISOString(),
    });

    // The first floor plan is promoted to a named field, because that is the
    // one a rep pulls up mid-call and it should not require walking a list.
    if (mediaKind === 'floor_plan' && !metadata.floor_plan_url) {
      metadata.floor_plan_url = stored.url;
    }

    const { data, error } = await supabaseAdmin
      .from('re_units')
      .update({ metadata: { ...metadata, media } })
      .eq('id', unit.id)
      .eq('organization_id', req.orgId)
      .select()
      .single();
    if (error) throw error;

    audit(req, {
      action: 'unit.media_added',
      entityType: 're_units',
      entityId: unit.id,
      summary: `${mediaKind.replace(/_/g, ' ')} uploaded`,
      metadata: { kind: mediaKind, bytes: buffer.length },
    });

    res.status(201).json({ unit: data, media: media[media.length - 1] });
  } catch (e) { next(e); }
});

module.exports = router;
