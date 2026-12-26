// reservationClosureService.js — changing a reservation's status when money is on it.
//
// Audit C1-M8, the ruling: once ANY money is recorded on a reservation, a Sales
// Executive can no longer cancel or complete it. Only an owner or a sales director
// can (reservations.closeWithMoney, permissions.js), stating an outcome —
// refunded / forfeited / transferred — and a reason. Archta records the outcome;
// it never moves money, and nothing here or anywhere else makes a refund.
//
// The rule is enforced in the database, in one call: re_change_reservation_status
// (migrations/125) takes the same per-reservation advisory lock the payment
// functions take, computes the money recorded (re_reservation_money — the one
// definition, also behind closureCheck below), refuses or records, and changes the
// reservation and its unit in the same transaction. A check here in Node followed
// by an update would let a payment land between the two.
//
// Decisions taken (the safer option each time — listed in the Batch C report):
//   * "money recorded" includes escrow held for the reservation by a custodian;
//   * re-opening a cancelled or completed reservation that has money on it is the
//     same decision as closing it (directors only), with no outcome asked;
//   * completing with money needs a reason but no outcome (the three outcomes
//     describe what happened to the money of a sale that did NOT go through);
//   * a branch manager cannot close with money, whatever the toggles (the ruling
//     names the owner and the sales director);
//   * until migrations/125 is applied, a closing or re-opening move is refused
//     (503) rather than made without the check; reserved <-> confirmed still works.

const { supabaseAdmin } = require('../middleware/orgContext');

const CLOSURE_OUTCOMES = [
  { code: 'refunded', label: 'Refunded', hint: 'The money was (or will be) paid back to the buyer outside Archta.' },
  { code: 'forfeited', label: 'Forfeited', hint: 'The buyer forfeits what was paid, under the contract.' },
  { code: 'transferred', label: 'Transferred', hint: 'The money moves to another unit or reservation for this buyer.' },
];
const OUTCOME_CODES = CLOSURE_OUTCOMES.map((o) => o.code);
const REASON_MIN = 10;
const REASON_MAX = 1000;
const STATUSES = ['reserved', 'confirmed', 'cancelled', 'completed'];
const CLOSED = ['cancelled', 'completed'];

const fail = (statusCode, message, code, extra) =>
  Object.assign(new Error(message), { statusCode }, code ? { code } : {}, extra || {});

function isMissingFunction(err) {
  return err?.code === 'PGRST202' || err?.code === '42883';
}

// What kind of move this is, from the statuses alone. Pure.
function classifyMove(from, to) {
  if (from === to) return 'none';
  if (CLOSED.includes(to)) return 'close';
  if (CLOSED.includes(from)) return 'reopen';
  return 'open';
}

function directorMessage(kind, to) {
  if (kind === 'reopen') {
    return 'Money has been recorded on this reservation. Only an owner or a sales director can re-open it.';
  }
  return `Money has been recorded on this reservation. Only an owner or a sales director can ${to === 'completed' ? 'complete' : 'cancel'} it, with an outcome and a reason.`;
}

// The figures behind the rule, for the screen's pre-check. Never throws on a
// database without 125: answers { available: false } instead.
async function closureCheck(orgId, reservationId) {
  const { data, error } = await supabaseAdmin.rpc('re_reservation_money', {
    p_org_id: orgId, p_reservation_id: reservationId,
  });
  if (error) {
    if (isMissingFunction(error)) return { available: false };
    throw error;
  }
  const row = Array.isArray(data) ? data[0] : data;
  const moneyRecorded = Number(row?.money_recorded || 0);
  const escrowHeld = Number(row?.escrow_held || 0);
  return {
    available: true,
    money_recorded: moneyRecorded,
    escrow_held: escrowHeld,
    balance_outstanding: Number(row?.balance_outstanding || 0),
    has_money: moneyRecorded > 0 || escrowHeld > 0,
  };
}

// existing: the reservation row the route already loaded (id, unit_id, status,
// property_type) — used only to classify the move and for the pre-125 path.
async function changeStatus({ orgId, existing, toStatus, mayCloseWithMoney, outcome, reason, actorId }) {
  if (!STATUSES.includes(toStatus)) {
    throw fail(400, `status must be one of: ${STATUSES.join(', ')}`);
  }
  const kind = classifyMove(existing.status, toStatus);
  // Completion takes no outcome; drop one sent anyway rather than store it.
  const cleanOutcome = toStatus === 'cancelled' && typeof outcome === 'string' && outcome.trim() ? outcome.trim() : null;
  const cleanReason = typeof reason === 'string' ? reason.trim() : null;
  if (cleanOutcome && !OUTCOME_CODES.includes(cleanOutcome)) {
    throw fail(400, `outcome must be one of: ${OUTCOME_CODES.join(', ')}`, 'CLOSE_OUTCOME_REQUIRED');
  }
  if (cleanReason && cleanReason.length > REASON_MAX) {
    throw fail(400, `The reason can be at most ${REASON_MAX} characters.`, 'CLOSE_REASON_REQUIRED');
  }

  const { data, error } = await supabaseAdmin.rpc('re_change_reservation_status', {
    p_org_id: orgId,
    p_reservation_id: existing.id,
    p_to_status: toStatus,
    p_may_close_with_money: Boolean(mayCloseWithMoney),
    p_outcome: cleanOutcome,
    p_reason: cleanReason || null,
    p_actor: actorId || null,
  });

  if (error) {
    if (isMissingFunction(error)) return changeStatusWithout125({ orgId, existing, toStatus, kind });
    const msg = error.message || '';
    if (error.code === '23505') {
      throw fail(409, 'This unit already has another active reservation. Double allocation blocked.');
    }
    if (/RESERVATION_NOT_FOUND/.test(msg)) throw fail(404, 'Reservation not found');
    if (/CLOSE_NEEDS_DIRECTOR/.test(msg)) {
      throw fail(403, directorMessage(kind, toStatus), 'CLOSE_NEEDS_DIRECTOR');
    }
    if (/CLOSE_REASON_REQUIRED/.test(msg)) {
      throw fail(400, `Money has been recorded on this reservation. Give a reason of at least ${REASON_MIN} characters.`, 'CLOSE_REASON_REQUIRED');
    }
    if (/CLOSE_OUTCOME_REQUIRED/.test(msg)) {
      throw fail(400, 'Money has been recorded on this reservation. Say what happened to it: refunded, forfeited or transferred.', 'CLOSE_OUTCOME_REQUIRED');
    }
    if (/STATUS_INVALID/.test(msg)) throw fail(400, `status must be one of: ${STATUSES.join(', ')}`);
    throw error;
  }

  return {
    changed: data.changed === true,
    reservation: data.reservation,
    fromStatus: data.from_status,
    unitStatus: data.unit_status,
    moneyRecorded: Number(data.money_recorded || 0),
    escrowHeld: Number(data.escrow_held || 0),
    balanceOutstanding: Number(data.balance_outstanding || 0),
    closureId: data.closure_id || null,
    outcome: data.outcome || null,
  };
}

// A database that has not run migrations/125. Only a move that cannot touch the
// rule — reserved <-> confirmed — goes ahead, exactly as the route used to make it.
// A close or a re-open is refused: making it without the money check is the very
// thing the ruling forbids, and there is nowhere to record an outcome.
async function changeStatusWithout125({ orgId, existing, toStatus, kind }) {
  if (kind === 'none') {
    return { changed: false, reservation: existing, fromStatus: existing.status, unitStatus: null,
      moneyRecorded: null, escrowHeld: null, balanceOutstanding: null, closureId: null, outcome: null };
  }
  if (kind !== 'open') {
    console.warn('[re-reservations] re_change_reservation_status missing — apply migrations/125; refusing a close/re-open');
    throw fail(503, 'Cancelling, completing and re-opening reservations is unavailable until database migration 125 is applied.');
  }
  const { data: reservation, error } = await supabaseAdmin
    .from('re_reservations')
    .update({ status: toStatus })
    .eq('id', existing.id)
    .eq('organization_id', orgId)
    .select()
    .single();
  if (error) {
    if (error.code === '23505') throw fail(409, 'This unit already has another active reservation. Double allocation blocked.');
    throw error;
  }
  const unitStatus = 'reserved';
  const { error: unitErr } = await supabaseAdmin
    .from('re_units')
    .update({ status: unitStatus })
    .eq('id', reservation.unit_id)
    .eq('organization_id', orgId);
  if (unitErr) throw unitErr;
  return { changed: true, reservation, fromStatus: existing.status, unitStatus,
    moneyRecorded: null, escrowHeld: null, balanceOutstanding: null, closureId: null, outcome: null };
}

module.exports = {
  CLOSURE_OUTCOMES,
  OUTCOME_CODES,
  REASON_MIN,
  REASON_MAX,
  classifyMove,
  closureCheck,
  changeStatus,
};
