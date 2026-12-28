// documentStorage.js — the private bucket every generated PDF lands in.
//
// Split out of documentService once receipts became a second kind of document.
// One copy of "which bucket, how private, how long is the link good for", so a
// receipt cannot accidentally be more public than an allocation letter.
//
// PRIVACY: these files carry a buyer's name and what they paid for a house.
// The bucket is private and the row stores an object PATH, never a bearer
// link; a signed URL is minted per request and expires within the hour.

const crypto = require('crypto');
const env = require('../config/env');
const { supabaseAdmin } = require('../middleware/orgContext');

const BUCKET = env.storage.documentsBucket;
// One hour: long enough that a link pasted into WhatsApp or opened from a slow
// mobile connection is still good by the time someone taps it, short enough
// that a leaked link is not a standing liability.
const SIGNED_URL_TTL_SECONDS = 3600;

// A bucket that does not exist is a deploy step nobody did, not a bad request.
// Supabase answers it with a 404 "Bucket not found", which used to reach the
// browser as exactly that. It becomes a 503 naming the bucket, and the name is
// shown in production too (publicMessage — see errorHandler).
function storageError(error, bucket) {
  if (!/bucket not found/i.test(error?.message || '')) return error;
  const message = `Storage bucket "${bucket}" not found. It has to be created in Supabase Storage before this can work.`;
  return Object.assign(new Error(message), { statusCode: 503, publicMessage: message });
}

// Created on first use so deploying needs no manual Storage step.
//
// allowedMimeTypes includes the raster types too (not just application/pdf)
// since TASK 3's audit fix moved snagging photos into this same private
// bucket via uploadPrivateMedia below — a bucket freshly created before
// that function's own MIME check ever ran would otherwise reject every
// image upload at the Storage layer with a mismatched, harder-to-debug error.
async function ensureBucket() {
  const { data: buckets } = await supabaseAdmin.storage.listBuckets();
  if ((buckets || []).some((b) => b.name === BUCKET)) return;

  const { error } = await supabaseAdmin.storage.createBucket(BUCKET, {
    public: false,
    fileSizeLimit: '10MB',
    allowedMimeTypes: ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'],
  });
  // A parallel request may have created it between the check and the call.
  if (error && !/already exists/i.test(error.message)) throw error;
}

// ── Content sniffing ─────────────────────────────────────────────────────
// Every upload function below used to validate only the CALLER's claimed
// contentType against an allow-list — nothing ever inspected the bytes
// actually being stored. An authenticated user could declare "image/png" on
// a file that is anything else at all (an HTML document, an SVG carrying
// script, an arbitrary binary) and it would land in a bucket — one of them
// public — under a .png extension and get served back with that same
// declared content type. detectSignature reads the fixed header bytes every
// one of these formats is required to start with; assertContentMatchesType
// refuses anything where the bytes and the declared type disagree.
function detectSignature(buffer) {
  if (buffer.length >= 8
    && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) {
    return 'image/png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  // RIFF container, WEBP fourCC at byte 8 — the two fixed anchors of the format.
  if (buffer.length >= 12
    && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  if (buffer.length >= 5 && buffer.toString('ascii', 0, 5) === '%PDF-') {
    return 'application/pdf';
  }
  return null;
}

function assertContentMatchesType(buffer, contentType) {
  if (detectSignature(buffer) !== contentType) {
    throw Object.assign(
      new Error(`That file's content does not match its declared type (${contentType}).`),
      { statusCode: 400 }
    );
  }
}

async function uploadPdf(storagePath, pdf) {
  await ensureBucket();
  const { error } = await supabaseAdmin.storage
    .from(BUCKET)
    .upload(storagePath, pdf, { contentType: 'application/pdf', upsert: true });
  if (error) throw storageError(error, BUCKET);
  return storagePath;
}

// `fileName` makes Storage answer with a Content-Disposition under that name.
async function createSignedUrl(storagePath, { fileName } = {}) {
  const { data, error } = await supabaseAdmin.storage
    .from(BUCKET)
    .createSignedUrl(storagePath, SIGNED_URL_TTL_SECONDS);
  if (error) throw storageError(error, BUCKET);
  if (!fileName) return data.signedUrl;
  // Added here, not through the library's download option, which encodes a name
  // with accents twice and saves it as Ad%C3%A9….
  return `${data.signedUrl}&download=${encodeURIComponent(fileName)}`;
}

// ── Unit media ─────────────────────────────────────────────────────────────
// Floor plans and site photos live in a SEPARATE, PUBLIC bucket, and the split
// is the point. Documents carry a buyer's name and what they paid for a house;
// a floor plan is marketing material a rep needs to pull up mid-call and may
// well want to send by WhatsApp. Putting them in one bucket would mean either
// signing every image URL — which then expires inside a page a rep left open —
// or making allocation letters publicly readable. Two buckets, two answers.

const MEDIA_BUCKET = env.storage.mediaBucket;

// Raster only. An SVG is a document that can carry script, and these URLs end
// up both in an <img> in the browser and inside a Puppeteer-rendered page.
const MEDIA_TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf', // a floor plan is very often a PDF
};

const MAX_MEDIA_BYTES = 6 * 1024 * 1024;

// TASK 3 AUDIT FIX (Important #12) — a snagging photo documents a specific
// defect in a specific buyer's unit. It belongs on the PRIVATE side of the
// split this file's own comment above describes, not next to marketing
// floor plans: it went into the public MEDIA_BUCKET originally only because
// uploadMedia already existed and did the validation this needed. This
// reuses that same validation (MEDIA_TYPES, MAX_MEDIA_BYTES) but uploads
// into the private document BUCKET instead, and returns a storage PATH —
// never a URL — exactly like uploadPdf. The caller must resolve it through
// createSignedUrl() at read time, same as any other private document.
async function uploadPrivateMedia(path, buffer, contentType) {
  const extension = MEDIA_TYPES[contentType];
  if (!extension) {
    throw Object.assign(
      new Error(`Unsupported file type "${contentType}". Use JPEG, PNG, WebP or PDF.`),
      { statusCode: 400 }
    );
  }
  assertContentMatchesType(buffer, contentType);
  if (buffer.length > MAX_MEDIA_BYTES) {
    throw Object.assign(new Error('That file is larger than 6MB.'), { statusCode: 400 });
  }

  await ensureBucket();

  const fullPath = `${path}.${extension}`;
  const { error } = await supabaseAdmin.storage
    .from(BUCKET)
    .upload(fullPath, buffer, { contentType, upsert: true });
  if (error) throw storageError(error, BUCKET);

  return fullPath;
}

async function ensureMediaBucket() {
  const { data: buckets } = await supabaseAdmin.storage.listBuckets();
  if ((buckets || []).some((b) => b.name === MEDIA_BUCKET)) return;

  const { error } = await supabaseAdmin.storage.createBucket(MEDIA_BUCKET, {
    public: true,
    fileSizeLimit: `${MAX_MEDIA_BYTES}`,
    allowedMimeTypes: Object.keys(MEDIA_TYPES),
  });
  if (error && !/already exists/i.test(error.message)) throw error;
}

// Takes the raw bytes and returns a stable public URL. The caller decides the
// path, so a unit's media is grouped under its own id and deleting a unit's
// folder is one call rather than a search.
async function uploadMedia(path, buffer, contentType) {
  const extension = MEDIA_TYPES[contentType];
  if (!extension) {
    throw Object.assign(
      new Error(`Unsupported file type "${contentType}". Use JPEG, PNG, WebP or PDF.`),
      { statusCode: 400 }
    );
  }
  assertContentMatchesType(buffer, contentType);
  if (buffer.length > MAX_MEDIA_BYTES) {
    throw Object.assign(new Error('That file is larger than 6MB.'), { statusCode: 400 });
  }

  await ensureMediaBucket();

  const fullPath = `${path}.${extension}`;
  const { error } = await supabaseAdmin.storage
    .from(MEDIA_BUCKET)
    .upload(fullPath, buffer, { contentType, upsert: true });
  if (error) throw storageError(error, MEDIA_BUCKET);

  const { data } = supabaseAdmin.storage.from(MEDIA_BUCKET).getPublicUrl(fullPath);
  return { path: fullPath, url: data.publicUrl };
}

// ── Team logo ──────────────────────────────────────────────────────────────
// Its own bucket, provisioned directly in Supabase rather than by this app
// (see env.storage.publicAssetsBucket) — no ensureBucket call here, unlike
// the two buckets above, because a missing public-assets bucket is a deploy
// misconfiguration worth a real error, not something to silently create.

const PUBLIC_ASSETS_BUCKET = env.storage.publicAssetsBucket;

// Raster only, same reasoning as unit media: an SVG is a document that can
// carry script, and this URL ends up in an <img> in the browser.
const LOGO_TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

const MAX_LOGO_BYTES = 2 * 1024 * 1024;

// Audit C2-L9 — the one test of "is this a file in our own public-assets bucket". A logo
// is loaded by every buyer's browser (portal, signing page) and by the PDF renderer, so a
// logo address on any other host told that host who opened which buyer's documents, and
// put whatever it served into receipts and letters. Only what uploadTeamLogo /
// uploadUserAvatar return passes: this project's own Storage origin, the public path of
// exactly this bucket, a non-empty object path with no "." / ".." segment, no encoded
// separator or backslash, and no query, fragment or credentials. Checked when a logo is
// saved (PUT /settings) and again wherever one is shown or rendered, so a value stored
// before this rule (or written straight into the row) is ignored rather than loaded.
function isOwnPublicAssetUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 2048) return false;
  let url;
  let own;
  try { url = new URL(value); own = new URL(env.supabase.url); } catch { return false; }
  if (url.origin !== own.origin || url.username || url.password || url.search || url.hash) return false;
  // The raw text as well as the parsed path: URL() resolves "/../" before we see it.
  if (/\/\.{1,2}(\/|$)|%2e|%2f|%5c|\\/i.test(value)) return false;
  const prefix = `/storage/v1/object/public/${PUBLIC_ASSETS_BUCKET}/`;
  if (!url.pathname.startsWith(prefix)) return false;
  const objectPath = url.pathname.slice(prefix.length);
  return Boolean(objectPath) && objectPath.split('/').every((segment) => segment && segment !== '.' && segment !== '..');
}

// `fileName` is looked at for its extension only, and only to refuse: the stored name is ours.
async function uploadTeamLogo(teamId, buffer, contentType, fileName) {
  const extension = LOGO_TYPES[contentType];
  const named = /\.([a-z0-9]+)$/i.exec(String(fileName || ''));
  if (!extension || (named && !['jpg', 'jpeg', 'png', 'webp'].includes(named[1].toLowerCase()))) {
    throw Object.assign(new Error('Use a JPEG, PNG or WebP picture for the logo. Other files, including SVG, are not accepted.'), { statusCode: 400 });
  }
  if (detectSignature(buffer) !== contentType) {
    throw Object.assign(new Error(`That file is not really a ${extension.toUpperCase()} picture. Choose a JPEG, PNG or WebP image.`), { statusCode: 400 });
  }
  if (buffer.length > MAX_LOGO_BYTES) {
    throw Object.assign(new Error('That image is larger than 2MB.'), { statusCode: 400 });
  }

  // Our own name: the time (which the clean-up of replaced files orders by) and a random part.
  const path = `logos/${teamId}/logo-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${extension}`;
  const { error } = await supabaseAdmin.storage
    .from(PUBLIC_ASSETS_BUCKET)
    .upload(path, buffer, { contentType, upsert: false });
  if (error) throw storageError(error, PUBLIC_ASSETS_BUCKET);

  const { data } = supabaseAdmin.storage.from(PUBLIC_ASSETS_BUCKET).getPublicUrl(path);
  return { path, url: data.publicUrl };
}

// ── Personal avatar ──────────────────────────────────────────────────────
// Same bucket, same type/size rules as a team logo — both are a small public
// image embedded in an <img>, just keyed by user id instead of team id so two
// people in the same workspace don't collide on a filename.
async function uploadUserAvatar(userId, buffer, contentType) {
  const extension = LOGO_TYPES[contentType];
  if (!extension) {
    throw Object.assign(
      new Error(`Unsupported image type "${contentType}". Use JPEG, PNG or WebP.`),
      { statusCode: 400 }
    );
  }
  assertContentMatchesType(buffer, contentType);
  if (buffer.length > MAX_LOGO_BYTES) {
    throw Object.assign(new Error('That image is larger than 2MB.'), { statusCode: 400 });
  }

  const path = `avatars/${userId}/avatar-${Date.now()}.${extension}`;
  const { error } = await supabaseAdmin.storage
    .from(PUBLIC_ASSETS_BUCKET)
    .upload(path, buffer, { contentType, upsert: true });
  if (error) throw storageError(error, PUBLIC_ASSETS_BUCKET);

  const { data } = supabaseAdmin.storage.from(PUBLIC_ASSETS_BUCKET).getPublicUrl(path);
  return { path, url: data.publicUrl };
}

// Permanent removal from the private bucket. Used by the owner-approved erasure
// of a buyer who has no financial records (erasureService), and for a signed PDF
// rendered for a signature that did not land (documentService, #18 — no row ever
// pointed at it) — and by nothing that handles an ordinary delete, which is a
// soft delete and leaves the file where it is. Best effort by design: a
// storage failure must not undo a database erasure that already committed, so
// it returns what could not be removed for the caller to report.
async function removePrivateObjects(paths) {
  const unique = [...new Set((paths || []).filter(Boolean))];
  if (!unique.length) return { removed: 0, failed: [] };
  const { data, error } = await supabaseAdmin.storage.from(BUCKET).remove(unique);
  if (error) return { removed: 0, failed: unique, error: error.message };
  return { removed: (data || []).length, failed: [] };
}

// Everything stored under some folders of one bucket — every version of a
// document, a voided receipt's file, a workspace's whole tree (audit C1-M6).
// Used by erasure (a buyer's folders, migrations/129) and by the admin delete
// of a user and their workspaces. Best effort, like removePrivateObjects: it
// never throws, and returns how many files went and which folders could not
// be cleared, for the caller to report.
//
// A folder must name at least one id: '' or '/' would be the whole bucket, and
// a bug that passes one must remove nothing rather than everybody's files.
const STORAGE_PAGE = 1000;
const UUID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function safeFolder(prefix) {
  const folder = String(prefix || '').replace(/^\/+|\/+$/g, '');
  const segments = folder.split('/');
  if (!folder || segments.some((s) => !s || s === '.' || s === '..')) return null;
  return segments.some((s) => UUID_SEGMENT.test(s)) ? folder : null;
}

const isMissingBucket = (error) => /bucket not found/i.test(String(error?.message || ''))
  || String(error?.statusCode || error?.status || '') === '404';

async function listObjectsUnder(bucket, folder) {
  const files = [];
  const pending = [folder];
  while (pending.length) {
    const dir = pending.shift();
    for (let offset = 0; ; offset += STORAGE_PAGE) {
      const { data, error } = await supabaseAdmin.storage.from(bucket).list(dir, { limit: STORAGE_PAGE, offset });
      if (error) throw error;
      const entries = data || [];
      // A folder is listed with no id; a file has one.
      for (const entry of entries) (entry.id ? files : pending).push(`${dir}/${entry.name}`);
      if (entries.length < STORAGE_PAGE) break;
    }
  }
  return files;
}

async function removeObjectsUnder(prefixes, { bucket = BUCKET } = {}) {
  const result = { removed: 0, failed: [], refused: [] };
  const folders = [];
  for (const prefix of new Set((prefixes || []).filter((p) => p != null))) {
    const folder = safeFolder(prefix);
    if (folder) folders.push(folder); else result.refused.push(String(prefix));
  }
  for (const folder of [...new Set(folders)]) {
    try {
      const files = await listObjectsUnder(bucket, folder);
      for (let i = 0; i < files.length; i += STORAGE_PAGE) {
        const batch = files.slice(i, i + STORAGE_PAGE);
        const { data, error } = await supabaseAdmin.storage.from(bucket).remove(batch);
        if (error) throw error;
        result.removed += (data || []).length;
      }
    } catch (err) {
      // A bucket that was never created holds nothing to remove.
      if (isMissingBucket(err)) continue;
      result.failed.push(`${folder}/`);
    }
  }
  return result;
}

// ── A replaced logo or profile photo (audit C2-L3) ───────────────────────
// Every upload writes a new timestamped file (logo-<ms>.png, avatar-<ms>.png), so a
// replaced one used to stay in the public bucket for ever — still reachable at its old
// public address. After the new address is saved, the older files in the same folder
// go. Kept: the new file, anything a row still points at (`keepUrls`), anything NEWER
// than the new file (a second upload racing this one), and any file whose name is not
// one this code writes. Best effort: returns what went and what could not, never throws.

// The object path inside the public-assets bucket for one of our own URLs, else null.
function publicAssetPathOf(url) {
  if (!isOwnPublicAssetUrl(url)) return null;
  const prefix = `/storage/v1/object/public/${PUBLIC_ASSETS_BUCKET}/`;
  try { return decodeURIComponent(new URL(url).pathname.slice(prefix.length)); } catch { return null; }
}

// A new branch starts with the group's logo (groupService.createBranch): a copy under its own
// folder, so replacing or removing it in one workspace never touches the other. Only a file of
// this project's own public bucket is copied; anything else → null.
async function copyTeamLogo(sourceUrl, teamId) {
  const from = publicAssetPathOf(sourceUrl);
  const extension = from && /\.(jpg|jpeg|png|webp)$/i.exec(from);
  if (!extension) return null;
  const path = `logos/${teamId}/logo-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${extension[1].toLowerCase().replace('jpeg', 'jpg')}`;
  const { error } = await supabaseAdmin.storage.from(PUBLIC_ASSETS_BUCKET).copy(from, path);
  if (error) throw storageError(error, PUBLIC_ASSETS_BUCKET);
  const { data } = supabaseAdmin.storage.from(PUBLIC_ASSETS_BUCKET).getPublicUrl(path);
  return { path, url: data.publicUrl };
}

const STAMPED_ASSET = /^(logo|avatar)-(\d{10,16})(?:-[0-9a-f]{12})?\.(jpg|png|webp)$/;

// A removed logo: every logo file in this workspace's folder that no row still names.
async function removeUnusedLogos(orgId, keepUrls = []) {
  const newest = `logos/${orgId}/logo-${Date.now() + 1000}.png`;   // a marker: nothing is stored under it
  return removeReplacedPublicAssets(`logos/${orgId}`, newest, keepUrls);
}

async function removeReplacedPublicAssets(folder, newPath, keepUrls = []) {
  const result = { removed: 0, failed: false };
  const dir = safeFolder(folder);
  const stampOf = (p) => { const m = STAMPED_ASSET.exec(String(p).split('/').pop()); return m ? Number(m[2]) : null; };
  const newStamp = stampOf(newPath);
  if (!dir || newStamp === null || !String(newPath).startsWith(`${dir}/`)) return result;
  const keep = new Set([newPath, ...keepUrls.map(publicAssetPathOf).filter(Boolean)]);
  try {
    const { data, error } = await supabaseAdmin.storage.from(PUBLIC_ASSETS_BUCKET).list(dir, { limit: STORAGE_PAGE });
    if (error) throw error;
    const stale = (data || [])
      .filter((entry) => entry.id)                       // files only; a folder has no id
      .map((entry) => `${dir}/${entry.name}`)
      .filter((p) => !keep.has(p) && stampOf(p) !== null && stampOf(p) < newStamp);
    if (stale.length) {
      const { data: gone, error: removeErr } = await supabaseAdmin.storage.from(PUBLIC_ASSETS_BUCKET).remove(stale);
      if (removeErr) throw removeErr;
      result.removed = (gone || []).length;
    }
  } catch (err) {
    result.failed = true;
    // The folder is an id, not personal data; the message is the provider's.
    console.warn(`[storage] could not clear replaced files under ${dir}/: ${err.message}`);
  }
  return result;
}

// ── Are the buckets there? ───────────────────────────────────────────────
// Read by the startup warning (server.js) and the admin Health tab. A bucket
// the app creates on first use is not a problem while absent; the public-assets
// one is never created by the app, so its absence is. An existing bucket is
// also checked for the settings that would make uploads or links fail.
const EXPECTED_BUCKETS = [
  { name: PUBLIC_ASSETS_BUCKET, purpose: 'Workspace logos and profile photos', isPublic: true, createdByApp: false,
    types: Object.keys(LOGO_TYPES), maxBytes: MAX_LOGO_BYTES },
  { name: BUCKET, purpose: 'Receipts, letters and private files', isPublic: false, createdByApp: true,
    types: Object.keys(MEDIA_TYPES), maxBytes: MAX_MEDIA_BYTES },
  { name: MEDIA_BUCKET, purpose: 'Unit media and milestone photos', isPublic: true, createdByApp: true,
    types: Object.keys(MEDIA_TYPES), maxBytes: MAX_MEDIA_BYTES },
  { name: env.storage.backupsBucket, purpose: 'Workspace backups', isPublic: false, createdByApp: true,
    types: ['application/zip'], maxBytes: 0 },
];

function bucketProblems(expected, bucket) {
  const { name } = expected;
  if (!bucket) return expected.createdByApp ? [] : [`Storage bucket ${name} not found`];
  const problems = [];
  if (Boolean(bucket.public) !== expected.isPublic) {
    problems.push(expected.isPublic
      ? `Storage bucket ${name} is private; it must be public`
      : `Storage bucket ${name} is public; it must be private`);
  }
  const allowed = bucket.allowed_mime_types || [];
  if (allowed.length) {
    const missing = expected.types.filter((t) => !allowed.includes(t)
      && !allowed.includes(`${t.split('/')[0]}/*`) && !allowed.includes('*/*'));
    if (missing.length) problems.push(`Storage bucket ${name} does not allow ${missing.join(', ')}`);
  }
  if (bucket.file_size_limit && Number(bucket.file_size_limit) < expected.maxBytes) {
    problems.push(`Storage bucket ${name} has a size limit below ${expected.maxBytes / (1024 * 1024)} MB`);
  }
  return problems;
}

// Never throws: a health check that fails must not take down what it reports on.
async function storageStatus() {
  let data;
  try {
    const result = await supabaseAdmin.storage.listBuckets();
    if (result.error) throw result.error;
    data = result.data || [];
  } catch (err) {
    return { buckets: [], problems: [`Could not list Storage buckets: ${err.message}`] };
  }
  const buckets = EXPECTED_BUCKETS.map((expected) => {
    const bucket = data.find((b) => b.name === expected.name);
    return {
      name: expected.name,
      purpose: expected.purpose,
      found: Boolean(bucket),
      created_by_app: expected.createdByApp,
      problems: bucketProblems(expected, bucket),
    };
  });
  return { buckets, problems: buckets.flatMap((b) => b.problems) };
}

module.exports = {
  storageStatus,
  BUCKET, SIGNED_URL_TTL_SECONDS, ensureBucket, uploadPdf, createSignedUrl, uploadPrivateMedia, removePrivateObjects,
  removeObjectsUnder,
  MEDIA_BUCKET, MEDIA_TYPES, MAX_MEDIA_BYTES, uploadMedia,
  PUBLIC_ASSETS_BUCKET, LOGO_TYPES, MAX_LOGO_BYTES, uploadTeamLogo, removeUnusedLogos, uploadUserAvatar, isOwnPublicAssetUrl,
  publicAssetPathOf, removeReplacedPublicAssets, copyTeamLogo,
  detectSignature,
};
