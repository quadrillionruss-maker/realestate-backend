# Production cron incident, 2026-12-20: report

Written for: the owner, who has to decide whether production data was touched and what to do about it.

## Bottom line

- **Nothing fired.** A one-line syntax check, `node -e "require('./src/jobs/daily')"`, ran under the local `.env` (the production database) and registered all 9 schedules. The process existed for **129 seconds**. None of the 9 cron expressions has a tick inside that window (computed below), and node-cron 4.6.0 has no run-on-start or catch-up.
- **Even if a tick had fired, nothing could have left the machine.** The local `.env` has no email, SMS, OpenAI, Paystack, push or health-check keys, and no `CREDENTIALS_ENCRYPTION_KEY`, so a workspace's own provider keys could not have been decrypted either.
- **What I could not do:** I have no database access (as instructed), so "no rows written" is derived from code and arithmetic, not observed. The SQL in section 5 is how you confirm it.
- The cause is three defects, not one mistake: the module starts cron when imported, `RE_DISABLE_CRON` is an opt-out (default on), and `env.js` always reads `./.env`. Part 2 fixes all three.

## 1. What loaded it, and why it was production

| | |
|---|---|
| Command | `node -e "require('./src/jobs/daily')" 2>&1 \| head -3`, inside a longer shell line that also ran `grep` and `sed`. It was meant as a syntax check of `daily.js`, edited four seconds earlier. |
| Who ran it | Claude Code, in the Batch I session (transcript `dda018a4…`, line 6731, tool call at 06:10:38.490Z). |
| Working directory | the repo root, `re-module/` |
| Env file loaded | `./.env` (the repo's own, last modified 2026-07-28, so unchanged by the batch). |
| Why production | `src/config/env.js:7` calls `require('dotenv').config()` **with no options**. dotenv then reads `.env` from the current directory, whatever else is set. The command did not preload `.env.staging` (`-r dotenv/config` with `DOTENV_CONFIG_PATH`) and set nothing. `.env`'s database host differs from `.env.staging`'s (compared; values not printed here). Nothing in the command or the code asked "which database is this?". |
| Second defect, found on the way | `env.js` ignores `DOTENV_CONFIG_PATH`. So even a *correct* staging run (`node -r dotenv/config` with the staging file) still loads `./.env` afterwards and fills in any key the staging file lacks, from production. No harm was done today because the two files have the same keys set, but it is a live leak path. |

## 2. Exact times

The tool call is stamped by the transcript; the stop is stamped by the stop result and by the task's output file.

| Event | UTC | Lagos (UTC+1, no DST) |
|---|---|---|
| Command issued (earliest the process can exist) | 2026-12-20 06:10:38.490Z | 07:10:38.490 |
| Bash tool hit its 120 s timeout and moved it to the background | about 06:12:38 to 06:12:40.8Z | about 07:12:38 to 07:12:40.8 |
| `TaskStop` issued / confirmed | 06:12:47.405Z / 06:12:47.486Z | 07:12:47.405 / 07:12:47.486 |
| Output file closed with `[killed]` (file time) | 06:12:47Z | 07:12:47 |
| A process listing finds no `daily.js` process | 06:12:52Z | 07:12:52 |
| `daily.js` last written (before the command) | 06:10:34.6Z | 07:10:34.6 |

**Window used below: 06:10:38.490Z to 06:12:47.486Z = 129.0 seconds.** The process cannot have started before the first time. It was confirmed gone by 06:12:52Z, which is why the SQL also reports a window padded by 30 seconds.

This differs slightly from the Batch I note ("about 07:10:30 to 07:12:47, 2¼ minutes"): the true figure is 2 min 9 s, and the start is known to the second.

I also checked that no other command in any of the 30 session transcripts loaded `jobs/daily` or started the server without staging or cron-off markers. Only this one did. That covers sessions run through Claude Code here, not anything you typed in a terminal yourself.

## 3. Jobs: registered, and fired

`daily.js` was last written 4 seconds before the command and has not been modified since (file time), so the current schedule list is the one that was registered. Registration order and expressions, all `Africa/Lagos`:

| # | Key / recorded as (`re_cron_runs.job_name`) | Expression | Registered | Ticks inside the window | Last tick before | Next tick after |
|---|---|---|---|---|---|---|
| 1 | `daily` / `daily_brief` | `0 7 * * *` | yes | **0** | 07:00:00 today | 07:00 tomorrow |
| 2 | `evening` / `evening_sweep` | `5 18 * * *` | yes | **0** | 18:05 yesterday | 18:05 today |
| 3 | `scheduledMessages` / `scheduled_messages` | `0 * * * *`, no overlap | yes | **0** | 07:00:00 | 08:00:00 |
| 4 | `scheduledCampaigns` / `scheduled_campaigns` | `0 * * * *`, no overlap | yes | **0** | 07:00:00 | 08:00:00 |
| 5 | `outrightPayBy` / `outright_pay_by` (evening) | `5 18 * * *` | yes | **0** | 18:05 yesterday | 18:05 today |
| 6 | `outrightPayByMorning` / `outright_pay_by` (catch-up) | `0 7 * * *` | yes | **0** | 07:00:00 today | 07:00 tomorrow |
| 7 | `salesVelocity` / `sales_velocity_snapshot` | `30 7 * * *`, no overlap | yes | **0** | 07:30 yesterday | 07:30:00 today |
| 8 | `platformAlerts` / not recorded | `*/5 * * * *`, no overlap | yes | **0** | **07:10:00**, 38.5 s before the process could exist | 07:15:00 |
| 9 | `platformAlertsDigest` / not recorded | `30 8 * * *` | yes | **0** | 08:30 yesterday | 08:30 today |

How I know none fired:

1. **Arithmetic.** I enumerated every minute boundary from 26 hours before to 26 hours after the window for each expression in Lagos time (script in the session scratchpad). The 5-minute alert job is the only one near the window: its 07:10:00 tick was 38.5 s before the command existed, and the next was 07:15:00, 2 min 13 s after the stop.
2. **The library.** node-cron 4.6.0 (`dist/_shared.js`, `Runner.start`) sets the first expected run to the *next* match after "now". There is no `runOnInit`. If the process is late for a slot it logs "missed execution" and runs nothing (`planBeat`: a run only happens within 1 s of its slot).
3. **The only log that exists** (`bf9v1dzte.output`, 836 bytes) holds the three schedule lines and `[killed]`. It cannot show a job's output because the command piped through `head -3`, which closed the pipe after three lines and silently dropped the rest (the other 6 registrations are known from the code, not from the log).
4. **No survivor.** A process listing at 06:12:52Z and again today shows no `daily.js` node process.
5. **No import-time activity either.** I loaded `daily.js` and its 94 dependencies with node-cron replaced by a recorder and every network, file-write and child-process call blocked and recorded. Result: the 9 `cron.schedule` calls, and nothing else (no timer, no connection, no file write). So between import and the first tick the process would have sent nothing.

### What each job could have done (so you know what the SQL is looking for)

This comes from reading the code and from a static scan of the 94 modules for table writes, RPCs, hosts and Storage calls. It is an over-approximation: "can" means the code path exists, not that it would have run.

| Job | Writes (tables) | Messages it can send | Third parties | Storage |
|---|---|---|---|---|
| **daily_brief** (1, 6) | `re_cron_runs`; `re_installment_schedule` (pending to overdue); `re_payment_promises`; `re_reservations` (escalation stage); `re_action_outcomes`; `re_decision_ledger`; `re_tasks`; `re_contractor_payments`; per workspace: `re_notifications`, `re_project_health`, `re_payment_stress_snapshots`, `re_ai_briefs`, `re_ai_proactive_insights`, `re_ai_conversations`, `re_agent_actions`, `re_market_intel_reports`, `re_reconciliation_runs`/`_items`, `re_approval_requests` and `re_inquiries` (prospect retention reviews), `re_org_settings`, `re_push_*`, `re_portal_notifications`; subscription status (`re_subscriptions`, `re_subscription_changes`, `re_admin_actions` through `re_change_subscription`); expired invitation links (`team_members`, `re_branch_access_grants`); Mondays only: `re_recovery_playbook`, `re_developer_dna`; the 1st only: `re_forecast_snapshots`; RPCs that delete: `re_prune_payment_stress_snapshots`, `re_anonymise_buyer` (rewrites buyer rows, clears stored paths). | overdue alerts to staff (email, push); SMS reminders to buyers (only workspaces that switched them on); WhatsApp follow-ups from the five agents (only workspaces with WhatsApp set up, after a clearance check); the finance agent's email | OpenAI (brief, insights, market intelligence); Paystack (reconciliation, workspaces with a key); Resend, Termii, Meta (through `notificationService`); health-check ping (not configured) | document PDFs and buyer files removed after anonymisation; backup ZIPs older than a day removed; document-agent files |
| **evening_sweep** (2) | `re_installment_schedule`, `re_payment_promises`, `re_reservations`, `re_cron_runs` | none (its own header says no alerts, no SMS) | none | none |
| **scheduled_messages** (3) | `re_scheduled_messages`, `re_notifications`, `re_tasks`, `re_action_outcomes`, `re_audit_log`, `re_cron_runs` | **email, SMS and WhatsApp to buyers**, for messages due now | Resend, Termii, Meta | none |
| **scheduled_campaigns** (4) | `re_campaigns`, `re_campaign_deliveries`, `re_notifications`, `re_action_outcomes`, `re_cron_runs` | **bulk email, SMS, WhatsApp to buyers** for campaigns due now | Resend, Termii, Meta | none |
| **outright_pay_by** (5, 6) | `re_tasks`, `re_cron_runs` | none (files staff tasks only) | none | none |
| **sales_velocity_snapshot** (7) | `re_velocity_snapshots`, `re_velocity_recommendations`, `re_cron_runs`; the prune RPC `re_prune_velocity_snapshots` deletes old snapshots | none | none (the OpenAI narration is only called from the screen) | none |
| **platform alerts** (8) | reads `schema_migrations`, `re_cron_runs`, `re_notifications`, `re_client_errors`, `re_process_starts` and the `re_platform_usage` RPC, then checks that `re_platform_alerts` exists. **Production does not have migration 135, so it stops there and writes nothing.** With 135: `re_platform_alerts`, `re_alert_deliveries` | an email to `ADMIN_NOTIFY_EMAIL` | Resend (platform key), health-check ping | none |
| **platform alerts digest** (9) | same as 8, and the same stop on production | one email a day to `ADMIN_NOTIFY_EMAIL` | Resend, ping | none |

What each one actually did: **nothing**, because none ran (above).

Days matter for the conditional steps, though none ran: 2026-12-20 was a Sunday (no Monday recompute) and not the 1st (no forecast snapshot).

## 4. Was `RE_DISABLE_CRON` read, and why did it not stop the start?

- It **was** read. `src/config/env.js:213` evaluates `disabled: process.env.RE_DISABLE_CRON === 'true'` the moment `env.js` loads; `src/jobs/daily.js:743` (`start()`) checks it; `daily.js:763` calls `start()` unconditionally at import.
- It did not stop the start because **it was not set to `true`**: the command's shell did not set it, and `.env` has the key present but empty (an empty string is not `'true'`). Counting lines, as the batch did, gave 0 matches for `RE_DISABLE_CRON=true`.
- The design is the problem: cron is **on by default** and the flag is an opt-out that every caller must remember. Each of the five test suites that load modules sets it by hand at the top (`src/test/*.test.js`), and every staging harness passes it by hand. The syntax check was the one caller that did not.
- Two further weaknesses in the same flag: the comparison is exactly `=== 'true'` (so `True`, `1` or `yes` would silently *not* disable), and `env.js` reads it once at load, so changing it afterwards does nothing.
- `platformAlerts.js:115` also does `require('../jobs/daily')` lazily inside `scheduledJobs()`. Any process that ran an alert check without having loaded `daily.js` would have started cron through that door too.

## 5. SQL to run on production (read-only)

Paste into the Supabase SQL editor. It only counts rows: it uses `information_schema` to find each table's timestamp columns and `query_to_xml` to run a `SELECT count(*)`, so there are no writes, no DDL, and no function creation. It returns one row per table (56 rows), sorted so any hit is at the top. A table that is not in your database (migration 135's three, for example) says `NOT IN THIS DATABASE` instead of failing.

I ran this exact text against an in-process Postgres (PGlite) built from all 135 migrations: it runs inside `BEGIN READ ONLY`, returns 56 rows, counts seeded rows correctly (in the window, in the padded window, outside), and reports the three migration-135 tables as absent when they are dropped. It has not been run on Supabase itself.

How to read it: `rows_in_window` is the exact window; `rows_in_window_plus_30s` adds 30 seconds either side. A non-zero count is **not proof the incident wrote it**: people use the app in the same minutes, and `re_audit_log`, `re_tasks`, `re_notifications` and `storage.objects` will often have real activity. Zero in `re_cron_runs` is the decisive result for the recorded jobs (every recorded job inserts a row there first). For anything else that is non-zero, run the drill-down at the bottom and see whether a person or the system made the row.

```sql
-- READ-ONLY. Paste into the Supabase SQL editor on PRODUCTION and run. It only counts rows.
-- Incident window (the process existed between these two instants):
--   t0 = 2026-12-20 06:10:38.490 UTC = 07:10:38.490 Lagos   the command was issued
--   t1 = 2026-12-20 06:12:47.486 UTC = 07:12:47.486 Lagos   the task was stopped (confirmed gone by 06:12:52 UTC)
-- The second count widens the window by 30 seconds each side, to absorb clock differences.
-- A row counts when ANY timestamp column of the table falls inside the window (created, updated, sent, deleted...).
-- Date-only columns (due_date and the like) are not timestamps and are not counted.
-- A non-zero count is not proof the incident wrote it: real users work in the same minutes. Look at the rows
-- (drill-down at the end) and ask whether a person or the system made them.
with w as (
  select timestamptz '2026-12-20 06:10:38.490+00' as t0,
         timestamptz '2026-12-20 06:12:47.486+00' as t1,
         interval '30 seconds' as pad
),
watch(sch, tbl, written_by) as (values
    ('public', 're_cron_runs', 'B E M C O V: the first write of every recorded run (start row)'),
    ('public', 're_audit_log', 'B M C (and every user action)'),
    ('public', 're_client_errors', 'any job failure filed as a server error (and user-side errors)'),
    ('public', 're_notifications', 'B (overdue alerts, buyer reminders, finance agent) M C A(digest)'),
    ('public', 're_messages', 'no job writes it (buyer chat only); checked because you asked'),
    ('public', 're_admin_actions', 'B (subscription status sync) and operator actions'),
    ('public', 're_subscriptions', 'B (subscription status sync)'),
    ('public', 're_subscription_changes', 'B (subscription status sync)'),
    ('public', 're_ai_briefs', 'B (the daily brief; document and market-intel agents amend it)'),
    ('public', 're_ai_conversations', 'B (proactive insight)'),
    ('public', 're_ai_feedback', 'none by a job (user ratings); checked for completeness'),
    ('public', 're_ai_proactive_insights', 'B'),
    ('public', 're_ai_usage', 'B V (OpenAI usage counter)'),
    ('public', 're_sentiment_cache', 'B (sentiment reads)'),
    ('public', 're_agent_actions', 'B (the five agents: every attempted or skipped action)'),
    ('public', 're_market_intel_reports', 'B (market intelligence agent)'),
    ('public', 're_installment_schedule', 'B E (pending -> overdue)'),
    ('public', 're_installment_plans', 'B (tenancy renewal sweep only files tasks; plan edits are user actions)'),
    ('public', 're_payment_promises', 'B E (promise kept / broken)'),
    ('public', 're_reservations', 'B E (escalation stage), B (collections agent)'),
    ('public', 're_payments', 'B (end-of-retention anonymisation clears the payer name)'),
    ('public', 're_action_outcomes', 'B M C (records sends, closes no_response)'),
    ('public', 're_decision_ledger', 'B (closes stale entries)'),
    ('public', 're_tasks', 'B E M C O V (tasks filed by the sweeps, agents, reconciliation, fallbacks)'),
    ('public', 're_contractor_payments', 'B (pending -> overdue)'),
    ('public', 're_project_health', 'B'),
    ('public', 're_payment_stress_snapshots', 'B (daily snapshot and pruning)'),
    ('public', 're_forecasts', 'B (forecast; sales forecast reads)'),
    ('public', 're_forecast_snapshots', 'B (1st of the month only)'),
    ('public', 're_recovery_playbook', 'B (Mondays only)'),
    ('public', 're_developer_dna', 'B (Mondays only)'),
    ('public', 're_reconciliation_runs', 'B (Paystack reconciliation)'),
    ('public', 're_reconciliation_items', 'B (Paystack reconciliation)'),
    ('public', 're_scheduled_messages', 'M (sends due messages, marks them sent or failed)'),
    ('public', 're_campaigns', 'C (sends due campaigns)'),
    ('public', 're_campaign_deliveries', 'C'),
    ('public', 're_push_notifications', 'B (push to staff, only if VAPID keys are set)'),
    ('public', 're_push_subscriptions', 'B (a dead subscription is removed)'),
    ('public', 're_portal_notifications', 'B M (buyer portal notices)'),
    ('public', 're_documents', 'B (document agent, expiry sweep, anonymisation)'),
    ('public', 're_escrow_documents', 'B (anonymisation clears stored paths)'),
    ('public', 're_approval_requests', 'B (prospect retention reviews, erasure bookkeeping)'),
    ('public', 're_inquiries', 'B (retention review marks)'),
    ('public', 're_inquiry_stage_events', 'B (retention review marks)'),
    ('public', 're_customers', 'B (anonymisation, sentiment)'),
    ('public', 're_org_settings', 'B O V (agent / job markers kept per workspace)'),
    ('public', 're_velocity_snapshots', 'V'),
    ('public', 're_velocity_recommendations', 'V'),
    ('public', 're_velocity_decisions', 'V'),
    ('public', 're_velocity_narrations', 'V'),
    ('public', 'team_members', 'B (an expired invitation link is wiped)'),
    ('public', 're_branch_access_grants', 'B (an expired invitation link is wiped)'),
    ('public', 're_platform_alerts', 'A (needs migration 135)'),
    ('public', 're_alert_deliveries', 'A (needs migration 135)'),
    ('public', 're_process_starts', 'server boot only (needs migration 135)'),
    ('storage', 'objects', 'B (PDFs, backup ZIPs, anonymisation deletes); a deletion leaves no row to count')
),
cols as (
  select wt.sch, wt.tbl, c.column_name as col,
         case when c.data_type = 'timestamp with time zone' then format('%I', c.column_name)
              else format('(%I at time zone ''UTC'')', c.column_name) end as ex
  from watch wt
  join information_schema.columns c
    on c.table_schema = wt.sch and c.table_name = wt.tbl
   and c.data_type in ('timestamp with time zone', 'timestamp without time zone')
),
conds as (
  select c.sch, c.tbl,
         string_agg(format('%s between %L::timestamptz and %L::timestamptz', c.ex, w.t0, w.t1), ' or ' order by c.col) as cond_exact,
         string_agg(format('%s between %L::timestamptz and %L::timestamptz', c.ex, w.t0 - w.pad, w.t1 + w.pad), ' or ' order by c.col) as cond_pad
  from cols c cross join w
  group by c.sch, c.tbl
),
counted as (
  select wt.sch, wt.tbl, wt.written_by,
         exists (select 1 from information_schema.tables t where t.table_schema = wt.sch and t.table_name = wt.tbl) as present,
         cd.cond_exact,
         case when cd.cond_exact is null then null else
           (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from %I.%I where %s', wt.sch, wt.tbl, cd.cond_exact), false, true, '')))[1]::text::int end as n_exact,
         case when cd.cond_pad is null then null else
           (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from %I.%I where %s', wt.sch, wt.tbl, cd.cond_pad), false, true, '')))[1]::text::int end as n_pad
  from watch wt left join conds cd on cd.sch = wt.sch and cd.tbl = wt.tbl
),
hits as (
  select c.sch, c.tbl, c.col,
         (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from %I.%I where %s between %L::timestamptz and %L::timestamptz',
            c.sch, c.tbl, c.ex, w.t0 - w.pad, w.t1 + w.pad), false, true, '')))[1]::text::int as n
  from cols c cross join w
)
select (ct.sch || '.' || ct.tbl) as "table",
       case when not ct.present then 'NOT IN THIS DATABASE'
            when ct.cond_exact is null then 'no timestamp column'
            when coalesce(ct.n_pad, 0) > 0 then 'LOOK AT THESE ROWS'
            else 'clean' end as status,
       ct.n_exact as rows_in_window,
       ct.n_pad as rows_in_window_plus_30s,
       (select string_agg(h.col || ' (' || h.n || ')', ', ' order by h.col) from hits h
         where h.sch = ct.sch and h.tbl = ct.tbl and h.n > 0) as columns_that_matched,
       ct.written_by
from counted ct
order by (coalesce(ct.n_pad, 0) > 0) desc, (not ct.present), ct.sch, ct.tbl;

-- DRILL-DOWN (run separately if a table above says LOOK AT THESE ROWS). Example for re_cron_runs, the decisive one:
--   select job_name, started_at, finished_at, orgs_processed, errors from public.re_cron_runs
--   where started_at between timestamptz '2026-12-20 06:10:08+00' and timestamptz '2026-12-20 06:13:17+00' order by started_at;
-- Any other table: select * from public.<table> where <matched column> between timestamptz '2026-12-20 06:10:08+00'
--   and timestamptz '2026-12-20 06:13:17+00' limit 50;
```

**What a deletion looks like:** none of this can see rows that were *removed* (the prune RPCs, the anonymise function's file deletions). Those only run in the 07:00 job. If `re_cron_runs` shows no `daily_brief` or `sales_velocity_snapshot` row in the window, none ran.

## 6. Anything outside the database

| Channel | Could this process have done it? | Why | How to check |
|---|---|---|---|
| Email, platform account (Resend) | **No** | `.env` has no `RESEND_API_KEY`; no tick fired | Resend dashboard, Emails log, 06:10 to 06:13 UTC |
| Email, a workspace's own Resend key | **No** | the key is stored encrypted and `.env` has no `CREDENTIALS_ENCRYPTION_KEY`, so it cannot be read (the send would be recorded `failed`) | SQL above (`re_notifications`, status `sent` in the window); each workspace's own Resend log |
| SMS (Termii, workspace keys only) | **No** | same | `re_notifications`, channel `sms`; Termii dashboard |
| WhatsApp (Meta, workspace credentials only) | **No** | same, plus a clearance check per message | `re_notifications`, `re_agent_actions`; WhatsApp Manager message log per number |
| Push notifications | **No** | `.env` has no VAPID keys | `re_push_notifications` |
| OpenAI | **No** | `OPENAI_API_KEY` is empty in `.env` (the brief falls back to rules) | platform.openai.com usage for the production key, 06:10 to 06:13 UTC; `re_ai_usage` |
| Paystack | **No** | `PAYSTACK_SECRET_KEY` is empty; workspace keys are unreadable | Paystack dashboard, API logs; `re_reconciliation_runs` |
| Health-check ping | **No** | `HEALTHCHECK_PING_URL` is not set | n/a |
| Supabase Storage (files created or removed) | **No** | no tick | the `storage.objects` row in the SQL; Supabase Dashboard, Logs, Storage logs for deletions |
| Any request to Supabase at all | **At import: none** (the probe saw no connection attempt). After import: only at a tick | no tick | Supabase Dashboard, Logs Explorer, API gateway logs, 06:10:38 to 06:12:47 UTC: look for requests from this PC's address (the production server's address will also appear and is normal) |
| Files on this PC | **No** | import writes nothing (probe) | n/a |

The "No"s for email, SMS, WhatsApp, OpenAI, Paystack and push rest on the `.env` having none of those keys. I read that file by presence only (no values printed). It was last modified on 2026-07-28, so it is the same file the process read.

## 7. Evidence and what I did not verify

Used: the Batch I session transcript (tool-call and result timestamps), the task's output file, `bf9v1dzte.output`, file times, `src/jobs/daily.js`, `src/config/env.js`, `server.js`, node-cron 4.6.0 and dotenv 16.6.1 sources, a static scan of the 94 loaded modules, an import probe with network blocked and node-cron stubbed, and PGlite for the SQL.

Not verified:
- Any database state. I did not connect to production or staging. Section 5 is the verification.
- That the process wrote nothing at import beyond the connection-less construction of Supabase clients (the probe says so, but under `.env.staging` values with the database address pointed at a dead local port, not under the production `.env`. Import code does not branch on those values).
- Anything you ran yourself in a terminal outside these sessions.
- The exact spawn instant: it is between 06:10:38.5Z and about 06:10:40.8Z. I used the earlier one.

---

# Part 2. The fix

Done on 2026-12-20. No commit, no migration, CLAUDE.md untouched, `sp.html` and `site/` untouched. Every run below was against staging or against no database at all.

## 8. What was wrong

Three things lined up. Any one of them removed would have prevented the incident.

1. **Importing the module started the jobs.** `src/jobs/daily.js` ended with a bare `start();`, so `require('./src/jobs/daily')` registered nine node-cron schedules. A second door existed: `platformAlerts.scheduledJobs()` requires the module lazily, so anything that called it in a process that had not loaded the jobs started them too.
2. **The only brake was an opt-out nobody had set.** `RE_DISABLE_CRON` was read once, when `env.js` loaded, and compared with exactly `'true'`. The local `.env` has the variable empty, so the default was "run".
3. **`env.js` always read `./.env`.** It called `dotenv.config()` with no path, so `DOTENV_CONFIG_PATH` was ignored by the application itself (only the `dotenv/config` preload honours it). Every "staging" harness therefore also loaded the production `.env` underneath the staging one and took any key the staging file lacked.

## 9. What changed

| File | Change |
|---|---|
| `src/config/jobGuard.js` (new) | Pure policy, no `env.js`, no side effects. `jobsStartRefusal()` decides who may start jobs; `flagOn()` parses the switch; `launchWarning()` flags the one allowed-but-suspect case. |
| `src/jobs/daily.js` | The bottom-of-file `start();` is gone. `start({ entryPoint })` asks the guard first. Exports unchanged. |
| `server.js` | `if (require.main === module) jobs.start({ entryPoint: __filename })`. This is the only call to `start()` in the codebase. |
| `src/config/env.js` | Reads `DOTENV_CONFIG_PATH` when set (and then reads only that file). `cron.disabled` uses the same fail-safe parse as the guard. |
| `src/test/cron.test.js` (new) | 48 tests. Registered as the `cron` suite in `scripts/run-tests.js` and as `npm run test:cron`. |
| `src/test/support/cronProbe.js`, `importSweep.js` (new) | Test-only: a preload that records (and stubs) cron, network, file writes and child processes, and a script that requires every module in one process. |
| `src/test/logic.test.js` | One existing assertion updated: the list of suites `npm test` runs now includes `cron`; also asserts `test:cron` exists. |
| `scripts/run-tests.js`, `package.json` | `cron` suite and `test:cron` script. |
| `.env.example` | The `RE_DISABLE_CRON` comment now says what the switch means. |
| `reports/cron-incident-report.md` | This report. |

## 10. How it behaves now

- **Requiring any module starts nothing.** Not `jobs/daily.js`, not `platformAlerts` and its lazy require, not any of the 186 modules under `src/`.
- **Only `server.js` can start jobs, and only as the entry point.** `start()` compares the caller's `entryPoint` with the resolved path of the repo's `server.js`. Requiring `server.js` from another script boots the app and starts no job. The entry point is not a config value, so setting an environment variable cannot make a script a job host.
- **`RE_DISABLE_CRON` stops every start.** `true`, `1`, `yes`, `on` in any case, read when `start()` is called. A typo cannot leave jobs on by accident in the other direction either: `false`, `0`, `no`, empty and unset all mean "not disabled", which is the default.
- **Anyone else who calls `start()` is refused out loud.** It throws `[re-daily] refusing to start: scheduled jobs start only from server.js, and the caller is <who>.` and, if the process loaded the production database configuration, adds a sentence saying so. With the switch on, the same caller gets a quiet `null` (an off switch is not a mistake).
- **The real server on a developer machine against production draws a warning, not a block.** `NODE_ENV` other than `production` with the production project in `SUPABASE_URL` prints `[re-daily] WARNING: starting scheduled jobs against the PRODUCTION database ...`. I did not block it: whether `npm start` against production should be refused is your call (see Parked).
- **A staging run now reads only its own env file.** With `DOTENV_CONFIG_PATH` set, `env.js` loads that file and not `./.env`.

## 11. Tests

`npm test` now runs 8 suites. All pass: **4,133 checks** (syntax 252, logic 1,606, funnel 87, velocity 68, brand 66, plans 120, cron 48, schema 1,886).

The cron suite, by section:

| § | Tests | What it proves |
|---|---|---|
| 1 | 9 | The guard's policy as a pure function: who may start, what counts as "on", the refusal wording, the warning, and that the detector used by the other sections is not vacuous. |
| 2 | 8 | Importing starts nothing: `jobs/daily.js` under a replica of the incident (a `./.env` naming production, switch empty, network blocked), with the switch unset, `true` and `false`; the lazy door through `platformAlerts.scheduledJobs()`; and a sweep that requires **every** module under `src/` in one process (186 files, found on disk so a new module is covered): no cron call, no connection, no file written, no live timer, and the process exits by itself. |
| 3 | 18 | `start()` matrix: six "on" spellings, four "off" ones, read at call time, refusals for no entry point / a script / a job module, a local database still refuses, quiet `null` when switched off, warning, double start registers once. |
| 4 | 6 | `server.js` still starts the same jobs: `buildSchedule()` equals a golden list captured **before** the change (keys, job names, expressions, timezone, overlap options), and a real `server.js` boot registers those nine schedules in that order; with `RE_DISABLE_CRON` = `true`/`True`/`1` it boots and registers none; requiring it from another script starts none. |
| 5 | 4 | `env.js` with `DOTENV_CONFIG_PATH` reads that file and not `./.env`; with nothing set it reads `./.env`; real environment wins; a missing file reads nothing. |
| 6 | 3 | Tripwires: no top-level `start()` in `daily.js`, `server.js` is the only caller, nothing else names an entry point. |

The tests run in child processes whose working directory is a temp folder (so the repo's production `.env` is never read), with a dead-port database address and node-cron stubbed. A server boot test uses `NODE_ENV=production` and blocks every non-local connection.

**Mutation check.** I put a working auto-start back at the bottom of `daily.js` (one that passes the guard): 12 of the 48 tests failed, including the incident replica, the lazy door, the sweep and the server-import test. I restored the file byte for byte (hash compared).

**The golden list.** Nine schedules, all `Africa/Lagos`: brief `0 7 * * *`; post-cutoff sweep `5 18 * * *`; scheduled messages `0 * * * *` (no overlap); scheduled campaigns `0 * * * *` (no overlap); outright pay-by evening `5 18 * * *`; outright pay-by morning `0 7 * * *`; sales velocity `30 7 * * *` (no overlap); platform alerts `*/5 * * * *` (no overlap); platform alerts digest `30 8 * * *`. It is the list that was registered when the incident ran, so "the same jobs as before" is checked against what actually ran, not against the new code.

## 12. Import-time side effects in every other module

Method: required all 186 non-test modules under `src/` in one process, with node-cron replaced by a recorder, all network connections, file writes and child processes blocked and recorded, and timers counted. Run before the change (baseline) and again as test §2 after it.

| Finding | Before | After | Verdict |
|---|---|---|---|
| node-cron schedules | 9, from `jobs/daily.js` only | 0 | **Fixed** |
| Network connections, file writes | none | none | Clean |
| Child process: `execSync('git rev-list --count HEAD')` at import in `src/routes/auth.js` | present | present | Parked, Low. Read-only; the sweep test names it as the one allowed case, so a second one fails the test. |
| `setInterval` in route modules (express-rate-limit's in-memory store) | present, unref'd | same | Parked, Info. They do not keep a process alive and do nothing but expire in-memory counters. |

Scripts: `scripts/*.js` are programs, not modules. None requires `jobs/daily.js` or `server.js`, and the only one a test requires (`run-tests.js`) is guarded by `require.main`.

## 13. How tests and scripts load env

- **The five unit suites** (`logic`, `funnel`, `velocity`, `brand`, `plans`) set `SUPABASE_URL` to a local address and `RE_DISABLE_CRON=true` by hand before requiring anything, then `env.js` still loads `./.env`, but dotenv never overrides a value already set, so the production URL is not used. They are safe unless a shell has `SUPABASE_URL` exported already (Parked, Low).
- **The staging harnesses** (`tests/e2e/*`, `scripts/append-only-verify.js`, `scripts/site/demo.js`) spawn `node -r dotenv/config server.js` with `DOTENV_CONFIG_PATH=.env.staging`, `RE_DISABLE_CRON=true`, port 4001, and refuse to run against the production project. They start the server as the entry point, so the jobs are allowed to start and the switch is what stops them. That is unchanged and now also covered by test §4.
- **`env.js` fix has a side effect on those harnesses, in the good direction.** Until now they also loaded the production `.env` underneath: any key the staging file lacks was taken from production. `.env.staging` has no `CREDENTIALS_ENCRYPTION_KEY`, VAPID keys, `HEALTHCHECK_PING_URL` or `ADMIN_NOTIFY_EMAIL`, so staging runs were using production's. They no longer do. The one harness that needs an encryption key (`waHarness.js`) generates its own; I list the others under "Staging runs".

## 14. Staging runs

Staging only: `.env.staging`, own server on port 4001, `RE_DISABLE_CRON=true`, each harness refuses to start against the production project and tears down through the admin API. None of them requires `jobs/daily.js` directly; they start `server.js` as the entry point, which is the one door that is still allowed to start jobs (the switch is what stops them).

| Harness | Result | Note |
|---|---|---|
| `npm run e2e` (payment flow, real browser) | **3 of 5 runs passed all steps; 2 failed at step 5** | Both failures: the browser submitted `amount: 5.000000000000001e+26` and the API answered 500. Same value both times. Parked #1 and #2. Every failed run tore down cleanly. |
| `npm run e2e:race` | **6 of 6 rounds passed** | One 201 and one 400 per round, one payment row each. |
| `tests/e2e/velocity.js` | **Aborted in setup: 2 passed, 0 failed** | Stale harness (closure reason, migration 125), Parked #3. It never reached its job step. Teardown: 11 accounts deleted, leftover check clean. |
| `tests/e2e/plans.js` | **278 passed, 0 failed, 2 not verified** | Teardown: 9 accounts deleted, leftover check clean. |
| `receipt-burst.js`, `inquiries.js`, `brand-portal.js` | **Not run** | Staging answered about 5 s per call today, and `plans` alone took 39 minutes. I stopped the runner script between harnesses rather than interrupt one. None touches job startup. |

All 8 harness runs started a server through `server.js` and every one came up healthy, with the switch on. I do not have the servers' full logs (the harnesses print only a tail), so I did not use "no `[re-daily]` line" as evidence; the proof that the switch stops the jobs is cron test §4, and that no job ran on staging is the last-run date in section 15. The one failure that is not explained (Parked #1) happens in the browser, before any server code runs.

## 15. Staging is clean afterwards

Checked through the app's own admin API on a temporary staging server (own port, a throwaway admin secret that was never printed or written; the staging address was checked against the production project first). No direct database connection.

| Check | Result |
|---|---|
| Users on staging | **0** |
| Workspaces | **0** |
| Buyers, payments (platform-wide counts) | **0**, **0** |
| Accounts matching any test pattern (`e2e-`, `velocity`, `plans`, `@example.com`) | **0** |
| Last scheduled-job run recorded on staging | **2026-12-09 01:00 UTC** (`scheduled_messages`), eleven days before this session. No job ran on staging today. |
| Ports 4001 and 4002 | Free (no listener); the one harness still running when I stopped the runner finished and tore itself down before I checked |

Each harness also ran its own leftover check on teardown (velocity: "nothing remains in users, the test group or 25 workspace tables"; plans: "no account, workspace or plan record of this run remains"). Storage objects the app's own teardown removes (`storage_removed`) were reported as removed, with none failed, in the runs I read. I did not list the Storage buckets themselves.

## 16. Outside the brief

Small additions I made on my own judgement. Each is reversible and has a test.

1. **`env.js` honours `DOTENV_CONFIG_PATH`.** Not asked for, but it is cause 3 of the incident and the reason staging runs carried production keys. Side effect: staging harnesses stop inheriting production's `CREDENTIALS_ENCRYPTION_KEY`, VAPID keys, `HEALTHCHECK_PING_URL` and `ADMIN_NOTIFY_EMAIL`.
2. **The switch is parsed fail-safe.** `1`, `yes`, `on` and any capitalisation of `true` now disable the jobs. Before, only the exact string `true` did, so `RE_DISABLE_CRON=1` or `True` silently left jobs on.
3. **A warning when the real server runs on a developer machine against production.** A warning, not a block (see Parked).
4. **`require.main === module` in `server.js`.** Requiring `server.js` from a script (as the tests do) now boots the app and starts no job.
5. **`.env.example`** comment for the switch.
6. **One existing test edited**: `logic.test.js` lists the suites `npm test` runs; `cron` is now in it.
7. **The "before" baseline was taken with node-cron stubbed, the network blocked and a dead-port database address**, not literally with `RE_DISABLE_CRON=true`: with the switch on, the old code would have registered nothing and the baseline would have shown nothing. With the stub, the old code's nine registrations were recorded and nothing real could start.

## 17. CLAUDE.md needs these updates (not made: you said not to touch it)

- **Layout**: `jobs/daily.js` line should say it starts nothing when required, and that `server.js` starts it. Add `config/jobGuard.js` (pure: who may start jobs) and `test/support/` (`cronProbe.js`, `importSweep.js`).
- **Deployment table**: `RE_DISABLE_CRON` accepts `true`, `1`, `yes`, `on` (any case), is read when jobs start, and should be set on any developer machine whose `.env` points at production. Add `DOTENV_CONFIG_PATH` (read by `env.js` and by the `dotenv/config` preload; when set, `./.env` is not read).
- **Testing**: add `npm run test:cron` and the `cron` suite to the `npm test` list. In the Staging paragraph, the sentence about values "already in the environment win" stays true; add that a staging run no longer reads `./.env` at all.
- **Known gaps**: add the Parked items below that you agree with.

## 18. Parked

Not fixed, per your standing instruction. Severity is my reading.

| # | Severity | What |
|---|---|---|
| 1 | **Medium** | **The Record payment form sent an amount of `5.000000000000001e+26` in 2 of 5 staging runs of `npm run e2e`** (step 5, a Playwright-driven browser typing `500000`). That number is exactly what the form's `Math.round(x * 100) / 100` makes of the string `5e26`, so the amount field held `5e26` at submit. Cause unknown; I did not reproduce it outside the harness. It cannot come from the cron change (no frontend or payment code touched), and the same harness passed 13 of 13 steps in Batch I. The server refused it, so no money was recorded. Worth an owner's hour: a number input accepts the letter `e`. |
| 2 | Low | `POST /payments/:scheduleId/record` answers **500 "Something went wrong"** instead of 400 for an absurd amount (about ₦9.2e16 and up). The route checks only "finite and above zero", and `re_record_manual_payment` casts `round(p_amount * 100)::bigint` before it reaches the balance check. Inferred from migration 094 and the 500 in item 1, not confirmed from a server log line. No row is written. |
| 3 | Low | `tests/e2e/velocity.js` is stale: its setup completes a reservation that has money on it without a reason, which the closure rule (migration 125, `reservationClosureService`) now rejects with `CLOSE_REASON_REQUIRED`. The run aborts after 2 checks. Test-only. |
| 4 | **Medium** | `npm start` on a developer machine with the local `.env` (production) **still starts the production jobs**, now with a warning. Whether to refuse outright when `NODE_ENV` is not `production` and the database is the production project is a product call. Until then, **put `RE_DISABLE_CRON=true` in your local `.env`** (I did not edit `.env`). |
| 5 | Medium | `scripts/backfill-credit-scores.js` writes to every workspace of whatever database `.env` names, with no confirmation gate. `regenerate-payment-stress.js` has one (`RE_REGEN_CONFIRM`). Idempotent, but it is an unguarded production write. |
| 6 | Low | `.env.staging` leaves `RE_DISABLE_CRON` empty, so a staging server started by hand without the flag schedules the jobs against staging. The harnesses pass it explicitly. |
| 7 | Low | Each of 10 e2e/scripts repeats the production project ref as its own literal (`PROD_REF`), and `jobGuard.js` is an 11th copy. One shared constant would stop them drifting. |
| 8 | Low | The five unit suites use `process.env.SUPABASE_URL \|\| 'http://localhost:54321'`. A shell that already exports the production URL would be used instead. |
| 9 | Low | `platformAlerts` reports `cron_enabled` from the flag, not from whether jobs are actually registered, so it would say "on" in any process that is not the server. Only the server calls it today. |
| 10 | Low | If a host ever wraps `server.js` (requires it instead of running it), the app boots and no job starts. `render.yaml` runs `node server.js`, so today's deploy is unaffected. |
| 11 | Low | `src/routes/auth.js` runs `execSync('git rev-list --count HEAD')` at import. Read-only; a test allow-lists it and fails if another appears. |
| 12 | Info | Route modules create express-rate-limit `setInterval`s at import. Unref'd, in-memory. |

## 19. Not verified

- **Any database state.** I never connected to production or staging directly. The SQL in section 5 has been checked in PGlite against all 135 migrations, in a read-only transaction, and has not been run on Supabase. Section 6 (anything outside the database) still needs the checks it lists.
- **The exact spawn instant** of the incident process: between 06:10:38.5Z and about 06:10:40.8Z. I used the earlier one.
- **Render.** I did not deploy. `render.yaml` starts `node server.js`, so the entry-point check holds there; I ran a real `node server.js` boot on this Windows machine. The Linux branch of the path comparison (case-sensitive) is covered by the pure function's logic, not run on Linux.
- **Harnesses I did not run**: `scripts/append-only-verify.js` and `scripts/site/demo.js` (they write to staging in ways I did not want to add), `npm run smoke` (writes rows), `e2e:pdf`, the WhatsApp harnesses, and the Playwright specs.
- **Anything you ran yourself** in a terminal outside these sessions.
