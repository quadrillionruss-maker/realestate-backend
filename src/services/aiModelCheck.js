// aiModelCheck.js — is the OpenAI model this deployment names one the key can use?
// (audit C2-L11)
//
// Every AI feature (the brief, the assistant, the forecast narrative, market intel…)
// sends OPENAI_BRIEF_MODEL and, when the call fails, answers rule-based. That is the
// right behaviour for a buyer-facing screen — but a model name that does not exist, or
// that the key cannot use, then fails EVERY call, forever, and the only sign was
// "generated_by: fallback" on each answer. So the name is checked once at startup
// (server.js) and on demand from Admin → Health, and a failure is shown there and filed
// in the admin error feed, instead of only quietly becoming rule-based.
//
// The check is GET https://api.openai.com/v1/models/{model}: read-only, costs nothing,
// answers 200 when the key can use the model and 404 when the model does not exist or
// is not available to that key. It never sends a prompt.
//
// Status:
//   ok              the key can use the model
//   not_configured  no OPENAI_API_KEY: every AI feature is rule-based by design
//   model_not_found OpenAI answered 404 for this model with this key
//   key_rejected    OpenAI answered 401/403: the key itself is refused
//   unreachable     no answer, or another status: the model could not be checked
//   not_checked     before the first check finishes

const env = require('../config/env');

const MODELS_URL = 'https://api.openai.com/v1/models/';
const TIMEOUT_MS = 8000;

let state = {
  status: 'not_checked',
  model: env.openai.briefModel,
  model_source: process.env.OPENAI_BRIEF_MODEL ? 'OPENAI_BRIEF_MODEL' : 'default',
  checked_at: null,
  detail: null,
};

const MESSAGES = {
  model_not_found: (m) => `OpenAI does not offer the model "${m}" to this API key (404). Every AI feature is answering rule-based. Set OPENAI_BRIEF_MODEL to a model the key can use.`,
  key_rejected: () => 'OpenAI refused the API key (401/403). Every AI feature is answering rule-based. Check OPENAI_API_KEY.',
  unreachable: (m, why) => `The model "${m}" could not be checked: ${why}. AI features may be answering rule-based.`,
};

function status() {
  return { ...state };
}

async function checkModel({ fetchImpl = (...a) => fetch(...a), report = null, log = console, now = () => new Date() } = {}) {
  const model = env.openai.briefModel;
  const base = { model, model_source: process.env.OPENAI_BRIEF_MODEL ? 'OPENAI_BRIEF_MODEL' : 'default' };

  if (!env.openai.apiKey) {
    state = { ...base, status: 'not_configured', checked_at: now().toISOString(), detail: 'No OPENAI_API_KEY: AI features are rule-based by design.' };
    return status();
  }

  let next;
  try {
    const res = await fetchImpl(MODELS_URL + encodeURIComponent(model), {
      method: 'GET',
      headers: { Authorization: `Bearer ${env.openai.apiKey}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) next = { status: 'ok', detail: null };
    else if (res.status === 404) next = { status: 'model_not_found', detail: MESSAGES.model_not_found(model) };
    else if (res.status === 401 || res.status === 403) next = { status: 'key_rejected', detail: MESSAGES.key_rejected() };
    else next = { status: 'unreachable', detail: MESSAGES.unreachable(model, `OpenAI answered HTTP ${res.status}`) };
  } catch (err) {
    const why = err && (err.name === 'TimeoutError' || err.name === 'AbortError') ? 'no answer within 8 seconds' : 'the request failed';
    next = { status: 'unreachable', detail: MESSAGES.unreachable(model, why) };
  }

  state = { ...base, ...next, checked_at: now().toISOString() };
  if (state.status !== 'ok') {
    log.error(`[ai-model] ${state.detail}`);
    try {
      const file = report || ((msg) => require('./clientErrorService').reportJobWarning('ai-model-check', msg));
      await Promise.resolve(file(state.detail)).catch(() => {});
    } catch { /* the check never throws */ }
  } else {
    log.log(`[ai-model] OpenAI model "${model}" is available to this key.`);
  }
  return status();
}

module.exports = { checkModel, status, MODELS_URL };
