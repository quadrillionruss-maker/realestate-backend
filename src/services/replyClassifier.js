// replyClassifier.js — what a buyer's WhatsApp reply about money says. Pure, no database.
//
// The rule that shapes everything here: a PROMISE is recorded only when the message can
// be nothing else. A recorded promise stops reminders and tells staff the buyer has
// committed to a date, so a wrong one is worse than none. It needs all of:
//
//   * the buyer speaking of themselves ("I will pay", "I go pay", "we'll transfer");
//   * a date this file can read, and only one of them;
//   * no "not" (in any of its English or Pidgin forms), no question, no condition
//     ("if", "when my salary comes"), no hedge ("try", "hope", "I fit"), no part of the
//     money ("half", "50k"), nothing about the past.
//
// Anything else that is about paying is 'unsure': a person reads it. Messages that are
// asking for something ("how do I pay", "send my link", "what is my balance") are not
// replies about a commitment at all, and answer null so the bot handles them as before.
//
//   { kind: 'promise', date: 'YYYY-MM-DD' }
//   { kind: 'already_paid' }        says the money has been sent
//   { kind: 'cannot_pay' }          says they are unable to
//   { kind: 'unsure', why }         about paying, and not safe to act on
//   { kind: null }                  not a reply about a commitment

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_RE = '(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)';
const MAX_DAYS_AHEAD = 90;

const iso = (d) => d.toISOString().slice(0, 10);
const utc = (dateStr) => new Date(`${dateStr}T00:00:00Z`);
const addDays = (dateStr, n) => iso(new Date(utc(dateStr).getTime() + n * 86_400_000));

function validDate(year, month, day) {
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? iso(d) : null;
}

// Lower case, straight apostrophes, single spaces. Reassurances that contain "no" or
// "don't" and deny nothing are taken out before anything looks for a negative.
function normalise(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[’‘`]/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/\b(no problem|no wahala|no worries|no wories|do not worry|don'?t worry|not to worry|no vex|no be problem|no dey worry|no yawa|can'?t wait)\b/g, ' ')
    .trim();
}

// Every date the message names. Several different ones is not one promise.
function datesIn(input, today) {
  let t = ` ${normalise(input)} `;
  const found = [];
  const take = (re, toDate) => {
    t = t.replace(re, (match, ...groups) => {
      found.push(toDate(match, ...groups));
      return ' · ';
    });
  };
  const now = utc(today);
  const nextDayOfMonth = (day) => {
    for (let add = 0; add < 3; add += 1) {
      const y = now.getUTCFullYear() + Math.floor((now.getUTCMonth() + add) / 12);
      const m = ((now.getUTCMonth() + add) % 12) + 1;
      const candidate = validDate(y, m, day);
      if (candidate && candidate >= today) return candidate;
    }
    return null;
  };
  const inMonth = (day, monthName) => {
    const month = MONTHS.findIndex((m) => m.startsWith(monthName.slice(0, 3))) + 1;
    let candidate = validDate(now.getUTCFullYear(), month, day);
    if (candidate && candidate < today) candidate = validDate(now.getUTCFullYear() + 1, month, day);
    return candidate;
  };

  take(/\b(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2}|\d{4}))?\b/g, (_m, d, mo, y) => {
    if (y) return validDate(y.length === 2 ? 2000 + Number(y) : Number(y), Number(mo), Number(d));
    let candidate = validDate(now.getUTCFullYear(), Number(mo), Number(d));
    if (candidate && candidate < today) candidate = validDate(now.getUTCFullYear() + 1, Number(mo), Number(d));
    return candidate;
  });
  take(/\bday after tomorrow\b/g, () => addDays(today, 2));
  take(/\bnext (?:tomorrow|tomoro|2moro)\b/g, () => addDays(today, 2));   // Nigerian English: the day after tomorrow
  take(/\b(?:tomorrow|tomoro|tomorow|tommorow|2moro|2morrow|tmrw|tmr)\b/g, () => addDays(today, 1));
  take(/\b(?:today|tonight|this evening|this afternoon)\b/g, () => today);
  take(/\b(?:month[ -]?end(?:ing)?|(?:end|ending)(?: of)?(?: the| this)? month)\b/g, () => iso(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0))));
  take(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?(?: of)? ${MONTH_RE}\\b`, 'g'), (_m, d, month) => inMonth(Number(d), month));
  take(new RegExp(`\\b${MONTH_RE} (\\d{1,2})(?:st|nd|rd|th)?\\b`, 'g'), (_m, month, d) => inMonth(Number(d), month));
  take(/\b(\d{1,2})(?:st|nd|rd|th)\b/g, (_m, d) => nextDayOfMonth(Number(d)));
  // "by the 30" — not "by 5pm", "by 5 o'clock" or "by 5:30".
  take(/\b(?:on|by) (?:the )?(\d{1,2})\b(?![:.]\d| ?(?:am|pm|o'?clock|k\b|m\b|million|thousand|naira|percent|%|weeks?|days?|months?))/g, (_m, d) => nextDayOfMonth(Number(d)));

  const weekday = new RegExp(`\\b(${WEEKDAYS.join('|')})\\b`, 'g');
  const nextWeek = /\bnext week\b/g;
  const weekdays = [...t.matchAll(weekday)].map((m) => m[1]);
  if (nextWeek.test(t)) {
    // "Friday next week" could be this Friday or the one after: not one date.
    found.push(weekdays.length ? null : addDays(today, 7));
  } else {
    for (const name of weekdays) {
      const diff = ((WEEKDAYS.indexOf(name) - now.getUTCDay()) + 7) % 7 || 7; // never today
      found.push(addDays(today, diff));
    }
  }
  if (/\bnext month\b/.test(t)) found.push(null);   // a month is not a date
  return found;
}

// The one date the message commits to, or null.
function findPromisedDate(text, today) {
  const dates = datesIn(text, today);
  if (!dates.length || dates.some((d) => !d)) return null;
  const distinct = [...new Set(dates)];
  if (distinct.length !== 1) return null;
  const [date] = distinct;
  return date >= today && date <= addDays(today, MAX_DAYS_AHEAD) ? date : null;
}

// Money words. "send am" is Pidgin for sending it.
const PAY_WORD_RE = /\b(pay|pays|paying|paid|payment|payments|transfer|transferring|transferred|money|balance|installments?|instalments?|send am)\b/;

const ALREADY_PAID_RE = /\balready (?:paid|sent|transferred)\b|\bi(?:'ve| have| ve)? (?:just )?(?:paid|transferred)\b|\bwe(?:'ve| have)? (?:just )?(?:paid|transferred)\b|\bi(?:'ve| have)? (?:made|sent) (?:the |my )?(?:payment|money|transfer)\b|\b(?:payment|money) (?:has )?(?:been )?(?:made|sent)\b|\b(?:i|we) don (?:pay|send|transfer)\b/;

const CANNOT_PAY_RE = /\b(?:can ?not|cannot|can'?t|could ?not|couldn'?t|unable to|not able to|won'?t be able to|will not be able to|not going to be able to|no go fit|no fit)\b[^.!?]{0,40}?\b(?:pay|paying|payment|afford|raise|meet|send|transfer|come up with)\b|\b(?:can ?not|cannot|can'?t) afford\b|\b(?:money no dey|no money dey|i (?:no|never) (?:get|see) (?:the )?(?:money|am)|i (?:do not|don'?t|dont) (?:have|get) (?:any |the |enough |that )?(?:money|funds)|i (?:have|get) no (?:money|funds|job)|i(?:'m| am) broke|lost my job|salary (?:never|no) (?:enter|drop|come)|(?:my )?salary has not (?:come|entered|been paid)|no fit pay)\b/;

// The buyer speaking of their own coming payment.
const ACT = '(?:pay(?: am)?|transfer|make (?:the |my |a )?(?:payment|transfer)|send (?:the |my )?(?:money|payment)|send am|do (?:the |my )?transfer)';
const FUTURE = "(?:will|shall|'ll|ll|am going to|'m going to|m going to|are going to|'re going to|am gonna|promise to|promise i will|promise i'll|promise say i go|go|dey go)";
const WILL_PAY_RE = new RegExp(
  `\\b(?:i|we) ?${FUTURE} (?:(?:surely|definitely|certainly|now|also|then|just) ){0,2}${ACT}\\b`
  + `|\\bill ${ACT}\\b`
  + `|\\b(?:i am|i'm|im|we are|we're|i dey|we dey) (?:paying|transferring|sending (?:the |my )?(?:money|payment)|pay(?: am)?)\\b`
  + '|^(?:(?:ok|okay|alright|sir|ma|good (?:morning|afternoon|evening))[ ,.!]+)*(?:will pay|paying)\\b'
  + '|\\b(?:expect|you will (?:get|receive|have)) (?:the|my) (?:payment|money)\\b'
  + '|\\b(?:the |my )?payment (?:will|go) (?:be )?(?:made|sent|enter)\\b'
);

const NEGATION_RE = /\b(not|no|never|nor|neither|cannot|cant|can't|wont|won't|dont|don't|didnt|didn't|doesnt|doesn't|isnt|isn't|aint|ain't|haven't|havent|hasn't|hasnt|couldnt|couldn't|wouldnt|wouldn't|shouldnt|shouldn't|unable|nothing|stop|refuse|cancel)\b|n't\b/;
const CONDITION_RE = /\b(if|unless|once|when|wen|whenever|after|until|till|as soon as|immediately|provided|depending|depends|except|only|before i can|na when|in case)\b/;
const HEDGE_RE = /\b(maybe|may be|might|i may|we may|perhaps|try|trying|tried|hope|hoping|hopefully|possibly|probably|should be able|i think|i guess|not sure|see if|let me see|if possible|i fit|i for fit|fit pay|e fit|we go see|see what|want to|wanted to|would like to|planning to|plan to)\b/;
const PARTIAL_RE = /\b(part|half|some of|some money|small|small small|a bit|bit by bit|portion|percent|in parts|first|remaining later|rest later)\b|%|₦|\bnaira\b|\b(?:n|ngn) ?\d|\b\d+(?:\.\d+)? ?(?:k|m|million|thousand)\b|\b\d{1,3}(?:,\d{3})+\b|\b\d{5,}\b/;
const PAST_RE = /\b(said|told|was|were|yesterday|last|used to|had)\b|\bbut\b|\bthough\b|\bhowever\b/;
const QUESTION_START_RE = /^(?:(?:hello|hi|please|pls|abeg|sir|ma|good (?:morning|afternoon|evening))[ ,.!]+)*(?:(?:can|could|may|should|shall) (?:i|we|you)|will (?:i|we|you|it)|do (?:i|we|you)|does|did|is|are|am i|how|when|where|what|why|who|which|wetin|make i|fit i|what if)\b/;
// "I will pay you a visit on Friday" is not about the installment.
const OTHER_THING_RE = /\b(visit|attention|school fees|hospital bill)\b/;
const LATER_RE = /\b(later|next week|next month|part|half|small small|extend|extension|delay|more time|grace|postpone|shift)\b/;

function classifyReply(text, today) {
  const t = normalise(text);
  if (!t) return { kind: null };

  const question = /\?/.test(t) || QUESTION_START_RE.test(t);
  const aboutMoney = PAY_WORD_RE.test(t);

  if (ALREADY_PAID_RE.test(t)) return { kind: 'already_paid' };
  if (CANNOT_PAY_RE.test(t)) return { kind: 'cannot_pay' };
  if (!aboutMoney) return { kind: null };

  const firstPerson = /\b(i|we|i'm|im|i'll|we'll|ill)\b/.test(t);
  const commits = WILL_PAY_RE.test(t);
  const dated = datesIn(t, today).length > 0;

  if (question) {
    return commits || (firstPerson && (dated || LATER_RE.test(t)))
      ? { kind: 'unsure', why: 'asked as a question' }
      : { kind: null };
  }

  const doubt = NEGATION_RE.test(t) ? 'says "not"'
    : CONDITION_RE.test(t) ? 'depends on something'
      : HEDGE_RE.test(t) ? 'not a firm commitment'
        : PARTIAL_RE.test(t) ? 'names an amount or only part of it'
          : PAST_RE.test(t) || OTHER_THING_RE.test(t) ? 'refers to something else as well'
            : null;

  if (commits) {
    if (doubt) return { kind: 'unsure', why: doubt };
    const date = findPromisedDate(t, today);
    return date ? { kind: 'promise', date } : { kind: 'unsure', why: 'no single clear date' };
  }

  // About paying, but not a first-person commitment. Requests for a link, a receipt or a
  // figure are left to the bot; anything that reads like an answer about WHEN goes to a person.
  if (/\b(receipt|link|account (?:number|details))\b/.test(t) && !dated) return { kind: null };
  if (dated || LATER_RE.test(t) || CONDITION_RE.test(t) || NEGATION_RE.test(t)
    || /\b(will|shall|'ll|going to|go)\b[^.!?]{0,30}\b(pay|paying|transfer|payment)\b/.test(t)) {
    return { kind: 'unsure', why: doubt || 'not clear who will pay, or when' };
  }
  return { kind: null };
}

module.exports = {
  classifyReply, findPromisedDate, normalise,
  ALREADY_PAID_RE, CANNOT_PAY_RE, WILL_PAY_RE,
};
