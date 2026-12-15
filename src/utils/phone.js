// phone.js — the server's door onto the one phone-number reader.
//
// The rules live in frontend/phone.js (a browser script that is also a Node
// module), so the form that accepts a number in the browser and the send that
// refuses it on the server are the same code, not two copies that agree today.
// Do not add a second parser here or anywhere else: extend that file.
module.exports = require('../../frontend/phone.js');
