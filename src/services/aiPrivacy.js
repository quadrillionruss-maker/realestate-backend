// aiPrivacy.js — what may leave for the model: codes in place of buyers' names, phone
// numbers and email addresses.
//
// A "vault" is built for one request from the workspace's own buyer list. scrub() replaces
// what it recognises with a code; restore() puts the real words back into the model's
// reply, in this process. The codes:
//
//   BUYER_3   a buyer, by full name or a part of it that only they have. The same code the
//             structured data uses for them, so the model can connect the two.
//   NAME_2    a part of a name several buyers share (a common surname).
//   PHONE_1   any phone number, a buyer's or not.
//   EMAIL_1   any email address, a buyer's or not.
//
// WHAT IT CANNOT DO, so that nothing here is described as more than it is:
//   * a name the workspace holds no record of (a buyer's spouse, a witness);
//   * a nickname or a misspelling;
//   * a buyer renamed or erased since an older text was written;
//   * a name part of one or two letters on its own (the full name is still caught).
//
// A caller that cannot build a vault must not call the model (every one of them has a
// rule-based answer). Pure apart from loadDirectory / vaultFor.

const { supabaseAdmin, supabaseRaw } = require('../middleware/orgContext');

const PAGE = 1000;

// Titles and connectors: part of how a name is written, not a name on their own.
const STOP_PARTS = new Set(['mr', 'mrs', 'ms', 'miss', 'mister', 'master', 'dr', 'doctor', 'chief', 'engr', 'engineer',
  'alhaji', 'alhaja', 'alh', 'hajia', 'mallam', 'prof', 'professor', 'pastor', 'rev', 'reverend', 'apostle', 'bishop',
  'deacon', 'deaconess', 'elder', 'evang', 'evangelist', 'hon', 'honourable', 'sir', 'madam', 'barr', 'barrister',
  'arc', 'architect', 'otunba', 'oba', 'prince', 'princess', 'capt', 'major', 'col', 'gen', 'the', 'and', 'of',
  'jnr', 'snr', 'junior', 'senior', 'late', 'buyer', 'customer', 'client', 'family', 'ltd', 'limited', 'plc',
  'unknown', 'unnamed', 'erased']);

// Parts that are also everyday words. Matched only when written with a capital, so
// "i will pay" survives a buyer called Will, and "Will said" does not.
const WORD_PARTS = new Set(['will', 'may', 'mark', 'hope', 'joy', 'grace', 'gift', 'love', 'peace', 'faith', 'mercy',
  'favour', 'favor', 'success', 'precious', 'comfort', 'patience', 'victory', 'victor', 'blessing', 'goodness',
  'promise', 'sunday', 'monday', 'friday', 'bill', 'grant', 'young', 'best', 'king', 'queen', 'god', 'good', 'new',
  'estate', 'sales', 'rent', 'west', 'east', 'north', 'south', 'early', 'paid', 'pay', 'happy', 'sunny', 'rose']);

const EMAIL_RE = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
const PHONE_RES = [
  // Nigerian, however it is spaced: 0803…, +234 803…, 00234…, 234(0)803…
  /(?<![\p{L}\p{N}.,₦])(?:(?:\+|00)?234[\s().-]{0,3}0?|\(?0)[\s().-]{0,2}[789](?:[\s().-]{0,2}\d){9}(?![\p{L}\p{N}])/gu,
  // The same without its leading zero.
  /(?<![\p{L}\p{N}.,₦])[789][01]\d{8}(?![\p{L}\p{N}]|[.,]\d)/gu,
  // Any other country, written with a plus.
  /(?<![\p{L}\p{N}])\+\d(?:[\s().-]{0,2}\d){7,14}(?![\p{L}\p{N}])/gu,
];
// A long run of digits, checked against the buyers' stored numbers (odd local formats).
const DIGIT_RUN_RE = /(?<![\p{L}\p{N}.,₦])\d(?:[\s().-]{0,2}\d){6,}(?![\p{L}\p{N}])/gu;
// Never touched: ids, dates and times, and codes already in the text.
const PROTECTED_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\b\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?|\b(?:BUYER|NAME|PHONE|EMAIL)_\d+\b/gi;
const CODE_RE = /\b(BUYER|NAME|PHONE|EMAIL)_(\d+)\b/g;
const WORD_RE = /[\p{L}\p{N}_'’]+/gu;

// Accents off and curly apostrophes straightened, so "Adébáyọ̀" and "Adebayo" are one
// name. Applied to what is SENT as well, which costs the model nothing.
const plain = (value) => String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').replace(/’/g, "'");
const tokensOf = (name) => plain(name).toLowerCase().match(/[\p{L}\p{N}']+/gu) || [];
const isNamePart = (token) => token.replace(/[^\p{L}]/gu, '').length >= 3 && !STOP_PARTS.has(token);

function overlaps(spans, start, end) {
  return spans.some((s) => start < s.end && end > s.start);
}

function createVault({ buyers = [], keep = [] } = {}) {
  const refByCustomerId = new Map();
  const nameByRef = new Map();
  const originals = new Map();   // NAME_/PHONE_/EMAIL_ code → the words it stands for
  const codeByOriginal = new Map();
  const counters = { NAME: 0, PHONE: 0, EMAIL: 0 };

  const byId = new Map();
  const sequences = new Map();   // first token → [{ tokens, id }], longest first
  const parts = new Map();       // a single name part → Set of buyer ids
  const phones = new Set();      // last ten digits of every stored number

  function refFor(customerId, fullName) {
    if (!customerId) return null;
    let ref = refByCustomerId.get(customerId);
    if (!ref) {
      ref = `BUYER_${refByCustomerId.size + 1}`;
      refByCustomerId.set(customerId, ref);
      nameByRef.set(ref, fullName || byId.get(customerId)?.full_name || 'Unnamed buyer');
    }
    return ref;
  }

  const codeFor = (kind, original) => {
    const key = `${kind}:${original.toLowerCase()}`;
    let code = codeByOriginal.get(key);
    if (!code) {
      counters[kind] += 1;
      code = `${kind}_${counters[kind]}`;
      codeByOriginal.set(key, code);
      originals.set(code, original);
    }
    return code;
  };

  const addSequence = (tokens, id) => {
    if (tokens.length < 2) return;
    const list = sequences.get(tokens[0]) || [];
    list.push({ tokens, id });
    list.sort((a, b) => b.tokens.length - a.tokens.length);
    sequences.set(tokens[0], list);
  };

  for (const buyer of buyers) {
    const name = String(buyer.full_name || '').trim();
    if (!buyer.id || /^erased buyer$/i.test(name)) continue;
    byId.set(buyer.id, buyer);
    const all = tokensOf(name);
    const core = all.filter((t) => !STOP_PARTS.has(t));
    addSequence(all, buyer.id);
    if (core.length !== all.length) addSequence(core, buyer.id);
    if (core.length > 1) addSequence([...core].reverse(), buyer.id);   // surname first
    for (const token of core.filter(isNamePart)) {
      if (!parts.has(token)) parts.set(token, new Set());
      parts.get(token).add(buyer.id);
    }
    const digits = String(buyer.phone || '').replace(/\D/g, '');
    if (digits.length >= 7) phones.add(digits.slice(-10));
  }

  const keepList = [...new Set(keep.map((k) => plain(k).trim().toLowerCase()).filter((k) => k.length >= 3))]
    .sort((a, b) => b.length - a.length);

  // Replaces every match of `re` with a code, never inside a protected span.
  const replacePattern = (text, re, kind, accept = () => true) => text.replace(re, (match, ...args) => {
    const offset = args[args.length - 2];
    const protectedSpans = [...text.matchAll(PROTECTED_RE)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
    if (overlaps(protectedSpans, offset, offset + match.length) || !accept(match)) return match;
    return codeFor(kind, match);
  });

  function scrub(input) {
    if (input === null || input === undefined) return input;
    let text = plain(input);
    if (!text) return text;

    text = replacePattern(text, EMAIL_RE, 'EMAIL');
    for (const re of PHONE_RES) text = replacePattern(text, re, 'PHONE');
    text = replacePattern(text, DIGIT_RUN_RE, 'PHONE', (m) => {
      const digits = m.replace(/\D/g, '');
      return phones.has(digits.slice(-10));
    });

    const shut = [...text.matchAll(PROTECTED_RE)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
    const lower = text.toLowerCase();
    const kept = [];
    for (const phrase of keepList) {
      for (let at = lower.indexOf(phrase); at !== -1; at = lower.indexOf(phrase, at + phrase.length)) {
        kept.push({ start: at, end: at + phrase.length });
      }
    }

    const words = [...text.matchAll(WORD_RE)].map((m) => {
      const raw = m[0];
      const bare = raw.replace(/^'+/, '').replace(/'s$/i, '').replace(/'+$/, '');
      const start = m.index + (raw.length - raw.replace(/^'+/, '').length);
      return { start, end: start + bare.length, key: bare.toLowerCase(), text: bare };
    });

    const swaps = [];
    for (let i = 0; i < words.length; i += 1) {
      const word = words[i];
      if (overlaps(shut, word.start, word.end)) continue;

      // A whole name wins over a project name that happens to contain it.
      const hit = (sequences.get(word.key) || []).find(({ tokens }) => tokens.every((token, n) => {
        const other = words[i + n];
        return other && other.key === token
          && (n === 0 || /^[\s.,-]*$/.test(text.slice(words[i + n - 1].end, other.start)));
      }));
      if (hit) {
        const last = words[i + hit.tokens.length - 1];
        swaps.push({ start: word.start, end: last.end, code: refFor(hit.id, byId.get(hit.id).full_name) });
        i += hit.tokens.length - 1;
        continue;
      }

      const owners = parts.get(word.key);
      if (!owners || overlaps(kept, word.start, word.end)) continue;
      if (WORD_PARTS.has(word.key) && !/^\p{Lu}/u.test(word.text)) continue;
      const code = owners.size === 1
        ? refFor([...owners][0], byId.get([...owners][0]).full_name)
        : codeFor('NAME', word.text);
      swaps.push({ start: word.start, end: word.end, code });
    }

    for (let i = swaps.length - 1; i >= 0; i -= 1) {
      text = text.slice(0, swaps[i].start) + swaps[i].code + text.slice(swaps[i].end);
    }
    // "BUYER_1 BUYER_1" (two parts of one name, written apart from the stored order) is one.
    return text.replace(/\b(BUYER_\d+)(?:[\s,.-]+\1(?!\d))+/g, '$1');
  }

  // Every string in a value; keys and numbers are left as they are.
  function scrubDeep(value) {
    if (typeof value === 'string') return scrub(value);
    if (Array.isArray(value)) return value.map(scrubDeep);
    if (value && typeof value === 'object' && !(value instanceof Date)) {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubDeep(v)]));
    }
    return value;
  }

  function restore(input) {
    if (typeof input !== 'string') return input;
    return input.replace(CODE_RE, (code) => nameByRef.get(code) ?? originals.get(code) ?? code);
  }

  return { refFor, nameByRef, scrub, scrubDeep, restore };
}

// Every buyer the workspace has ever held, DELETED ONES INCLUDED (hence the unfiltered
// client, scoped here by organisation): their names are still in notes and old answers.
async function loadDirectory(orgId) {
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabaseRaw
      .from('re_customers')
      .select('id, full_name, phone, email')
      .eq('organization_id', orgId)
      .order('id', { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < PAGE) break;
  }
  return rows;
}

// The vault for one request. Throws if the buyer list cannot be read: then there is no
// way to know what must be replaced, and nothing may be sent.
async function vaultFor(orgId) {
  const [buyers, projects] = await Promise.all([
    loadDirectory(orgId),
    // Project names are kept readable. Losing them would only cost the answer some sense.
    supabaseAdmin.from('re_projects').select('name').eq('organization_id', orgId)
      .then((res) => res.data || [], () => []),
  ]);
  return createVault({ buyers, keep: projects.map((p) => p.name).filter(Boolean) });
}

// vaultFor, or null with a warning: the caller then answers without the model.
async function vaultOrNull(orgId, label = 'ai') {
  try {
    return await vaultFor(orgId);
  } catch (err) {
    console.warn(`[${label}] could not read the buyer list, so nothing is sent to the model:`, err.message);
    return null;
  }
}

module.exports = { createVault, loadDirectory, vaultFor, vaultOrNull };
