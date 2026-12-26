// backupService.js — SECTION 25, a full CSV export of a workspace's data,
// zipped and handed back as a signed, expiring link.
//
// Every table read here goes through supabaseAdmin, which auto-filters
// deleted_at is null on every soft-deletable table (middleware/orgContext.js
// — see CLAUDE.md's "Nothing is ever deleted"). This backup is therefore the
// LIVE set, same as every screen in the product — a developer wanting a
// deleted row back already has the recycle bin for that, and re_audit_log
// (no deleted_at at all, nothing in it is ever removed) is complete either
// way.
//
// Its own bucket (env.storage.backupsBucket) rather than the documents one —
// see env.js's own comment on why reusing it is a production landmine.

const { Readable } = require('stream');
const archiverLib = require('archiver');
const env = require('../config/env');
const { supabaseAdmin } = require('../middleware/orgContext');
const { toCsv, quoteField } = require('../utils/csv');
const { pagesByKey } = require('../utils/paging');

// archiver 8 (package.json's ^8.0.0) exports classes — ZipArchive — where 7 and
// earlier exported a factory, archiver('zip'). The factory call is what this file
// used to make, so the backup answered "archiver is not a function" every time
// (audit C1-H2). Either shape works here.
function createZip(options) {
  if (typeof archiverLib.ZipArchive === 'function') return new archiverLib.ZipArchive(options);
  if (typeof archiverLib === 'function') return archiverLib('zip', options);
  throw new Error('archiver: no zip support found');
}

const BUCKET = env.storage.backupsBucket;
const SIGNED_URL_TTL_SECONDS = 3600;

// Supabase refuses a bucket limit above the project's own upload limit (50MB on the
// free plan) with 413 "The object exceeded the maximum allowed size". Asking for
// 100MB there meant the bucket could never be created, so every backup failed with
// that sentence (found on staging, 19 Dec 2026). Refused, the bucket is created
// without a limit of its own, so the project's limit applies.
const isBucketLimitRefused = (error) => Number(error && (error.statusCode || error.status)) === 413
  || /maximum allowed size/i.test((error && error.message) || '');

async function ensureBucket() {
  const { data: buckets } = await supabaseAdmin.storage.listBuckets();
  if ((buckets || []).some((b) => b.name === BUCKET)) return;

  const options = { public: false, allowedMimeTypes: ['application/zip'] };
  let { error } = await supabaseAdmin.storage.createBucket(BUCKET, { ...options, fileSizeLimit: '100MB' });
  if (error && isBucketLimitRefused(error)) ({ error } = await supabaseAdmin.storage.createBucket(BUCKET, options));
  if (error && !/already exists/i.test(error.message)) throw error;
}

// One CSV per table this workspace owns — the spec's own list, mapped onto
// this schema's real table names.
const TABLES = [
  { table: 're_customers', file: 'buyers.csv' },
  { table: 're_reservations', file: 'reservations.csv' },
  // AUDIT FIX (C6) — the schedule a buyer agreed to belongs in a complete
  // export of their own data as much as the payments made against it do;
  // re_payments alone tells you what was PAID, not what was OWED.
  { table: 're_installment_plans', file: 'installment_plans.csv' },
  { table: 're_payments', file: 'payments.csv' },
  { table: 're_documents', file: 'documents.csv' },
  { table: 're_units', file: 'units.csv' },
  { table: 're_projects', file: 'projects.csv' },
  { table: 're_commissions', file: 'commissions.csv' },
  { table: 're_activities', file: 'activities.csv' },
  // AUDIT FIX (C6) — every email/SMS/WhatsApp/push attempt this workspace
  // has sent, including its recipient (CLAUDE.md's "Nothing is ever
  // deleted": re_notifications has no deleted_at at all, same reasoning as
  // re_audit_log right below it). A workspace's own communications record
  // is exactly the kind of thing a complete export must not silently omit.
  { table: 're_notifications', file: 'notifications.csv' },
  { table: 're_audit_log', file: 'audit_log.csv' },
];

// Column order follows whatever Postgres/PostgREST returned for SELECT * —
// good enough for a raw backup, which is read by re-importing or by a human
// in a spreadsheet, not by a fixed downstream parser the way reports.js's
// curated exports are. A json column (audit metadata, undo snapshots, settings)
// is written as its JSON text: as a plain value it came out as "[object Object]".
const cell = (value) => (value !== null && typeof value === 'object' ? JSON.stringify(value) : value);
const EMPTY_TABLE_CSV = toCsv([['note', 'note']], [{ note: 'No rows.' }]);

// One table as CSV text, a page at a time (utils/paging.js: every row, keyset by
// id, never stopping at PostgREST's "Max rows"), so the backup never holds a whole
// table in memory — only the zip it is building. Same BOM and CRLF as toCsv.
async function* tableCsv(orgId, table, counts) {
  let columns = null;
  for await (const page of pagesByKey(() => supabaseAdmin.from(table).select('*').eq('organization_id', orgId))) {
    if (!columns) {
      columns = Object.keys(page[0]);
      yield '\uFEFF' + columns.map((c) => quoteField(c)).join(',') + '\r\n';
    }
    yield page.map((row) => columns.map((c) => quoteField(cell(row[c]))).join(',')).join('\r\n') + '\r\n';
    counts[table] = (counts[table] || 0) + page.length;
  }
  if (!columns) { counts[table] = 0; yield EMPTY_TABLE_CSV; }
}

function zipBuffer(archive) {
  const chunks = [];
  archive.on('data', (chunk) => chunks.push(chunk));
  return new Promise((resolve, reject) => {
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);
  });
}

// The zip, in memory. A read that fails part-way fails the whole backup — the
// error reaches the archive and the promise rejects — never a zip with a short file.
async function buildZip(orgId) {
  const counts = {};
  const archive = createZip({ zlib: { level: 9 } });
  const bufferPromise = zipBuffer(archive);
  for (const { table, file } of TABLES) {
    const source = Readable.from(tableCsv(orgId, table, counts));
    source.on('error', (err) => { archive.emit('error', err); archive.abort(); });
    archive.append(source, { name: file });
  }
  archive.finalize().catch(() => {}); // a failure surfaces through bufferPromise
  const zip = await bufferPromise;
  return { zip, counts };
}

async function buildBackup(orgId) {
  const { zip, counts } = await buildZip(orgId);

  await ensureBucket();
  const stamp = new Date().toISOString().slice(0, 10);
  const path = `${orgId}/backup-${stamp}-${Date.now()}.zip`;

  const { error: uploadErr } = await supabaseAdmin.storage
    .from(BUCKET)
    .upload(path, zip, { contentType: 'application/zip', upsert: true });
  if (uploadErr) throw uploadErr;

  const { data: signed, error: signErr } = await supabaseAdmin.storage
    .from(BUCKET)
    .createSignedUrl(path, SIGNED_URL_TTL_SECONDS);
  if (signErr) throw signErr;

  return {
    url: signed.signedUrl,
    expires_in_seconds: SIGNED_URL_TTL_SECONDS,
    size_bytes: zip.length,
    tables: TABLES.map((t) => t.file),
    rows: Object.fromEntries(TABLES.map((t) => [t.file, counts[t.table] || 0])),
  };
}

// Backups are a download, not an archive (audit C1-M6). The link a person is
// handed lasts an hour; the ZIP used to stay in the bucket for good, a full copy
// of the workspace's buyers outliving any erasure and any workspace deletion. The
// morning job removes every backup older than maxAgeHours. Its age is read from
// the timestamp buildBackup puts in the name (the object's created_at if the name
// has none), and only files named the way buildBackup names them, in a folder
// named by an id, are ever touched. Never throws.
const BACKUP_MAX_AGE_HOURS = 24;
const BACKUP_FILE = /^backup-\d{4}-\d{2}-\d{2}-(\d{13})\.zip$/;
const ORG_FOLDER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIST_PAGE = 1000;

async function listAll(prefix) {
  const out = [];
  for (let offset = 0; ; offset += LIST_PAGE) {
    const { data, error } = await supabaseAdmin.storage.from(BUCKET).list(prefix, { limit: LIST_PAGE, offset });
    if (error) throw error;
    out.push(...(data || []));
    if ((data || []).length < LIST_PAGE) return out;
  }
}

async function expireBackups({ maxAgeHours = BACKUP_MAX_AGE_HOURS, now = Date.now() } = {}) {
  const result = { checked: 0, removed: 0, failed: 0 };
  const cutoff = now - maxAgeHours * 60 * 60 * 1000;
  let folders;
  try {
    folders = (await listAll('')).filter((e) => !e.id && ORG_FOLDER.test(e.name)).map((e) => e.name);
  } catch (err) {
    // A bucket nobody has made a backup into yet does not exist: nothing to expire.
    if (!/bucket not found/i.test(String(err?.message || ''))) {
      console.error('[backup] could not list the backups bucket:', err.message);
      result.failed += 1;
    }
    return result;
  }
  for (const folder of folders) {
    try {
      const expired = [];
      for (const file of await listAll(folder)) {
        const match = file.id && BACKUP_FILE.exec(file.name);
        if (!match) continue;
        result.checked += 1;
        const madeAt = Number(match[1]) || Date.parse(file.created_at);
        if (Number.isFinite(madeAt) && madeAt < cutoff) expired.push(`${folder}/${file.name}`);
      }
      for (let i = 0; i < expired.length; i += LIST_PAGE) {
        const { data, error } = await supabaseAdmin.storage.from(BUCKET).remove(expired.slice(i, i + LIST_PAGE));
        if (error) throw error;
        result.removed += (data || []).length;
      }
    } catch (err) {
      result.failed += 1;
      console.error(`[backup] could not expire the backups of workspace ${folder}:`, err.message);
    }
  }
  return result;
}

module.exports = { buildBackup, buildZip, createZip, TABLES, expireBackups, BACKUP_MAX_AGE_HOURS, ensureBucket };
