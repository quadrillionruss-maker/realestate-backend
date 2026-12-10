// forecastService.js — AI sales forecasting (SECTION 6).
//
// Same shape as aiBrief.js, deliberately: gather real numbers → ask the
// model to reason over them inside a strict JSON schema → fall back to a
// deterministic, rule-based projection when there is no OPENAI_API_KEY or
// the model call fails → store the result either way, marked with which
// kind it is (re_forecasts.generated_by). Buyer and project identities never
// reach OpenAI — see sanitizeStateForModel — the same customer_ref /
// project_ref token convention aiBrief.js uses, resolved back afterward.
//
// Cached 24 hours (getOrGenerateForecast) — a forecast built from the same
// day's numbers would not meaningfully change on a second call an hour
// later, and the owner's Regenerate button is the explicit override for
// "I just changed something and want a fresh read."
//
// ── TWO FORECASTS LIVE IN THIS FILE, AND THEY ANSWER DIFFERENT QUESTIONS ────
// Everything above the "PREDICTIVE REVENUE INTELLIGENCE" banner is the AI sales
// forecast (Reports → "AI sales forecast"): completion dates, default risks,
// recommended actions. Below the banner is the rule-based cash-collections
// model behind #/intelligence — transparent, no model call, with scenarios,
// snapshots and an accuracy record. The AI card's own "next 3 months of
// collections" tiles were replaced by a link to the second one, so there is
// only ever one collections projection on screen.
const env = require('../config/env');
const { supabaseAdmin } = require('../middleware/orgContext');
const { lagosToday, overdueThroughDate, isOpenPastDue: rowIsOpenPastDue, isLiveReceivable, overdueKobo } = require('./overdueService');
const {
  tier: creditTier, assessDefaultRisk, computeFromHistory: computeCreditHistory,
} = require('./creditScoreService');
const { HIGH_RISK_THRESHOLD } = require('./defaultRiskService');
const { STAGES } = require('./escalationService');
const { toKobo, toNaira } = require('../utils/money');
const { fetchAllPages } = require('./simpleImportService');
const escrow = require('./escrowService');
const { lagosDateOf, lagosMonthOf, lagosDayStartInstant } = require('../utils/lagosTime');

const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
const MODEL = env.openai.briefModel;
const REQUEST_TIMEOUT_MS = 45_000;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
// A candidate list, not the whole buyer book — token budget, and a buyer
// with a perfect record and nothing overdue is not a "risk" worth asking a
// model to rank.
const MAX_RISK_CANDIDATES = 25;
const RISK_RANK = { high: 0, medium: 1, low: 2 };

const round2 = (value) => Math.round(Number(value) * 100) / 100;
const asArray = (value) => (Array.isArray(value) ? value : value ? [value] : []);
const firstPlan = (reservation) => asArray(reservation.re_installment_plans).find((p) => p.status === 'active') || null;

const FORECAST_SCHEMA = {
  name: 'sales_forecast',
  strict: true,
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['projected_collections_3mo', 'project_completions', 'default_risks', 'recommended_actions'],
    properties: {
      projected_collections_3mo: {
        type: 'object',
        additionalProperties: false,
        required: ['month_1', 'month_2', 'month_3', 'reasoning'],
        properties: {
          month_1: { type: 'number', description: 'Projected total collections, next calendar month, in Naira' },
          month_2: { type: 'number' },
          month_3: { type: 'number' },
          reasoning: { type: 'string' },
        },
      },
      project_completions: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['project_ref', 'projected_completion_date', 'reasoning'],
          properties: {
            project_ref: { type: 'string', description: 'The exact project_ref token from the data, e.g. PROJECT_2.' },
            projected_completion_date: { type: ['string', 'null'], description: 'YYYY-MM-DD, or null if collection rate is 0 and a date cannot be projected' },
            reasoning: { type: 'string' },
          },
        },
      },
      default_risks: {
        type: 'array',
        description: 'Up to 5, ranked worst first',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['customer_ref', 'risk_reason'],
          properties: {
            customer_ref: { type: 'string', description: 'The exact customer_ref token from the data, e.g. BUYER_3.' },
            risk_reason: { type: 'string' },
          },
        },
      },
      recommended_actions: {
        type: 'array',
        items: { type: 'string' },
        description: 'Concrete, prioritized actions to accelerate collections',
      },
    },
  },
};

// ── State gathering ─────────────────────────────────────────────────────────
async function gatherForecastState(orgId, now = new Date()) {
  const today = lagosToday(now);
  const twelveMonthsAgo = new Date(Date.parse(today) - 365 * 86_400_000).toISOString().slice(0, 10);
  const sixMonthsAgo = new Date(Date.parse(today) - 182 * 86_400_000).toISOString().slice(0, 10);
  const sixtyDaysAgo = new Date(Date.parse(today) - 60 * 86_400_000).toISOString().slice(0, 10);

  const [projectsRes, reservationsRes, paymentsRes, customersRes] = await Promise.all([
    supabaseAdmin.from('re_projects')
      .select('id, name, status, total_units')
      .eq('organization_id', orgId)
      .eq('status', 'active'),
    supabaseAdmin.from('re_reservations')
      .select(`
        id, status, customer_id,
        re_units!inner(project_id, list_price),
        re_installment_plans(id, status, total_amount,
          re_installment_schedule(id, amount_due, status, due_date, paid_at))
      `)
      .eq('organization_id', orgId)
      .neq('status', 'cancelled'),
    supabaseAdmin.from('re_payments')
      .select('amount, paid_at, schedule_id')
      .eq('organization_id', orgId)
      // The instant that Lagos day begins — a bare date would be read as
      // midnight UTC (01:00 Lagos).
      .gte('paid_at', lagosDayStartInstant(twelveMonthsAgo))
      .is('voided_at', null),
    supabaseAdmin.from('re_customers')
      .select('id, full_name, credit_score, escalation_stage:re_reservations(escalation_stage)')
      .eq('organization_id', orgId),
  ]);
  for (const r of [projectsRes, reservationsRes, paymentsRes, customersRes]) {
    if (r.error) throw r.error;
  }

  // ── Per-project pipeline + collection rate ────────────────────────────────
  const projectRef = new Map();
  const nameByProjectRef = new Map();
  function refForProject(id, name) {
    if (!id) return null;
    let ref = projectRef.get(id);
    if (!ref) {
      ref = `PROJECT_${projectRef.size + 1}`;
      projectRef.set(id, ref);
      nameByProjectRef.set(ref, name || 'Unnamed project');
    }
    return ref;
  }
  for (const p of projectsRes.data || []) refForProject(p.id, p.name);

  // schedule_id → project_id, so payments (which only carry schedule_id) can
  // be attributed to a project without a second round trip per row.
  const scheduleToProject = new Map();
  const scheduleToCustomer = new Map();
  const projectStats = new Map(); // project_id -> { contracted, collected6mo:[], remaining, overdue }
  for (const p of projectsRes.data || []) {
    projectStats.set(p.id, { contracted: 0, remaining: 0, overdue: 0, monthly: new Map() });
  }

  let orgOverdueAmount = 0;
  let dueEvents = 0;
  let overdueEvents = 0;

  for (const reservation of reservationsRes.data || []) {
    const projectId = reservation.re_units?.project_id;
    const plan = firstPlan(reservation);
    const stats = projectStats.get(projectId);
    // An outright purchase carries no installment plan at all — its
    // contracted value is the unit's own list_price, same fallback
    // groupService.js's contracted-value roll-up already uses.
    if (stats) stats.contracted = round2(stats.contracted + Number(plan?.total_amount || reservation.re_units?.list_price || 0));

    for (const row of plan?.re_installment_schedule || []) {
      scheduleToProject.set(row.id, projectId);
      scheduleToCustomer.set(row.id, reservation.customer_id);

      if (row.status === 'overdue') {
        orgOverdueAmount = round2(orgOverdueAmount + Number(row.amount_due || 0));
        overdueEvents += 1;
        dueEvents += 1;
        if (stats) stats.overdue = round2(stats.overdue + Number(row.amount_due || 0));
      } else if (row.status === 'paid') {
        dueEvents += 1;
      }
      if ((row.status === 'pending' || row.status === 'overdue') && stats) {
        stats.remaining = round2(stats.remaining + Number(row.amount_due || 0));
      }
    }
  }

  const monthlyOrgCollections = new Map(); // 'YYYY-MM' -> amount, last 12 months
  for (const payment of paymentsRes.data || []) {
    // The Lagos month and day of the payment (see lagosDateOf above), not the
    // leading characters of its UTC timestamp.
    const month = lagosMonthOf(payment.paid_at) || '';
    monthlyOrgCollections.set(month, round2((monthlyOrgCollections.get(month) || 0) + Number(payment.amount || 0)));

    const projectId = scheduleToProject.get(payment.schedule_id);
    const stats = projectId ? projectStats.get(projectId) : null;
    if (stats && (lagosDateOf(payment.paid_at) || '') >= sixMonthsAgo) {
      stats.monthly.set(month, round2((stats.monthly.get(month) || 0) + Number(payment.amount || 0)));
    }
  }

  const projects = (projectsRes.data || []).map((p) => {
    const stats = projectStats.get(p.id) || { contracted: 0, remaining: 0, overdue: 0, monthly: new Map() };
    const monthsWithData = stats.monthly.size || 1;
    const avgMonthlyCollection = round2(
      [...stats.monthly.values()].reduce((sum, v) => sum + v, 0) / monthsWithData
    );
    return {
      project_ref: refForProject(p.id, p.name),
      status: p.status,
      units_total: p.total_units || 0,
      contracted_value: stats.contracted,
      remaining_balance: stats.remaining,
      overdue_amount: stats.overdue,
      avg_monthly_collection_last_6mo: avgMonthlyCollection,
    };
  });

  // ── Default-risk candidates ────────────────────────────────────────────────
  // A candidate is anyone with EITHER a below-Excellent credit score OR a
  // currently overdue installment — "most likely to default in the next 60
  // days" is a judgment about people already showing a signal, not a guess
  // about buyers with a clean record and nothing due.
  const overdueByCustomer = new Map(); // customer_id -> { count, amount }
  for (const reservation of reservationsRes.data || []) {
    const plan = firstPlan(reservation);
    for (const row of plan?.re_installment_schedule || []) {
      if (row.status !== 'overdue') continue;
      const entry = overdueByCustomer.get(reservation.customer_id) || { count: 0, amount: 0 };
      entry.count += 1;
      entry.amount = round2(entry.amount + Number(row.amount_due || 0));
      overdueByCustomer.set(reservation.customer_id, entry);
    }
  }

  const customerRef = new Map();
  const nameByCustomerRef = new Map();
  function refForCustomer(id, name) {
    if (!id) return null;
    let ref = customerRef.get(id);
    if (!ref) {
      ref = `BUYER_${customerRef.size + 1}`;
      customerRef.set(id, ref);
      nameByCustomerRef.set(ref, name || 'Unknown buyer');
    }
    return ref;
  }

  const candidates = (customersRes.data || [])
    .map((c) => {
      const overdue = overdueByCustomer.get(c.id) || { count: 0, amount: 0 };
      // STAGES is ordered none→reminder→formal_notice→final_notice→legal —
      // the "worst" stage across a buyer's reservations is the one with the
      // highest INDEX in that sequence, not the alphabetically-last string
      // ("reminder" sorts after "legal" and "none" but is the mildest stage
      // there is).
      let worstStageIndex = 0;
      for (const r of asArray(c.escalation_stage)) {
        const idx = STAGES.findIndex((s) => s.key === (r.escalation_stage || 'none'));
        if (idx > worstStageIndex) worstStageIndex = idx;
      }
      const worstStage = STAGES[worstStageIndex]?.key || 'none';
      const tierKey = creditTier(c.credit_score).key;
      return {
        id: c.id,
        full_name: c.full_name,
        credit_score: c.credit_score,
        tier: tierKey,
        // OVERRIDE — a stored credit_score can lag a buyer's most recent
        // overdue installments (see creditScoreService.assessDefaultRisk's
        // own comment for why). Computed here, not left to whichever
        // consumer reads risk_candidates next, so the model prompt and the
        // deterministic fallback both see the same signal.
        risk_level: assessDefaultRisk(overdue.count, tierKey),
        overdue_count: overdue.count,
        overdue_amount: overdue.amount,
        escalation_stage: worstStage,
      };
    })
    .filter((c) => c.credit_score < 80 || c.overdue_count > 0)
    // Worst first: high-risk-override candidates before anyone else, then
    // lowest score, then most overdue amount — so truncating to
    // MAX_RISK_CANDIDATES never drops someone more at-risk than someone
    // kept, even when their stored score hasn't caught up to their overdue
    // installments yet.
    .sort((a, b) => RISK_RANK[a.risk_level] - RISK_RANK[b.risk_level]
      || a.credit_score - b.credit_score || b.overdue_amount - a.overdue_amount)
    .slice(0, MAX_RISK_CANDIDATES)
    .map((c) => ({
      customer_ref: refForCustomer(c.id, c.full_name),
      credit_score: c.credit_score,
      tier: c.tier,
      risk_level: c.risk_level,
      overdue_installments: c.overdue_count,
      overdue_amount: c.overdue_amount,
      escalation_stage: c.escalation_stage,
    }));

  const monthlyCollectionsLast12 = [...monthlyOrgCollections.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, amount]) => ({ month, amount }));

  return {
    today,
    projects,
    overall: {
      total_overdue_amount: orgOverdueAmount,
      // Share of installments that have actually come due and were paid
      // late or are still unpaid — 'pending' rows not yet due count toward
      // neither side, same reasoning as creditScoreService's own ratio.
      default_rate_percent: dueEvents ? Math.round((overdueEvents / dueEvents) * 1000) / 10 : 0,
      monthly_collections_last_12: monthlyCollectionsLast12,
    },
    risk_candidates: candidates,
    nameByProjectRef,
    nameByCustomerRef,
  };
}

// ── Fallback (deterministic, no model) ──────────────────────────────────────
function buildFallbackForecast(state) {
  const recentMonths = state.overall.monthly_collections_last_12.slice(-3);
  const avgRecent = recentMonths.length
    ? round2(recentMonths.reduce((sum, m) => sum + m.amount, 0) / recentMonths.length)
    : 0;

  const addMonths = (dateStr, n) => {
    const d = new Date(`${dateStr}T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() + n);
    return d.toISOString().slice(0, 10);
  };

  return {
    projected_collections_3mo: {
      month_1: avgRecent,
      month_2: avgRecent,
      month_3: avgRecent,
      reasoning: recentMonths.length
        ? `Flat projection from the average of the last ${recentMonths.length} month(s) of actual collections.`
        : 'No recent collection history to project from.',
    },
    project_completions: state.projects.map((p) => ({
      project_ref: p.project_ref,
      projected_completion_date: p.avg_monthly_collection_last_6mo > 0
        ? addMonths(state.today, Math.ceil(p.remaining_balance / p.avg_monthly_collection_last_6mo))
        : null,
      reasoning: p.avg_monthly_collection_last_6mo > 0
        ? `At the last 6 months' average of ₦${p.avg_monthly_collection_last_6mo.toLocaleString('en-NG')}/month against a ₦${p.remaining_balance.toLocaleString('en-NG')} remaining balance.`
        : 'No collections in the last 6 months to project a rate from.',
    })),
    default_risks: state.risk_candidates.slice(0, 5).map((c) => {
      // THE BUG — this text used to read the stored credit_score/tier
      // uncritically, so a buyer with a dozen-plus overdue installments but
      // a score that had not yet been recomputed (see overdueService's own
      // fix) could come out "credit score 100 (Excellent)" right next to a
      // list of the very installments they missed. risk_level is the
      // override: it is HIGH the moment overdue_installments crosses
      // OVERDUE_RISK_OVERRIDE_THRESHOLD, independent of what the score says
      // — see creditScoreService.assessDefaultRisk.
      const riskLevel = c.risk_level || assessDefaultRisk(c.overdue_installments, c.tier);
      const prefix = riskLevel === 'high' ? 'HIGH DEFAULT RISK — ' : '';
      return {
        customer_ref: c.customer_ref,
        risk_reason: c.overdue_installments > 0
          ? `${prefix}${c.overdue_installments} installment(s) currently overdue totalling ₦${c.overdue_amount.toLocaleString('en-NG')}; credit score ${c.credit_score} (${c.tier}).`
          : `Credit score ${c.credit_score} (${c.tier}), no installments currently overdue.`,
      };
    }),
    recommended_actions: [
      state.overall.total_overdue_amount > 0
        ? `₦${state.overall.total_overdue_amount.toLocaleString('en-NG')} is currently overdue across the workspace — prioritize collections calls on the buyers above this week.`
        : 'No installments are currently overdue.',
      state.overall.default_rate_percent > 10
        ? `The overdue rate (${state.overall.default_rate_percent}%) is elevated — consider reviewing payment plan structures for new reservations.`
        : 'The overdue rate is within a normal range.',
    ],
  };
}

// ── Model call ─────────────────────────────────────────────────────────────
function sanitizeStateForModel(state) {
  return {
    today: state.today,
    projects: state.projects,
    overall: state.overall,
    risk_candidates: state.risk_candidates,
  };
}

function resolveRefs(forecast, nameByProjectRef, nameByCustomerRef) {
  return {
    ...forecast,
    project_completions: (forecast.project_completions || []).map(({ project_ref, ...rest }) => ({
      project_name: nameByProjectRef.get(project_ref) || project_ref,
      ...rest,
    })),
    default_risks: (forecast.default_risks || []).map(({ customer_ref, ...rest }) => ({
      customer_name: nameByCustomerRef.get(customer_ref) || 'this buyer',
      ...rest,
    })),
  };
}

async function requestForecastFromModel(state) {
  const promptState = sanitizeStateForModel(state);
  const response = await fetch(OPENAI_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.openai.apiKey}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    body: JSON.stringify({
      model: MODEL,
      response_format: { type: 'json_schema', json_schema: FORECAST_SCHEMA },
      messages: [
        {
          role: 'system',
          content:
            'You are a financial analyst for a Nigerian real estate developer, producing a sales and collections ' +
            'forecast. Currency is Naira (₦). Base every figure strictly on the data given — never invent a ' +
            'project, buyer, amount or date not present in it.\n\n' +
            'Projects are identified by project_ref (e.g. "PROJECT_2") and buyers by customer_ref (e.g. "BUYER_5") ' +
            '— you are not given real names. Use these tokens exactly as given in your output.\n\n' +
            'projected_collections_3mo: extrapolate from monthly_collections_last_12, accounting for any trend ' +
            '(accelerating, flat, or declining) and typical Nigerian seasonal patterns (December/festive-period ' +
            'and January school-fees pressure tend to soften collections; look for that shape in the data rather ' +
            'than assuming it).\n\n' +
            'project_completions: for each project, project when its remaining_balance would be fully collected ' +
            'at its own avg_monthly_collection_last_6mo. If that rate is 0, return null for the date and say why ' +
            'in reasoning.\n\n' +
            'default_risks: choose up to 5 of the given risk_candidates most likely to default in the next 60 ' +
            'days, ranked worst first, using credit_score, overdue_installments/overdue_amount and ' +
            'escalation_stage together — never pick a buyer not present in risk_candidates. Each candidate ' +
            'carries risk_level ("high"/"medium"/"low"), already computed to override a stale credit_score: a ' +
            'buyer can show a high numeric score while several installments sit overdue underneath it, because ' +
            'that score has not been recomputed since. Treat risk_level "high" as a real default risk and say so ' +
            'plainly in risk_reason — never describe a risk_level "high" buyer as low-risk or "excellent" on the ' +
            'strength of credit_score alone.\n\n' +
            'recommended_actions: concrete, prioritized steps a Nigerian sales/collections team could act on this ' +
            'week to accelerate collections, grounded in the actual numbers given.',
        },
        {
          role: 'user',
          content: `Today is ${state.today} (Africa/Lagos). Current state:\n${JSON.stringify(promptState, null, 2)}`,
        },
      ],
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`OpenAI ${response.status}: ${detail.slice(0, 200)}`);
  }

  const json = await response.json();
  const content = json.choices?.[0]?.message?.content;
  if (!content) throw Object.assign(new Error('OpenAI returned an empty forecast'), { malformedResponse: true });

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    throw Object.assign(new Error(`OpenAI returned unparsable JSON: ${err.message}`), { malformedResponse: true });
  }
  if (!parsed || typeof parsed !== 'object') {
    throw Object.assign(new Error('OpenAI returned JSON that was not a forecast object'), { malformedResponse: true });
  }

  return resolveRefs(parsed, state.nameByProjectRef, state.nameByCustomerRef);
}

// ── Orchestration ──────────────────────────────────────────────────────────
async function generateForecast(orgId) {
  const state = await gatherForecastState(orgId);

  let forecast;
  let generatedBy = 'ai';

  if (!env.openai.apiKey) {
    forecast = resolveRefs(buildFallbackForecast(state), state.nameByProjectRef, state.nameByCustomerRef);
    generatedBy = 'fallback';
  } else {
    try {
      forecast = await requestForecastFromModel(state);
    } catch (err) {
      console.error('[forecast] model call failed, falling back:', err.message);
      forecast = resolveRefs(buildFallbackForecast(state), state.nameByProjectRef, state.nameByCustomerRef);
      forecast.model_error = String(err.message).slice(0, 300);
      generatedBy = 'fallback';
    }
  }

  const { data, error } = await supabaseAdmin
    .from('re_forecasts')
    .insert({ organization_id: orgId, generated_by: generatedBy, payload: forecast })
    .select('id, generated_at, generated_by, payload')
    .single();
  if (error) throw error;

  return data;
}

// Cached 24 hours; `force` (the Regenerate button) always calls the model
// again regardless of age.
async function getOrGenerateForecast(orgId, { force = false } = {}) {
  if (!force) {
    const { data: latest } = await supabaseAdmin
      .from('re_forecasts')
      .select('id, generated_at, generated_by, payload')
      .eq('organization_id', orgId)
      .order('generated_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (latest && Date.now() - Date.parse(latest.generated_at) < CACHE_TTL_MS) {
      return { ...latest, cached: true };
    }
  }
  const fresh = await generateForecast(orgId);
  return { ...fresh, cached: false };
}

// ═══════════════════════════════════════════════════════════════════════════
// PREDICTIVE REVENUE INTELLIGENCE
//
// One question: how much cash can a developer realistically expect to collect,
// from which projects, and when can they commit it to construction?
//
// ── THREE FIGURES THAT ARE NEVER MERGED ─────────────────────────────────────
//   scheduled   contracted receivables: what the ACTIVE plans say falls due in
//               the month (waived installments and superseded plans excluded).
//               A fact about the contract, not a promise from the buyer.
//   expected    probability-weighted cash the model expects to COLLECT in the
//               month — on-time payments, late payments of scheduled money, and
//               projected recoveries of overdue money. For the current month it
//               is the cash already collected plus the weighted remainder.
//   actual      real, live (not voided) payments recorded in the month.
// Overdue receivables are a separate STOCK (what is past due today, net of
// part-payments); "projected recovery" is the share of it the model expects to
// collect inside a given month, and sits inside `expected`. An outstanding
// balance is never presented as income.
//
// ── THE MODEL (rules, no AI call) ───────────────────────────────────────────
// Per reservation, per installment, per scenario, in integer kobo:
//   1. P(paid on time) comes from the buyer's own history. The existing
//      behaviour signals are used first: creditScoreService.computeFromHistory
//      supplies default events ÷ resolved installments (reused, not
//      re-derived), and the STORED credit_score, default_risk_score and
//      promise_reliability_score cap it when they say the buyer is risky.
//      A buyer with little history is pulled toward the workspace's pooled
//      on-time rate (shrinkage), so three good payments never read as certainty.
//   2. The share NOT paid on time becomes overdue at month end and is then
//      recovered by the same age-decaying monthly hazard as money that is
//      already overdue (RECOVERY_BY_AGE). The CAP is on the CUMULATIVE share:
//      across the whole window, no more than 60% of any overdue balance (or of
//      the share that missed its due date) is ever counted as recovered, unless
//      the workspace's own history of recovering late money supports more
//      (20+ samples, ceiling 90%). Capping only the monthly rate would let a
//      six-month window quietly reach ~90%, which is a hope, not an estimate.
//   3. re_action_outcomes tilts a buyer's recovery odds: a recent
//      paid_within_24h/7d raises them, no_response lowers them.
//   Scenarios — base: all of the above. best: every buyer follows their best
//   historical pattern (best run of 3 installments, faster recovery). worst:
//   the larger of the buyer's and the workspace's miss rate persists, with
//   minimal recovery.
//
// ── DATA SUFFICIENCY ────────────────────────────────────────────────────────
// Predictive mode needs 10+ buyers with 3+ completed months of history. Below
// that the same code runs with degenerate parameters — P(on time) = 1 and no
// recovery — which is exactly the contractual schedule, labelled "Based on
// contractual schedule only", with no confidence figure of any kind.
//
// Everything below the model builder is a sum over its per-reservation ledger,
// so a project's numbers can never disagree with the workspace total, and a
// Sales Executive's view is the same arithmetic over fewer rows.
//
// The constants are DOCUMENTED HEURISTICS, not fitted values: nothing here has
// been calibrated against this product's outcomes yet. The accuracy view
// (forecast vs actual per completed month) exists so they can be.
// ═══════════════════════════════════════════════════════════════════════════

const METHODOLOGY_VERSION = 'rules-v1';
const HORIZONS = [3, 6, 12];
const DEFAULT_HORIZON = 6;
const MAX_HORIZON = 12;
// Completed months the ledger keeps (for actuals and the accuracy view), and
// how many of them the chart shows beside the horizon.
const HIST_MONTHS = 6;
const CHART_HIST_MONTHS = 3;
const GRID = HIST_MONTHS + MAX_HORIZON;
const gi = (offset) => offset + HIST_MONTHS;

const MIN_BUYERS_FOR_MODEL = 10;
const MIN_MONTHS_PER_BUYER = 3;
// A snapshot stores the current month and the next two. Only the LAST snapshot
// before a month starts is ever used as that month's forecast, so storing a
// twelve-month fan every day would be rows nothing reads.
const SNAPSHOT_PERIODS = 3;
const ACCURACY_WINDOW = 6;
const OVERESTIMATE_FLAG_AT = 4;
const MIN_ACCURACY_MONTHS = 2;
const MODEL_CACHE_MS = 30_000;
const MAX_BUYER_ROWS = 50;
const MAX_OVERDUE_ROWS = 25;

const SHRINKAGE_K = 4;           // pseudo-observations of the workspace rate mixed into every buyer
const MIN_OWN_HISTORY = 3;       // resolved installments before a buyer's own history is "backed"
const PRIOR_BOUNDS = [0.05, 0.99];
const SIGNAL_CAPS = {
  credit_tier: { at_risk: 0.55, fair: 0.8 },
  default_risk: [{ min: HIGH_RISK_THRESHOLD, cap: 0.5 }, { min: 40, cap: 0.75 }],
  promise_reliability: { below: 50, cap: 0.65 },
};
// Monthly recovery hazard by how long the money has been overdue — the share
// of what is STILL unpaid that is expected to arrive in a 30-day window.
const RECOVERY_BY_AGE = [
  { maxDays: 30, monthly: 0.6 },
  { maxDays: 60, monthly: 0.45 },
  { maxDays: 90, monthly: 0.3 },
  { maxDays: 180, monthly: 0.15 },
  { maxDays: Infinity, monthly: 0.05 },
];
// Ceiling on the CUMULATIVE share of an overdue balance counted as recovered
// over the whole window (and the bound on any single month's rate).
const RECOVERY_CAP = 0.6;
const RECOVERY_CAP_CEILING = 0.9;
const RECOVERY_HISTORY_MIN_SAMPLES = 20;
const RECOVERY_MULT = { base: 1, best: 1.25, worst: 0.2 };
const OUTCOME_LOOKBACK_DAYS = 90;
const OUTCOME_FAST_BOOST = 0.15;
const OUTCOME_SILENT_PENALTY = 0.2;
const OUTCOME_STEP_MAX = 2;
const OUTCOME_ADJ_BOUNDS = [0.4, 1.3];
const FAST_PAID_OUTCOMES = ['paid_within_24h', 'paid_within_7d'];
const SILENT_OUTCOMES = ['no_response'];
const SCENARIOS = ['base', 'best', 'worst'];
const SCHEDULE_ONLY_LABEL = 'Based on contractual schedule only';

const REVENUE_MODEL = {
  METHODOLOGY_VERSION, HORIZONS, MIN_BUYERS_FOR_MODEL, MIN_MONTHS_PER_BUYER, SNAPSHOT_PERIODS,
  ACCURACY_WINDOW, OVERESTIMATE_FLAG_AT, MIN_ACCURACY_MONTHS, SHRINKAGE_K, SIGNAL_CAPS,
  RECOVERY_BY_AGE, RECOVERY_CAP, RECOVERY_CAP_CEILING, RECOVERY_HISTORY_MIN_SAMPLES, RECOVERY_MULT,
  SCHEDULE_ONLY_LABEL,
};

// ── Dates (all Africa/Lagos calendar days, as YYYY-MM-DD strings) ───────────
// lagosDateOf (imported above from utils/lagosTime) is the one definition of
// "which Lagos day is this timestamp" — one shared formatter, because
// lagosToday() builds a new Intl formatter per call, which is fine once per
// request and slow ten thousand times over payments. A payment's day is NEVER
// the first ten characters of its UTC timestamp: 00:30 Lagos on the 1st is
// 23:30 UTC on the last day of the previous month.
const pad2 = (n) => String(n).padStart(2, '0');
const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthIdx = (dateStr) => Number(dateStr.slice(0, 4)) * 12 + Number(dateStr.slice(5, 7)) - 1;
const monthOffset = (dateStr, today) => monthIdx(dateStr) - monthIdx(today);
const dateFromMonthIdx = (idx) => `${Math.floor(idx / 12)}-${pad2((idx % 12) + 1)}-01`;
const addDays = (dateStr, n) => new Date(Date.parse(`${dateStr}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
const monthStartOf = (today, offset) => dateFromMonthIdx(monthIdx(today) + offset);
const monthEndOf = (today, offset) => addDays(monthStartOf(today, offset + 1), -1);

function monthBounds(today, offset) {
  const start = monthStartOf(today, offset);
  return {
    offset, start, end: monthEndOf(today, offset),
    label: `${MONTH_LABELS[Number(start.slice(5, 7)) - 1]} ${start.slice(0, 4)}`,
  };
}

// A period is complete only once its last day is behind us. This is the one
// test that stands between a forecast and a variance figure: an unfinished
// month has collected less than it will, so comparing it to its forecast would
// manufacture an "overestimate" out of nothing but the calendar.
const isPeriodComplete = (periodEnd, today) => String(periodEnd).slice(0, 10) < today;

// ── Pure model pieces ──────────────────────────────────────────────────────
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const zeros = () => new Array(GRID).fill(0);

function riskCap(defaultRiskScore) {
  if (defaultRiskScore == null) return 1;
  const hit = SIGNAL_CAPS.default_risk.find((c) => defaultRiskScore >= c.min);
  return hit ? hit.cap : 1;
}

// P(an installment is paid by its due date), under the three scenarios.
// `history` is { totalDue, defaultEvents } straight from creditScoreService's
// breakdown (default events = paid late + currently late); `prior` is the
// workspace's pooled on-time rate.
function onTimeProbability(history, prior, signals = {}) {
  const due = Math.max(0, history.totalDue || 0);
  const missed = clamp(history.defaultEvents || 0, 0, due);
  const shrunk = (due - missed + SHRINKAGE_K * prior) / (due + SHRINKAGE_K);

  const caps = [];
  const tierCap = SIGNAL_CAPS.credit_tier[creditTier(signals.creditScore ?? 100).key];
  if (tierCap != null) caps.push(tierCap);
  if (signals.promiseReliability != null && signals.promiseReliability < SIGNAL_CAPS.promise_reliability.below) {
    caps.push(SIGNAL_CAPS.promise_reliability.cap);
  }
  const base = clamp(Math.min(shrunk, ...caps), 0, 1);

  const backed = due >= MIN_OWN_HISTORY;
  const ownMissRate = due ? missed / due : 0;
  const best = backed && signals.bestWindowRate != null ? Math.max(base, signals.bestWindowRate) : base;
  // "Historical miss rate persists": the worse of the buyer's own and the
  // workspace's, so a spotless buyer in a leaky workspace is still stressed.
  const worst = Math.min(base, 1 - Math.max(ownMissRate, 1 - prior));
  return { base, best: clamp(best, 0, 1), worst: clamp(worst, 0, 1), history_backed: backed };
}

// Share of still-unpaid money expected to arrive in a 30-day window, for money
// that has been overdue `ageDays`.
function recoveryHazard(ageDays, { adj = 1, mult = 1, cap = RECOVERY_CAP } = {}) {
  const bucket = RECOVERY_BY_AGE.find((b) => ageDays <= b.maxDays) || RECOVERY_BY_AGE[RECOVERY_BY_AGE.length - 1];
  return clamp(Math.min(cap, bucket.monthly * adj * mult), 0, 1);
}

// A recent "paid within 7 days" after a nudge raises a buyer's recovery odds, a
// "no response" lowers them. Capped both ways so two data points never decide.
function outcomeAdjustment(outcomeTypes) {
  const fast = outcomeTypes.filter((t) => FAST_PAID_OUTCOMES.includes(t)).length;
  const silent = outcomeTypes.filter((t) => SILENT_OUTCOMES.includes(t)).length;
  return clamp(
    1 + OUTCOME_FAST_BOOST * Math.min(fast, OUTCOME_STEP_MAX) - OUTCOME_SILENT_PENALTY * Math.min(silent, OUTCOME_STEP_MAX),
    OUTCOME_ADJ_BOUNDS[0], OUTCOME_ADJ_BOUNDS[1],
  );
}

function newAcc(r) {
  return {
    reservation_id: r.id,
    project_id: r.project_id,
    rep_id: r.sales_rep_id || null,
    customer_id: r.customer_id,
    cancelled: r.status === 'cancelled',
    scheduled: zeros(),
    actual: zeros(),
    // Collected cash that is still held by a custodian, by the month it was paid
    // (escrowService.allocateEscrow). Subtracted from EXPECTED, never from actual.
    escrow: zeros(),
    escrow_kobo: { outstanding: 0, matched: 0, unmatched: 0 },
    exp: { base: zeros(), best: zeros(), worst: zeros() },
    rec: { base: zeros(), best: zeros(), worst: zeros() },
    late: zeros(),
    overdue: { kobo: 0, rows: [] },
    payment_count: 0,
  };
}

// One installment due in month `mo` (>= 0), not yet past due. It lands on time
// with probability p; the rest rolls into the overdue pool at month end and is
// recovered by the age-decaying hazard in later months. Amounts are rounded as
// DIFFERENCES OF ROUNDED CUMULATIVES, so each leaf is whole kobo and the leaves
// of one installment sum to its rounded total — no drift, however many months.
function streamScheduled(acc, scenario, outstandingKobo, dueDate, mo, p, { adj, mult, cap, today }) {
  let cumulative = outstandingKobo * p;
  let paidOut = Math.round(cumulative);
  acc.exp[scenario][gi(mo)] += paidOut;
  let unpaid = outstandingKobo * (1 - p);
  // Never count more than `cap` of what missed its due date as coming back.
  let headroom = unpaid * cap;
  for (let k = mo + 1; k < MAX_HORIZON; k += 1) {
    const age = Math.max(1, daysBetween(dueDate, monthStartOf(today, k)));
    const recovered = Math.min(unpaid * recoveryHazard(age, { adj, mult, cap }), headroom);
    headroom -= recovered;
    unpaid -= recovered;
    cumulative += recovered;
    const amount = Math.round(cumulative) - paidOut;
    paidOut += amount;
    acc.exp[scenario][gi(k)] += amount;
    if (scenario === 'base') acc.late[gi(k)] += amount;
  }
}

// Money that is already overdue. The first window is the rest of this month
// (today included); the hazard is a 30-day figure, so a shorter window gets
// 1 - (1 - h)^(days/30), which composes correctly with survival.
function streamOverdue(acc, scenario, outstandingKobo, ageToday, today, { adj, mult, cap }) {
  let unpaid = outstandingKobo;
  let cumulative = 0;
  let paidOut = 0;
  // The cumulative ceiling: at most `cap` of the balance is ever counted as recovered.
  let headroom = outstandingKobo * cap;
  for (let k = 0; k < MAX_HORIZON; k += 1) {
    const windowStart = k === 0 ? today : monthStartOf(today, k);
    const windowDays = daysBetween(windowStart, monthEndOf(today, k)) + 1;
    const age = ageToday + daysBetween(today, windowStart);
    const monthly = recoveryHazard(age, { adj, mult, cap });
    const recovered = Math.min(unpaid * (1 - Math.pow(1 - monthly, windowDays / 30)), headroom);
    headroom -= recovered;
    unpaid -= recovered;
    cumulative += recovered;
    const amount = Math.round(cumulative) - paidOut;
    paidOut += amount;
    acc.exp[scenario][gi(k)] += amount;
    acc.rec[scenario][gi(k)] += amount;
  }
}

// ── The model builder (pure: flat rows in, ledger out) ─────────────────────
// input = {
//   reservations: [{ id, status, customer_id, sales_rep_id, project_id,
//                    default_risk_score, escalation_stage,
//                    plans: [{ id, status, schedule: [{ id, due_date, amount_due, status, paid_at }] }] }],
//   payments:     every LIVE (not voided) payment, [{ id, schedule_id, amount, paid_at, reallocated_from_payment_id }],
//   customers:    [{ id, full_name, credit_score, promise_reliability_score }],
//   outcomes:     [{ customer_id, outcome_type, outcome_recorded_at }],
//   projects:     [{ id, name }],   reps: [{ id, name }]
// }
function buildRevenueModel(input, { now = new Date() } = {}) {
  const today = lagosToday(now);
  const throughDate = overdueThroughDate(now);
  const reservations = input.reservations || [];
  const payments = input.payments || [];
  const dueDay = (row) => String(row.due_date).slice(0, 10);
  // The Lagos day the installment was paid, compared against a due_date that is
  // itself a Lagos calendar date. The UTC date (the first ten characters of the
  // timestamp) is a day EARLIER for anything paid between 00:00 and 01:00 Lagos,
  // which read a payment made just after midnight on the due date's next day as
  // on time.
  const paidDay = (row) => lagosDateOf(row.paid_at) || '';
  // Same reading creditScoreService.computeFromHistory takes, so the on-time
  // numbers below are the stored signal's, not a second definition.
  // The overdue definition is overdueService's (shared with the dashboard tile).
  const isOpenPastDue = (row) => rowIsOpenPastDue(row, throughDate);
  const isResolved = (row) => row.status === 'paid' || isOpenPastDue(row);
  const paidOnTime = (row) => row.status === 'paid' && paidDay(row) !== '' && paidDay(row) <= dueDay(row);

  // Everything already paid against each installment, reallocated credit
  // included (it is money applied to THAT installment). Voided payments are
  // not in the input at all.
  const paidKobo = new Map();
  for (const p of payments) paidKobo.set(p.schedule_id, (paidKobo.get(p.schedule_id) || 0) + toKobo(p.amount));

  const accs = [];
  const accByReservation = new Map();
  const scheduleOwner = new Map();
  const liveByCustomer = new Map();
  for (const r of reservations) {
    const acc = newAcc(r);
    accs.push(acc);
    accByReservation.set(r.id, acc);
    for (const plan of r.plans || []) for (const row of plan.schedule || []) scheduleOwner.set(row.id, acc);
    if (r.status !== 'cancelled') {
      if (!liveByCustomer.has(r.customer_id)) liveByCustomer.set(r.customer_id, []);
      liveByCustomer.get(r.customer_id).push(r);
    }
  }

  // ── Buyer history ───────────────────────────────────────────────────────
  const currentMonth = today.slice(0, 7);
  const buyerStats = new Map();
  let pooledDue = 0;
  let pooledMissed = 0;
  let recoveredLate = 0;
  let stillUnrecovered = 0;
  for (const [customerId, list] of liveByCustomer) {
    const resolved = [];
    for (const r of list) {
      for (const plan of r.plans || []) {
        for (const row of plan.schedule || []) if (row.status !== 'waived' && isResolved(row)) resolved.push(row);
      }
    }
    const credit = computeCreditHistory({
      reservations: list.map((r) => ({
        escalation_stage: r.escalation_stage,
        re_installment_plans: (r.plans || []).map((plan) => ({
          re_installment_schedule: (plan.schedule || []).filter((row) => row.status !== 'waived' && isResolved(row))
            .map((row) => (row.status === 'pending' ? { ...row, status: 'overdue' } : row)),
        })),
      })),
      promises: [],
      hardshipCount: 0,
    });
    const totalDue = credit.breakdown.payment_consistency.total_due;
    const defaultEvents = credit.breakdown.default_history.default_events;

    const months = new Set();
    for (const row of resolved) if (dueDay(row).slice(0, 7) < currentMonth) months.add(dueDay(row).slice(0, 7));

    const ordered = resolved.slice().sort((a, b) => (dueDay(a) < dueDay(b) ? -1 : dueDay(a) > dueDay(b) ? 1 : 0));
    const flags = ordered.map((row) => (paidOnTime(row) ? 1 : 0));
    let bestWindow = null;
    for (let i = 0; i + 3 <= flags.length; i += 1) {
      const rate = (flags[i] + flags[i + 1] + flags[i + 2]) / 3;
      if (bestWindow == null || rate > bestWindow) bestWindow = rate;
    }
    for (const row of resolved) {
      if (row.status === 'paid') { if (!paidOnTime(row)) recoveredLate += 1; } else stillUnrecovered += 1;
    }

    pooledDue += totalDue;
    pooledMissed += defaultEvents;
    buyerStats.set(customerId, {
      totalDue, defaultEvents, monthsOfHistory: months.size,
      qualifies: months.size >= MIN_MONTHS_PER_BUYER, bestWindow,
    });
  }

  const qualifying = new Set([...buyerStats].filter(([, s]) => s.qualifies).map(([id]) => id));
  const dataSufficient = qualifying.size >= MIN_BUYERS_FOR_MODEL;

  let paymentsUsed = 0;
  for (const p of payments) {
    if (p.reallocated_from_payment_id) continue;
    const owner = scheduleOwner.get(p.schedule_id);
    if (!owner) continue;
    owner.payment_count += 1;
    if (!owner.cancelled && qualifying.has(owner.customer_id)) paymentsUsed += 1;
  }

  const prior = clamp(pooledDue ? 1 - pooledMissed / pooledDue : 1, PRIOR_BOUNDS[0], PRIOR_BOUNDS[1]);
  const recoverySamples = recoveredLate + stillUnrecovered;
  const recoveryRate = recoverySamples ? recoveredLate / recoverySamples : null;
  const recoveryCap = recoverySamples >= RECOVERY_HISTORY_MIN_SAMPLES && recoveryRate > RECOVERY_CAP
    ? Math.min(RECOVERY_CAP_CEILING, recoveryRate)
    : RECOVERY_CAP;

  const customerById = new Map((input.customers || []).map((c) => [c.id, c]));
  const outcomeCutoff = addDays(today, -OUTCOME_LOOKBACK_DAYS);
  const outcomesByCustomer = new Map();
  for (const o of input.outcomes || []) {
    const day = lagosDateOf(o.outcome_recorded_at) || '';
    if (!o.customer_id || !day || day < outcomeCutoff) continue;
    if (!outcomesByCustomer.has(o.customer_id)) outcomesByCustomer.set(o.customer_id, []);
    outcomesByCustomer.get(o.customer_id).push(o.outcome_type);
  }

  const buyerProb = new Map();
  for (const [customerId, st] of buyerStats) {
    const c = customerById.get(customerId) || {};
    buyerProb.set(customerId, {
      ...onTimeProbability(st, prior, {
        creditScore: c.credit_score, promiseReliability: c.promise_reliability_score, bestWindowRate: st.bestWindow,
      }),
      adj: outcomeAdjustment(outcomesByCustomer.get(customerId) || []),
    });
  }

  // ── Forward pass: scheduled, overdue stock, expected ───────────────────
  for (const r of reservations) {
    if (r.status === 'cancelled') continue;
    const acc = accByReservation.get(r.id);
    const buyer = buyerProb.get(r.customer_id);
    const cap = riskCap(r.default_risk_score);
    const base = Math.min(buyer.base, cap);
    // Below the sufficiency bar the model learns nothing from history: every
    // installment lands on its due date and nothing overdue is "recovered".
    const prob = dataSufficient
      ? { base, best: Math.max(base, buyer.best), worst: Math.min(base, buyer.worst) }
      : { base: 1, best: 1, worst: 1 };
    const mult = dataSufficient ? RECOVERY_MULT : { base: 0, best: 0, worst: 0 };

    for (const plan of r.plans || []) {
      if (!isLiveReceivable(plan.status, r.status)) continue; // superseded plan rows are history, not receivables
      for (const row of plan.schedule || []) {
        if (row.status === 'waived') continue;
        const due = dueDay(row);
        const dueKobo = toKobo(row.amount_due);
        const mo = monthOffset(due, today);
        if (mo >= -HIST_MONTHS && mo <= MAX_HORIZON - 1) acc.scheduled[gi(mo)] += dueKobo;

        const outstanding = row.status === 'paid' ? 0 : Math.max(0, dueKobo - (paidKobo.get(row.id) || 0));
        if (outstanding <= 0) continue;

        if (isOpenPastDue(row)) {
          // overdueKobo is the same figure the dashboard tile sums.
          const owed = overdueKobo(row, paidKobo.get(row.id), throughDate);
          const age = Math.max(1, daysBetween(due, today));
          acc.overdue.kobo += owed;
          acc.overdue.rows.push({ due_date: due, age_days: age, kobo: owed });
          for (const s of SCENARIOS) {
            streamOverdue(acc, s, owed, age, today, { adj: buyer.adj, mult: mult[s], cap: recoveryCap });
          }
        } else if (mo >= 0 && mo <= MAX_HORIZON - 1) {
          for (const s of SCENARIOS) {
            streamScheduled(acc, s, outstanding, due, mo, prob[s], { adj: buyer.adj, mult: mult[s], cap: recoveryCap, today });
          }
        }
      }
    }
  }

  // ── Actual cash: live payments, each transfer counted once ─────────────
  // A reallocation row is credit MOVED from an earlier payment, not new money.
  for (const p of payments) {
    if (p.reallocated_from_payment_id) continue;
    const owner = scheduleOwner.get(p.schedule_id);
    if (!owner) continue;
    const paidOn = lagosDateOf(p.paid_at);
    if (!paidOn) continue;
    const o = monthOffset(paidOn, today);
    if (o < -HIST_MONTHS || o > 0) continue;
    owner.actual[gi(o)] += toKobo(p.amount);
  }

  // ── Funds held in escrow ───────────────────────────────────────────────
  // A payment the developer has recorded but a custodian still holds is not cash
  // the business can commit. It stays in `actual` (it was paid) and in the
  // buyer's own figures; it comes OUT of what we call expected until released.
  // Overdue and scheduled are untouched on purpose: the buyer owes the
  // instalment either way. See escrowService.allocateEscrow for the matching
  // rules, and for the assumption that every release counts as accessible.
  const escrowPayments = payments
    .filter((p) => !p.reallocated_from_payment_id && scheduleOwner.has(p.schedule_id))
    .map((p) => ({ id: p.id, reservation_id: scheduleOwner.get(p.schedule_id).reservation_id, amount: p.amount, paid_at: p.paid_at }));
  const escrowAlloc = escrow.allocateEscrow(input.escrow || [], escrowPayments);
  for (const row of escrowAlloc.rows) {
    const acc = accByReservation.get(row.reservation_id);
    if (!acc) continue;
    acc.escrow_kobo.outstanding += row.outstanding_kobo;
    acc.escrow_kobo.unmatched += row.unmatched_kobo;
    acc.escrow_kobo.matched += row.outstanding_kobo - row.unmatched_kobo;
    for (const m of row.matched) {
      const o = monthOffset(`${m.month}-01`, today);
      if (o < -HIST_MONTHS || o > 0) continue; // outside the window `actual` covers
      acc.escrow[gi(o)] += m.kobo;
    }
  }

  const names = {
    projects: new Map((input.projects || []).map((p) => [p.id, p.name])),
    reps: new Map((input.reps || []).map((r) => [r.id, r.name])),
    customers: new Map((input.customers || []).map((c) => [c.id, c.full_name])),
  };

  return {
    today,
    mode: dataSufficient ? 'predictive' : 'schedule_only',
    data_sufficient: dataSufficient,
    data_points: {
      buyers_total: liveByCustomer.size,
      buyers_used: dataSufficient ? qualifying.size : 0,
      payments_used: dataSufficient ? paymentsUsed : 0,
      installments_observed: dataSufficient
        ? [...qualifying].reduce((n, id) => n + buyerStats.get(id).totalDue, 0) : 0,
    },
    observedByBuyer: new Map([...buyerStats].map(([id, st]) => [id, st.totalDue])),
    workspace: {
      pooled_on_time_rate: dataSufficient ? Math.round(prior * 1000) / 1000 : null,
      recovery_cap: dataSufficient ? recoveryCap : null,
      recovery_history: { samples: recoverySamples, rate: recoveryRate == null ? null : Math.round(recoveryRate * 1000) / 1000 },
      qualifying_buyers: qualifying.size,
    },
    accs,
    qualifying,
    buyerProb,
    names,
  };
}

// ── Aggregation: every view is a sum over ledger rows ──────────────────────
const addInto = (target, source) => { for (let i = 0; i < GRID; i += 1) target[i] += source[i]; };
const sumRange = (arr, from, to) => { let n = 0; for (let o = from; o < to; o += 1) n += arr[gi(o)]; return n; };

function sumAccs(list) {
  const out = {
    scheduled: zeros(), actual: zeros(), escrow: zeros(), late: zeros(),
    escrow_kobo: { outstanding: 0, matched: 0, unmatched: 0 },
    exp: { base: zeros(), best: zeros(), worst: zeros() },
    rec: { base: zeros(), best: zeros(), worst: zeros() },
    overdue: { kobo: 0, rows: [] },
  };
  for (const a of list) {
    addInto(out.scheduled, a.scheduled);
    addInto(out.actual, a.actual);
    addInto(out.escrow, a.escrow);
    out.escrow_kobo.outstanding += a.escrow_kobo.outstanding;
    out.escrow_kobo.matched += a.escrow_kobo.matched;
    out.escrow_kobo.unmatched += a.escrow_kobo.unmatched;
    addInto(out.late, a.late);
    for (const s of SCENARIOS) { addInto(out.exp[s], a.exp[s]); addInto(out.rec[s], a.rec[s]); }
    out.overdue.kobo += a.overdue.kobo;
    out.overdue.rows.push(...a.overdue.rows);
  }
  return out;
}

// Expected for a month INCLUDES the cash already collected in it (month 0
// only — later months have none), so "expected" and "actual" are the same
// quantity at two moments rather than two different things.
// The cash already collected, NET of what a custodian still holds: held funds are
// not expected collections until they are released.
const collectedNetOfEscrow = (sum) => sum.actual[gi(0)] - sum.escrow[gi(0)];
const expectedKobo = (sum, scenario, o) => sum.exp[scenario][gi(o)] + (o === 0 ? collectedNetOfEscrow(sum) : 0);

function horizonTotals(sum, horizon) {
  const out = {
    scheduled: sumRange(sum.scheduled, 0, horizon),
    expected: {}, projected_recovery: {},
    actual_to_date: sum.actual[gi(0)],
    in_escrow_this_month: sum.escrow[gi(0)],
    overdue_exposure: sum.overdue.kobo,
  };
  for (const s of SCENARIOS) {
    out.expected[s] = sumRange(sum.exp[s], 0, horizon) + collectedNetOfEscrow(sum);
    out.projected_recovery[s] = sumRange(sum.rec[s], 0, horizon);
  }
  return out;
}

const nairaTotals = (t) => ({
  scheduled: toNaira(t.scheduled),
  expected: Object.fromEntries(SCENARIOS.map((s) => [s, toNaira(t.expected[s])])),
  projected_recovery: Object.fromEntries(SCENARIOS.map((s) => [s, toNaira(t.projected_recovery[s])])),
  actual_to_date: toNaira(t.actual_to_date),
  in_escrow_this_month: toNaira(t.in_escrow_this_month),
  overdue_exposure: toNaira(t.overdue_exposure),
});

const OVERDUE_BUCKETS = [
  { key: '1-30', label: '1–30 days', min: 1, max: 30 },
  { key: '31-60', label: '31–60 days', min: 31, max: 60 },
  { key: '61-90', label: '61–90 days', min: 61, max: 90 },
  { key: '90+', label: 'Over 90 days', min: 91, max: Infinity },
];

function groupBy(list, keyFn) {
  const groups = new Map();
  for (const item of list) {
    const key = keyFn(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}

// Turns the ledger into the API's answer. `scope` is the caller's view of the
// book: repIds narrows to a Sales Executive's own reservations, includeBuyers
// is financial.view, includeReps is false for someone who only ever sees
// themselves. Nothing outside the scope reaches a single sum.
function assembleRevenueForecast(model, opts = {}) {
  const horizon = HORIZONS.includes(Number(opts.horizon)) ? Number(opts.horizon) : DEFAULT_HORIZON;
  const projectId = opts.projectId || null;
  const repSet = Array.isArray(opts.repIds) ? new Set(opts.repIds) : null;
  const includeBuyers = opts.includeBuyers !== false;
  const includeReps = opts.includeReps !== false;

  const inScope = (a) => (!projectId || a.project_id === projectId) && (!repSet || repSet.has(a.rep_id));
  const scoped = model.accs.filter(inScope);
  const live = scoped.filter((a) => !a.cancelled);
  const sum = sumAccs(scoped);
  const { today } = model;

  // Months: a few completed ones for context, then the horizon.
  const months = [];
  for (let o = -CHART_HIST_MONTHS; o < horizon; o += 1) {
    const b = monthBounds(today, o);
    const record = {
      period_start: b.start, period_end: b.end, label: b.label,
      status: o < 0 ? 'completed' : o === 0 ? 'current' : 'future',
      scheduled: toNaira(sum.scheduled[gi(o)]),
      actual: o <= 0 ? toNaira(sum.actual[gi(o)]) : null,
      actual_is_partial: o === 0,
      // Of `actual`, the part a custodian still holds (shown, never added to expected).
      in_escrow: o <= 0 ? toNaira(sum.escrow[gi(o)]) : null,
      expected: null, projected_recovery: null, expected_parts: null,
    };
    if (o >= 0) {
      record.expected = Object.fromEntries(SCENARIOS.map((s) => [s, toNaira(expectedKobo(sum, s, o))]));
      record.projected_recovery = Object.fromEntries(SCENARIOS.map((s) => [s, toNaira(sum.rec[s][gi(o)])]));
      const carry = o === 0 ? collectedNetOfEscrow(sum) : 0;
      record.expected_parts = {
        collected_to_date: toNaira(carry),
        on_schedule: toNaira(sum.exp.base[gi(o)] - sum.late[gi(o)] - sum.rec.base[gi(o)]),
        late_scheduled: toNaira(sum.late[gi(o)]),
        recovery: toNaira(sum.rec.base[gi(o)]),
      };
    }
    months.push(record);
  }

  const totals = horizonTotals(sum, horizon);

  const groupRow = (list) => {
    const t = horizonTotals(sumAccs(list), horizon);
    return { ...nairaTotals(t), _activity: t.scheduled + t.expected.base + t.overdue_exposure };
  };
  const finish = (rows) => rows
    .filter((r) => r._activity > 0)
    .sort((a, b) => b.expected.base - a.expected.base)
    .map(({ _activity, ...rest }) => rest);

  const byProject = finish([...groupBy(scoped, (a) => a.project_id)].map(([id, list]) => ({
    project_id: id, name: model.names.projects.get(id) || 'Project', ...groupRow(list),
  })));

  let byRep = null;
  if (includeReps) {
    byRep = finish([...groupBy(scoped, (a) => a.rep_id || '__none__')].map(([id, list]) => ({
      rep_id: id === '__none__' ? null : id,
      name: id === '__none__' ? 'Unassigned' : (model.names.reps.get(id) || 'Sales rep'),
      ...groupRow(list),
    })));
  }

  const probabilityOf = (customerId) => (model.mode === 'predictive' && model.buyerProb.get(customerId)
    ? Math.round(model.buyerProb.get(customerId).base * 100) : null);

  let byBuyer = null;
  let overdueRows = null;
  if (includeBuyers) {
    const perBuyer = [...groupBy(scoped, (a) => a.customer_id)].map(([id, list]) => ({
      customer_id: id, name: model.names.customers.get(id) || 'Buyer',
      on_time_probability_percent: probabilityOf(id), ...groupRow(list),
    }));
    byBuyer = finish(perBuyer).slice(0, MAX_BUYER_ROWS);

    overdueRows = [...groupBy(scoped.filter((a) => a.overdue.kobo > 0), (a) => a.customer_id)].map(([id, list]) => {
      const s = sumAccs(list);
      const recovery = sumRange(s.rec.base, 0, horizon);
      return {
        customer_id: id,
        name: model.names.customers.get(id) || 'Buyer',
        overdue_amount: toNaira(s.overdue.kobo),
        installments: s.overdue.rows.length,
        oldest_age_days: Math.max(...s.overdue.rows.map((r) => r.age_days)),
        projected_recovery: toNaira(recovery),
        // Null (not 0%) when the model learned nothing: "no estimate" is not "no chance".
        recovery_percent: model.mode === 'predictive' && s.overdue.kobo
          ? Math.round((recovery / s.overdue.kobo) * 100) : null,
      };
    }).sort((a, b) => b.overdue_amount - a.overdue_amount).slice(0, MAX_OVERDUE_ROWS);
  }

  const buckets = OVERDUE_BUCKETS.map((b) => {
    const rows = sum.overdue.rows.filter((r) => r.age_days >= b.min && r.age_days <= b.max);
    return { key: b.key, label: b.label, amount: toNaira(rows.reduce((n, r) => n + r.kobo, 0)), count: rows.length };
  });

  // Data points are the CALLER's view of the evidence: a Sales Executive is
  // told about their own buyers, not the company's head-count.
  const buyersInScope = new Set(live.map((a) => a.customer_id));
  const usedInScope = model.data_sufficient ? [...buyersInScope].filter((id) => model.qualifying.has(id)).length : 0;
  const paymentsInScope = model.data_sufficient
    ? live.filter((a) => model.qualifying.has(a.customer_id)).reduce((n, a) => n + a.payment_count, 0) : 0;
  const coverage = model.data_sufficient && buyersInScope.size ? Math.round((usedInScope / buyersInScope.size) * 100) : null;
  const level = !model.data_sufficient ? 'insufficient' : coverage >= 70 ? 'high' : coverage >= 40 ? 'moderate' : 'limited';

  let outflows = null;
  if (Array.isArray(opts.outflows)) {
    const perMonth = new Array(horizon).fill(0);
    for (const row of opts.outflows) {
      const due = String(row.due_date).slice(0, 10);
      // Anything already overdue is a cost that is due now, not in the past.
      const o = row.status === 'overdue' || due < today ? 0 : monthOffset(due, today);
      if (o >= 0 && o < horizon) perMonth[o] += toKobo(row.amount);
    }
    let cumulativeIn = 0;
    let cumulativeOut = 0;
    outflows = {
      note: 'Expected collections net of scheduled contractor payments. Excludes cash on hand and every other cost.',
      by_month: perMonth.map((outKobo, o) => {
        cumulativeIn += expectedKobo(sum, 'base', o);
        cumulativeOut += outKobo;
        return {
          period_start: monthStartOf(today, o),
          contractor_payments_due: toNaira(outKobo),
          cumulative_expected_base: toNaira(cumulativeIn),
          cumulative_contractor_payments: toNaira(cumulativeOut),
          net_base: toNaira(cumulativeIn - cumulativeOut),
        };
      }),
    };
  }

  return {
    generated_at: (opts.generatedAt || new Date()).toISOString(),
    as_of: today,
    horizon,
    methodology_version: METHODOLOGY_VERSION,
    scope: repSet ? 'own' : 'workspace',
    project_id: projectId,
    mode: model.mode,
    data_sufficient: model.data_sufficient,
    label: model.data_sufficient ? null : SCHEDULE_ONLY_LABEL,
    scenarios_available: model.data_sufficient,
    has_reservations: live.length > 0,
    data_points: {
      buyers_total: buyersInScope.size,
      buyers_used: usedInScope,
      payments_used: paymentsInScope,
      installments_observed: model.data_sufficient
        ? [...buyersInScope].filter((id) => model.qualifying.has(id))
          .reduce((n, id) => n + (model.observedByBuyer.get(id) || 0), 0) : 0,
      buyers_required: MIN_BUYERS_FOR_MODEL,
      months_required: MIN_MONTHS_PER_BUYER,
    },
    reliability: { level, coverage_percent: coverage },
    totals: { ...nairaTotals(totals), expected_includes_actual_to_date: true },
    months,
    overdue: {
      total: toNaira(sum.overdue.kobo),
      count: sum.overdue.rows.length,
      buckets,
      rows: overdueRows,
      projected_recovery: toNaira(totals.projected_recovery.base),
    },
    breakdown: { projects: byProject, reps: byRep, buyers: byBuyer },
    // Money a custodian still holds, shown beside the forecast and never inside it.
    // `matched` came out of this month's collected figure; `unmatched` is held
    // money we cannot tie to a recorded payment, so it is displayed and not deducted.
    in_escrow: inEscrowFigures(sum),
    outflows,
  };
}

function inEscrowFigures(sum) {
  return {
    total: toNaira(sum.escrow_kobo.outstanding),
    matched_to_recorded_payments: toNaira(sum.escrow_kobo.matched),
    deducted_from_expected_this_month: toNaira(sum.escrow[gi(0)]),
    unmatched: toNaira(sum.escrow_kobo.unmatched),
    unmatched_label: escrow.UNMATCHED_LABEL,
  };
}

// The dashboard card: this month, three numbers.
function assembleRevenueSummary(model, opts = {}) {
  const repSet = Array.isArray(opts.repIds) ? new Set(opts.repIds) : null;
  const projectId = opts.projectId || null;
  const scoped = model.accs.filter((a) => (!repSet || repSet.has(a.rep_id)) && (!projectId || a.project_id === projectId));
  const hasReservations = scoped.some((a) => !a.cancelled);
  const sum = sumAccs(scoped);
  const b = monthBounds(model.today, 0);
  const collected = collectedNetOfEscrow(sum);
  const remaining = sum.exp.base[gi(0)];
  return {
    has_reservations: hasReservations,
    mode: model.mode,
    data_sufficient: model.data_sufficient,
    label: model.data_sufficient ? null : SCHEDULE_ONLY_LABEL,
    period_start: b.start,
    period_end: b.end,
    period_label: b.label,
    expected: toNaira(collected + remaining),
    // Net of anything a custodian still holds (shown as in_escrow, below).
    collected_so_far: toNaira(collected),
    remaining: toNaira(remaining),
    in_escrow: inEscrowFigures(sum),
  };
}

// ── Snapshots ──────────────────────────────────────────────────────────────
function buildSnapshotRows(model, orgId, { generatedAt = new Date() } = {}) {
  const rows = [];
  const assumptions = {
    methodology_version: METHODOLOGY_VERSION,
    mode: model.mode,
    as_of: model.today,
    pooled_on_time_rate: model.workspace.pooled_on_time_rate,
    recovery_cap: model.workspace.recovery_cap,
    buyers_total: model.data_points.buyers_total,
    buyers_used: model.data_points.buyers_used,
    payments_used: model.data_points.payments_used,
    constants: {
      shrinkage_k: SHRINKAGE_K, signal_caps: SIGNAL_CAPS, recovery_by_age: RECOVERY_BY_AGE.map((b) => [b.maxDays === Infinity ? null : b.maxDays, b.monthly]),
      recovery_mult: RECOVERY_MULT, min_buyers: MIN_BUYERS_FOR_MODEL, min_months: MIN_MONTHS_PER_BUYER,
    },
    expected_includes_actual_to_date: true,
    // Cash a custodian still holds is not in `expected` (escrowService.allocateEscrow).
    expected_excludes_held_escrow: true,
  };
  for (const [projectId, list] of groupBy(model.accs, (a) => a.project_id)) {
    const sum = sumAccs(list);
    const periodRows = [];
    for (let o = 0; o < SNAPSHOT_PERIODS; o += 1) {
      const b = monthBounds(model.today, o);
      periodRows.push({
        organization_id: orgId,
        project_id: projectId,
        generated_at: generatedAt.toISOString(),
        generated_on: model.today,
        period_start: b.start,
        period_end: b.end,
        methodology_version: METHODOLOGY_VERSION,
        scheduled_amount: toNaira(sum.scheduled[gi(o)]),
        expected_amount: toNaira(expectedKobo(sum, 'base', o)),
        best_amount: toNaira(expectedKobo(sum, 'best', o)),
        worst_amount: toNaira(expectedKobo(sum, 'worst', o)),
        overdue_exposure: toNaira(sum.overdue.kobo),
        projected_recovery: toNaira(sum.rec.base[gi(o)]),
        data_sufficient: model.data_sufficient,
        data_points_used: model.data_points.buyers_used,
        assumptions,
      });
    }
    // A project with nothing scheduled, nothing expected and nothing overdue
    // has no forecast to remember.
    if (periodRows.some((r) => r.scheduled_amount > 0 || r.expected_amount > 0 || r.overdue_exposure > 0)) {
      rows.push(...periodRows);
    }
  }
  return rows;
}

// First view of the day, and the 1st-of-month job, both land here. The unique
// index (migrations/098) is what makes "once a day" true under concurrency;
// the existence check just avoids building rows we know will be refused.
async function takeSnapshotsIfDue(orgId, model) {
  const { data: existing, error: existsErr } = await supabaseAdmin
    .from('re_forecast_snapshots')
    .select('id')
    .eq('organization_id', orgId)
    .eq('generated_on', model.today)
    .limit(1);
  if (existsErr) throw existsErr;
  if (existing && existing.length) return { taken: false, reason: 'already_taken_today' };

  const rows = buildSnapshotRows(model, orgId);
  if (!rows.length) return { taken: false, reason: 'nothing_to_forecast' };

  const { error } = await supabaseAdmin.from('re_forecast_snapshots').insert(rows);
  // Two first views racing: the loser's whole insert is refused, which is
  // exactly "one snapshot per day".
  if (error?.code === '23505') return { taken: false, reason: 'already_taken_today' };
  if (error) throw error;
  return { taken: true, rows: rows.length };
}

// ── Accuracy ───────────────────────────────────────────────────────────────
// Pure: periods are the last completed months (newest first), snapshots are
// the baseline rows per period_start, actuals are naira per period_start.
function buildAccuracyRows({ today, periods, baselineByPeriod, actualByPeriod }) {
  const rows = periods.map((period) => {
    const baseline = baselineByPeriod.get(period.start) || null;
    const complete = isPeriodComplete(period.end, today);
    const actual = actualByPeriod.get(period.start) ?? 0;
    const forecast = baseline ? {
      base: baseline.expected, best: baseline.best, worst: baseline.worst, scheduled: baseline.scheduled,
    } : null;
    const row = {
      period_start: period.start, period_end: period.end, label: period.label,
      completed: complete,
      has_forecast: Boolean(forecast),
      mode: baseline ? (baseline.data_sufficient ? 'predictive' : 'schedule_only') : null,
      snapshot_date: baseline ? baseline.generated_on : null,
      forecast,
      actual: complete ? actual : null,
      variance: null, variance_percent: null, overestimated: null,
    };
    // The guard: an unfinished period never gets a variance, whatever data
    // the caller handed in.
    if (complete && forecast) {
      const varianceKobo = toKobo(actual) - toKobo(forecast.base);
      row.variance = toNaira(varianceKobo);
      row.variance_percent = forecast.base > 0 ? Math.round((varianceKobo / toKobo(forecast.base)) * 1000) / 10 : null;
      row.overestimated = toKobo(forecast.base) > toKobo(actual);
    }
    return row;
  });

  const compared = rows.filter((r) => r.variance !== null);
  const monthsOver = compared.filter((r) => r.overestimated).length;
  return {
    completed_months_with_forecast: compared.length,
    available: compared.length >= MIN_ACCURACY_MONTHS,
    overestimate: {
      window_months: ACCURACY_WINDOW,
      months_over: monthsOver,
      months_compared: compared.length,
      flagged: monthsOver >= OVERESTIMATE_FLAG_AT,
    },
    rows,
  };
}

// ── Loading ────────────────────────────────────────────────────────────────
const asRow = (value) => (Array.isArray(value) ? value[0] : value);

function normalizeReservation(r) {
  return {
    id: r.id,
    status: r.status,
    customer_id: r.customer_id,
    sales_rep_id: r.sales_rep_id || null,
    project_id: asRow(r.re_units)?.project_id || null,
    default_risk_score: r.default_risk_score ?? null,
    escalation_stage: r.escalation_stage || 'none',
    // Embedded rows are not covered by the live filter (CLAUDE.md), so a
    // stamped child is dropped here rather than trusted to the cascade.
    plans: asArray(r.re_installment_plans).filter((pl) => !pl.deleted_at).map((pl) => ({
      id: pl.id,
      status: pl.status,
      schedule: asArray(pl.re_installment_schedule).filter((s) => !s.deleted_at).map((s) => ({
        id: s.id, due_date: String(s.due_date).slice(0, 10), amount_due: s.amount_due, status: s.status, paid_at: s.paid_at,
      })),
    })),
  };
}

async function loadRevenueInputs(orgId, { now = new Date() } = {}) {
  const outcomeCutoff = new Date(now.getTime() - OUTCOME_LOOKBACK_DAYS * 86_400_000).toISOString();
  const [projectsRes, repsRes, reservations, customers, payments, heldHoldings, outcomes] = await Promise.all([
    supabaseAdmin.from('re_projects').select('id, name').eq('organization_id', orgId),
    supabaseAdmin.from('re_sales_reps').select('id, users(full_name, email)').eq('organization_id', orgId),
    fetchAllPages((from, to) => supabaseAdmin
      .from('re_reservations')
      .select(`
        id, status, customer_id, sales_rep_id, default_risk_score, escalation_stage,
        re_units!inner(project_id),
        re_installment_plans(id, status, deleted_at,
          re_installment_schedule(id, due_date, amount_due, status, paid_at, deleted_at))
      `)
      .eq('organization_id', orgId).order('id').range(from, to)),
    fetchAllPages((from, to) => supabaseAdmin
      .from('re_customers').select('id, full_name, credit_score, promise_reliability_score')
      .eq('organization_id', orgId).order('id').range(from, to)),
    // Every live payment, once: it sizes each part-paid installment, feeds the
    // actuals and counts the evidence. Voided rows are excluded at the source.
    fetchAllPages((from, to) => supabaseAdmin
      .from('re_payments').select('id, schedule_id, amount, paid_at, reallocated_from_payment_id')
      .eq('organization_id', orgId).is('voided_at', null).order('id').range(from, to)),
    // Funds a custodian still holds (migrations/096). Without that migration the
    // table does not exist, which reads as "nothing held".
    escrow.loadHeldHoldings(orgId),
    fetchAllPages((from, to) => supabaseAdmin
      .from('re_action_outcomes').select('customer_id, outcome_type, outcome_recorded_at')
      .eq('organization_id', orgId)
      .in('outcome_type', [...FAST_PAID_OUTCOMES, ...SILENT_OUTCOMES])
      .gte('outcome_recorded_at', outcomeCutoff).order('id').range(from, to)),
  ]);
  if (projectsRes.error) throw projectsRes.error;
  if (repsRes.error) throw repsRes.error;

  return {
    projects: projectsRes.data || [],
    reps: (repsRes.data || []).map((r) => ({ id: r.id, name: asRow(r.users)?.full_name || asRow(r.users)?.email || 'Sales rep' })),
    reservations: reservations.map(normalizeReservation).filter((r) => r.project_id),
    customers,
    payments,
    escrow: heldHoldings,
    outcomes,
  };
}

const modelCache = new Map();

// The model is built from the WHOLE workspace whoever asks — sufficiency, the
// pooled on-time rate and the recovery cap are workspace facts — and narrowed
// to the caller afterwards. Cached briefly because the 3/6/12 toggle and the
// dashboard card would otherwise each re-read every payment.
function loadRevenueModel(orgId, { fresh = false, now = new Date() } = {}) {
  const hit = modelCache.get(orgId);
  if (!fresh && hit && Date.now() - hit.at < MODEL_CACHE_MS) return hit.promise;
  const promise = loadRevenueInputs(orgId, { now }).then((input) => buildRevenueModel(input, { now }));
  modelCache.set(orgId, { at: Date.now(), promise });
  promise.catch(() => { if (modelCache.get(orgId)?.promise === promise) modelCache.delete(orgId); });
  for (const [key, entry] of modelCache) if (Date.now() - entry.at > MODEL_CACHE_MS) modelCache.delete(key);
  return promise;
}

async function loadContractorOutflows(orgId, projectId = null) {
  let query = supabaseAdmin
    .from('re_contractor_payments')
    .select('amount, due_date, status')
    .eq('organization_id', orgId)
    .in('status', ['pending', 'overdue']);
  if (projectId) query = query.eq('project_id', projectId);
  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}

// ── Service entry points ───────────────────────────────────────────────────
async function getRevenueForecast(orgId, opts = {}) {
  const model = await loadRevenueModel(orgId, { fresh: opts.fresh });
  if (opts.projectId && !model.names.projects.has(opts.projectId)) return { notFound: true };

  const outflows = opts.includeOutflows ? await loadContractorOutflows(orgId, opts.projectId || null) : null;
  const result = assembleRevenueForecast(model, { ...opts, outflows });

  // First view of the day takes the snapshot — from the whole-workspace model,
  // not from this caller's slice of it. Failing to remember a forecast must
  // never fail showing one.
  try {
    await takeSnapshotsIfDue(orgId, model);
  } catch (err) {
    console.warn('[revenue-forecast] could not take the daily snapshot:', err.message);
  }
  return result;
}

async function getRevenueForecastSummary(orgId, opts = {}) {
  const model = await loadRevenueModel(orgId, { fresh: opts.fresh, now: opts.now });
  if (opts.projectId && !model.names.projects.has(opts.projectId)) return { notFound: true };
  const result = assembleRevenueSummary(model, opts);
  try {
    await takeSnapshotsIfDue(orgId, model);
  } catch (err) {
    console.warn('[revenue-forecast] could not take the daily snapshot:', err.message);
  }
  return result;
}

// For jobs/daily.js's 1st-of-month run. Always reads fresh, never throws past
// the caller's own try/catch.
async function takeSnapshotsForOrg(orgId) {
  const model = await loadRevenueModel(orgId, { fresh: true });
  return takeSnapshotsIfDue(orgId, model);
}

async function getRevenueForecastAccuracy(orgId, { projectId = null, fresh = false, now } = {}) {
  const model = await loadRevenueModel(orgId, { fresh, now });
  if (projectId && !model.names.projects.has(projectId)) return { notFound: true };

  const { today } = model;
  const sum = sumAccs(model.accs.filter((a) => !projectId || a.project_id === projectId));
  const periods = [];
  for (let o = -1; o >= -ACCURACY_WINDOW; o -= 1) periods.push(monthBounds(today, o));

  // The forecast for a month is the LAST snapshot taken on or before its first
  // day — what was believed when the month began, not what was learnt as it
  // went. Two small indexed reads per month beat pulling a year of daily rows.
  const baselineByPeriod = new Map();
  await Promise.all(periods.map(async (period) => {
    const { data: latest, error } = await supabaseAdmin
      .from('re_forecast_snapshots')
      .select('generated_on')
      .eq('organization_id', orgId)
      .eq('period_start', period.start)
      .lte('generated_on', period.start)
      .order('generated_on', { ascending: false })
      .limit(1);
    if (error) throw error;
    if (!latest?.length) return;

    let query = supabaseAdmin
      .from('re_forecast_snapshots')
      .select('project_id, scheduled_amount, expected_amount, best_amount, worst_amount, data_sufficient, generated_on')
      .eq('organization_id', orgId)
      .eq('period_start', period.start)
      .eq('generated_on', latest[0].generated_on);
    if (projectId) query = query.eq('project_id', projectId);
    const { data: rows, error: rowsErr } = await query;
    if (rowsErr) throw rowsErr;
    if (!rows?.length) return;

    const total = (key) => toNaira(rows.reduce((n, r) => n + toKobo(r[key]), 0));
    baselineByPeriod.set(period.start, {
      scheduled: total('scheduled_amount'), expected: total('expected_amount'),
      best: total('best_amount'), worst: total('worst_amount'),
      data_sufficient: rows.every((r) => r.data_sufficient),
      generated_on: latest[0].generated_on,
    });
  }));

  // Net of money still held by a custodian: the forecast no longer counts it, so
  // the actual it is judged against must not either.
  const actualByPeriod = new Map(periods.map((p) => [p.start, toNaira(sum.actual[gi(p.offset)] - sum.escrow[gi(p.offset)])]));
  return {
    as_of: today,
    methodology_version: METHODOLOGY_VERSION,
    project_id: projectId,
    ...buildAccuracyRows({ today, periods, baselineByPeriod, actualByPeriod }),
  };
}

module.exports = {
  gatherForecastState,
  buildFallbackForecast,
  sanitizeStateForModel,
  resolveRefs,
  generateForecast,
  getOrGenerateForecast,
  // Predictive revenue intelligence
  REVENUE_MODEL,
  HORIZONS,
  buildRevenueModel,
  assembleRevenueForecast,
  assembleRevenueSummary,
  buildSnapshotRows,
  buildAccuracyRows,
  takeSnapshotsIfDue,
  takeSnapshotsForOrg,
  getRevenueForecast,
  getRevenueForecastSummary,
  getRevenueForecastAccuracy,
  onTimeProbability,
  recoveryHazard,
  outcomeAdjustment,
  isPeriodComplete,
  monthBounds,
  normalizeReservation,
  loadRevenueInputs,
};
