// One line a person typed (a branch or workspace name, a location): spaces tidied, no invisible
// or control characters, not too long. Throws a 400 naming the field.

const LIMIT_TEXT = 120;
const UNSHOWABLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/;

const refuse = (message) => Object.assign(new Error(message), { statusCode: 400 });

function typedLine(value, label) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  if (UNSHOWABLE.test(text)) throw refuse(`${label} has characters that cannot be shown. Type it again.`);
  if (text.length > LIMIT_TEXT) throw refuse(`${label} is too long — ${LIMIT_TEXT} characters at most.`);
  return text;
}

// A workspace's name: required, and at least one letter or number.
function workspaceName(value, label = 'The workspace name') {
  const name = typedLine(value, label);
  if (!name) throw refuse(`${label} is required.`);
  if (!/[\p{L}\p{N}]/u.test(name)) throw refuse(`${label} needs at least one letter or number.`);
  return name;
}

// A name taken from a sign-up form, which was never checked: cleaned, not refused.
function cleanedLine(value) {
  return String(value == null ? '' : value)
    .replace(new RegExp(UNSHOWABLE.source, 'g'), ' ').replace(/\s+/g, ' ').trim()
    .slice(0, LIMIT_TEXT).trim();
}

module.exports = { typedLine, workspaceName, cleanedLine, LIMIT_TEXT };
