// signupGate.js — a new sign-up's workspace waits for the platform operator (Phase 3, Batch H;
// migrations/134_signup_approval.sql).
//
// Mounted on /api/re after orgContext and before the two-factor gate (routes/index.js). The
// caller's users.signup_status rides on the users read middleware/auth.js already makes for
// the session check, so this costs nothing and an approval applies on the very next request.
//
//   pending   → 403 SIGNUP_PENDING, every workspace request
//   rejected  → 403 SIGNUP_REJECTED, every workspace request
//   approved  → through
//   invited   → through while they are on a team or hold a branch grant; once neither, their own
//               workspace is an unapproved one, so they become pending again (signupService)
//
// Only the caller's OWN solo workspace is gated. A team member is working in that team's
// workspace (the auth middleware never selects the solo one while a membership exists), and a
// team can only have been made by an approved owner: converting to a team is itself a
// workspace request. /api/auth/* is outside this gate on purpose — /auth/me (which says
// signup_pending), the account modal, two-factor setup and signing out all keep working.
//
// Before 134 is applied the column does not exist, the read leaves the status out, and
// everyone is treated as approved: nobody can be pending without the column.

const PENDING_MESSAGE = 'Your workspace is waiting for approval. We will email you when it is ready; '
  + 'until then you can sign in, but not add anything.';
const REJECTED_MESSAGE = 'Your sign-up was not approved. If you think this is a mistake, contact Archta support.';

function signupGate(req, res, next) {
  if (req.user && req.user.team_id) return next();
  const status = (req.user && req.user.signup_status) || 'approved';
  if (status === 'invited') {
    return refreshSignup(req.user).then(() => (req.user.signup_status === 'pending'
      ? res.status(403).json({ error: PENDING_MESSAGE, code: 'SIGNUP_PENDING' })
      : next())).catch(next);
  }
  if (status === 'pending') return res.status(403).json({ error: PENDING_MESSAGE, code: 'SIGNUP_PENDING' });
  if (status === 'rejected') return res.status(403).json({ error: REJECTED_MESSAGE, code: 'SIGNUP_REJECTED' });
  return next();
}

// An invited account working on its own: is it still somebody's staff? Sets signup_status to
// 'pending' on req.user when it has just been sent back to the queue. Reads nothing for anyone else.
async function refreshSignup(user) {
  if (!user || user.team_id || user.signup_status !== 'invited') return;
  const { reapplyIfStranded } = require('../services/signupService'); // lazily: the gate itself needs no database
  if (await reapplyIfStranded(user)) user.signup_status = 'pending';
}

// What /auth/me reports about the CURRENT workspace (the same rule as the gate).
function signupStateFor(user) {
  const status = (user && user.signup_status) || 'approved';
  const solo = !(user && user.team_id);
  return {
    signup_status: status,
    signup_pending: solo && status === 'pending',
    signup_rejected: solo && status === 'rejected',
  };
}

module.exports = { signupGate, signupStateFor, refreshSignup, PENDING_MESSAGE, REJECTED_MESSAGE };
