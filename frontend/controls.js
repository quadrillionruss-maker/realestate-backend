// controls.js — every role-gated control in the staff app, and the server routes it leads to.
//
// The server decides who may do what (src/services/permissions.js, enforced on each route).
// GET /auth/me sends the signed-in person's own list of actions; this file only says WHICH of
// those actions each button needs, so the screens never write a rule of their own:
//
//   R.may('reservation.create')                 may this person use the control?
//   R.ctl('reservation.create', '<button…>')    the markup if so, '' if not
//
// `needs`   every permission the control needs (all of them). It must equal the union of what
//           its routes enforce — src/test/controls.logic.js reads the route files and fails
//           if it does not, in either direction.
// `routes`  the calls the control leads to, including the submit of the form it opens.
// `inline`  permissions a route checks inside its handler rather than as middleware.
// `markers` the text that draws the control in screens.js / realestate.js. Every occurrence
//           must be wrapped in R.ctl('<id>', …), so a new copy of a button cannot be added
//           ungated.
//
// Works as a browser script and as a Node module, like phone.js.
(function (root) {
  var CONTROLS = {
    // ── Buyers ──────────────────────────────────────────────────────────
    'buyer.add': { needs: ['customers.create'], routes: ['POST /customers'], markers: ['id="btn-new-buyer"'] },
    'buyer.edit': { needs: ['customers.update'], routes: ['PATCH /customers/:id'], markers: ['id="d-edit-buyer"'] },
    'branch.create': { needs: ['group.manage'], routes: ['POST /group/branches/new'], markers: ['id="btn-create-branch"'] },
    'branch.add': { needs: ['group.manage'], routes: ['POST /group/branches'], markers: ['data-add-workspace="'] },
    'branch.archive': { needs: ['group.manage'], routes: ['POST /group/branches/:teamId/archive'], markers: ['data-archive-branch="'] },
    'branch.revokeInvite': { needs: ['group.manage'], routes: ['DELETE /group/branches/:teamId/invitations/:memberId'], markers: ['data-revoke-invite="'] },
    'buyer.importData': { needs: ['imports.write'], routes: ['POST /customers/import', 'POST /units/import'], markers: ['id="btn-import-data-buyers"', 'id="btn-import-units"'] },
    'buyer.importHistory': { needs: ['imports.write'], routes: ['POST /imports/customers', 'POST /imports/units'], markers: ['id="btn-import-buyers"', 'id="btn-empty-import-buyers"'] },
    'buyer.export': { needs: ['reports.export'], routes: ['GET /reports/export/:kind'], markers: ['id="btn-export-buyers"', 'id="btn-bulk-export"'] },
    'buyer.bulkPortalLink': { needs: ['customers.bulkPortalLink'], routes: ['POST /customers/bulk-portal-link'], markers: ['id="btn-bulk-portal"'] },
    'buyer.bulkConsent': { needs: ['customers.whatsappConsentBulk'], routes: ['POST /whatsapp/consent/bulk'], markers: ['id="btn-bulk-consent"'] },
    'buyer.bulkWaive': { needs: ['payments.waive'], routes: ['POST /payments/bulk-waive-next-overdue'], markers: ['id="btn-bulk-waive"'] },
    'record.delete': { needs: ['recycle.delete'], routes: ['DELETE /recycle/:resource/:id'], markers: ['data-delete-customer="', 'data-delete-unit="', 'id="btn-escrow-delete"'] },
    'buyer.portalLink': { needs: ['customers.portalAccess'], routes: ['POST /customers/:id/portal-link', 'POST /customers/:id/portal-revoke'], markers: ['id="d-portal-email"', 'id="d-portal-copy"', 'id="d-portal-revoke"'] },
    'buyer.blacklist': { needs: ['customers.blacklist'], routes: ['POST /customers/:id/blacklist', 'POST /customers/:id/unblacklist'], markers: ['id="d-blacklist"', 'id="d-unblacklist"'] },
    'buyer.erasureRequest': { needs: ['erasure.request'], routes: ['POST /customers/:id/erasure-request'], markers: ['id="d-erasure-request"'] },
    'buyer.exportData': { needs: ['customers.exportData'], routes: ['GET /customers/:id/export'], markers: ['id="d-export-json"', 'id="d-export-csv"'] },
    'buyer.logActivity': { needs: ['activities.write'], routes: ['POST /customers/:id/activities', 'DELETE /customers/:id/activities/:activityId'], markers: ['id="d-log-activity"', 'data-delete-activity="'] },
    'buyer.scheduleMessage': { needs: ['activities.write'], routes: ['POST /scheduled-messages', 'DELETE /scheduled-messages/:id'], markers: ['id="d-schedule-message"', 'data-cancel-scheduled="'] },
    'buyer.sendMessage': { needs: ['messages.write'], routes: ['POST /customers/:id/messages'], markers: ['id="d-send-message"'] },

    // ── Reservations ────────────────────────────────────────────────────
    'reservation.create': { needs: ['reservations.create'], routes: ['POST /reservations'], markers: ['id="btn-new-res"', 'id="btn-empty-res"', 'id="d-reserve"', 'data-reserve="'] },
    'reservation.status': { needs: ['reservations.updateStatus'], routes: ['PATCH /reservations/:id/status'], markers: ['data-res-menu="'] },
    'reservation.export': { needs: ['reports.export'], routes: ['GET /reports/export/:kind'], markers: ['id="btn-export-reservations"'] },
    'reservation.restructure': { needs: ['reservations.restructure'], routes: ['POST /reservations/:id/restructure'], markers: ['data-restructure="'] },
    'reservation.renew': { needs: ['reservations.renewTenancy'], routes: ['POST /reservations/:id/renew-tenancy'], markers: ['data-renew="'] },
    'reservation.jointSale': { needs: ['reservations.jointSale'], routes: ['POST /reservations/:id/joint-sale'], markers: ['data-joint-sale="'] },
    'reservation.changeRep': { needs: ['reservations.reassign'], routes: ['PATCH /reservations/:id/sales-rep'], markers: ['data-change-rep="'] },
    'reservation.statement': { needs: ['payments.read', 'financial.view'], routes: ['GET /reservations/:id/statement'], inline: ['financial.view'], markers: ['data-statement="'] },
    'reservation.legalCase': { needs: ['legal.manage'], routes: ['POST /legal-cases'], markers: ['data-open-legal-case="'] },
    'reservation.handover': { needs: ['handover.manage'], routes: ['POST /reservations/:id/handover', 'PATCH /handover/:id', 'PATCH /handover/snag/:id'], markers: ['data-manage-handover="'] },

    // ── Money ───────────────────────────────────────────────────────────
    'payment.record': { needs: ['payments.record'], routes: ['POST /payments/:scheduleId/record'], markers: ['data-pay="', 'data-record="'] },
    'payment.link': { needs: ['payments.init'], routes: ['GET /payments/:scheduleId/link-preview', 'POST /payments/:scheduleId/init'], markers: ['data-link="', 'data-link-yes="'] },
    'payment.receipt': { needs: ['payments.receipt'], routes: ['POST /payments/:id/receipt'], markers: ['data-receipt="'] },
    'payment.void': { needs: ['payments.void'], routes: ['POST /payments/:paymentId/void'], markers: ['data-void="'] },
    'payment.export': { needs: ['reports.export'], routes: ['GET /reports/export/:kind'], markers: ['id="btn-export-payments"'] },
    'report.export': { needs: ['reports.export'], routes: ['GET /reports/export/:kind'], markers: ['data-export="', 'id="btn-print"'] },
    'payment.waive': { needs: ['payments.waive'], routes: ['PATCH /payments/:scheduleId/waive'], markers: ['data-waive="'] },
    'payment.reallocate': { needs: ['payments.reallocate'], routes: ['POST /payments/:paymentId/reallocate'], markers: ['data-allocate="'] },
    'payment.review': { needs: ['payments.review'], routes: ['POST /payments/:paymentId/review'], markers: ['data-review-mark="'] },
    'payment.undated': { needs: ['payments.backdate'], routes: ['POST /payments/undated/dates'], markers: ['id="btn-undated"'] },
    'promise.write': { needs: ['promises.write'], routes: ['POST /promises', 'PATCH /promises/:id/status'], markers: ['data-promise="', 'data-resolve-promise="'] },

    // ── Documents ───────────────────────────────────────────────────────
    'document.create': { needs: ['documents.create'], routes: ['POST /documents'], markers: ['id="btn-new-doc"', 'id="btn-empty-doc"'] },
    'document.generate': { needs: ['documents.generate'], routes: ['POST /documents/:id/generate', 'POST /documents/:id/signing-link'], markers: ['data-generate="', 'data-sign-link="'] },
    'document.download': { needs: ['documents.download'], routes: ['GET /documents/:id/download'], markers: ['data-download="', 'data-download-doc="'] },
    'document.bulkGenerate': { needs: ['documents.bulkGenerate'], routes: ['POST /documents/bulk-generate'], markers: ['id="btn-generate-all"'] },

    // ── Inventory ───────────────────────────────────────────────────────
    'inventory.write': { needs: ['inventory.write'], routes: ['POST /projects', 'POST /units', 'POST /units/bulk', 'PATCH /units/:id', 'POST /units/:id/media'], markers: ['id="btn-new-project"', 'id="btn-first-project"', 'id="btn-bulk-units"', 'id="btn-new-unit"', 'id="btn-empty-unit"', 'data-edit-unit="'] },
    'project.edit': { needs: ['inventory.write'], routes: ['PATCH /projects/:id'], markers: ['data-edit-project="'] },
    'project.construction': { needs: ['construction.manage'], routes: ['PATCH /projects/:id/milestones/:milestoneId', 'POST /projects/:id/milestones/:milestoneId/photos'], markers: ['data-project-progress="'] },
    'project.contractors': { needs: ['contractors.manage'], routes: ['POST /projects/:id/contractors', 'POST /projects/:id/contractor-payments', 'PATCH /contractor-payments/:id'], markers: ['data-project-contractors="'] },
    'project.community': { needs: ['community.moderate'], routes: ['PATCH /community/post/:postId/pin', 'DELETE /community/post/:postId'], markers: ['data-project-community="'] },

    // ── Commissions, team, settings ─────────────────────────────────────
    'commission.approve': { needs: ['commissions.approve'], routes: ['PATCH /commissions/status'], inline: ['commissions.approve'], markers: ['data-approve="'] },
    'commission.pay': { needs: ['commissions.markPaid'], routes: ['PATCH /commissions/status'], inline: ['commissions.markPaid'], markers: ['data-payout="'] },
    'brief.generate': { needs: ['brief.generate'], routes: ['POST /brief/generate'], markers: ['id="btn-brief"'] },
    'team.invite': { needs: ['team.invite'], routes: ['POST /settings/team/invite'], markers: ['id="btn-invite"', 'data-reinvite="'] },
    'team.manage': { needs: ['team.manageMembers'], routes: ['PATCH /settings/team/:id'], markers: ['data-change-role="', 'data-cancel-invite="', 'data-remove="'] },
    'team.makeOwner': { needs: ['settings.transferOwner'], routes: ['POST /settings/team/transfer-owner'], markers: ['data-make-owner="'] },
    'rep.write': { needs: ['salesReps.write'], routes: ['POST /sales-reps', 'PATCH /sales-reps/:id', 'POST /sales-reps/:id/reassign'], markers: ['id="btn-add-rep"', 'data-rate="', 'id="btn-reassign-all"'] },
    'settings.save': { needs: ['settings.write'], routes: ['PUT /settings'], markers: ['data-settings-save'] },
    'settings.logo': { needs: ['settings.write'], routes: ['POST /settings/logo', 'DELETE /settings/logo'], markers: ['id="btn-company-logo"', 'id="btn-company-logo-remove"'] },
    'escrow.manage': { needs: ['escrow.manage'], routes: ['POST /escrow', 'PATCH /escrow/:id', 'POST /escrow/:id/releases', 'POST /escrow/:id/releases/:releaseId/void', 'POST /escrow/:id/documents'], markers: ['id="btn-new-escrow"', 'id="btn-escrow-doc"', 'id="btn-escrow-release"', 'data-void-release="'] },
    'campaign.write': { needs: ['campaigns.write'], routes: ['POST /campaigns', 'POST /campaigns/preview-audience'], markers: ['id="btn-new-campaign"', 'id="btn-empty-campaign"'] },
    'campaign.send': { needs: ['campaigns.send'], routes: ['POST /campaigns/:id/send'], markers: ['data-send-campaign="'] },
    'audit.undo': { needs: ['audit.undo'], routes: ['PATCH /audit/:id/undo'], markers: ['data-undo-audit="'] },
    'audit.export': { needs: ['audit.export'], routes: ['GET /audit/export'], markers: ['id="btn-export-audit"'] },
    'bin.restore': { needs: ['recycle.restore'], routes: ['POST /recycle/:resource/:id/restore'], markers: ['data-restore="'] },
    'velocity.decide': { needs: ['salesVelocity.assess'], routes: ['POST /sales-velocity/recommendations/:id/decision', 'POST /sales-velocity/assess'], markers: ['data-decide="', 'id="btn-velocity-assess"'] },
    'stress.assess': { needs: ['paymentStress.assess'], routes: ['POST /payment-stress/assess'], markers: ['id="btn-assess-now"'] },
    'inquiry.write': { needs: ['inquiries.write'], routes: ['POST /inquiries', 'POST /inquiries/:id/stage', 'POST /inquiries/:id/lost', 'POST /inquiries/:id/void', 'POST /inquiries/:id/events/:eventId/void'], markers: ['id="btn-log-inquiry"', 'data-inquiry-advance="', 'data-inquiry-lost="', 'id="iq-void-inquiry"', 'data-void-event="'] },
    'velocity.narration': { needs: ['funnel.configure'], routes: ['PUT /sales-velocity/settings'], markers: ['id="vel-ai-on"'] },
    'funnel.configure': { needs: ['funnel.configure'], routes: ['PUT /inquiries/config'], markers: ['id="btn-funnel-config"'] },
  };

  function may(id, can) {
    var control = CONTROLS[id];
    if (!control) throw new Error('controls.js: unknown control "' + id + '"');
    return control.needs.every(function (permission) { return can(permission); });
  }

  // Screens whose first request is refused without this permission. The router asks before
  // drawing, so an address typed or pasted by the wrong role calls nothing. `routes` are what
  // the screen reads; controls.test.js checks each is gated by exactly `needs`.
  var SCREENS = {
    'at-risk': { needs: 'atRisk.read', routes: ['GET /dashboard/at-risk'] },
    reservations: { needs: 'reservations.read', routes: ['GET /reservations'] },
    payments: { needs: 'payments.read', routes: ['GET /payments/schedule', 'GET /payments/summary'] },
    documents: { needs: 'documents.read', routes: ['GET /documents'] },
    commissions: { needs: 'commissions.read', routes: ['GET /commissions'] },
    approvals: { needs: 'approvals.view', routes: ['GET /approvals/pending'] },
    campaigns: { needs: 'campaigns.read', routes: ['GET /campaigns'] },
    inquiries: { needs: 'inquiries.read', routes: ['GET /inquiries', 'GET /inquiries/config'] },
  };

  // False only for a listed screen whose permission this person lacks.
  function mayOpen(screen, can) {
    return !Object.prototype.hasOwnProperty.call(SCREENS, screen) || can(SCREENS[screen].needs);
  }

  var api = { CONTROLS: CONTROLS, may: may, SCREENS: SCREENS, mayOpen: mayOpen };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ArchtaControls = api;
})(typeof window === 'undefined' ? null : window);
