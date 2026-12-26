/* amount.js — the ONE place an amount of naira typed by a person is judged.
 *
 * A browser script and a Node module at once, exactly like phone.js: src/utils/amount.js (the
 * server's door onto it) requires this file, so the form that accepts an amount and the route that
 * refuses one are the same code, not two copies that agree today. Extend it here; do not write a
 * second reader.
 *
 * THE RULE. A money amount is a plain decimal: digits, at most one dot, at most two decimal
 * places. No exponent, no sign, no spaces, no thousands separators. "250000" and "250000.50" are
 * amounts; "5e26", "-5", "+5", "1,000", "1 000", "0x10", ".5", "5." and "250000.505" are not. Zero
 * is refused unless the field says it may be zero, and nothing above MAX_NAIRA (₦100 billion) is an
 * amount.
 *
 * WHY (cleanup item 1, 2026-12-20). A `type="number"` input accepts the letter "e": "5e26" is a
 * valid number to a browser, `Number("5e26")` is a finite 5e+26, and every check that asked only
 * "is it finite and above zero" let it through; the one that reached the database cast
 * `round(p_amount * 100)::bigint` (migrations/094) and answered 500. Money fields are now text
 * inputs with `data-money`, this file blocks what is not part of a plain decimal as it is typed or
 * pasted, and judges the text exactly as it sits in the field when the form is submitted. The
 * server judges again with the same function, because nothing about a request is trusted.
 *
 * Money is judged as text and returned as integer kobo (never as a float computed from text), so
 * nothing here can round "5e26" into some other number.
 */
(function (root, factory) {
  var api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AmountRule = api;
})(typeof window !== 'undefined' ? window : (typeof self !== 'undefined' ? self : this), function (root) {
  'use strict';

  // ₦100,000,000,000 (a hundred billion): far above any unit, plan or payment this product
  // records, far below the largest numeric(14,2) column (₦999,999,999,999.99) and, in kobo (1e13),
  // below Number.MAX_SAFE_INTEGER (9e15) and the bigint cast in migrations/094 (9.2e18).
  var MAX_NAIRA = 100000000000;
  var MAX_KOBO = MAX_NAIRA * 100;
  var HINT = 'Enter an amount like 250000 or 250000.50';

  // whole digits, optionally a dot and more digits (the count of them is judged separately so the
  // refusal can say "too many decimals"). Nothing else.
  var PLAIN = /^\d+(\.\d+)?$/;
  // what a half-typed amount may look like on the way to a plain one: digits, then optionally a
  // dot and at most two more. Used by the keyboard guard, never by the judge.
  var TYPING = /^\d*(\.\d{0,2})?$/;

  function groupText(n) {
    return '₦' + Number(n).toLocaleString('en-NG');
  }

  // → the text to judge, or null when the value cannot be an amount at all (wrong type, NaN,
  // ±Infinity). A JSON number is turned into its own shortest decimal text: String(5e26) is
  // "5e+26" (refused as not plain), String(250000.5) is "250000.5", String(0.1 + 0.2) is
  // "0.30000000000000004" (too many decimals). Nothing is rounded on the way in.
  function textOf(value) {
    if (typeof value === 'number') return isFinite(value) ? String(value) : null;
    if (typeof value === 'string') return value;
    return null;
  }

  // Judges one value. Never throws.
  //   → { ok: true, kobo }
  //   → { ok: false, reason: 'missing' | 'not_plain' | 'too_many_decimals' | 'zero' | 'too_large' }
  function inspect(value, opts) {
    opts = opts || {};
    var max = opts.max === undefined ? MAX_NAIRA : opts.max;
    if (value === undefined || value === null || value === '') return { ok: false, reason: 'missing' };
    var text = textOf(value);
    if (text === null || !PLAIN.test(text)) return { ok: false, reason: 'not_plain' };

    var parts = text.split('.');
    var fraction = parts[1] || '';
    if (fraction.length > 2) return { ok: false, reason: 'too_many_decimals' };

    // Decided on the digit count before any arithmetic, so a 400-digit string never becomes a float.
    var whole = parts[0].replace(/^0+(?=\d)/, '');
    if (whole.length > 12) return { ok: false, reason: 'too_large' };

    var kobo = Number(whole) * 100 + Number((fraction + '00').slice(0, 2));
    if (kobo === 0) return opts.allowZero ? { ok: true, kobo: 0 } : { ok: false, reason: 'zero' };
    if (kobo > Math.min(MAX_KOBO, Math.round(max * 100))) return { ok: false, reason: 'too_large' };
    return { ok: true, kobo: kobo };
  }

  // The sentence for a refusal, ending with the example. `field` names the thing ("amount",
  // "list_price"); a plain word starts the sentence with a capital, a column or field name
  // ("list_price", "units[3].list_price", "VAT rate") is left exactly as written.
  function messageFor(reason, opts) {
    opts = opts || {};
    var field = opts.field || 'amount';
    var max = opts.max === undefined ? MAX_NAIRA : opts.max;
    var name = /^[a-z][a-z ]*$/.test(field) ? field.charAt(0).toUpperCase() + field.slice(1) : field;
    switch (reason) {
      case 'missing': return name + ' is required. ' + HINT + '.';
      case 'zero': return name + ' must be greater than zero. ' + HINT + '.';
      case 'too_many_decimals': return name + ' can have at most 2 decimal places. ' + HINT + '.';
      case 'too_large': return name + ' cannot be more than ' + groupText(Math.min(max, MAX_NAIRA)) + '. ' + HINT + '.';
      default:
        return name + ' must be a plain number of naira: digits and at most one decimal point, with no commas, spaces, signs or exponent. ' + HINT + '.';
    }
  }

  // ── A cell of an uploaded spreadsheet ───────────────────────────────────────────────────────
  // A spreadsheet is written for people, so a cell is cleaned BEFORE the strict rule is applied:
  //   · spaces around the cell and between the currency marker and the digits, of any kind
  //     (space, tab, the non-breaking spaces Excel and Word export);
  //   · one currency marker at the front: ₦, N or NGN, in any case;
  //   · thousands commas, when they are properly grouped (1,500,000 — three digits after each);
  //   · zeros past the second decimal ("1500000.0000", as some bank exports write them).
  // What is left must be a plain decimal (inspect() above). So "₦ 500,000", "NGN500000" and
  // "500000.00" are read, and "5E+26", "-5", "$5", "500,000 NGN", "50,0000" and "250000.505" are
  // refused with a reason. A "$" is refused on purpose: a dollar figure read as naira is wrong by a
  // factor of a thousand. Spaces INSIDE the digits ("500 000") and misplaced commas ("50,0000",
  // "1,50,000") are not guessed at: the same text can mean two different amounts.
  // Same result shape as inspect().
  var GROUPED = /^\d{1,3}(,\d{3})+(\.\d+)?$/;
  function cell(value, opts) {
    var v = value;
    if (typeof v === 'string') {
      v = v.trim().replace(/^(NGN|N|₦)\s*/i, '');
      if (GROUPED.test(v)) v = v.replace(/,/g, '');
      v = v.replace(/^(\d+\.\d\d)0+$/, '$1');
    }
    return inspect(v, opts);
  }

  // The sentence for a refused cell. Like messageFor(), but a cell may carry a ₦ sign and commas,
  // so it does not tell the person to leave them out.
  function cellMessage(reason, opts) {
    if (reason !== 'not_plain') return messageFor(reason, opts);
    opts = opts || {};
    var field = opts.field || 'amount';
    var name = /^[a-z][a-z ]*$/.test(field) ? field.charAt(0).toUpperCase() + field.slice(1) : field;
    return name + ' must be a number of naira: digits with at most one decimal point. A ₦ sign, NGN and commas between thousands are fine; ' +
      'an exponent (5E+26), a minus or plus sign, a $ sign, other letters or spaces inside the number are not. ' + HINT + '.';
  }

  // ── The browser's side ──────────────────────────────────────────────────────────────────────
  // What a person is shown when a form is submitted with a field that is not an amount.
  // Deliberately short: the example is the instruction.
  function uiMessage(reason, opts) {
    opts = opts || {};
    if (reason === 'missing' && opts.blank) return opts.blank;
    if (reason === 'too_large') {
      var limit = opts.max === undefined ? groupText(MAX_NAIRA) : (opts.maxText || groupText(opts.max));
      return 'That amount is too large. It cannot be more than ' + limit + '. ' + HINT;
    }
    return HINT;
  }

  // The text of a money field, exactly as typed (no trimming: " 5" is not an amount), → the naira
  // figure as a number with two decimals, or null for a blank optional field, or a thrown Error
  // whose message is the one to show. Never rounds, never reads an exponent.
  //   opts: { required: false } blank → null · { blank: 'Enter the amount received.' } the message
  //         for a blank required field · { allowZero: true } · { max }
  function parse(raw, opts) {
    opts = opts || {};
    var r = inspect(raw, { allowZero: opts.allowZero, max: opts.max });
    if (r.ok) return r.kobo / 100;
    if (r.reason === 'missing' && opts.required === false) return null;
    throw new Error(uiMessage(r.reason, opts));
  }

  // Attributes for a money field's markup: a text input (so the browser's own number parser, which
  // accepts "e", is not in the loop) that brings up the decimal keypad on a phone.
  var ATTRS = 'type="text" inputmode="decimal" autocomplete="off" spellcheck="false" data-money';

  function noteFor(input) {
    var holder = (input.closest && input.closest('.field')) || input.parentNode;
    var note = holder.querySelector('.money-error');
    if (!note) {
      note = document.createElement('p');
      note.className = 'field-error money-error';
      note.setAttribute('role', 'alert');
      var anchor = (input.closest && input.closest('.input-money')) || input;
      anchor.parentNode.insertBefore(note, anchor.nextSibling);
    }
    return note;
  }
  function flag(input, message) {
    noteFor(input).textContent = message;
    input.setAttribute('aria-invalid', 'true');
  }
  function unflag(input) {
    var holder = (input.closest && input.closest('.field')) || input.parentNode;
    var note = holder && holder.querySelector('.money-error');
    if (note && note.parentNode) note.parentNode.removeChild(note);
    input.removeAttribute('aria-invalid');
  }

  function isMoneyField(target) {
    return Boolean(target && target.matches && target.matches('input[data-money]'));
  }

  // One set of listeners on the document, so a field added later (every modal) is guarded without
  // any wiring of its own.
  function install(doc) {
    if (!doc || doc.__amountRuleGuards) return;
    doc.__amountRuleGuards = true;

    // Whatever is about to go into the field (a key, a paste, a drop, a phone keyboard): if the
    // result would not be the start of a plain amount, it does not go in, and the field says why.
    doc.addEventListener('beforeinput', function (event) {
      var field = event.target;
      if (!isMoneyField(field) || event.isComposing) return;
      if (String(event.inputType || '').indexOf('insert') !== 0) return; // deleting is always fine
      var data = event.data;
      if (data == null && event.dataTransfer) data = event.dataTransfer.getData('text/plain');
      if (data == null) return;
      var start = field.selectionStart == null ? field.value.length : field.selectionStart;
      var end = field.selectionEnd == null ? start : field.selectionEnd;
      var next = field.value.slice(0, start) + data + field.value.slice(end);
      if (!TYPING.test(next) || next.length > 15) {
        event.preventDefault();
        flag(field, HINT);
      } else {
        unflag(field);
      }
    }, true);

    // The same guard for a browser that does not send beforeinput, and for the keys that must never
    // reach a money field whatever the platform does with them: e E + - and a space.
    doc.addEventListener('keydown', function (event) {
      var field = event.target;
      if (!isMoneyField(field) || event.ctrlKey || event.metaKey || event.altKey) return;
      if (!event.key || event.key.length !== 1) return; // Tab, Backspace, arrows, Enter, Unidentified…
      if (/[0-9]/.test(event.key)) return;
      if (event.key === '.' && field.value.indexOf('.') === -1) return;
      event.preventDefault();
      flag(field, HINT);
    }, true);

    // What got in some other way (autofill, a password manager, a browser extension): not fixed,
    // not silently rewritten — marked, and refused again when the form is submitted.
    doc.addEventListener('input', function (event) {
      var field = event.target;
      if (!isMoneyField(field)) return;
      var value = field.value;
      if (value === '' || (PLAIN.test(value) && inspect(value, { allowZero: true }).ok)) unflag(field);
      else if (TYPING.test(value)) unflag(field); // "12." on the way to "12.5"
      else flag(field, HINT);
    }, true);
  }

  if (root && root.document) install(root.document);

  return {
    MAX_NAIRA: MAX_NAIRA, MAX_KOBO: MAX_KOBO, HINT: HINT, ATTRS: ATTRS,
    textOf: textOf, inspect: inspect, messageFor: messageFor, uiMessage: uiMessage, parse: parse,
    cell: cell, cellMessage: cellMessage,
    typingAllowed: function (text) { return TYPING.test(text) && text.length <= 15; },
    install: install,
  };
});
