// brand.js — the server's door onto the one portal-brand validator.
//
// The rules (strict #RRGGBB accent, contrast, display-name limits) live in
// frontend/brand.js, a browser script that is also a Node module, so the live
// preview on the settings screen and the API that stores the value are the
// same code. Do not write a second validator here: extend that file.
module.exports = require('../../frontend/brand.js');
