// aiAssistantService.js — SECTION 6 of the intelligence/outcome-tracking/
// AI assistant feature expansion. "Archta Intelligence": a conversational
// question-answering assistant over a workspace's own real data.
//
// ── Buyer privacy — the same boundary aiBrief.js draws ──────────────────
// Buyers in the context are BUYER_N tokens, and everything else that goes
// out — the typed question, earlier turns of the chat, saved project
// summaries — passes through the request's vault (services/aiPrivacy.js),
// which replaces the buyers' names and any phone number or email address
// with codes. The real words are put back into the reply before anyone sees
// it. The vault cannot recognise a nickname, a misspelling or a person the
// workspace has no record of; see aiPrivacy.js. Project and sales rep names
// are not buyers' personal data and are sent as they are.
//
// ── Context, not a raw database connection ───────────────────────────────
// "Do not give the model raw unrestricted database access" — every number
// below is read by THIS server first, gathered by question category (see
// detectQuestionCategory), and handed to the model as one small structured
// object. The model never runs a query of its own.
const env = require('../config/env');
const { supabaseAdmin } = require('../middleware/orgContext');
const { lagosToday } = require('./overdueService');
const { isInstallmentPlan } = require('./saleKind');
const finance = require('./financeFigures');
const { monthStartOfDate, lagosDayStartInstant, addDays } = require('../utils/lagosTime');
const paymentStress = require('./paymentStressService');
const projectHealth = require('./projectHealthService');
const commissions = require('./commissionService');
const escrow = require('./escrowService');
const outcomes = require('./outcomeService');
const aiUsage = require('./aiUsage');
const aiPrivacy = require('./aiPrivacy');
const recoveryPlaybook = require('./recoveryPlaybookService');
const { nairaDecimals } = require('../utils/money');

const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
const MODEL = env.openai.briefModel;
// Shorter than aiBrief's 45s/three-attempt retry — that runs unattended
// overnight; this runs with a person watching a chat window, so a
// worthwhile second attempt has to be quick or not worth making at all.
const REQUEST_TIMEOUT_MS = 20_000;
const RETRY_DELAYS_MS = [0, 2_000];
const MAX_CONVERSATION_HISTORY = 10;

const CATEGORIES = ['collections', 'buyers', 'projects', 'sales', 'documents', 'executive'];

// AUDIT FIX (P10) — pages through a whole table rather than one unbounded
// select() — gatherCategoryContext's document-status breakdown (and, before the
// Payment Stress category replaced the credit-score distribution, the base
// context's too) used to fetch every row this org has EVER had just to bucket-
// count them, a read that grows forever as the org's buyer/document history
// grows, for a workspace years into operation with this assistant open
// routinely.
const CONTEXT_PAGE_SIZE = 1000;
async function fetchAllForContext(table, column, orgId) {
  const rows = [];
  let offset = 0;
  for (;;) {
    const { data, error } = await supabaseAdmin
      .from(table)
      .select(column)
      .eq('organization_id', orgId)
      .order('id', { ascending: true })
      .range(offset, offset + CONTEXT_PAGE_SIZE - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < CONTEXT_PAGE_SIZE) break;
    offset += CONTEXT_PAGE_SIZE;
  }
  return rows;
}

// Pure — keyword-matched against the question text, checked in a fixed
// order so a question mentioning more than one area still resolves to
// exactly one category (the FIRST one it matches), same as aiBrief's own
// STAGES lookups always resolving to one definite answer. 'executive' is
// the default: a question naming none of these specifically gets the full
// operational snapshot, which is the safer thing to hand a broad question
// rather than an arbitrarily narrow guess.
function detectQuestionCategory(question) {
  const q = String(question || '').toLowerCase();
  // \w* on every stem, not a bare \b(word)\b — "collect" alone would never
  // match inside "collections", since \b needs an actual word boundary
  // immediately after "collect" and "ions" leaves none.
  if (/\b(collect\w*|revenue|cash ?flow|income|paid|payment\w*)\b/.test(q)) return 'collections';
  if (/\b(buyer\w*|customer\w*|default\w*|risk\w*|credit score)\b/.test(q)) return 'buyers';
  if (/\b(project\w*|unit\w*|construction|milestone\w*|estate\w*)\b/.test(q)) return 'projects';
  if (/\b(reps?|sales ?rep\w*|commission\w*|leaderboard|salesperson\w*)\b/.test(q)) return 'sales';
  if (/\b(document\w*|letter\w*|deed\w*|sign\w*|unsigned|agreement\w*)\b/.test(q)) return 'documents';
  return 'executive';
}

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}
function naira(n) {
  return '₦' + Math.abs(Number(n || 0)).toLocaleString('en-NG', nairaDecimals(n));
}

// ── Buyer ref tokenization — see this file's own header ──────────────────
function createRefTokenizer() {
  const refByCustomerId = new Map();
  const nameByRef = new Map();
  let counter = 0;

  function refFor(customerId, fullName) {
    if (!customerId) return null;
    if (!refByCustomerId.has(customerId)) {
      counter += 1;
      const ref = `BUYER_${counter}`;
      refByCustomerId.set(customerId, ref);
      nameByRef.set(ref, fullName || 'Unnamed buyer');
    }
    return refByCustomerId.get(customerId);
  }

  return { refFor, nameByRef };
}

function resolveRefsInText(text, nameByRef) {
  let out = String(text || '');
  for (const [ref, name] of nameByRef) out = out.replace(new RegExp(`\\b${ref}\\b`, 'g'), name);
  return out;
}

// ── Base context — always included, every category ───────────────────────
async function gatherBaseContext(orgId, tokenizer, now = new Date()) {
  const today = lagosToday(now);
  const thisMonthStart = monthStartOfDate(today);
  const lastMonthDate = new Date(`${thisMonthStart}T00:00:00Z`);
  lastMonthDate.setUTCMonth(lastMonthDate.getUTCMonth() - 1);
  const lastMonthStart = lastMonthDate.toISOString().slice(0, 7) + '-01';

  const [
    book, { data: overdueRows }, stressAttention, stressDistribution,
    { data: agentActions }, communicationEffectiveness, playbook,
  ] = await Promise.all([
    // Collections and overdue from financeFigures: the same arithmetic as every page.
    finance.loadBook(orgId, { now }),
    supabaseAdmin.from('re_installment_schedule')
      .select(`id, amount_due, due_date, re_installment_plans!inner(status, re_reservations!inner(
        id, status, property_type, re_customers(id, full_name)))`)
      .eq('organization_id', orgId)
      .eq('status', 'overdue'),
    // The Payment Stress category (the one rating every screen shows), never the
    // 0-100 credit score or the default-risk score: the assistant must not answer
    // with a rating the user's own screen disagrees with. Each read is fenced — a
    // failure leaves that part of the context empty, not the answer.
    paymentStress.buyersNeedingAttention(orgId, { limit: 5 }).catch(() => []),
    paymentStress.categoryDistribution(orgId).catch(() => null),
    supabaseAdmin.from('re_agent_actions').select('agent_name, outcome')
      .eq('organization_id', orgId).gte('created_at', new Date(Date.now() - 7 * 86_400_000).toISOString()),
    outcomes.getCommunicationEffectiveness(orgId).catch(() => null),
    recoveryPlaybook.getPlaybook(orgId).catch(() => []),
  ]);

  const overdueByCustomer = new Map();
  for (const row of await finance.netOwedRows(orgId, overdueRows)) {
    const customer = row.re_installment_plans?.re_reservations?.re_customers;
    if (!customer) continue;
    // A cash buyer who has not paid yet is not an at-risk buyer (saleKind.js).
    if (!isInstallmentPlan(row.re_installment_plans?.re_reservations)) continue;
    const ref = tokenizer.refFor(customer.id, customer.full_name);
    const entry = overdueByCustomer.get(ref) || { customer_ref: ref, overdue_amount: 0, count: 0, oldest_due: row.due_date };
    entry.overdue_amount = round2(entry.overdue_amount + Number(row.amount_due || 0));
    entry.count += 1;
    if (row.due_date < entry.oldest_due) entry.oldest_due = row.due_date;
    overdueByCustomer.set(ref, entry);
  }
  const atRiskBuyers = [...overdueByCustomer.values()]
    .sort((a, b) => b.overdue_amount - a.overdue_amount)
    .slice(0, 10)
    .map((r) => ({ ...r, days_late: Math.max(0, Math.round((Date.parse(today) - Date.parse(r.oldest_due)) / 86_400_000)) }));

  const agentSummary = {};
  for (const row of agentActions || []) {
    if (!agentSummary[row.agent_name]) agentSummary[row.agent_name] = { sent: 0, skipped: 0, other: 0 };
    const bucket = String(row.outcome).startsWith('sent') ? 'sent' : String(row.outcome).startsWith('skipped') ? 'skipped' : 'other';
    agentSummary[row.agent_name][bucket] += 1;
  }

  // What a custodian still holds, footnoting the collections below without
  // changing them. Unreadable → no footnote (the answer must not depend on it).
  const escrowPosition = await escrow.escrowPosition(orgId, { month: today.slice(0, 7) }).catch(() => null);

  const monthly = finance.monthlyCollected(book, 2);

  return {
    today,
    collections: {
      this_month: monthly[1].amount,
      last_month: monthly[0].amount,
      // Of this_month, the part still held by a custodian (not yet the developer's to spend).
      this_month_of_which_in_escrow: escrowPosition ? escrowPosition.in_escrow_matched_in_month : 0,
      in_escrow_total: escrowPosition ? escrowPosition.in_escrow_total : 0,
      in_escrow_not_matched_to_a_recorded_payment: escrowPosition ? escrowPosition.in_escrow_unmatched : 0,
    },
    overdue: {
      total_amount: round2([...overdueByCustomer.values()].reduce((s, r) => s + r.overdue_amount, 0)),
      buyer_count: overdueByCustomer.size,
    },
    at_risk_buyers: atRiskBuyers,
    // Elevated and Critical buyers, worst first. A category and counts-only reasons;
    // the name is tokenised here, after the category was decided.
    buyers_needing_attention: stressAttention.map((r) => ({
      customer_ref: tokenizer.refFor(r.customer_id, r.customer_name),
      payment_stress: r.category_label,
      reasons: r.reasons,
      unit: r.unit_number || null,
      project: r.project || null,
    })),
    // Buyers with an open balance, by category, among those assessed in the last
    // few days. Describes payment behaviour on record; predicts nothing.
    payment_stress_distribution: stressDistribution,
    agent_action_summary_last_7_days: agentSummary,
    // Already-derived, plain-English sentences (Section 3) — handed
    // straight through rather than the raw breakdown, since the assistant
    // needs "what works", not a second copy of that analysis to redo itself.
    communication_insights: communicationEffectiveness ? outcomes.deriveTopInsights(communicationEffectiveness) : [],
    recovery_playbook_summary: (playbook || [])
      .filter((s) => s.has_enough_data)
      .map((s) => ({ stage: s.escalation_label, recovery_rate: s.recovery_rate, best_channel: s.best_channel })),
  };
}

// ── Category-specific context — added on top of the base above ───────────
async function gatherCategoryContext(orgId, category, tokenizer, now = new Date()) {
  if (category === 'collections') {
    const { data } = await supabaseAdmin
      .from('re_payments')
      .select('amount, re_installment_schedule!inner(re_installment_plans!inner(re_reservations!inner(re_units!inner(re_projects(name)))))')
      .eq('organization_id', orgId)
      .is('voided_at', null)
      .is('reallocated_from_payment_id', null)
      .gte('paid_at', lagosDayStartInstant(monthStartOfDate(lagosToday(now))));
    const byProject = new Map();
    for (const row of data || []) {
      const name = row.re_installment_schedule?.re_installment_plans?.re_reservations?.re_units?.re_projects?.name || 'Unassigned';
      byProject.set(name, round2((byProject.get(name) || 0) + Number(row.amount || 0)));
    }
    return { collections_by_project_this_month: Object.fromEntries(byProject) };
  }

  if (category === 'buyers') {
    const worst = await paymentStress.buyersNeedingAttention(orgId, { limit: 15 }).catch(() => []);
    return {
      highest_payment_stress_buyers: worst.map((r) => ({
        customer_ref: tokenizer.refFor(r.customer_id, r.customer_name), payment_stress: r.category_label, reasons: r.reasons,
      })),
    };
  }

  if (category === 'projects') {
    const { data } = await supabaseAdmin
      .from('re_project_health')
      .select('health_score, re_projects(name)')
      .eq('organization_id', orgId)
      .eq('computed_date', lagosToday());
    return {
      project_health_scores: (data || []).map((p) => ({ project: p.re_projects?.name, health_score: p.health_score })),
    };
  }

  if (category === 'sales') {
    const rows = await commissions.leaderboard(orgId);
    return {
      rep_leaderboard: rows.slice(0, 10).map((r) => ({
        rep_name: r.name, deals_closed: r.deals_closed, total_collected: r.total_collected,
        of_which_in_escrow: r.of_which_in_escrow,
        collection_rate: r.collection_rate, commission_earned: r.commission_earned,
      })),
    };
  }

  if (category === 'documents') {
    const rows = await fetchAllForContext('re_documents', 'status', orgId);
    const byStatus = {};
    for (const row of rows) byStatus[row.status] = (byStatus[row.status] || 0) + 1;
    return { document_status_breakdown: byStatus };
  }

  // executive — the full snapshot, one call each, already narrow by design.
  const [collections, buyers, projects, sales] = await Promise.all([
    gatherCategoryContext(orgId, 'collections', tokenizer),
    gatherCategoryContext(orgId, 'buyers', tokenizer),
    gatherCategoryContext(orgId, 'projects', tokenizer),
    gatherCategoryContext(orgId, 'sales', tokenizer),
  ]);
  return { ...collections, ...buyers, ...projects, ...sales };
}

const SYSTEM_PROMPT =
  'You are Archta Intelligence, a business analytics assistant for a Nigerian property developer. ' +
  'You have access to real operational data for this workspace, provided below as JSON. Answer questions ' +
  'directly using that data. Be specific with numbers — always use actual figures from the context, never ' +
  'generic answers. Format amounts in Nigerian naira with the ₦ symbol. When collections drop, explain exactly ' +
  'which project or buyer segment drove the change using the data given. When asked about risk, name specific ' +
  'buyers using their customer_ref token exactly as given (e.g. "BUYER_3") — it is replaced with their real name ' +
  'automatically before anyone reads your answer, so never invent a name and never write out a real name yourself. ' +
  'When asked for recommendations, give actionable steps a collections officer can take today. ' +
  'When collections.this_month_of_which_in_escrow is above zero, say that part is still held by a custodian ' +
  'and not yet available to the developer. Keep answers ' +
  'concise — 3 to 5 sentences unless asked to elaborate. Never make up a number, a buyer, a project or a trend — ' +
  'if the context below does not contain the answer, say so plainly rather than guessing. Prior conversation ' +
  'turns are provided for continuity only — they may be stale or incomplete; the CONTEXT DATA below is always ' +
  'the current source of truth and overrides anything a prior turn seemed to say. Present recommendations as ' +
  'recommendations, never as guaranteed outcomes. If completed_project_history is present, its key_metrics are ' +
  'verified figures computed directly from that project\'s recorded history — state them as fact. Its summary ' +
  'field is an EARLIER AI-generated narrative interpretation of the same project, not a verified record — when ' +
  'you draw on it, make clear you are relaying a prior summary, not restating a confirmed fact. ' +
  'CONFIDENCE BLOCK: when your answer is grounded in quantifiable data from the context (a count, a total, a ' +
  'rate, a trend), end your reply with a single-line JSON object, on its own line, after all prose, in exactly ' +
  'this shape: {"confidence": "high"|"medium"|"low", "sample_size": <integer count of records the answer is ' +
  'based on>, "date_range": "<e.g. 30 days>", "caveat": "<optional short warning, or omit the field entirely>"}. ' +
  'confidence reflects how much data actually supports the answer, not how confident your prose sounds — few ' +
  'records or a narrow date range means low or medium, never high. Do not wrap it in a code fence, do not label ' +
  'it, and do not mention this JSON block anywhere in the prose above it. If the answer is not grounded in ' +
  'quantifiable data at all (a definitional question, a request for general advice), omit the block entirely. ' +
  'Tokens such as NAME_1, PHONE_1 and EMAIL_1 stand for personal details that are withheld; copy them exactly ' +
  'if you need to refer to them.';

// Below this many supporting records, a caveat is enforced regardless of
// whether the model remembered to add one.
const MIN_CONFIDENT_SAMPLE_SIZE = 5;
const LIMITED_DATA_CAVEAT = 'Limited data — this insight will improve as more operational history accumulates.';

// Extracts the trailing confidence JSON block the system prompt asks the
// model for, and returns the answer text with it stripped out — the block
// is metadata about the answer, never part of what the user reads (item 2's
// own "not as part of the answer text"). Defensive by necessity: this is
// free-text model output, not a structured response_format the way
// aiBrief.js's own OpenAI call uses, so a model that forgets the block, mis-
// formats it, or wraps it in a code fence must degrade to "no evidence"
// rather than corrupting the visible answer.
function extractConfidenceBlock(rawText) {
  const text = String(rawText || '').trim();
  const lastBrace = text.lastIndexOf('{');
  if (lastBrace === -1) return { answer: text, confidence: null };

  // Strip a trailing code fence the model sometimes wraps the block in
  // despite being asked not to.
  const candidate = text.slice(lastBrace).replace(/```\s*$/, '').trim();
  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return { answer: text, confidence: null };
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.confidence) return { answer: text, confidence: null };

  const answerWithoutBlock = text.slice(0, lastBrace).replace(/```(?:json)?\s*$/i, '').trim();
  const sampleSize = Number.isFinite(Number(parsed.sample_size)) ? Number(parsed.sample_size) : null;
  let caveat = parsed.caveat ? String(parsed.caveat).slice(0, 300) : null;
  // Deterministic, not trusted to the model: a caveat on thin data must
  // always be present, not merely whenever the model remembered to add one.
  if (sampleSize != null && sampleSize < MIN_CONFIDENT_SAMPLE_SIZE && !caveat) {
    caveat = LIMITED_DATA_CAVEAT;
  }

  return {
    // Never leave an empty bubble if the model's whole reply was the JSON
    // block with no prose above it.
    answer: answerWithoutBlock || text,
    confidence: {
      confidence: ['high', 'medium', 'low'].includes(parsed.confidence) ? parsed.confidence : null,
      sample_size: sampleSize,
      date_range: parsed.date_range ? String(parsed.date_range).slice(0, 100) : null,
      caveat,
    },
  };
}

function isRetryable(err) {
  if (err.malformedResponse) return true;
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return true;
  const status = Number((/OpenAI (\d{3})/.exec(err.message) || [])[1] || 0);
  if (!status) return true;
  if (status === 429) return true;
  return status >= 500;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// `context` arrives already scrubbed; the question and the earlier turns are scrubbed here.
async function requestAnswerFromModel(question, context, history, vault) {
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    ...history.slice(-MAX_CONVERSATION_HISTORY).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: vault.scrub(String(m.content || '')).slice(0, 2000) })),
    { role: 'user', content: `CONTEXT DATA (JSON):\n${JSON.stringify(context)}\n\nQUESTION: ${vault.scrub(String(question || ''))}` },
  ];

  const response = await fetch(OPENAI_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.openai.apiKey}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    body: JSON.stringify({ model: MODEL, messages }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`OpenAI ${response.status}: ${detail.slice(0, 200)}`);
  }
  const json = await response.json();
  const content = json.choices?.[0]?.message?.content;
  if (!content) throw Object.assign(new Error('OpenAI returned an empty answer'), { malformedResponse: true });
  return { text: content, tokensUsed: json.usage?.total_tokens || null };
}

// No model reachable — the same "the product does not go silent" rule
// aiBrief's own fallback follows, answered from the exact same context
// object the model would have read, just without the model's own prose
// stitching it together.
function buildFallbackAnswer(context, { aiOff = false } = {}) {
  const lines = [
    `Collections this month: ${naira(context.collections.this_month)} (last month: ${naira(context.collections.last_month)}).`
      + (context.collections.this_month_of_which_in_escrow > 0
        ? ` Of this month's collections, ${naira(context.collections.this_month_of_which_in_escrow)} is still held in escrow.` : ''),
    `Overdue: ${naira(context.overdue.total_amount)} across ${context.overdue.buyer_count} buyer(s).`,
  ];
  if (context.buyers_needing_attention?.length) {
    lines.push(`Highest payment stress: ${context.buyers_needing_attention[0].customer_ref} (${context.buyers_needing_attention[0].payment_stress}).`);
  }
  lines.push(aiOff
    ? 'AI features are switched off for this workspace, so this is a direct read of the current numbers. The owner can switch them on in Settings.'
    : 'The AI model was unavailable, so this is a direct read of the current numbers rather than a written answer — try asking again shortly for a fuller response.');
  return lines.join(' ');
}

async function askAssistant(orgId, userId, question, conversationHistory = []) {
  const vault = await aiPrivacy.vaultOrNull(orgId, 'ai-assistant');
  const tokenizer = vault || createRefTokenizer();
  const category = detectQuestionCategory(question);
  // Lazy require — projectSummaryService itself requires this file (for
  // createRefTokenizer/resolveRefsInText), so a top-level require here
  // would be a circular one; deferred to call time, the same "avoid the two
  // modules referencing each other at load time" reasoning documentService.
  // generateDocument's own lazy require of receiptService already uses.
  const projectSummaries = require('./projectSummaryService');
  const [base, categoryContext, mentionedProjects] = await Promise.all([
    gatherBaseContext(orgId, tokenizer),
    gatherCategoryContext(orgId, category, tokenizer),
    // SECTION 8 (feature expansion) — institutional memory. A question
    // naming a completed project by name gets that project's own AI-
    // generated summary folded in, so "What happened with Project A?"
    // has real history to answer from rather than just this month's
    // snapshot. Never throws the whole request over a lookup that found
    // nothing relevant to add.
    projectSummaries.findMentionedProjectSummaries(orgId, question).catch(() => []),
  ]);
  const gathered = { ...base, ...categoryContext, question_category: category };
  if (mentionedProjects.length) gathered.completed_project_history = mentionedProjects;
  // One scrubbed copy: what is sent, what is stored with the answer, and what the
  // fallback reads.
  const context = vault ? vault.scrubDeep(gathered) : gathered;

  let answerText = null;
  let tokensUsed = null;
  let generatedBy = 'model';
  let lastError = null;
  // AUDIT FIX (FE2) — 'not_configured' (no OPENAI_API_KEY at all — a
  // permanent, admin-fixable state) vs 'model_error' (the key is there but
  // every retry against OpenAI itself failed — a transient state worth a
  // "try again"). Both used to collapse into the same generated_by:
  // 'fallback' with nothing in the response telling the frontend which one
  // it was looking at.
  let fallbackReason = null;

  // #19 (C2-M5): the workspace's stored daily allowance, taken before the call.
  const quota = env.openai.apiKey ? await aiUsage.takeModelCall(orgId, 'assistant') : null;

  if (env.openai.apiKey && !quota.allowed) {
    lastError = new Error(`AI allowance: ${quota.reason}`);
    fallbackReason = ['daily_cap', 'ai_off'].includes(quota.reason) ? quota.reason : 'model_error';
  } else if (env.openai.apiKey && !vault) {
    lastError = new Error('the buyer list could not be read, so nothing is sent to the model');
    fallbackReason = 'model_error';
  } else if (env.openai.apiKey) {
    for (let attempt = 0; attempt < RETRY_DELAYS_MS.length; attempt += 1) {
      if (RETRY_DELAYS_MS[attempt]) await sleep(RETRY_DELAYS_MS[attempt]);
      try {
        const result = await requestAnswerFromModel(question, context, conversationHistory, vault);
        answerText = result.text;
        tokensUsed = result.tokensUsed;
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        if (!isRetryable(err)) break;
        console.warn(`[ai-assistant] model attempt ${attempt + 1}/${RETRY_DELAYS_MS.length} failed:`, err.message);
      }
    }
  } else {
    lastError = new Error('OPENAI_API_KEY not configured');
    fallbackReason = 'not_configured';
  }

  if (lastError || !answerText) {
    console.warn('[ai-assistant] falling back to a direct data readout:', lastError?.message);
    answerText = buildFallbackAnswer(context, { aiOff: fallbackReason === 'ai_off' });
    generatedBy = 'fallback';
    if (!fallbackReason) fallbackReason = 'model_error';
  }

  // CONFIDENCE AND EVIDENCE DISPLAY — stripped from the model's raw reply
  // BEFORE ref-resolution and storage, so BUYER_N tokens are only ever
  // resolved (and only the visible prose is ever stored/shown) — the block
  // itself is never real prose to resolve refs in. A fallback answer's
  // deterministic prose never contains one, so this naturally no-ops
  // (confidence stays null) for that path without a separate branch.
  const { answer: answerWithoutConfidence, confidence } = extractConfidenceBlock(answerText);
  const restore = (text) => (vault ? vault.restore(text) : resolveRefsInText(text, tokenizer.nameByRef));
  const resolvedAnswer = restore(answerWithoutConfidence);
  if (confidence?.caveat) confidence.caveat = restore(confidence.caveat);

  // RECOMMENDATION FEEDBACK — the inserted row's own id is returned to the
  // caller as conversation_id so a later POST /ai/feedback vote can be
  // traced back to the exact context/model/category that produced it,
  // rather than only to whatever question/answer text the client still has.
  let conversationId = null;
  try {
    const { data: inserted, error: insertError } = await supabaseAdmin.from('re_ai_conversations').insert({
      organization_id: orgId,
      user_id: userId,
      question: String(question).slice(0, 2000),
      answer: resolvedAnswer.slice(0, 5000),
      question_category: category,
      context_snapshot: context,
      tokens_used: tokensUsed,
      generated_by: generatedBy,
    }).select('id').single();
    if (insertError) throw insertError;
    conversationId = inserted.id;
  } catch (err) {
    // A logging failure must not cost the person waiting on this answer —
    // conversationId simply stays null, same as it always was before this
    // feature existed.
    console.warn('[ai-assistant] could not store conversation:', err.message);
  }

  return {
    answer: resolvedAnswer, category, generated_by: generatedBy, fallback_reason: fallbackReason,
    conversation_id: conversationId, confidence,
  };
}

// RECOMMENDATION FEEDBACK — POST /ai/feedback (routes/ai.js), which
// validates feedback/question/answer BEFORE calling this, same "validate in
// the route, assume valid input here" convention askAssistant's own caller
// already follows for `question`. This function itself never throws: a vote
// that failed to record must not read as an error to whoever just clicked a
// thumbs-up/down button, same "instrumentation must not cost the real
// action" rule this file's own conversation-logging above follows.
async function submitFeedback(orgId, userId, { conversationId = null, question, answer, feedback }) {
  try {
    const { error } = await supabaseAdmin.from('re_ai_feedback').insert({
      organization_id: orgId,
      user_id: userId,
      conversation_id: conversationId || null,
      question: String(question).slice(0, 2000),
      answer: String(answer).slice(0, 5000),
      feedback,
    });
    if (error) throw error;
    return { recorded: true };
  } catch (err) {
    console.warn('[ai-assistant] could not record feedback:', err.message);
    return { recorded: false };
  }
}

// READ-BACK of the votes above — GET /ai/feedback/summary (owner and sales
// director). Ratings by answer type (the question_category of the linked
// re_ai_conversations row; a vote on a fallback answer has no conversation,
// so it is 'uncategorised') plus the most recent low-rated answers.
//
// Counts are always exact; a per-type RATE is only returned once that type has
// MIN_SAMPLE_SIZE votes (outcomeService's own threshold), same rule the other
// analytics reads follow, so two thumbs-down never read as "0% satisfaction".
// Pure aggregation is split out (summarizeFeedback) so it is unit-testable.
const FEEDBACK_SCAN_LIMIT = 5000;
const RECENT_LOW_RATED = 10;

function summarizeFeedback(rows, { minSample = 5, recentLimit = RECENT_LOW_RATED } = {}) {
  const list = rows || [];
  const byType = new Map();
  for (const row of list) {
    const conv = Array.isArray(row.re_ai_conversations) ? row.re_ai_conversations[0] : row.re_ai_conversations;
    const category = (conv && conv.question_category) || 'uncategorised';
    const entry = byType.get(category) || { category, total: 0, positive: 0, negative: 0 };
    entry.total += 1;
    if (row.feedback === 'positive') entry.positive += 1; else entry.negative += 1;
    byType.set(category, entry);
  }
  const rate = (positive, total) => (total >= minSample ? Math.round((positive / total) * 100) / 100 : null);
  const positive = list.filter((r) => r.feedback === 'positive').length;

  const clip = (text, max) => {
    const t = String(text || '');
    return t.length > max ? `${t.slice(0, max - 1)}…` : t;
  };

  return {
    total: list.length,
    positive,
    negative: list.length - positive,
    positive_rate: rate(positive, list.length),
    by_type: [...byType.values()]
      .map((e) => ({ ...e, positive_rate: rate(e.positive, e.total) }))
      .sort((a, b) => b.total - a.total),
    recent_low_rated: list
      .filter((r) => r.feedback === 'negative')
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .slice(0, recentLimit)
      .map((r) => {
        const conv = Array.isArray(r.re_ai_conversations) ? r.re_ai_conversations[0] : r.re_ai_conversations;
        return {
          id: r.id,
          category: (conv && conv.question_category) || 'uncategorised',
          question: clip(r.question, 240),
          answer: clip(r.answer, 360),
          created_at: r.created_at,
        };
      }),
    min_sample_size: minSample,
  };
}

async function getFeedbackSummary(orgId) {
  const { MIN_SAMPLE_SIZE } = require('./outcomeService');
  const { data, error } = await supabaseAdmin
    .from('re_ai_feedback')
    .select('id, feedback, question, answer, created_at, re_ai_conversations(question_category)')
    .eq('organization_id', orgId)
    .order('created_at', { ascending: false })
    .limit(FEEDBACK_SCAN_LIMIT);
  if (error) throw error;
  return summarizeFeedback(data, { minSample: MIN_SAMPLE_SIZE });
}

// ── Proactive insights ─────────────────────────────────────────────────
// jobs/daily.js, once per org per day, AFTER that org's brief has been
// generated — reusing overdueAlerts.notifyOverdue's OWN already-computed
// new_overdue count (passed in) rather than re-querying "who became
// overdue today" a second time in the same morning pass.
//
// "A buyer with a Stable payment record just missed a payment": the Payment
// Stress category (paymentStressService) is Stable only when none of its six
// signals has fired, so a Stable buyer with an installment overdue as of
// yesterday is, by construction, someone whose first miss this is. Read from the
// category — the one rating every screen shows — not the credit score. The job
// assesses each workspace just before this runs, so the category is today's.
const COLLECTIONS_DROP_THRESHOLD = 0.15;
const PROJECT_HEALTH_THRESHOLD = 60; // matches projectHealthService.CRITICAL_THRESHOLD
const NEW_OVERDUE_SURGE_THRESHOLD = 5;

async function sameDayMonthOverMonthCollections(orgId, now = new Date()) {
  const today = lagosToday(now);
  const dayOfMonth = Number(today.slice(8, 10));
  const thisMonthStart = monthStartOfDate(today);
  const lastMonthDate = new Date(`${thisMonthStart}T00:00:00Z`);
  lastMonthDate.setUTCMonth(lastMonthDate.getUTCMonth() - 1);
  const lastMonthStart = lastMonthDate.toISOString().slice(0, 7) + '-01';
  // The same day of last month, never later than last month's own last day:
  // on 31 Dec "the 31st of November" is 1 Dec, which is this month.
  const lastMonthLastDay = addDays(thisMonthStart, -1);
  const candidate = addDays(lastMonthStart, dayOfMonth - 1);
  const lastMonthSameDay = candidate > lastMonthLastDay ? lastMonthLastDay : candidate;

  // Lagos days, both ends inclusive, from financeFigures (dated money only).
  const book = await finance.loadBook(orgId, { now });
  return {
    this_month_to_date: finance.collectedBetween(book, thisMonthStart, book.today).amount,
    last_month_same_point: finance.collectedBetween(book, lastMonthStart, lastMonthSameDay).amount,
  };
}

async function findNewlyMissedStableBuyers(orgId, now = new Date()) {
  // Yesterday on the Lagos calendar. `Date.now() - 24h` read as a UTC date is
  // the wrong day for the hour between 00:00 and 01:00 Lagos.
  const yesterday = addDays(lagosToday(now), -1);
  const { data } = await supabaseAdmin
    .from('re_installment_schedule')
    .select(`due_date, re_installment_plans!inner(re_reservations!inner(
      property_type, re_customers!inner(id, full_name)))`)
    .eq('organization_id', orgId)
    .eq('status', 'overdue')
    .eq('due_date', yesterday);

  const missed = new Map();
  for (const row of data || []) {
    if (!isInstallmentPlan(row.re_installment_plans?.re_reservations)) continue;
    const customer = row.re_installment_plans?.re_reservations?.re_customers;
    if (customer) missed.set(customer.id, customer.full_name);
  }
  if (!missed.size) return [];
  const categories = await paymentStress.getForCustomers(orgId, [...missed.keys()], { now }).catch(() => new Map());
  return [...missed.entries()].filter(([id]) => (categories.get(id) || {}).category === 'stable').map(([, name]) => name);
}

// Returns the insight filed, or null if nothing crossed a threshold today
// (the common case — most days are quiet, and a quiet day files nothing).
// alreadyFiledToday guards against calling this twice for the same org on
// the same date (jobs/daily.js's own per-run dedup, checked by the caller).
async function checkProactiveInsights(orgId, { newOverdueCount = 0, now = new Date() } = {}) {
  const [collectionsComparison, criticalProjects, newlyMissedStable] = await Promise.all([
    sameDayMonthOverMonthCollections(orgId, now),
    projectHealth.criticalProjects(orgId),
    findNewlyMissedStableBuyers(orgId, now),
  ]);

  let trigger = null;
  let message = null;
  let question = null;

  const { this_month_to_date: thisMonth, last_month_same_point: lastMonth } = collectionsComparison;
  const drop = lastMonth > 0 ? (lastMonth - thisMonth) / lastMonth : 0;
  if (drop >= COLLECTIONS_DROP_THRESHOLD) {
    trigger = 'collections_drop';
    const pct = Math.round(drop * 100);
    message = `Collections are down ${pct}% this month so far. Tap to find out why.`;
    question = 'Why did collections drop this month?';
  } else if (criticalProjects?.length) {
    trigger = 'project_health_drop';
    message = `${criticalProjects[0].re_projects?.name || 'A project'}'s health score has dropped to ${criticalProjects[0].health_score}. Tap to find out why.`;
    question = 'Which project is performing worst right now and why?';
  } else if (newOverdueCount > NEW_OVERDUE_SURGE_THRESHOLD) {
    trigger = 'new_overdue_surge';
    message = `${newOverdueCount} buyers became overdue today. Tap for a breakdown.`;
    question = 'Which buyers just became overdue today?';
  } else if (newlyMissedStable.length) {
    trigger = 'high_score_buyer_missed_payment'; // the stored trigger name is kept: it is a column value, not a label
    message = `${newlyMissedStable[0]} had a Stable payment record but just missed a payment. Tap for details.`;
    question = 'Which buyers need attention on payments right now?';
  }

  if (!trigger) return null;

  const { data, error } = await supabaseAdmin
    .from('re_ai_proactive_insights')
    .insert({ organization_id: orgId, message, question, trigger_reason: trigger })
    .select('id')
    .single();
  if (error) throw error;
  return data;
}

module.exports = {
  CATEGORIES,
  detectQuestionCategory,
  gatherBaseContext,
  gatherCategoryContext,
  buildFallbackAnswer,
  askAssistant,
  resolveRefsInText,
  // Exported for projectSummaryService (SECTION 8 — feature expansion): the
  // exact same buyer-name ref/resolve mechanism this file's own header
  // establishes, reused rather than a second implementation of the same
  // privacy boundary.
  createRefTokenizer,
  checkProactiveInsights,
  COLLECTIONS_DROP_THRESHOLD,
  PROJECT_HEALTH_THRESHOLD,
  NEW_OVERDUE_SURGE_THRESHOLD,
  submitFeedback,
  getFeedbackSummary,
  summarizeFeedback,
  // Exported for logic.test.js — pure, no database, directly unit-testable.
  extractConfidenceBlock,
  // Exported for logic.test.js — the two Lagos-boundary reads behind the proactive insight.
  sameDayMonthOverMonthCollections,
  findNewlyMissedStableBuyers,
};
