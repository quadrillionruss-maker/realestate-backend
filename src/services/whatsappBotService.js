// whatsappBotService.js — SECTION 9, the buyer-facing WhatsApp mini app.
//
// A buyer messages the business number; this resolves which workspace owns
// that number, who the buyer is, what they want, and answers — all without
// a human, the same "cheapest admin saving" reasoning portalService.js
// states for its own three questions. Where portalService needs a link a
// developer sends, this needs nothing: the buyer just types.
//
// Reuses SECTION 5's outbound primitive (notificationService.sendWhatsApp/
// sendWhatsAppDocument) rather than inventing a second one — see that
// file's own comment on why it was built a section early.
const env = require('../config/env');
const { supabaseAdmin } = require('../middleware/orgContext');
const notify = require('./notificationService');
const automation = require('./whatsappAutomationService');
const consent = require('./whatsappConsentService');
const phoneRules = require('../utils/phone');
const { createSignedUrl } = require('./documentStorage');
const { documentFileName } = require('./documentNames');
const { initInstallmentPayment } = require('./paystackService');
const { isOutright } = require('./saleKind');
// collectionsAgent never requires this file back, so there is no cycle to
// guard against here the way documentService.js's lazy require of
// receiptService has to.
const collectionsAgent = require('./collectionsAgent');
const sentimentService = require('./sentimentService');
const aiUsage = require('./aiUsage');
const aiPrivacy = require('./aiPrivacy');
const { nairaDecimals } = require('../utils/money');

const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
const MODEL = env.openai.briefModel;
const CLASSIFY_TIMEOUT_MS = 12_000;

const INTENTS = ['check_balance', 'next_payment', 'pay_now', 'get_receipt', 'speak_to_agent'];

const naira = (amount) => {
  const n = Number(amount || 0);
  return (n < 0 ? '-' : '') + '₦' + Math.abs(n).toLocaleString('en-NG', nairaDecimals(n));
};
const fmtDate = (value) =>
  new Date(value).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
const asArray = (value) => (Array.isArray(value) ? value : value ? [value] : []);

// ── Intent classification ───────────────────────────────────────────────────
// OpenAI function calling, forced to call classify_intent — the model has no
// choice but to return one of the five names, never free text. The message
// goes out through a vault (services/aiPrivacy.js): names, phone numbers and
// email addresses the buyer typed are replaced with codes.
const CLASSIFY_FUNCTION = {
  name: 'classify_intent',
  description: "Classify a property buyer's WhatsApp message into exactly one intent.",
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['intent'],
    properties: {
      intent: {
        type: 'string',
        enum: INTENTS,
        description:
          'check_balance: how much they have paid/owe overall. next_payment: when/how much is next due. ' +
          'pay_now: they want to pay online right now. get_receipt: they want a copy of their receipt. ' +
          'speak_to_agent: anything else — a complaint, a question this cannot answer, or genuinely unclear.',
      },
    },
  },
};

// Used with no OPENAI_API_KEY, or if the model call fails — a buyer's
// message still gets an answer either way, degraded to keyword matching
// rather than left unanswered. Defaults to speak_to_agent, same as the
// model is instructed to: on a financial matter, an uncertain guess is
// worse than a human following up.
function keywordIntent(text) {
  const t = String(text || '').toLowerCase();
  if (/\breceipt\b/.test(t)) return 'get_receipt';
  // FEATURE — WhatsApp payment collection loop. The product spec names
  // three exact trigger words — PAY, PAYMENT, I WANT TO PAY — which the
  // OpenAI classifier (when configured) already handles correctly on its
  // own judgment; this is the KEYWORD fallback path, used when no OpenAI
  // key is set or the model call fails, and it must catch the same three
  // bare words on its own rather than silently degrading to speak_to_agent.
  // A message actually about having ALREADY paid ("I already paid", "I've
  // paid") never reaches this far — collectionsAgent.parseReply's
  // ALREADY_PAID_RE intercepts it earlier in handleInboundMessage, before
  // the general classifier ever runs.
  // Checked BEFORE the broad bare "pay"/"payment" rule below: "next
  // payment", once that rule also matches bare "payment" anywhere, would
  // otherwise be swallowed by pay_now before ever reaching this line —
  // "when is my next payment due" is asking WHEN, not asking to pay now.
  if (/\b(balance|how much.*owe|outstanding|total paid)\b/.test(t)) return 'check_balance';
  if (/\b(next payment|when.*due|due date|next installment)\b/.test(t)) return 'next_payment';
  if (/\b(pay now|payment link|pay online|make.*payment|how do i pay|i want to pay|pay|payment)\b/.test(t)) return 'pay_now';
  return 'speak_to_agent';
}

async function classifyIntent(text, { orgId = null } = {}) {
  if (!env.openai.apiKey) return keywordIntent(text);
  // #19 (C2-M5): every inbound message would otherwise be a model call nobody bounds. The
  // workspace's stored daily allowance (config/aiCaps.js); past it, the keyword reading.
  if (!(await aiUsage.takeModelCall(orgId, 'whatsapp_intent')).allowed) return keywordIntent(text);
  const vault = await aiPrivacy.vaultOrNull(orgId, 'whatsapp-bot');
  if (!vault) return keywordIntent(text);

  try {
    const response = await fetch(OPENAI_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.openai.apiKey}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(CLASSIFY_TIMEOUT_MS),
      body: JSON.stringify({
        model: MODEL,
        messages: [
          {
            role: 'system',
            content: "You classify a property buyer's WhatsApp message for a Nigerian real estate developer. "
              + 'Always call classify_intent exactly once. If genuinely unclear, choose speak_to_agent.',
          },
          { role: 'user', content: vault.scrub(String(text || '')).slice(0, 1000) },
        ],
        tools: [{ type: 'function', function: CLASSIFY_FUNCTION }],
        tool_choice: { type: 'function', function: { name: 'classify_intent' } },
      }),
    });
    if (!response.ok) throw new Error(`OpenAI ${response.status}`);

    const json = await response.json();
    const call = json.choices?.[0]?.message?.tool_calls?.[0];
    const args = call?.function?.arguments ? JSON.parse(call.function.arguments) : null;
    return args?.intent && INTENTS.includes(args.intent) ? args.intent : 'speak_to_agent';
  } catch (err) {
    console.warn('[whatsapp-bot] intent classification failed, falling back to keywords:', err.message);
    return keywordIntent(text);
  }
}

// ── Buyer resolution ─────────────────────────────────────────────────────────
// Which workspace: the message's OWN phone_number_id names it directly —
// unlike Paystack's shared webhook (which has to try every known key
// because a charge event carries no org of its own), a WhatsApp Business
// number belongs to exactly one workspace, so this is a direct lookup, not
// a "try each" loop.
//
// Audit C2-M2 (#17): a number id is unique (migrations/123). Two rows for one
// number — only possible before 123 — are refused as unknown rather than guessed
// between, and a query error throws so the webhook can answer 503 (Meta retries)
// instead of reading "no such workspace".
async function resolveOrgByPhoneNumberId(phoneNumberId) {
  const id = String(phoneNumberId || '').trim();
  if (!id) return null;
  const { data, error } = await supabaseAdmin
    .from('re_org_settings')
    .select('organization_id')
    .eq('whatsapp_phone_number_id', id)
    .limit(2);
  if (error) throw error;
  if (!data || data.length !== 1) {
    if (data && data.length > 1) console.warn('[whatsapp-bot] a WhatsApp number id is saved in two workspaces; its messages are refused until one disconnects it');
    return null;
  }
  return data[0].organization_id;
}

// Which buyer: re_customers.phone is free text (however a rep typed it in:
// "0803 123 4567", "+234 803…"), so it cannot be searched as text — a LIKE on
// the last ten digits misses any number stored with a space in it, and the
// buyer's message then never matches anyone. The match is on phone_e164, the
// one normal form the database derives from `phone` (migrations/114), and the
// reader (utils/phone.js) still confirms every candidate, the same reading the
// send path applies before it ever messages a stored number.
//
// Buyers that predate the backfill (scripts/one-off/2026-12-phone-normalise-*)
// have no phone_e164 yet; for exactly those rows the old text match still runs,
// and so it does on a database that has not had migration 114 applied. Once the
// backfill has been run the second step finds nothing, because no row is left
// without a normal form.
async function findCustomerByWhatsAppNumber(orgId, fromNumber) {
  // Meta's wa_id is always country code + number with no "+", so it is read as
  // already international — never as a Nigerian number that lost its 0.
  const normalizedFrom = phoneRules.toWhatsAppDigits(fromNumber, { trustedInternational: true });
  if (!normalizedFrom) return null;
  const columns = 'id, full_name, phone, email, whatsapp_opt_out';
  const confirmed = (rows) => (rows || []).find((c) => phoneRules.toWhatsAppDigits(c.phone) === normalizedFrom) || null;

  const stored = await supabaseAdmin
    .from('re_customers')
    .select(columns)
    .eq('organization_id', orgId)
    .eq('phone_e164', `+${normalizedFrom}`)
    .limit(10);
  if (!stored.error) {
    const hit = confirmed(stored.data);
    if (hit) return hit;
  }

  let legacy = supabaseAdmin
    .from('re_customers')
    .select(columns)
    .eq('organization_id', orgId)
    .ilike('phone', `%${normalizedFrom.slice(-10)}`)
    .limit(50);
  // Only the rows that have no normal form — unless the column is not there at all.
  if (!stored.error) legacy = legacy.is('phone_e164', null);
  const { data: candidates } = await legacy;
  return confirmed(candidates);
}

// ── Buyer data (scoped to ACTIVE plans only — a quick chat answer, not the
// full paid-history reconciliation portalService's dashboard needs) ────────
async function loadActiveScheduleRows(orgId, customerId) {
  const { data: reservations } = await supabaseAdmin
    .from('re_reservations')
    .select(`
      id, property_type, re_units(unit_number),
      re_installment_plans(status, total_amount,
        re_installment_schedule(id, due_date, amount_due, status))
    `)
    .eq('organization_id', orgId)
    .eq('customer_id', customerId)
    .neq('status', 'cancelled');

  const rows = [];
  let totalContracted = 0;
  for (const reservation of reservations || []) {
    for (const plan of asArray(reservation.re_installment_plans)) {
      if (plan.status !== 'active') continue;
      totalContracted += Number(plan.total_amount || 0);
      for (const row of plan.re_installment_schedule || []) {
        rows.push({
          ...row, unit_number: reservation.re_units?.unit_number, reservation_id: reservation.id,
          // A cash sale is "to pay by a date", never overdue — to the buyer or in any total (saleKind.js).
          outright: isOutright(reservation),
          status: isOutright(reservation) && row.status === 'overdue' ? 'pending' : row.status,
        });
      }
    }
  }
  return { rows, totalContracted };
}

async function handleCheckBalance(orgId, customer) {
  const { rows, totalContracted } = await loadActiveScheduleRows(orgId, customer.id);
  const totalPaid = rows.filter((r) => r.status === 'paid').reduce((sum, r) => sum + Number(r.amount_due), 0);
  const overdue = rows.filter((r) => r.status === 'overdue').reduce((sum, r) => sum + Number(r.amount_due), 0);
  const balance = Math.max(0, totalContracted - totalPaid);

  if (!totalContracted) return `Hi ${customer.full_name}, we don't have an active payment plan on file for you yet. Please contact your sales office.`;

  return `Hi ${customer.full_name}, here is your balance:\n`
    + `Contracted: ${naira(totalContracted)}\nPaid so far: ${naira(totalPaid)}\nBalance: ${naira(balance)}`
    + (overdue ? `\nOverdue: ${naira(overdue)}` : '');
}

async function handleNextPayment(orgId, customer) {
  const { rows } = await loadActiveScheduleRows(orgId, customer.id);
  const open = rows
    .filter((r) => r.status === 'pending' || r.status === 'overdue')
    .sort((a, b) => String(a.due_date).localeCompare(String(b.due_date)));

  if (!open.length) return `Hi ${customer.full_name}, you have no upcoming installments — you're fully up to date.`;

  const next = open[0];
  if (next.outright) {
    return `Hi ${customer.full_name}, the amount to pay is ${naira(next.amount_due)}, to be paid by ${fmtDate(next.due_date)}`
      + (next.unit_number ? ` for Unit ${next.unit_number}` : '') + '.';
  }
  return `Hi ${customer.full_name}, your next payment is ${naira(next.amount_due)}, due ${fmtDate(next.due_date)}`
    + (next.unit_number ? ` for Unit ${next.unit_number}` : '')
    + (next.status === 'overdue' ? ' — this is currently overdue.' : '.');
}

// AUDIT FIX (NF3) — long enough that a buyer's own retry/impatience within
// a normal conversation doesn't mint a second Paystack transaction, short
// enough that someone who genuinely needs a fresh link a few minutes later
// (the first one failed to open, they changed their mind about paying now)
// isn't stuck waiting.
const PAY_NOW_COOLDOWN_MS = 5 * 60 * 1000;

async function handlePayNow(orgId, customer) {
  // Every inbound-message reply shares one template ('whatsapp_bot_reply'),
  // so this can't filter on that alone — a payment link is the one reply
  // that ever contains a Paystack checkout URL, which is what actually
  // distinguishes it from a balance/receipt/next-payment reply.
  const { data: recentLink } = await supabaseAdmin
    .from('re_notifications')
    .select('created_at')
    .eq('organization_id', orgId)
    .eq('channel', 'whatsapp')
    .eq('related_type', 're_customers')
    .eq('related_id', customer.id)
    .ilike('body', '%paystack%')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (recentLink && Date.now() - new Date(recentLink.created_at).getTime() < PAY_NOW_COOLDOWN_MS) {
    return `Hi ${customer.full_name}, we already sent you a payment link a few minutes ago — please check your recent messages.`;
  }

  const { rows } = await loadActiveScheduleRows(orgId, customer.id);
  const open = rows
    .filter((r) => r.status === 'pending' || r.status === 'overdue')
    .sort((a, b) => String(a.due_date).localeCompare(String(b.due_date)));

  if (!open.length) return `Hi ${customer.full_name}, you have no outstanding installments to pay right now.`;

  const next = open[0];
  // Paystack requires SOME email on the init call — a buyer added without
  // one (phone-only is common) gets a synthetic, undeliverable-but-valid-
  // format address rather than being blocked from paying online entirely.
  const email = customer.email || `buyer-${customer.id}@no-email.archta`;
  try {
    const result = await initInstallmentPayment(orgId, next.id, email, {});
    // FEATURE — WhatsApp payment collection loop. The product spec is
    // explicit: the link goes back "with the amount and due date" — the
    // amount alone (what this said before) leaves the buyer to go find the
    // due date themselves, exactly the extra step this feature exists to
    // remove.
    return `Hi ${customer.full_name}, here's your payment link for ${naira(result.amount)}`
      + ` (due ${fmtDate(next.due_date)}): ${result.authorization_url}`;
  } catch (err) {
    console.warn('[whatsapp-bot] pay_now link generation failed:', err.message);
    return `Hi ${customer.full_name}, we couldn't generate a payment link right now. Please contact your sales office.`;
  }
}

async function handleGetReceipt(orgId, customer) {
  const { data: reservations } = await supabaseAdmin
    .from('re_reservations').select('id').eq('organization_id', orgId).eq('customer_id', customer.id);
  const reservationIds = (reservations || []).map((r) => r.id);
  if (!reservationIds.length) return { text: `Hi ${customer.full_name}, we don't have any receipts on file for you yet.` };

  const { data: docs } = await supabaseAdmin
    .from('re_documents')
    .select('id, storage_path, generated_at')
    .eq('organization_id', orgId)
    .eq('doc_type', 'receipt')
    .eq('status', 'generated')
    .in('reservation_id', reservationIds)
    .order('generated_at', { ascending: false })
    .limit(1);

  const latest = docs?.[0];
  if (!latest?.storage_path) return { text: `Hi ${customer.full_name}, we don't have any receipts on file for you yet.` };

  const fileName = await documentFileName(orgId, latest.id);
  return { document: { url: await createSignedUrl(latest.storage_path, { fileName }), filename: fileName } };
}

async function fileAgentRequestTask(orgId, customer, messageText) {
  const { data: reservations } = await supabaseAdmin
    .from('re_reservations')
    .select('id, sales_rep_id')
    .eq('organization_id', orgId)
    .eq('customer_id', customer.id)
    .neq('status', 'cancelled')
    .order('reserved_at', { ascending: false })
    .limit(1);
  const reservation = reservations?.[0] || null;

  let assignedUserId = null;
  let repUser = null;
  if (reservation?.sales_rep_id) {
    const { data: rep } = await supabaseAdmin
      .from('re_sales_reps').select('user_id, users(email, full_name)')
      .eq('id', reservation.sales_rep_id).maybeSingle();
    assignedUserId = rep?.user_id || null;
    repUser = rep?.users || null;
  }

  const { error } = await supabaseAdmin.from('re_tasks').insert({
    organization_id: orgId,
    assigned_to: assignedUserId,
    related_reservation_id: reservation?.id || null,
    title: `${customer.full_name} wants to speak to an agent (WhatsApp)`,
    notes: `Buyer's message: "${String(messageText || '').slice(0, 500)}"`,
    source: 'ai',
  });
  if (error) console.warn('[whatsapp-bot] could not file speak_to_agent task:', error.message);

  if (repUser?.email) {
    await notify.sendEmail({
      orgId,
      to: repUser.email,
      subject: `${customer.full_name} wants to speak with you`,
      html: notify.emailShell({
        heading: `${customer.full_name} wants to speak with you`,
        intro: `They messaged your WhatsApp business number: "${String(messageText || '').slice(0, 300)}"`,
      }),
      text: `${customer.full_name} wants to speak with you: "${messageText}"`,
      template: 'whatsapp_agent_request',
      relatedType: 're_customers',
      relatedId: customer.id,
    });
  }

  return `Thanks ${customer.full_name}, we've let your sales agent know — they'll reach out to you shortly.`;
}

// ── The one entry point routes/webhooks.js calls ────────────────────────────
// Never throws — a malformed or unexpected inbound payload must not turn an
// already-acknowledged webhook delivery into a crash. See that route's own
// comment on WHY the ack happens before this runs.
// `orgId` is the workspace the webhook already resolved and verified the
// signature for; it is looked up here only when a caller has not.
async function handleInboundMessage({ orgId: verifiedOrgId = null, phoneNumberId, from, text }) {
  try {
    const orgId = verifiedOrgId || await resolveOrgByPhoneNumberId(phoneNumberId);
    if (!orgId) {
      console.warn('[whatsapp-bot] inbound message for an unrecognised phone_number_id:', phoneNumberId);
      return;
    }

    const customer = await findCustomerByWhatsAppNumber(orgId, from);
    if (!customer) {
      await notify.sendWhatsApp({ orgId, to: from, body: 'We could not find your account. Please contact your developer directly.', initiator: 'buyer_reply' });
      return;
    }

    // Standard WhatsApp Business opt-out convention — checked before
    // anything else, including a reply already in flight for another
    // reason, because dealManager.clearance() reads this same column on
    // EVERY future agent send. This one reply is the exception to "opted
    // out means no automated messages": confirming the opt-out itself.
    if (/^\s*(stop|unsubscribe)\s*$/i.test(text)) {
      await consent.recordBuyerReply(orgId, customer.id, 'stop');
      // 'compliance': goes out even with automatic sending off (whatsappPolicy).
      await notify.sendWhatsApp({ orgId, to: from, body: "You've been unsubscribed from automated messages. Reply START to opt back in.", initiator: 'compliance', customerId: customer.id });
      return;
    }
    if (/^\s*start\s*$/i.test(text) && customer.whatsapp_opt_out) {
      // The buyer's own message is the consent: recorded as granted, by them.
      await consent.recordBuyerReply(orgId, customer.id, 'start');
      await notify.sendWhatsApp({ orgId, to: from, body: "You're subscribed to automated messages again.", initiator: 'compliance', customerId: customer.id });
      return;
    }

    // Everything past this point is an automated reply — sentiment
    // classification, intent classification, and all five mini-app
    // handlers below. An opted-out buyer gets NONE of it; STOP/START just
    // above are the only two commands this bot ever answers once opted out.
    if (customer.whatsapp_opt_out) return;

    // With automatic sending off the bot does not answer (and so does not
    // start a payment, classify, or open a Paystack transaction nobody will see
    // the link for) — but a buyer who wrote in must not vanish: a person gets a
    // task with their message and replies by hand.
    if (!(await automation.automationEnabled(orgId))) {
      await fileAgentRequestTask(orgId, customer, text);
      return;
    }

    // FEATURE — buyer sentiment analysis. Every genuine inbound message
    // past this point (not a bare STOP/START command) updates the buyer's
    // latest_sentiment — never awaited into the rest of this handler's
    // outcome (see sentimentService's own "never throws" rule), so a
    // classification hiccup cannot stop the buyer from getting their
    // balance/receipt/payment-link reply.
    //
    // AUDIT FIX (NF11) — this comment always claimed "not awaited", but the
    // code below it was awaited anyway: classifySentiment's OpenAI call has
    // a 12-second timeout, so every genuine inbound message waited up to
    // 12 extra seconds — on Nigerian mobile networks — before the bot's
    // actual reply went out, for a secondary analytics feature that never
    // needs its result. Now genuinely fire-and-forget, matching what the
    // comment always said was happening.
    sentimentService.updateCustomerSentiment(orgId, customer.id, text).catch(() => {});

    // SECTION 11 — a reply to a collections conversation ("I will pay
    // Friday", "already paid", "can't pay") means something specific that
    // none of the five mini-app intents below capture; checked first so it
    // takes priority over the general classifier for exactly those phrasings.
    const collectionsResult = await collectionsAgent.parseReply(orgId, customer, text);
    if (collectionsResult.handled) {
      await notify.sendWhatsApp({
        orgId, to: from, body: collectionsResult.reply,
        template: 'whatsapp_bot_reply', relatedType: 're_customers', relatedId: customer.id,
        initiator: 'buyer_reply', customerId: customer.id,
      });
      return;
    }

    const intent = await classifyIntent(text, { orgId });

    if (intent === 'get_receipt') {
      const result = await handleGetReceipt(orgId, customer);
      if (result.document) {
        await notify.sendWhatsAppDocument({
          orgId, to: from, mediaUrl: result.document.url, filename: result.document.filename,
          caption: 'Your receipt', template: 'whatsapp_receipt', relatedType: 're_customers', relatedId: customer.id,
          initiator: 'buyer_reply', customerId: customer.id,
        });
      } else {
        await notify.sendWhatsApp({ orgId, to: from, body: result.text, template: 'whatsapp_bot_reply', relatedType: 're_customers', relatedId: customer.id, initiator: 'buyer_reply', customerId: customer.id });
      }
      return;
    }

    const HANDLERS = {
      check_balance: handleCheckBalance,
      next_payment: handleNextPayment,
      pay_now: handlePayNow,
      speak_to_agent: (o, c) => fileAgentRequestTask(o, c, text),
    };

    const reply = await HANDLERS[intent](orgId, customer);
    await notify.sendWhatsApp({
      orgId, to: from, body: reply,
      template: 'whatsapp_bot_reply', relatedType: 're_customers', relatedId: customer.id,
      initiator: 'buyer_reply', customerId: customer.id,
    });
  } catch (err) {
    console.error('[whatsapp-bot] could not process inbound message:', err.message);
  }
}

module.exports = {
  INTENTS,
  classifyIntent,
  keywordIntent,
  resolveOrgByPhoneNumberId,
  findCustomerByWhatsAppNumber,
  handleInboundMessage,
};
