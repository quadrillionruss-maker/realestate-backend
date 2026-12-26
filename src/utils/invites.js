// When an invitation stops being usable, and how its link is stored. The expiry rules are
// pure; the token helpers below take the database client as an argument, so this file
// still imports no database module.
//
// When an invitation stops being usable is the ONLY definition: accepting one,
// counting it as a staff seat and counting it against the workspace cap all ask here, so the
// three cannot disagree.
//
// An invitation normally carries invite_expires_at. One with none (rows written before
// migrations/016, or by hand) is treated as expiring the same window after it was created —
// joined_at is the column default stamped when the row is inserted. With neither date there
// is nothing to measure from, and it is expired.

const crypto = require('crypto');

const INVITE_TTL_DAYS = 7;
const DAY_MS = 86_400_000;

// Epoch milliseconds, or null when it cannot be known.
function inviteExpiresAt(row) {
  const dated = Date.parse(row?.invite_expires_at || '');
  if (Number.isFinite(dated)) return dated;
  const created = Date.parse(row?.joined_at || '');
  return Number.isFinite(created) ? created + INVITE_TTL_DAYS * DAY_MS : null;
}

function inviteIsLive(row, now = Date.now()) {
  const expires = inviteExpiresAt(row);
  return expires !== null && expires > now;
}

// ── The link's token, stored hashed (audit C2-L8) ────────────────────────────
// An invitation link is a 32-byte random value (64 hex). What is stored is its
// sha256 (invite_token_hash, migrations/130), so a read of team_members or
// re_branch_access_grants — a backup, a support query, a leaked service key —
// yields no usable link. The same sha256 hex migrations/130 backfills with.
const INVITE_TOKEN_SHAPE = /^[0-9a-f]{64}$/;

function hashInviteToken(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

// PostgREST (PGRST204) or Postgres (42703) naming invite_token_hash: migrations/130
// has not been applied yet. Only that column — any other missing column is a real error.
function hashColumnMissing(error) {
  if (!error || !['42703', 'PGRST204'].includes(error.code)) return false;
  return /invite_token_hash/.test(`${error.message || ''} ${error.details || ''} ${error.hint || ''}`);
}

// The row a link names, by its hash first and then — during the transition — by the
// plain value an invitation made before this code still holds. Returns the row and
// WHICH column matched, so spending it can be conditioned on that same column.
// client is the service-role client; this file stays free of the database module.
async function findByInviteToken(client, table, columns, token) {
  if (!INVITE_TOKEN_SHAPE.test(String(token || ''))) return { row: null, field: null, value: null };
  const hash = hashInviteToken(token);
  const byHash = await client.from(table).select(columns).eq('invite_token_hash', hash).maybeSingle();
  if (byHash.error && !hashColumnMissing(byHash.error)) throw byHash.error;
  if (!byHash.error && byHash.data) return { row: byHash.data, field: 'invite_token_hash', value: hash };
  const byPlain = await client.from(table).select(columns).eq('invite_token', token).maybeSingle();
  if (byPlain.error) throw byPlain.error;
  return byPlain.data ? { row: byPlain.data, field: 'invite_token', value: token } : { row: null, field: null, value: null };
}

// What a new link stores: the hash, never the token.
function storedTokenFields(token) {
  return { invite_token: null, invite_token_hash: hashInviteToken(token) };
}

// Clearing a link: both columns.
const CLEARED_TOKEN_FIELDS = Object.freeze({ invite_token: null, invite_token_hash: null });

// Runs write(fields); if the database has no invite_token_hash yet (before
// migrations/130), runs it again without that column and with `legacy` merged in
// (the plain token, for a new link — the only way it can work there). `write`
// returns the supabase-js result ({ data, error }).
async function withHashFallback(write, fields, legacy = {}) {
  const first = await write(fields);
  if (!first.error || !hashColumnMissing(first.error)) return first;
  const { invite_token_hash: _dropped, ...rest } = fields;
  return write({ ...rest, ...legacy });
}

// After expiry the plain value of a transition-era link is removed (the user's ruling on
// C2-L8: "existing unaccepted invites stay valid until they expire, then remove the plain
// value"). Both tables; a row with no expiry date is measured from joined_at, as
// inviteExpiresAt does. Returns how many rows were cleared. Throws on a database error.
async function clearExpiredPlainTokens(client, { now = Date.now() } = {}) {
  const cutoff = new Date(now).toISOString();
  const createdCutoff = new Date(now - INVITE_TTL_DAYS * DAY_MS).toISOString();
  let cleared = 0;
  const run = async (query) => {
    const { data, error } = await query.select('id');
    if (error) throw error;
    cleared += (data || []).length;
  };
  await run(client.from('team_members').update({ invite_token: null }).not('invite_token', 'is', null).lt('invite_expires_at', cutoff));
  await run(client.from('team_members').update({ invite_token: null }).not('invite_token', 'is', null).is('invite_expires_at', null).lt('joined_at', createdCutoff));
  try {
    await run(client.from('re_branch_access_grants').update({ invite_token: null }).not('invite_token', 'is', null).lt('invite_expires_at', cutoff));
  } catch (err) {
    // Branch access links arrived in migrations/121; before it there is nothing to clear.
    if (!['42703', 'PGRST204', '42P01'].includes(err && err.code)) throw err;
  }
  return cleared;
}

module.exports = {
  INVITE_TTL_DAYS, inviteExpiresAt, inviteIsLive,
  INVITE_TOKEN_SHAPE, hashInviteToken, hashColumnMissing, findByInviteToken, storedTokenFields,
  CLEARED_TOKEN_FIELDS, withHashFallback, clearExpiredPlainTokens,
};
