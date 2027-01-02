'use strict';

// Document types Archta no longer issues. A deed of assignment and a power of attorney
// are not generated, bulk generated, signed online or sent a signing link for. Documents
// already made are kept and stay readable; nothing is deleted.
//
// Pure data. documentService.SIGNABLE_DOC_TYPES still lists them, because an old signed
// one is still a signed document.

const WITHDRAWN_DOC_TYPES = Object.freeze(['deed_of_assignment', 'power_of_attorney']);

const isWithdrawn = (docType) => WITHDRAWN_DOC_TYPES.includes(docType);

const withdrawnMessage = (docType) => `Archta no longer issues a ${String(docType).replace(/_/g, ' ')}. `
  + 'Documents already made can still be downloaded. Ask your lawyer to prepare a new one.';

module.exports = { WITHDRAWN_DOC_TYPES, isWithdrawn, withdrawnMessage };
