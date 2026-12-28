// The one reader for a test that EDITS source text before running it (mutation
// tests). A Windows checkout can be CRLF while the targets are written with \n,
// so a multi-line replacement would silently not apply. Always LF here.
const fs = require('fs');

const lf = (text) => text.replace(/\r\n/g, '\n');
const readSourceLf = (file) => lf(fs.readFileSync(file, 'utf8'));

module.exports = { lf, readSourceLf };
