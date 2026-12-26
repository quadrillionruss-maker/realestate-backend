/* brand.js — the ONE place a workspace's portal brand is validated and turned
 * into colours.
 *
 * What a buyer sees on the portal and the signing page is the developer's own
 * name, logo and accent colour. Three of those are typed or picked by a person
 * and end up inside a page a stranger opens from a link, so the rules for them
 * live here, once:
 *
 *   • the settings screen's live preview calls it as the person types,
 *   • the API calls it (src/utils/brand.js re-exports this file) before it
 *     stores anything and again before it hands a brand to the portal,
 *
 * so what the preview shows is, by construction, what the server accepts.
 * Same shape as phone.js: a browser script and a Node module at once, no
 * dependencies, no DOM, no network.
 *
 * THE RULES
 *   Accent   a strict "#RRGGBB" (six hex digits, a leading "#"). No shorthand,
 *            no names, no rgb(), no alpha: anything else is refused, which is
 *            what keeps a colour string from ever being anything but a colour
 *            when it is written into a CSS variable.
 *   Contrast The accent is used three ways on the portal: as the fill of a
 *            button (with text on it), as link / figure text on the page's
 *            light paper, and as text on its own pale wash (badges, notices).
 *            All three must reach WCAG AA, 4.5:1. The text on the fill is
 *            chosen automatically — white or black, whichever reads better —
 *            and on its own that can never fail (the better of the two is
 *            always above 4.58:1), so the colour that is REFUSED is the one
 *            that would be unreadable as a link: a pale yellow, a light grey.
 *   Name     2–80 characters after trimming and collapsing runs of spaces; no
 *            control characters, no zero-width or direction-override
 *            characters (a name that reads one way and sorts another), and no
 *            "<" or ">". The page escapes the name wherever it is drawn
 *            regardless; refusing the characters at the door is the second
 *            layer, not the first.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ArchtaBrand = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MIN_CONTRAST = 4.5;
  var NAME_MIN = 2;
  var NAME_MAX = 80;

  // The surfaces portal text actually sits on (realestate.css §1): the panel
  // cards are drawn on, and the limestone page behind them. Links and big
  // figures use the accent directly on one of these two.
  var SURFACES = ['#fbf9f4', '#eeeae2'];
  var WHITE = [255, 255, 255];
  var BLACK = [0, 0, 0];

  var HEX = /^#[0-9a-fA-F]{6}$/;
  // Control characters, zero-width and direction-override / isolate characters, BOM.
  var HIDDEN = new RegExp('[\\u0000-\\u001F\\u007F-\\u009F\\u200B-\\u200F\\u2028-\\u202E\\u2060-\\u206F\\uFEFF]');

  function parseHex(hex) {
    if (typeof hex !== 'string' || !HEX.test(hex)) return null;
    return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
  }

  function toHex(rgb) {
    return '#' + rgb.map(function (c) {
      var h = Math.max(0, Math.min(255, Math.round(c))).toString(16);
      return h.length === 1 ? '0' + h : h;
    }).join('');
  }

  // WCAG 2.x relative luminance and contrast ratio.
  function luminance(rgb) {
    var lin = rgb.map(function (c) {
      var s = c / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  }

  function contrast(a, b) {
    var la = luminance(a);
    var lb = luminance(b);
    var hi = Math.max(la, lb);
    var lo = Math.min(la, lb);
    return (hi + 0.05) / (lo + 0.05);
  }

  // a toward b by t (0 = a, 1 = b)
  function mix(a, b, t) {
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  }

  // Whichever of white and black reads better on `rgb`.
  function readableTextOn(rgb) {
    return contrast(rgb, WHITE) >= contrast(rgb, BLACK) ? '#ffffff' : '#000000';
  }

  function validateAccent(input) {
    if (typeof input !== 'string') return { ok: false, error: 'Accent colour must be a hex colour like #1E4F63.' };
    var value = input.trim();
    if (!HEX.test(value)) return { ok: false, error: 'Accent colour must be six hex digits with a leading #, like #1E4F63.' };
    return { ok: true, value: value.toLowerCase() };
  }

  // The full set of CSS values for one accent, or the reason it was refused.
  // Everything the portal needs is derived here so the page never does colour
  // arithmetic of its own.
  // evaluate() does the arithmetic and never recurses; themeFor() adds the
  // suggestion on a refusal by calling evaluate() on darker shades.
  function evaluate(rgb, value, noSuggest) {

    var onAccent = readableTextOn(rgb);
    var onRgb = onAccent === '#ffffff' ? WHITE : BLACK;
    // Hover goes further from the text colour, never toward it, so the label
    // on a hovered button is at least as readable as on a resting one.
    var hover = mix(rgb, onAccent === '#ffffff' ? BLACK : WHITE, 0.2);
    var paper = parseHex(SURFACES[0]);
    var soft = mix(paper, rgb, 0.12);
    var faint = mix(paper, rgb, 0.06);

    var worstOnSurface = Math.min.apply(null, SURFACES.map(function (s) { return contrast(rgb, parseHex(s)); }));
    var onSoft = contrast(rgb, soft);
    var onFill = contrast(rgb, onRgb);
    var ratios = {
      on_surface: Math.round(worstOnSurface * 100) / 100,
      on_wash: Math.round(onSoft * 100) / 100,
      text_on_fill: Math.round(onFill * 100) / 100
    };

    if (worstOnSurface < MIN_CONTRAST || onSoft < MIN_CONTRAST || onFill < MIN_CONTRAST) {
      // Offer the nearest darker shade that does pass, so a refusal is a
      // next step rather than a dead end.
      var suggestion = null;
      for (var step = 1; step <= 20 && !suggestion && !noSuggest; step++) {
        var darkerRgb = mix(rgb, BLACK, step * 0.03).map(Math.round);
        if (evaluate(darkerRgb, toHex(darkerRgb), true).ok) suggestion = toHex(darkerRgb);
      }
      return {
        ok: false,
        value: value,
        ratios: ratios,
        suggestion: suggestion,
        error: 'That colour is not dark enough to read as a link or a figure on the portal (contrast ' +
          Math.min(worstOnSurface, onSoft).toFixed(1) + ':1, at least ' + MIN_CONTRAST + ':1 is needed).' +
          (suggestion ? ' Try ' + suggestion + '.' : ' Choose a darker one.')
      };
    }

    return {
      ok: true,
      value: value,
      ratios: ratios,
      accent: value,
      accent_2: toHex(hover),
      accent_soft: toHex(soft),
      accent_faint: toHex(faint),
      on_accent: onAccent,
      accent_rgb: rgb.join(', ')
    };
  }

  function themeFor(input) {
    var checked = validateAccent(input);
    if (!checked.ok) return checked;
    return evaluate(parseHex(checked.value), checked.value, false);
  }

  // A display name as it will be stored, or why not. Empty is not an error
  // here — callers treat null/'' as "clear it" before calling.
  function validateDisplayName(input) {
    if (typeof input !== 'string') return { ok: false, error: 'Display name must be text.' };
    var value = input.replace(/\s+/g, ' ').trim();
    if (HIDDEN.test(value)) {
      return { ok: false, error: 'Display name cannot contain control or invisible characters.' };
    }
    if (/[<>]/.test(value)) return { ok: false, error: 'Display name cannot contain < or >.' };
    var length = Array.from(value).length;
    if (length < NAME_MIN) return { ok: false, error: 'Display name must be at least ' + NAME_MIN + ' characters.' };
    if (length > NAME_MAX) return { ok: false, error: 'Display name must be ' + NAME_MAX + ' characters or fewer.' };
    return { ok: true, value: value };
  }

  // The letter a name stands as when there is no logo: its first letter or digit, so a name that
  // opens with a quote or a bracket does not become one. '' when it has neither.
  function monogramFor(name) {
    var found = /[\p{L}\p{N}]/u.exec(String(name || ''));
    return found ? found[0].toUpperCase() : '';
  }

  // ── Drawing it (browser only) ───────────────────────────────────────────
  // The buyer pages (portal.html, sign.html) call this once they know whose page it is.
  // It is the only code that puts a developer's brand on the page, and it never builds
  // HTML from it: the name goes in through textContent and the logo through an <img>
  // property, so a hostile name is inert by construction rather than by escaping. The
  // colours go through the CSSOM (style.setProperty), which a strict CSP allows without
  // 'unsafe-inline' — a <style> tag or style="" attribute would not be.
  //
  // Expects the markup both pages share: .portal-mark, #developer-name, and an optional
  // #portal-powered line that stays hidden unless the workspace shows "Powered by".
  var THEME_VARS = [
    ['--accent', 'accent'], ['--accent-2', 'accent_2'], ['--accent-soft', 'accent_soft'],
    ['--accent-faint', 'accent_faint'], ['--on-accent', 'on_accent'], ['--accent-rgb', 'accent_rgb']
  ];

  // Sets (or, with no theme, clears) the six accent variables on any element's style. The page
  // uses documentElement; the settings screen's live preview uses its own container, so the
  // preview can show a colour without recolouring the operator app around it.
  function setThemeVars(style, theme) {
    THEME_VARS.forEach(function (pair) {
      if (theme && theme[pair[1]]) style.setProperty(pair[0], theme[pair[1]]);
      else style.removeProperty(pair[0]);
    });
  }

  function applyToPage(brand, fallbackName) {
    if (typeof document === 'undefined') return;
    brand = brand || {};
    var theme = brand.theme;
    setThemeVars(document.documentElement.style, theme);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta && theme) meta.setAttribute('content', theme.accent);

    var name = brand.name || '';
    var nameEl = document.getElementById('developer-name');
    if (nameEl) nameEl.textContent = name || fallbackName || nameEl.textContent;
    if (name) document.title = name;

    var mark = document.querySelector('.portal-header .portal-mark');
    if (mark) {
      var old = mark.parentNode.querySelector('.portal-logo');
      if (old) old.parentNode.removeChild(old);
      var monogram = function () {
        var letter = monogramFor(name);
        mark.hidden = false;
        mark.textContent = letter || '◆';
        if (letter) mark.classList.add('is-monogram');
      };
      if (brand.logo_url && /^https:\/\//.test(brand.logo_url)) {
        var img = document.createElement('img');
        img.className = 'portal-logo';
        img.alt = name || '';
        img.referrerPolicy = 'no-referrer';
        img.decoding = 'async';
        img.addEventListener('error', function () {
          if (img.parentNode) img.parentNode.removeChild(img);
          if (name) monogram();
        });
        img.src = brand.logo_url;
        mark.hidden = true;
        mark.parentNode.insertBefore(img, mark);
      } else if (name) {
        monogram();
      } else {
        mark.hidden = false; // no name and no logo: the plain neutral diamond
      }
    }

    var powered = document.getElementById('portal-powered');
    if (powered) {
      powered.textContent = 'Powered by Archta';
      powered.hidden = brand.show_powered_by === false;
    }
  }

  return {
    MIN_CONTRAST: MIN_CONTRAST,
    NAME_MIN: NAME_MIN,
    NAME_MAX: NAME_MAX,
    validateAccent: validateAccent,
    validateDisplayName: validateDisplayName,
    themeFor: themeFor,
    applyToPage: applyToPage,
    monogramFor: monogramFor,
    setThemeVars: setThemeVars,
    readableTextOn: readableTextOn,
    contrast: contrast,
    parseHex: parseHex
  };
});
