// htmlActive.js — strip ACTIVE content from HTML before the PDF renderer sees it.
//
// A workspace owner writes raw HTML in two places: the receipt header/footer
// (routes/settings.js, receiptService.buildReceiptHtml) and the document templates
// (routes/documents.js, documentService). Anyone who signs up is an owner, and that
// HTML used to run inside the server's Chromium with scripts on and the network
// open (audit C1-H1): a script printed the renderer's identity into a real receipt
// and a plain <img> reached 127.0.0.1.
//
// This is ONE of three layers, and not the one the security rests on:
//   1. pdfAdapter turns JavaScript off on every page;
//   2. pdfAdapter refuses every request except images and fonts from Storage and
//      the workspace's logo origin (plus inline data: images);
//   3. this file removes what a document has no business carrying — scripts,
//      frames, embedded objects, <base>, <link>, <meta http-equiv> (a refresh would
//      navigate the page away and print an error page), event-handler attributes,
//      srcdoc, and javascript:/vbscript:/data:text URLs.
// It is a regex pass, not a full sanitizer: anything it misses is still inert
// under 1 and 2. What it keeps is everything a letterhead needs — markup, inline
// styles, <style> blocks, images, tables, and the {{placeholders}} the templates use.
'use strict';

// Elements removed together with everything between their tags.
const PAIRED = ['script', 'iframe', 'frameset', 'object', 'applet', 'noembed', 'noframes', 'template', 'portal', 'xmp'];
// Elements removed as tags (void elements, or a stray opening/closing tag of a paired one).
const SINGLE = [...PAIRED, 'frame', 'embed', 'base', 'link', 'param'];

const PAIRED_RE = new RegExp(`<(${PAIRED.join('|')})\\b[\\s\\S]*?<\\/\\1\\s*>`, 'gi');
// Attribute run, quote-aware: a ">" inside a quoted value does not end the tag.
const ATTRS = `(?:"[^"]*"|'[^']*'|[^'">])*`;
const SINGLE_RE = new RegExp(`<\\/?(${SINGLE.join('|')})\\b${ATTRS}>`, 'gi');
// <meta http-equiv=...> only; <meta charset> and <meta name=...> are harmless.
const META_EQUIV_RE = new RegExp(`<meta\\b${ATTRS}\\bhttp-equiv\\b${ATTRS}>`, 'gi');
// A start tag, quote-aware: a ">" inside a quoted attribute value does not end it, so
// <img title="a>" onerror=…> is one tag here, exactly as the browser parses it.
// The attribute rules below run INSIDE tags only, never over text, so a buyer's
// name or a sentence like "paid once = in full" in a document is never clipped.
const TAG_RE = /<[a-zA-Z][a-zA-Z0-9:-]*(?:"[^"]*"|'[^']*'|[^'">])*>/g;
// on*="…", on*='…', on*=bare.
const HANDLER_RE = /([\s/"'])on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const SRCDOC_RE = /([\s/"'])(?:srcdoc|formaction)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
// A URL attribute whose value is a script scheme or an HTML/SVG data: document.
// Entities and whitespace inside the scheme ("jav&#x61;script:", "java\tscript:")
// are decoded/ignored by browsers, so the check is made on a normalised copy.
const URL_ATTR_RE = /([\s/"'])(href|src|action|xlink:href|data|poster|background|lowsrc|dynsrc)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi;

function decodeEntities(value) {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);?/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&colon;/gi, ':').replace(/&tab;/gi, '\t').replace(/&newline;/gi, '\n');
}

function isDangerousUrl(raw) {
  const unquoted = raw.replace(/^["']|["']$/g, '');
  const normal = decodeEntities(unquoted).replace(/[\s\u0000-\u001f]+/g, '').toLowerCase();
  if (/^(javascript|vbscript|livescript):/.test(normal)) return true;
  // data: is fine for an image (the signature block is one); not for a document.
  if (/^data:/.test(normal) && !/^data:image\/(png|jpe?g|gif|webp|bmp);/.test(normal)) return true;
  return false;
}

function cleanTag(tag) {
  return tag
    .replace(HANDLER_RE, '$1')
    .replace(SRCDOC_RE, '$1')
    .replace(URL_ATTR_RE, (whole, lead, name, value) => (isDangerousUrl(value) ? lead : whole));
}

// Removes active content. Repeats until nothing changes, so "<scr<script></script>ipt>"
// cannot reassemble itself after one pass.
function stripActiveContent(html) {
  if (html === null || html === undefined) return html;
  let out = String(html);
  for (let i = 0; i < 10; i += 1) {
    const before = out;
    out = out
      .replace(PAIRED_RE, '')
      .replace(SINGLE_RE, '')
      .replace(META_EQUIV_RE, '')
      .replace(TAG_RE, cleanTag);
    if (out === before) break;
  }
  return out;
}

module.exports = { stripActiveContent };
