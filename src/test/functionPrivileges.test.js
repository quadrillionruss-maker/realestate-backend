// functionPrivileges.test.js — no function in schema public is callable by anon,
// authenticated or PUBLIC.
//
//     node src/test/functionPrivileges.test.js
//
// Runs every file in migrations/ (read from the folder, no list to maintain) on PGlite
// with Supabase's permissive default privileges simulated. Up to 136 the sweep in that
// migration closes everything. EVERY LATER migration is applied with the permissive
// defaults put back first, so it passes only if it revokes on its own functions: the
// database's defaults are a safety net, not a substitute (they belong to one role).
const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');

const M = path.join(__dirname, '../../migrations');
const SWEEP = '136_function_execute_privileges.sql';
const VERIFY = path.join(__dirname, '../../scripts/one-off/2026-12-136-verify.sql');
let passed = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  ok   ${name}`); }
  else { failures.push(name); console.log(`  FAIL ${name}${detail ? `\n       ${detail}` : ''}`); }
}

const PERMISSIVE = `
  alter default privileges grant execute on functions to public;
  alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;`;

(async () => {
  const db = new PGlite();
  const q = async (sql) => (await db.query(sql)).rows;
  const exposed = async () => (await q(`
    select p.oid::regprocedure::text || ' → ' || r.role as d
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      cross join (values ('anon'), ('authenticated'), ('public')) r(role)
     where n.nspname = 'public' and has_function_privilege(r.role, p.oid, 'EXECUTE')
       and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
     order by 1`)).map((r) => r.d);

  await db.exec('create role service_role; create role anon; create role authenticated;');
  await db.exec(PERMISSIVE);

  const files = fs.readdirSync(M).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
  const read = (f) => fs.readFileSync(path.join(M, f), 'utf8');
  const before = files.filter((f) => f < SWEEP);
  const after = files.filter((f) => f > SWEEP);

  for (const f of before) await db.exec(read(f));
  check('the simulation reproduces the finding: functions are exposed before 136', (await exposed()).length > 0);

  await db.exec(read(SWEEP));
  await db.exec(read(SWEEP));   // safe to re-run
  const left = await exposed();
  check('136: nothing in public is executable by anon, authenticated or PUBLIC', left.length === 0, left.join('; '));

  const verify = await q(fs.readFileSync(VERIFY, 'utf8'));
  check('136: the read-only verification query reports every check true',
    verify.length === 5 && verify.every((r) => r.ok === true),
    verify.filter((r) => r.ok !== true).map((r) => `${r.n} ${r.what} ${r.detail || ''}`).join('; '));

  // The default privileges 136 leaves behind.
  await db.exec(`create function zz_later() returns int language sql as 'select 1'`);
  const [d] = await q(`select has_function_privilege('anon', 'zz_later()', 'execute') as anon,
                              has_function_privilege('authenticated', 'zz_later()', 'execute') as auth,
                              has_function_privilege('service_role', 'zz_later()', 'execute') as svc`);
  check('136: a function created afterwards is open to service_role only', !d.anon && !d.auth && d.svc, JSON.stringify(d));
  await db.exec('drop function zz_later()');

  // Every later migration has to revoke for itself.
  for (const f of after) {
    await db.exec(PERMISSIVE);
    await db.exec(read(f));
    const bad = await exposed();
    check(`${f} revokes execute on every function it creates`, bad.length === 0, bad.join('; '));
  }

  // …and the rule above really catches a migration that forgets.
  await db.exec(PERMISSIVE);
  await db.exec(`create function zz_forgot() returns int language sql as 'select 1';
                 grant execute on function zz_forgot() to service_role;`);
  check('a migration that only grants to service_role is caught', (await exposed()).some((x) => x.startsWith('zz_forgot()')));

  console.log(`\n${passed} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
})().catch((err) => {
  console.error('\nharness error:', err.message);
  process.exit(1);
});
