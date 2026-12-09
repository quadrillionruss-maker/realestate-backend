// documentStorage.js — the private bucket every generated PDF lands in.
//
// Split out of documentService once receipts became a second kind of document.
// One copy of "which bucket, how private, how long is the link good for", so a
// receipt cannot accidentally be more public than an allocation letter.
//
// PRIVACY: these files carry a buyer's name and what they paid for a house.
// The bucket is private and the row stores an object PATH, never a bearer
// link; a signed URL is minted per request and expires within the hour.

const env = require('../config/env');
const { supabaseAdmin } = require('../middleware/orgContext');

const BUCKET = env.storage.documentsBucket;
// One hour: long enough that a link pasted into WhatsApp or opened from a slow
// mobile connection is still good by the time someone taps it, short enough
// that a leaked link is not a standing liability.
const SIGNED_URL_TTL_SECONDS = 3600;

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
  if (error) throw error;
  return storagePath;
}

async function createSignedUrl(storagePath) {
  const { data, error } = await supabaseAdmin.storage
    .from(BUCKET)
    .createSignedUrl(storagePath, SIGNED_URL_TTL_SECONDS);
  if (error) throw error;
  return data.signedUrl;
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
  if (error) throw error;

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
  if (error) throw error;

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

async function uploadTeamLogo(teamId, buffer, contentType) {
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

  // Timestamped rather than a client-supplied name — a filename off the wire
  // is untrusted input, and this sidesteps sanitizing it at all.
  const path = `logos/${teamId}/logo-${Date.now()}.${extension}`;
  const { error } = await supabaseAdmin.storage
    .from(PUBLIC_ASSETS_BUCKET)
    .upload(path, buffer, { contentType, upsert: true });
  if (error) throw error;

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
  if (error) throw error;

  const { data } = supabaseAdmin.storage.from(PUBLIC_ASSETS_BUCKET).getPublicUrl(path);
  return { path, url: data.publicUrl };
}

// Permanent removal from the private bucket. Used by exactly one caller — the
// owner-approved erasure of a buyer who has no financial records
// (erasureService) — and by nothing that handles an ordinary delete, which is a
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

module.exports = {
  BUCKET, SIGNED_URL_TTL_SECONDS, ensureBucket, uploadPdf, createSignedUrl, uploadPrivateMedia, removePrivateObjects,
  MEDIA_BUCKET, MEDIA_TYPES, MAX_MEDIA_BYTES, uploadMedia,
  PUBLIC_ASSETS_BUCKET, LOGO_TYPES, MAX_LOGO_BYTES, uploadTeamLogo, uploadUserAvatar,
  detectSignature,
};
