/* phone.js — the ONE place a phone number is read, validated and put into the
 * form WhatsApp (and wa.me) wants.
 *
 * Before this file there were five readings of "is this a phone number":
 * notificationService.normalizeNigerianPhone (send path: anything with digits
 * passed), simpleImportService.normalizePhone (strict Nigerian), the portal's
 * contactChangeService.normalisePhone (10-15 digits), the browser's waNumber
 * (any 13-digit number, because "234" + 10 digits and "any 13 digits" were
 * the same test) and the bot's own matching. They disagreed, and the loosest
 * one decided what got sent to.
 *
 * It is a browser script AND a Node module on purpose: the same file is
 * loaded by index.html / portal.html and required by the API
 * (src/utils/phone.js), so the form that accepts a number, the import preview
 * that rejects one and the send that refuses one cannot drift apart. It has
 * no dependencies and touches neither the DOM nor the network.
 *
 * THE RULES
 *   Nigerian (country code 234): valid only as 234 + 10 digits where the first
 *   of the ten is 7, 8 or 9. Written as 0803…, 803…, +234803…, 234803…,
 *   234(0)803… or 00234803…, with spaces, dashes, dots and brackets ignored.
 *   Everything else Nigerian-shaped (a landline, 12 digits, 14 digits, a 6xx
 *   number) is INVALID, not "international".
 *
 *   Other countries are accepted — buyers live abroad — but only when they say
 *   so: a leading "+" or "00", then a country code and 8-12 more digits, 15 at
 *   most in total. They are valid, flagged verified:false ("international, not
 *   verified"): we cannot tell a real +44 mobile from a mistyped one. Without
 *   "+" or "00" a number that is not Nigerian-shaped is invalid, because 11
 *   digits with no marker is as likely a typo as a diaspora number, and the
 *   cost of guessing wrong is a message to a stranger.
 *
 *   `trustedInternational` is for numbers a PROVIDER handed us (Meta's wa_id is
 *   always country code + number with no "+"): the digits are taken as already
 *   international.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ArchtaPhone = api;
})(typeof window !== 'undefined' ? window : (typeof self !== 'undefined' ? self : this), function () {
  'use strict';

  var NG_NATIONAL = /^[789]\d{9}$/;

  // Why a number was refused, in words a person at a desk can act on. The code
  // is stable (tests and the UI key on it); the message is for display.
  var MESSAGES = {
    empty: 'No phone number.',
    letters: 'The number contains letters.',
    bad_characters: 'The number contains characters that are not part of a phone number.',
    ng_length: 'Not a valid Nigerian number: it must be 10 digits after 0 or +234 (for example 0803 123 4567).',
    ng_prefix: 'Not a valid Nigerian number: after 0 or +234 the number must start with 7, 8 or 9.',
    no_country_code: 'No country code. For a number outside Nigeria, start with + and the country code (for example +44…).',
    intl_short: 'Too short for an international number.',
    intl_long: 'Too long for an international number (15 digits at most).',
    intl_leading_zero: 'An international number cannot start with +0 or 000.'
  };

  // #23 (audit C2-L5): a spreadsheet that stored the phone column as a number shows it as
  // 2.34803E+12 — the digits after the fifth are already gone, so it cannot be repaired.
  // Same reason code as any other letter (the SQL twin, re_phone_parse, agrees on codes);
  // only the sentence says what happened and what to do.
  var SCIENTIFIC = /^[+-]?\d+(?:[.,]\d+)?[eE][+-]?\d+$/;
  var EXCEL_MESSAGE = 'This looks like a number a spreadsheet turned into scientific notation (for example 2.34803E+12), ' +
    'which has lost digits. Format the phone column as Text, re-enter the numbers, and import again.';

  function invalid(original, reason) {
    var message = MESSAGES[reason] || 'Not a valid phone number.';
    if (reason === 'letters' && SCIENTIFIC.test(String(original).replace(/\s+/g, ''))) message = EXCEL_MESSAGE;
    return {
      original: original, valid: false, kind: reason === 'empty' ? 'empty' : 'invalid',
      e164: null, digits: null, verified: false,
      reason: reason, message: message,
      label: reason === 'empty' ? 'No number' : 'Invalid number'
    };
  }

  function nigerian(original, national) {
    return {
      original: original, valid: true, kind: 'nigerian',
      e164: '+234' + national, digits: '234' + national, verified: true,
      reason: null, message: null, label: 'Nigerian number'
    };
  }

  function international(original, digits) {
    return {
      original: original, valid: true, kind: 'international',
      e164: '+' + digits, digits: digits, verified: false,
      reason: null, message: null, label: 'International, not verified'
    };
  }

  // The digits after "234": a stray trunk zero ("234(0)803…", "+234 0803…") is
  // dropped, but only when that leaves a whole 10-digit national number — so
  // 13 digits with a 0 in the wrong place is not quietly repaired into a
  // different valid number.
  function nigerianFromNational(original, rest) {
    if (rest.length === 11 && rest.charAt(0) === '0') rest = rest.slice(1);
    if (rest.length !== 10) return invalid(original, 'ng_length');
    if (!NG_NATIONAL.test(rest)) return invalid(original, 'ng_prefix');
    return nigerian(original, rest);
  }

  function parsePhone(raw, options) {
    var trusted = !!(options && options.trustedInternational);
    var original = raw == null ? '' : String(raw).trim();
    if (!original) return invalid('', 'empty');
    if (/[A-Za-z]/.test(original)) return invalid(original, 'letters');

    var hadPlus = original.charAt(0) === '+';
    var body = hadPlus ? original.slice(1) : original;
    // Only digits, spaces, dots, dashes, slashes and brackets may remain; a
    // "+" anywhere but the very start is not a phone number.
    if (/[^\d\s().\-\/]/.test(body)) return invalid(original, 'bad_characters');

    // "234(0)803…" — the bracketed zero is the trunk prefix, written for people
    // who dial it from inside the country. Removed before the brackets are stripped.
    var compact = body.replace(/\s+/g, '');
    // The same bracketed trunk zero after ANY country code ("+44 (0)7700…") is
    // dropped — but only where the country code is stated, never guessed.
    if (hadPlus || /^(00|234)/.test(compact)) compact = compact.replace(/^((?:00)?\d{1,3})\(0\)/, '$1');
    var digits = compact.replace(/\D/g, '');
    if (!digits) return invalid(original, 'empty');

    var explicitInternational = hadPlus;
    if (!hadPlus && digits.indexOf('00') === 0) {
      digits = digits.slice(2);
      explicitInternational = true;
    }
    if (trusted) explicitInternational = true;

    if (explicitInternational) {
      if (digits.charAt(0) === '0') return invalid(original, 'intl_leading_zero');
      if (digits.indexOf('234') === 0) return nigerianFromNational(original, digits.slice(3));
      if (digits.length < 9) return invalid(original, 'intl_short');
      if (digits.length > 15) return invalid(original, 'intl_long');
      return international(original, digits);
    }

    // No "+" and no "00": it has to be a Nigerian number, in one of its forms.
    if (digits.indexOf('234') === 0) return nigerianFromNational(original, digits.slice(3));
    if (digits.charAt(0) === '0') {
      var rest = digits.slice(1);
      if (rest.length !== 10) return invalid(original, 'ng_length');
      if (!NG_NATIONAL.test(rest)) return invalid(original, 'ng_prefix');
      return nigerian(original, rest);
    }
    if (digits.length === 10) {
      // The leading zero dropped ("803 123 4567"). 10 digits not starting 7/8/9
      // is a mistyped Nigerian number, not a foreign one: nothing says it is foreign.
      if (!NG_NATIONAL.test(digits)) return invalid(original, 'ng_prefix');
      return nigerian(original, digits);
    }
    return invalid(original, 'no_country_code');
  }

  // A spreadsheet that strips the "+" from "+44 7700 900123" leaves 447700900123: digits that are
  // not Nigerian-shaped, so the number is (rightly) refused as having no country code. The refusal
  // alone reads as "your number is wrong"; this says what probably happened and how to fix the
  // file. It never changes the verdict — a number without "+" or "00" is still not accepted as
  // international — and it speaks only for the one reason it can be sure of. Returns text or null.
  function droppedPlusHint(raw) {
    var p = parsePhone(raw);
    if (p.valid || p.reason !== 'no_country_code') return null;
    var digits = String(raw).replace(/\D/g, '');
    if (digits.length < 9 || digits.length > 15) return null;
    return 'If this is an international number, the "+" was probably dropped by the spreadsheet (Excel and Google Sheets do this when a column is formatted as a number): it reads ' +
      digits + '. Format the column as Text and write it as +' + digits + '.';
  }

  // The form WhatsApp's API and wa.me want: country code + number, digits only.
  function toWhatsAppDigits(raw, options) {
    var p = parsePhone(raw, options);
    return p.valid ? p.digits : null;
  }

  // The stored normal form (re_customers.phone_e164): "+2348031234567", or null.
  function toE164(raw, options) {
    var p = parsePhone(raw, options);
    return p.valid ? p.e164 : null;
  }

  // Same number, same buyer? Compares the normal forms, so 0803… and +234803…
  // are one number. Two invalid or empty numbers are never "the same".
  function samePhone(a, b, options) {
    var x = toE164(a, options);
    var y = toE164(b, options);
    return !!x && x === y;
  }

  return {
    parsePhone: parsePhone,
    toWhatsAppDigits: toWhatsAppDigits,
    toE164: toE164,
    samePhone: samePhone,
    droppedPlusHint: droppedPlusHint,
    MESSAGES: MESSAGES
  };
});
