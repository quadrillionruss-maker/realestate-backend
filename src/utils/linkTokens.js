'use strict';

// A link that signs somebody in (the buyer portal, a document to sign, a team invitation,
// a password reset, a survey) is a credential. It goes to the person it belongs to and is not
// kept: not in the message log, not in a server log, not in the admin error feed.
//
// Three readers, one set of rules:
//   redactLinkTokens(text)  the message log ('#token=[not stored]')
//   redactSecrets(text)     any other text that is logged or stored: errors, stacks, page addresses
//   safePath(url)           a request URL or referrer: no query, no hash, ':token' for token segments
const LINK_TOKEN = /([#?&]token=)[A-Za-z0-9._~-]{16,}/g;

function redactLinkTokens(text) {
  return typeof text === 'string' ? text.replace(LINK_TOKEN, '$1[not stored]') : text;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const PARAM = /((?:[?&#]|%3F|%26|%23)(?:[A-Za-z_.]*token|t|code|key|invite|reset|sig|signature|secret|password|auth)(?:=|%3D))(?![[:])[^&#\s"'<>)]+/gi;
const JWT = /eyJ[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*){1,4}/g;
const LONG_HEX = /(?<![A-Za-z0-9])[0-9a-f]{32,}(?![A-Za-z0-9])/gi;
const LONG_RUN = /[A-Za-z0-9_-]{40,}/g;
// The path segments whose NEXT segment is a token.
const TOKEN_PARENTS = ['sign', 'invite', 'accept-invite', 'reset', 'verify-email'];
const PATH_TOKEN = new RegExp(`(/(?:${TOKEN_PARENTS.join('|')})/)([^/\\s?#"'<>),]{8,})`, 'gi');

// Ids, our own payment references and real route words are not tokens.
const notAToken = (s) => s === 'accept' || s.startsWith(':') || s.startsWith('(') || UUID.test(s) || /\.(js|css|html)(:|$)/i.test(s);

function redactShapes(text) {
  return text
    .replace(JWT, ':token')
    .replace(LONG_HEX, ':token')
    .replace(LONG_RUN, (run) => (/[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run) && !UUID.test(run) && !run.startsWith('REINST-') ? ':token' : run));
}

function redactSecrets(text) {
  if (typeof text !== 'string') return text;
  return redactShapes(text.replace(PARAM, '$1:token').replace(PATH_TOKEN, (all, parent, value) => (notAToken(value) ? all : `${parent}:token`)));
}

function safePath(url) {
  const text = String(url == null ? '' : url).split(/[?#]/)[0];
  const origin = (/^https?:\/\/[^/]*/i.exec(text) || [''])[0];
  let parent = '';
  const segments = text.slice(origin.length).split('/').map((segment) => {
    const after = parent;
    parent = segment.toLowerCase();
    if (!segment) return segment;
    // Everything under /api/sign/ is the link, however it was cut or extended.
    if (after === ':sign') { parent = ':sign'; return ':token'; }
    if (parent === 'sign' && after === 'api') parent = ':sign';
    if (/=|%3d|%23/i.test(segment)) return ':token';
    if (TOKEN_PARENTS.includes(after) && !notAToken(segment)) return ':token';
    return redactShapes(segment);
  });
  return `${origin.replace(/\/\/[^@/]*@/, '//')}${segments.join('/')}`;
}

module.exports = { redactLinkTokens, redactSecrets, safePath };
