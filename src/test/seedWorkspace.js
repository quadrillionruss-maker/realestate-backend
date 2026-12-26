// seedWorkspace.js — put one real row in EVERY table that carries organization_id.
//
// Used by schema.test.js to prove a workspace conversion (migrations/111) leaves
// nothing behind. It reads the catalogue rather than naming tables, for the same
// reason the migration does: a list of tables is exactly what went stale in the
// code this replaced. A table added later is therefore seeded — or fails here by
// name, which is the prompt to say how a row of it is made.
//
// Only what a row needs to exist is filled in (NOT NULL columns with no default),
// with foreign keys pointed at a row already seeded in the same workspace and
// check constraints satisfied by the first literal they allow. Passes repeat until
// everything that can be inserted has been, because a child has to wait for its
// parent. OVERRIDES holds the few rows a generic rule cannot make.

let counter = 0;   // globally-unique text columns (an endpoint, a token hash) need a different value per row

const OVERRIDES = {
  // points must agree with the category (re_payment_stress_points_match_category).
  re_payment_stress_snapshots: { category: 'watch', points: 1 },
  // An inquiry's own 'inquiry' event is written by a trigger the moment the inquiry is, and
  // only one live event per stage is allowed, so the seeded row is a different stage.
  re_inquiry_stage_events: { stage_key: 'qualified' },
  // A narration has a body exactly when it succeeded (migrations/117); a failed one needs none.
  re_velocity_narrations: { status: 'failed' },
  // A pilot row is free (re_subscriptions_pilot_free, migrations/120); the generic rule picks 'pilot' with a positive amount.
  re_subscriptions: { plan: 'starter' },
  // A discount adds up to the kobo: discount = list - agreed, and agreed is below list (migrations/118).
  re_outright_discounts: { list_price: 100, agreed_price: 90, discount_amount: 10, discount_percent: 10 },
  // A closure is a cancellation with an outcome, made with money recorded, from a different status (migrations/125).
  re_reservation_closures: { from_status: 'confirmed', to_status: 'cancelled', outcome: 'refunded', reason: 'seeded closure reason', money_recorded: 1 },
  re_payment_provider_events: { provider: 'paystack', event_type: 'refund.processed', event_key: 'seeded-refund', transaction_reference: 'REINST-seeded', currency: 'NGN', amount: 1 },
};

// Nullable columns a row still cannot do without. An inquiry has no person only once it
// has been anonymised, and a check constraint holds the two together (migrations/116).
const REQUIRED = { re_inquiries: ['customer_id'] };

async function orgTables(q) {
  return (await q(
    `select c.relname from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       join pg_attribute a on a.attrelid = c.oid and a.attname = 'organization_id' and not a.attisdropped
      where n.nspname = 'public' and c.relkind in ('r', 'p') order by 1`)).map((r) => r.relname);
}

// ids: { user, team } — rows in users and teams that foreign keys to them may use.
async function seedEveryOrgTable(q, org, ids) {
  const tables = await orgTables(q);
  const fks = await q(
    `select k.conrelid::regclass::text as child, a.attname as col, k.confrelid::regclass::text as parent, pa.attname as pcol
       from pg_constraint k
       join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
       join pg_attribute pa on pa.attrelid = k.confrelid and pa.attnum = k.confkey[1]
      where k.contype = 'f' and array_length(k.conkey, 1) = 1`);
  const checks = await q(`select conrelid::regclass::text as t, pg_get_constraintdef(oid) as def from pg_constraint where contype = 'c' and connamespace = 'public'::regnamespace`);
  const hasOrg = new Set(tables);
  const seeded = {};
  const errors = {};

  for (let pass = 0; pass < 12; pass++) {
    for (const t of tables) {
      if (seeded[t]) continue;
      const cols = await q(
        `select column_name as c, data_type as d, is_nullable as n, column_default as df, is_generated as g, is_identity as idn
           from information_schema.columns where table_schema = 'public' and table_name = $1 order by ordinal_position`, [t]);
      const vals = {};
      let waiting = null;
      for (const col of cols) {
        if (col.g === 'ALWAYS' || col.idn === 'YES') continue;   // the database fills these
        if (col.c === 'organization_id') { vals[col.c] = org; continue; }
        if (OVERRIDES[t] && col.c in OVERRIDES[t]) { vals[col.c] = OVERRIDES[t][col.c]; continue; }
        // not needed for the row to exist
        if (!(col.n === 'NO' && col.df === null) && !(REQUIRED[t] || []).includes(col.c)) continue;
        const fk = fks.find((f) => f.child === t && f.col === col.c);
        if (fk) {
          if (fk.parent === 'users') { vals[col.c] = ids.user; continue; }
          if (fk.parent === 'teams') { vals[col.c] = ids.team; continue; }
          const rows = await q(`select ${fk.pcol} as v from ${fk.parent} ${hasOrg.has(fk.parent) ? `where organization_id = '${org}'` : ''} limit 1`);
          if (!rows.length) { waiting = fk.parent; break; }
          vals[col.c] = rows[0].v;
          continue;
        }
        let literal = null;
        for (const k of checks.filter((x) => x.t === t && x.def.includes(col.c))) {
          const m = /'([^']+)'::text/.exec(k.def);
          if (m && /ANY|IN \(/.test(k.def)) { literal = m[1]; break; }
        }
        if (literal !== null) { vals[col.c] = literal; continue; }
        const d = col.d;
        if (d === 'uuid') vals[col.c] = `00000000-0000-4000-8000-${String(Math.floor(Math.random() * 1e12)).padStart(12, '0')}`;
        else if (d === 'text' || d === 'character varying') vals[col.c] = `seed ${t} ${Date.now()}-${++counter}`;
        else if (/int|numeric|double|real/.test(d)) vals[col.c] = 1;
        else if (d === 'date') vals[col.c] = '2026-01-15';
        else if (d.startsWith('timestamp')) vals[col.c] = new Date().toISOString();
        else if (d === 'boolean') vals[col.c] = false;
        else if (d === 'jsonb' || d === 'json') vals[col.c] = '{}';
        else if (d === 'ARRAY') vals[col.c] = '{}';
        else vals[col.c] = null;
      }
      if (waiting) { errors[t] = `waiting for a row in ${waiting}`; continue; }
      const names = Object.keys(vals);
      try {
        const r = await q(
          `insert into public.${t} (${names.map((n) => `"${n}"`).join(',')}) values (${names.map((_, i) => `$${i + 1}`).join(',')}) returning *`,
          names.map((n) => vals[n]));
        seeded[t] = r[0];
        delete errors[t];
      } catch (e) { errors[t] = e.message; }
    }
  }
  return { tables, seeded, errors };
}

module.exports = { seedEveryOrgTable, orgTables };
