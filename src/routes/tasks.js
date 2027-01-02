const express = require('express');
const { supabaseAdmin } = require('../middleware/orgContext');
const { requirePermission, isOwnRecordsOnly, salesRepIdsFor } = require('../middleware/rbac');
const { audit } = require('../services/auditService');
const { isActiveMember } = require('../services/inviteService');
const paymentStress = require('../services/paymentStressService');
const router = express.Router();

const TASK_STATUSES = ['open', 'done', 'dismissed'];
const TASK_SOURCES = ['manual', 'ai'];

// Resolves which re_reservations rows belong to this caller's own book, for
// isOwnRecordsOnly roles. Shared by GET / POST / PATCH so all three enforce
// the exact same boundary — a rep who can't see another rep's reservation on
// the list must not be able to attach a task to it or close one out either.
async function ownReservationIdsFor(req) {
  const repIds = await salesRepIdsFor(req);
  if (!repIds.length) return [];
  const { data } = await supabaseAdmin
    .from('re_reservations').select('id')
    .eq('organization_id', req.orgId).in('sales_rep_id', repIds);
  return (data || []).map((r) => r.id);
}

// Who each task is with, by name. Only the people these tasks are already assigned to are read;
// a failed read leaves the names out rather than the list.
async function withAssigneeNames(tasks) {
  const ids = [...new Set((tasks || []).map((t) => t.assigned_to).filter(Boolean))];
  if (!ids.length) return tasks;
  try {
    const { data, error } = await supabaseAdmin.from('users').select('id, full_name, email').in('id', ids);
    if (error) throw error;
    const names = new Map((data || []).map((u) => [u.id, u.full_name || u.email]));
    return tasks.map((t) => ({ ...t, assignee_name: names.get(t.assigned_to) || null }));
  } catch (err) {
    console.warn('[tasks] could not attach assignee names:', err.message);
    return tasks;
  }
}

// One list for both human and AI work. The `source` column is what lets the
// dashboard say "4 of these were suggested by your AI" — and is the seam the
// Deal Manager writes through later (docs/AI_WORKFORCE.md).
//
// Filtered by role, per the spec — but re_tasks carries no category of its
// own (no "this is a collections task" / "this is a document task" column),
// only assigned_to and related_reservation_id. The one filter that maps onto
// real data is a Sales Executive's own reservations, so that is the one
// enforced here; Collections and Documentation see the same full list Owner
// and Sales Director do, rather than a heuristic guessed from a task's title.
router.get('/', requirePermission('tasks.read'), async (req, res, next) => {
  try {
    let query = supabaseAdmin
      .from('re_tasks')
      .select('*, re_reservations(id, re_customers(id, full_name, phone), re_units(unit_number, re_projects(name)))')
      .eq('organization_id', req.orgId)
      .order('created_at', { ascending: false });

    if (req.query.status) {
      if (!TASK_STATUSES.includes(req.query.status)) {
        return res.status(400).json({ error: `status must be one of: ${TASK_STATUSES.join(', ')}` });
      }
      query = query.eq('status', req.query.status);
    }
    if (req.query.source) {
      if (!TASK_SOURCES.includes(req.query.source)) {
        return res.status(400).json({ error: `source must be one of: ${TASK_SOURCES.join(', ')}` });
      }
      query = query.eq('source', req.query.source);
    }

    if (isOwnRecordsOnly(req.orgRole)) {
      const ownReservationIds = await ownReservationIdsFor(req);
      // A task assigned to them directly counts as theirs even with no
      // reservation attached (e.g. a colleague hands them a follow-up).
      query = query.or(
        [
          `assigned_to.eq.${req.userId}`,
          ownReservationIds.length ? `related_reservation_id.in.(${ownReservationIds.join(',')})` : null,
        ].filter(Boolean).join(',')
      );
    }

    const { data, error } = await query;
    if (error) throw error;
    res.json(await withAssigneeNames(data));
  } catch (e) { next(e); }
});

router.post('/', requirePermission('tasks.write'), async (req, res, next) => {
  try {
    const { title, notes, due_date, assigned_to, related_reservation_id } = req.body || {};
    if (!title) return res.status(400).json({ error: 'title is required' });

    // Audit C1-L8: a task can only be given to somebody in THIS workspace. Any user id used to
    // be accepted, so a task (its title and notes) could be handed to another workspace's owner.
    if (assigned_to && !(await isActiveMember(req.orgId, assigned_to))) {
      return res.status(400).json({ error: 'That person is not a member of this workspace.' });
    }

    if (related_reservation_id) {
      const { data: reservation } = await supabaseAdmin
        .from('re_reservations').select('id')
        .eq('id', related_reservation_id).eq('organization_id', req.orgId).maybeSingle();
      if (!reservation) return res.status(404).json({ error: 'Reservation not found' });

      // A rep who can't see another rep's reservation on the list must not be
      // able to attach a task to it either — same boundary GET / already
      // enforces, just on the write side.
      if (isOwnRecordsOnly(req.orgRole)) {
        const ownReservationIds = await ownReservationIdsFor(req);
        if (!ownReservationIds.includes(related_reservation_id)) {
          return res.status(404).json({ error: 'Reservation not found' });
        }
      }
    }

    const { data, error } = await supabaseAdmin
      .from('re_tasks')
      .insert({
        organization_id: req.orgId,
        title,
        notes: notes || null,
        due_date: due_date || null,
        assigned_to: assigned_to || null,
        related_reservation_id: related_reservation_id || null,
        source: 'manual', // 'ai' is written by the brief job, never by a client
      })
      .select()
      .single();
    if (error) throw error;

    audit(req, {
      action: 'task.created',
      entityType: 're_tasks',
      entityId: data.id,
      summary: `Task "${data.title}" created`,
      metadata: { assigned_to: data.assigned_to, related_reservation_id: data.related_reservation_id },
    });

    res.status(201).json(data);
  } catch (e) { next(e); }
});

router.patch('/:id/status', requirePermission('tasks.write'), async (req, res, next) => {
  try {
    const { status } = req.body || {};
    if (!TASK_STATUSES.includes(status)) {
      return res.status(400).json({ error: `status must be one of: ${TASK_STATUSES.join(', ')}` });
    }

    // Read before the write so the audit entry carries a from/to, not just
    // the new value with no record of what it replaced — same reasoning as
    // routes/units.js's list_price pre-read.
    const { data: existing } = await supabaseAdmin
      .from('re_tasks').select('title, status')
      .eq('id', req.params.id).eq('organization_id', req.orgId).maybeSingle();

    let query = supabaseAdmin
      .from('re_tasks')
      .update({ status })
      .eq('id', req.params.id)
      .eq('organization_id', req.orgId);

    // Without this, a rep whose GET / is scoped to their own book could still
    // close out (or dismiss) any task in the company by id — a task's status
    // is exactly as much "theirs" as the task itself, so the same boundary
    // applies here.
    if (isOwnRecordsOnly(req.orgRole)) {
      const ownReservationIds = await ownReservationIdsFor(req);
      query = query.or(
        [
          `assigned_to.eq.${req.userId}`,
          ownReservationIds.length ? `related_reservation_id.in.(${ownReservationIds.join(',')})` : null,
        ].filter(Boolean).join(',')
      );
    }

    const { data, error } = await query.select().maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Task not found' });

    audit(req, {
      action: 'task.status_changed',
      entityType: 're_tasks',
      entityId: data.id,
      summary: `Task "${existing?.title || data.title}" moved from ${existing?.status || '?'} to ${status}`,
      metadata: { from: existing?.status || null, to: status },
      // FEATURE — system log with undo. Only the two transitions the
      // product spec names (task_completed/task_dismissed) are reversible
      // — reopening a task (status:'open') is not itself an action anyone
      // needs an "undo" for.
      reversible: status === 'done' || status === 'dismissed',
      // AUDIT FIX (NF8) — resulting_status lets undoTaskStatusChanged
      // refuse to fire if the task has since moved on again (done ->
      // dismissed), rather than blindly overwriting whatever the CURRENT
      // status is with whatever this one action's "before" was.
      reversalData: { previous_status: existing?.status || 'open', resulting_status: status },
    });

    // A payment-stress review task is a recommendation; completing or dismissing
    // it is the human's decision, which the decision ledger records. Never throws.
    if (data.source === 'ai' && (status === 'done' || status === 'dismissed') && paymentStress.isStressTask(data)) {
      await paymentStress.recordTaskDecision(req.orgId, data, status);
    }

    res.json(data);
  } catch (e) { next(e); }
});

module.exports = router;
