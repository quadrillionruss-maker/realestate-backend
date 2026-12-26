'use strict';

// A link that signs somebody in (the buyer portal, a document to sign, a team invitation,
// a password reset) is a credential. It goes to the person it belongs to and is not kept:
// the message log is readable by staff who could not create that link themselves.
const LINK_TOKEN = /([#?&]token=)[A-Za-z0-9._~-]{16,}/g;

function redactLinkTokens(text) {
  return typeof text === 'string' ? text.replace(LINK_TOKEN, '$1[not stored]') : text;
}

module.exports = { redactLinkTokens };
