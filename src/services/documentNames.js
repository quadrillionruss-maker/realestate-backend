// documentNames.js — the saved name of a stored document's PDF, read from the
// document's own record. Tenant-scoped: nothing outside `orgId` can name a file.
const { supabaseAdmin } = require('../middleware/orgContext');
const { pdfFileName } = require('../utils/pdfFileName');
const { lagosDateOf } = require('../utils/lagosTime');

// The number printed on a receipt.
const receiptNumberFor = (documentId) => `RCPT-${String(documentId).slice(0, 8).toUpperCase()}`;

// Never throws: a name that cannot be read must not stop a download. It falls
// back to the type (or receipt number) alone, never to a different buyer's name.
async function documentFileName(orgId, documentId) {
  let doc = null;
  try {
    const { data, error } = await supabaseAdmin
      .from('re_documents')
      .select('id, doc_type, generated_at, signed_at, re_reservations(organization_id, re_customers(organization_id, full_name))')
      .eq('organization_id', orgId)
      .eq('id', documentId)
      .maybeSingle();
    if (error) throw error;
    doc = data;
  } catch (err) {
    console.warn('[documents] could not read the file name for a document:', err.message);
  }
  if (!doc) return pdfFileName({ type: 'document' });

  const reservation = doc.re_reservations;
  const customer = reservation?.re_customers;
  const ours = reservation?.organization_id === orgId && customer?.organization_id === orgId;
  const isReceipt = doc.doc_type === 'receipt';
  return pdfFileName({
    type: doc.doc_type,
    number: isReceipt ? receiptNumberFor(doc.id) : null,
    buyerName: ours ? customer.full_name : null,
    date: isReceipt ? null : lagosDateOf(doc.signed_at || doc.generated_at),
  });
}

module.exports = { documentFileName, receiptNumberFor };
