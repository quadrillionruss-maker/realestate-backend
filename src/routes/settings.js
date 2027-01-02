// routes/settings.js — the workspace's own record of itself: letterhead,
// commission default, who gets told what, and who else is in here.

const express = require('express');
const rateLimit = require('express-rate-limit');
const { supabaseAdmin } = require('../middleware/orgContext');
const { requirePermission } = require('../middleware/rbac');
const { requireFeature } = require('../middleware/entitlements');
const twoFactor = require('../middleware/twoFactor');
const entitlements = require('../services/entitlements');
const { audit } = require('../services/auditService');
const auth = require('../services/authService');
const invites = require('../services/inviteService');
const {
  ROLE_LABELS, INVITABLE_ROLES, canInviteRole, isDowngrade, capabilitiesLostGoingFrom,
  memberChangeRefusal, branchToggleCatalog,
} = require('../services/permissions');
const groups = require('../services/groupService');
const { workspaceName } = require('../utils/typedLine');
const { uploadTeamLogo, isOwnPublicAssetUrl, removeReplacedPublicAssets, removeUnusedLogos } = require('../services/documentStorage');
const brandLib = require('../utils/brand');
const { resolvePortalBrand, isMissingBrandColumn } = require('../services/brandingService');
const { encrypt, last4 } = require('../utils/credentials');
const { verifyPaystackKey, isPaystackTestKey, testKeysRefused } = require('../services/paystackService');
const { sendTestEmail, sendTestSms, EMAIL_TEMPLATE_TYPES } = require('../services/notificationService');
const { buildBackup } = require('../services/backupService');
const { stripActiveContent } = require('../utils/htmlActive');
const { inviteIsLive, CLEARED_TOKEN_FIELDS, withHashFallback } = require('../utils/invites');
const vat = require('../services/vatService');
const { parseNaira, parsePercent } = require('../utils/amount');
const quietHours = require('../services/quietHoursService');
const automation = require('../services/whatsappAutomationService');
const outrightSale = require('../services/outrightSaleService');
const outrightConfig = require('../config/outrightSale');
const router = express.Router();

const SETTINGS_COLUMNS = `organization_id, company_name, logo_url, address, phone, website, registration_number,
  default_commission_rate, notify_md_email, notify_on_payment, notify_on_overdue,
  notify_payment_reminders, reply_to_email, updated_at,
  paystack_public_key, paystack_secret_key_last4,
  resend_from_email, resend_api_key_last4,
  termii_sender_id, termii_api_key_last4,
  referral_reward_type, referral_reward_amount,
  whatsapp_phone_number_id, whatsapp_business_account_id, whatsapp_token_last4, whatsapp_app_secret_last4`;

// A logo is a handful of uploads a year, not traffic — this just keeps one
// account from hammering Storage.
const logoLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.userId || req.ip,
  message: { error: 'Too many uploads. Wait a few minutes and try again.' },
});

// SECTION 25 — a full ZIP is expensive (nine table reads plus compression),
// and there is nothing a legitimate workflow needs it for twice in one day.
// Same shape as routes/audit.js's auditExportLimiter, tighter budget for a
// heavier export.
const backupLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: 1,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.userId || req.ip,
  message: { error: 'A workspace backup is limited to once per day. Try again tomorrow.' },
});

router.get('/', requirePermission('settings.read'), async (req, res, next) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('re_org_settings')
      .select(SETTINGS_COLUMNS)
      .eq('organization_id', req.orgId)
      .maybeSingle();
    if (error) throw error;

    // A workspace that has never opened this screen has no row. Return the
    // defaults rather than null, so the form has something to render.
    const settings = data || {
      organization_id: req.orgId,
      company_name: null,
      logo_url: null,
      address: null,
      phone: null,
      website: null,
      registration_number: null,
      default_commission_rate: 0,
      notify_md_email: null,
      notify_on_payment: true,
      notify_on_overdue: true,
      notify_payment_reminders: false,
      reply_to_email: null,
      paystack_public_key: null,
      paystack_secret_key_last4: null,
      resend_from_email: null,
      resend_api_key_last4: null,
      termii_sender_id: null,
      termii_api_key_last4: null,
      referral_reward_type: 'none',
      referral_reward_amount: 0,
      whatsapp_phone_number_id: null,
      whatsapp_business_account_id: null,
      whatsapp_token_last4: null,
      whatsapp_app_secret_last4: null,
    };

    // A team's logo upload (POST /logo below) writes to teams.logo_url, not
    // this row, so a team that has only ever used the upload widget would
    // otherwise read back no logo at all here. Merge for the response only —
    // never write it back — and this row wins whenever it is actually set,
    // since it's the field PUT / edits directly and the one brandingService
    // already treats as authoritative for a workspace's letterhead.
    // A team's own logo wins, exactly as on receipts and letters (brandingService), so the
    // Company form shows the picture documents will actually carry.
    if (req.user.team_id) {
      const { data: team } = await supabaseAdmin
        .from('teams').select('logo_url').eq('id', req.orgId).maybeSingle();
      if (team?.logo_url) settings.logo_url = team.logo_url;
    }
    // Audit C2-L9: a logo stored before the own-bucket rule (or written straight into the
    // row) is not shown here either — the screen would load it from the other host.
    if (settings.logo_url && !isOwnPublicAssetUrl(settings.logo_url)) settings.logo_url = null;

    // The encrypted columns are never selected in the first place (see
    // SETTINGS_COLUMNS) — *_last4 plus this boolean is the entire vocabulary
    // the frontend gets for "is a key on file", the same masked-credential
    // convention as paystackService.js and notificationService.js use
    // wherever a secret is read back for display rather than for use.
    settings.paystack_configured = !!settings.paystack_secret_key_last4;
    settings.resend_configured = !!settings.resend_api_key_last4;
    settings.termii_configured = !!settings.termii_api_key_last4;
    settings.whatsapp_configured = !!settings.whatsapp_token_last4;
    settings.whatsapp_app_secret_configured = !!settings.whatsapp_app_secret_last4;

    // How long an outright buyer is given to pay (7, 14 or 30 days). Read on its own so a database
    // that has not yet had migrations/118 applied still serves the rest of Settings, at the default.
    settings.outright_pay_by_days = await outrightSale.getPayByDays(req.orgId);
    settings.outright_pay_by_options = outrightConfig.PAY_BY_DAY_OPTIONS;

    res.json(settings);
  } catch (e) { next(e); }
});

// Owner only. The commission default, the letterhead and who gets alerted are
// the workspace's own identity — a Head of Sales runs the sales book, not the
// company's name on a buyer's allocation letter.
router.put('/', requirePermission('settings.write'), async (req, res, next) => {
  try {
    const body = req.body || {};
    const updates = { organization_id: req.orgId };

    for (const field of ['company_name', 'logo_url', 'address', 'phone', 'website', 'registration_number',
      'notify_md_email', 'reply_to_email']) {
      if (body[field] !== undefined) updates[field] = body[field] || null;
    }
    for (const field of ['notify_on_payment', 'notify_on_overdue', 'notify_payment_reminders']) {
      if (body[field] !== undefined) updates[field] = Boolean(body[field]);
    }

    if (body.default_commission_rate !== undefined) {
      // a plain percentage, 0–100, two decimals at most (utils/amount.js) — "5e1" is not 50
      updates.default_commission_rate = parsePercent(body.default_commission_rate, { field: 'default_commission_rate' });
    }

    // SECTION 5 — the referral reward the developer has chosen to pay. 'none'
    // (the default, migrations/024) means referrals are still tracked but
    // nothing is paid out — read at completion time by
    // referralService.handleFirstPayment, never assumed anywhere else.
    if (body.referral_reward_type !== undefined) {
      if (!['none', 'cash', 'credit'].includes(body.referral_reward_type)) {
        return res.status(400).json({ error: 'referral_reward_type must be none, cash or credit' });
      }
      updates.referral_reward_type = body.referral_reward_type;
    }
    if (body.referral_reward_amount !== undefined) {
      // zero is a real setting ("no reward"); everything else follows the one amount rule
      updates.referral_reward_amount = parseNaira(body.referral_reward_amount, { field: 'referral_reward_amount', allowZero: true });
    }

    // The pay-by window for outright sales: 7, 14 or 30 and nothing else. It pre-fills the
    // reservation form; it never changes a reservation that already exists. Validated before any
    // write so a bad value leaves the rest of the request unapplied too.
    let payByDays = null;
    if (body.outright_pay_by_days !== undefined) {
      try { payByDays = outrightSale.validatePayByDays(body.outright_pay_by_days); } catch (e) { return next(e); }
    }

    // Audit C2-L9: a logo must be a file in our own public-assets bucket — the address an
    // upload (POST /logo) returns. It is loaded by every buyer's browser and by the PDF
    // renderer, so another host would learn who opened which document and decide what
    // a receipt shows. Checked again wherever a logo is used (brandingService.safeLogoUrl).
    if (updates.logo_url && !isOwnPublicAssetUrl(updates.logo_url)) {
      return res.status(400).json({ error: 'The logo must be an image uploaded here (use Upload logo). Links to images on other sites are not accepted.' });
    }

    // The logo the screen showed before this save, to know whether it is being changed.
    let logoBefore;
    if (updates.logo_url !== undefined) logoBefore = await currentLogos(req);

    const previousPayByDays = payByDays === null ? null : await outrightSale.getPayByDays(req.orgId);

    const { data, error } = await supabaseAdmin
      .from('re_org_settings')
      .upsert(updates, { onConflict: 'organization_id' })
      .select(SETTINGS_COLUMNS)
      .single();
    if (error) throw error;

    // A team's logo_url outranks the settings one on every document, so a logo changed or
    // cleared here has to change there too, or the old picture would come straight back.
    if (updates.logo_url !== undefined && updates.logo_url !== logoBefore.shown) {
      if (req.user.team_id) {
        const { error: teamError } = await supabaseAdmin
          .from('teams').update({ logo_url: updates.logo_url }).eq('id', req.orgId);
        if (teamError) throw teamError;
      }
      await removeUnusedLogos(req.orgId, [updates.logo_url].filter(Boolean));
    }

    if (payByDays !== null) await outrightSale.setPayByDays(req.orgId, payByDays);
    data.outright_pay_by_days = await outrightSale.getPayByDays(req.orgId);
    data.outright_pay_by_options = outrightConfig.PAY_BY_DAY_OPTIONS;

    audit(req, {
      action: 'settings.updated',
      entityType: 're_org_settings',
      summary: payByDays === null
        ? 'Workspace settings updated'
        : `Workspace settings updated (outright pay-by window ${previousPayByDays} → ${payByDays} days; existing reservations unchanged)`,
      metadata: {
        fields: [...Object.keys(updates).filter((k) => k !== 'organization_id'), ...(payByDays === null ? [] : ['outright_pay_by_days'])],
        ...(payByDays === null ? {} : { outright_pay_by_days: { from: previousPayByDays, to: payByDays } }),
      },
    });

    res.json(data);
  } catch (e) { next(e); }
});

// Base64 in a JSON body rather than multipart, same tradeoff as unit media
// (routes/units.js): no upload middleware, no new dependency, for a file a
// workspace changes a handful of times a year.
//
// Which row this writes to is decided from req.user.team_id alone — present
// means organization_id is a team's id, absent means it's the caller's own
// (organization_id = user.team_id ?? user.id, CLAUDE.md) — so a solo
// workspace needs no team to exist first, unlike everything else under /team.
// Gated the same as the rest of workspace settings — a logo is the
// workspace's identity, not a sales action.

// Both places a workspace logo can live; `shown` is the one documents use.
async function currentLogos(req) {
  const [team, settings] = await Promise.all([
    req.user.team_id ? supabaseAdmin.from('teams').select('logo_url').eq('id', req.orgId).maybeSingle() : Promise.resolve({ data: null }),
    supabaseAdmin.from('re_org_settings').select('logo_url').eq('organization_id', req.orgId).maybeSingle(),
  ]);
  if (team.error) throw team.error;
  if (settings.error) throw settings.error;
  return { shown: team.data?.logo_url || settings.data?.logo_url || null };
}

async function clearReplacedLogos(orgId, newPath) {
  try {
    const [team, settings] = await Promise.all([
      supabaseAdmin.from('teams').select('logo_url').eq('id', orgId).maybeSingle(),
      supabaseAdmin.from('re_org_settings').select('logo_url').eq('organization_id', orgId).maybeSingle(),
    ]);
    // A row that could not be read might still name an older file: keep everything.
    if (team.error || settings.error) return;
    await removeReplacedPublicAssets(`logos/${orgId}`, newPath, [team.data?.logo_url, settings.data?.logo_url].filter(Boolean));
  } catch (err) {
    console.warn('[settings] replaced logo not cleared:', err.message);
  }
}

async function handleLogoUpload(req, res, next, { auditMetadata } = {}) {
  try {
    const { content, content_type } = req.body || {};
    if (!content || !content_type) {
      return res.status(400).json({ error: 'content (base64) and content_type are required' });
    }

    const base64 = String(content).replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(base64, 'base64');
    if (!buffer.length) return res.status(400).json({ error: 'content is not valid base64' });

    const stored = await uploadTeamLogo(req.orgId, buffer, content_type, req.body.file_name);

    let logoUrl;
    let team = null;
    if (req.user.team_id) {
      const before = await supabaseAdmin.from('teams').select('logo_url').eq('id', req.orgId).maybeSingle();
      if (before.error) throw before.error;
      const { data, error } = await supabaseAdmin
        .from('teams')
        .update({ logo_url: stored.url })
        .eq('id', req.orgId)
        .select('id, name, owner_id, logo_url, created_at')
        .single();
      if (error) throw error;
      team = data;
      logoUrl = data.logo_url;
      // A settings row naming the same picture (the Company form saves it there too) follows,
      // so the replaced file is not kept alive by its copy.
      if (before.data?.logo_url) {
        const { error: mirrorError } = await supabaseAdmin
          .from('re_org_settings').update({ logo_url: stored.url })
          .eq('organization_id', req.orgId).eq('logo_url', before.data.logo_url);
        if (mirrorError) throw mirrorError;
      }
    } else {
      const { data, error } = await supabaseAdmin
        .from('re_org_settings')
        .upsert({ organization_id: req.orgId, logo_url: stored.url }, { onConflict: 'organization_id' })
        .select(SETTINGS_COLUMNS)
        .single();
      if (error) throw error;
      logoUrl = data.logo_url;
    }

    // Audit C2-L3: the logo this one replaced is deleted, not left at its public address.
    // Anything either logo column still names is kept (a solo workspace's settings logo
    // and a team's own logo share this folder). Best effort, after the save.
    await clearReplacedLogos(req.orgId, stored.path);

    audit(req, {
      action: 'team.logo_updated',
      entityType: req.user.team_id ? 'teams' : 're_org_settings',
      entityId: req.orgId,
      summary: 'Workspace logo updated',
      metadata: auditMetadata ? auditMetadata(stored) : { path: stored.path },
    });

    res.json({ logo_url: logoUrl, team });
  } catch (e) { next(e); }
}

router.post('/logo', requirePermission('settings.write'), logoLimiter, (req, res, next) => handleLogoUpload(req, res, next));

// Remove the logo: clear both places it can be stored, then delete the files.
router.delete('/logo', requirePermission('settings.write'), async (req, res, next) => {
  try {
    if (req.user.team_id) {
      const { error } = await supabaseAdmin.from('teams').update({ logo_url: null }).eq('id', req.orgId);
      if (error) throw error;
    }
    const { error } = await supabaseAdmin
      .from('re_org_settings').update({ logo_url: null }).eq('organization_id', req.orgId);
    if (error) throw error;
    await removeUnusedLogos(req.orgId);

    audit(req, {
      action: 'team.logo_removed',
      entityType: req.user.team_id ? 'teams' : 're_org_settings',
      entityId: req.orgId,
      summary: 'Workspace logo removed',
    });
    res.json({ logo_url: null });
  } catch (e) { next(e); }
});

// ── Security: require two-factor sign-in (audit C1-L15, migrations/132) ──────
// Whether the workspace requires it, and how many active members do not have it on yet
// (counted, never named here: the Team tab already lists the people). Owner only, both
// ways — it decides who can open the workspace tomorrow morning.
async function membersWithoutTwoFactor(req) {
  let userIds = [req.user.id];
  if (req.user.team_id) {
    const { data, error } = await supabaseAdmin
      .from('team_members').select('user_id').eq('team_id', req.orgId).eq('status', 'active');
    if (error) throw error;
    userIds = [...new Set((data || []).map((m) => m.user_id).filter(Boolean))];
  }
  if (!userIds.length) return 0;
  const { data: users, error } = await supabaseAdmin.from('users').select('id, totp_enabled').in('id', userIds);
  if (error) throw error;
  return (users || []).filter((u) => u.totp_enabled !== true).length;
}

router.get('/security', requirePermission('security.require2fa'), async (req, res, next) => {
  try {
    res.json({
      require_2fa: await twoFactor.workspaceRequiresTwoFactor(req.orgId),
      your_2fa_enabled: req.user.totp_enabled === true,
      members_without_2fa: await membersWithoutTwoFactor(req),
    });
  } catch (e) { next(e); }
});

router.put('/security', requirePermission('security.require2fa'), async (req, res, next) => {
  try {
    if (require('../middleware/auth').refuseWhileImpersonating(req, res, 'change whether this workspace requires two-factor sign-in')) return;
    const value = req.body?.require_2fa;
    if (typeof value !== 'boolean') return res.status(400).json({ error: 'require_2fa must be true or false.' });
    // The owner first: requiring it before their own is on would lock out the one person
    // who can switch it back off.
    if (value && req.user.totp_enabled !== true) {
      return res.status(400).json({
        error: 'Switch on two-factor sign-in for your own account first (your name, bottom left), then require it for the workspace.',
        code: 'OWNER_TWO_FACTOR_OFF',
      });
    }
    const { error } = await supabaseAdmin
      .from('re_org_settings')
      .upsert({ organization_id: req.orgId, require_2fa: value }, { onConflict: 'organization_id' });
    if (error) {
      if (error.code === '42703' || error.code === 'PGRST204') {
        return res.status(503).json({ error: 'Requiring two-factor sign-in needs a database update that has not been applied yet.' });
      }
      throw error;
    }
    twoFactor.invalidate(req.orgId);
    audit(req, {
      action: value ? 'settings.require_2fa_on' : 'settings.require_2fa_off',
      entityType: 're_org_settings',
      entityId: req.orgId,
      summary: value ? 'Two-factor sign-in is now required for everyone in this workspace' : 'Two-factor sign-in is no longer required',
      metadata: { require_2fa: value },
    });
    res.json({ require_2fa: value, members_without_2fa: await membersWithoutTwoFactor(req) });
  } catch (e) { next(e); }
});

// ── Quiet hours (audit C2-L1, migrations/133) ─────────────────────────────
// The window in which no automated message reaches a buyer (held to its end instead).
// Read with settings; changed with settings.write, like every other notification setting.
router.get('/quiet-hours', requirePermission('settings.read'), async (req, res, next) => {
  try {
    const value = await quietHours.settingsFor(req.orgId);
    if (!value) return res.json({ available: false, ...quietHours.DEFAULTS, daily_cap: quietHours.DAILY_CAP });
    res.json({ available: true, ...value, daily_cap: quietHours.DAILY_CAP });
  } catch (e) { next(e); }
});

router.put('/quiet-hours', requirePermission('settings.write'), async (req, res, next) => {
  try {
    const body = req.body || {};
    if (typeof body.enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be true or false.' });
    const start = quietHours.validHour(body.start);
    const end = quietHours.validHour(body.end);
    if (start === null || end === null) return res.status(400).json({ error: 'start and end must be whole hours from 0 to 23.' });
    if (body.enabled && start === end) return res.status(400).json({ error: 'Quiet hours must start and end at different hours.' });
    const { error } = await supabaseAdmin
      .from('re_org_settings')
      .upsert({ organization_id: req.orgId, quiet_hours_enabled: body.enabled, quiet_hours_start: start, quiet_hours_end: end },
        { onConflict: 'organization_id' });
    if (error) {
      if (error.code === '42703' || error.code === 'PGRST204') {
        return res.status(503).json({ error: 'Quiet hours need a database update that has not been applied yet.' });
      }
      throw error;
    }
    quietHours.invalidate(req.orgId);
    audit(req, {
      action: 'settings.quiet_hours_updated',
      entityType: 're_org_settings',
      entityId: req.orgId,
      summary: body.enabled
        ? `Quiet hours set to ${String(start).padStart(2, '0')}:00–${String(end).padStart(2, '0')}:00 Lagos`
        : 'Quiet hours switched off',
      metadata: { enabled: body.enabled, start, end },
    });
    res.json({ available: true, enabled: body.enabled, start, end, daily_cap: quietHours.DAILY_CAP });
  } catch (e) { next(e); }
});

// ── Buyer portal brand ───────────────────────────────────────────────────
// What a buyer sees on the portal and the signing page: the developer's name, logo and
// accent colour, in place of Archta's. Owner and sales director (brand.manage) — the
// developer's face to their buyers, not workspace configuration like provider keys.
//
// The LOGO is the workspace logo that already exists (same storage, same 2MB JPEG/PNG/WebP
// rule, same resolution), so changing it here also changes the letterhead on receipts and
// letters: one logo, one company. It goes through the same upload as POST /logo above.
//
// "Powered by Archta" (show_powered_by) is shown to this screen and can NOT be written from
// it: only the platform admin switches it off (PATCH /api/admin/workspaces/:id/branding). A
// later plan will decide who else may; there is no plan system yet.
const migrationPending = () => Object.assign(
  new Error('Portal branding needs a database update that has not been applied yet.'), { statusCode: 503 });

async function brandView(orgId) {
  const { data, error } = await supabaseAdmin
    .from('re_org_settings')
    .select('brand_display_name, brand_accent_color')
    .eq('organization_id', orgId)
    .maybeSingle();
  if (error && !isMissingBrandColumn(error)) throw error;
  const brand = await resolvePortalBrand(orgId);
  return {
    display_name: data?.brand_display_name || null,
    accent_color: data?.brand_accent_color || null,
    // What a buyer actually sees right now, after the fallbacks.
    effective_name: brand.name,
    logo_url: brand.logo_url,
    show_powered_by: brand.show_powered_by,
    can_change_powered_by: false,
    migration_pending: Boolean(error),
  };
}

router.get('/brand', requirePermission('brand.manage'), async (req, res, next) => {
  try { res.json(await brandView(req.orgId)); } catch (e) { next(e); }
});

router.put('/brand', requirePermission('brand.manage'), async (req, res, next) => {
  try {
    const body = req.body || {};
    // Refused loudly, not ignored: a client that thinks it switched the footer off should be told it did not.
    if (body.show_powered_by !== undefined) {
      return res.status(403).json({ error: 'The "Powered by" line can only be changed by the platform operator.' });
    }

    const updates = {};
    if (body.display_name !== undefined) {
      if (body.display_name === null || body.display_name === '') updates.brand_display_name = null;
      else {
        const name = brandLib.validateDisplayName(body.display_name);
        if (!name.ok) return res.status(400).json({ error: name.error, field: 'display_name' });
        updates.brand_display_name = name.value;
      }
    }
    if (body.accent_color !== undefined) {
      if (body.accent_color === null || body.accent_color === '') updates.brand_accent_color = null;
      else {
        const theme = brandLib.themeFor(body.accent_color);
        if (!theme.ok) {
          return res.status(400).json({ error: theme.error, field: 'accent_color', suggestion: theme.suggestion || null });
        }
        updates.brand_accent_color = theme.value;
      }
    }
    if (!Object.keys(updates).length) return res.status(400).json({ error: 'Nothing to change.' });

    const { error } = await supabaseAdmin
      .from('re_org_settings')
      .upsert({ organization_id: req.orgId, ...updates }, { onConflict: 'organization_id' });
    if (error) {
      if (isMissingBrandColumn(error)) throw migrationPending();
      throw error;
    }

    // Field names only. The values are a company's own name and a colour: nothing the log needs.
    audit(req, {
      action: 'brand.updated',
      entityType: 're_org_settings',
      entityId: req.orgId,
      summary: 'Portal brand updated',
      metadata: { fields: Object.keys(updates).map((k) => k.replace(/^brand_/, '')) },
    });

    res.json(await brandView(req.orgId));
  } catch (e) { next(e); }
});

router.post('/brand/logo', requirePermission('brand.manage'), logoLimiter, (req, res, next) =>
  handleLogoUpload(req, res, next, { auditMetadata: () => ({ fields: ['logo'] }) }));

// ── Per-workspace Paystack ───────────────────────────────────────────────
// Owner only, same tier as PUT / — a Paystack secret key settles buyers'
// money into whichever business it belongs to, which is squarely "money",
// not "workspace identity" but gated no less tightly for it.
//
// paystack_secret_key is accepted as plaintext in the request body (over
// HTTPS, from an authenticated owner) and never stored that way — it is
// encrypted immediately via credentials.js and only the ciphertext and a
// last4 fingerprint are written. Sending an empty string clears it and
// reverts the workspace to the platform's own key; omitting the field
// entirely leaves whatever is already saved untouched.
router.put('/paystack', requirePermission('settings.write'), async (req, res, next) => {
  try {
    const body = req.body || {};
    const updates = { organization_id: req.orgId };

    // Audit C3-L1: a production server takes live payments only. A test key
    // saved here would make payment links whose webhook is refused.
    if (testKeysRefused()) {
      if (body.paystack_secret_key !== undefined && isPaystackTestKey(body.paystack_secret_key)) {
        return res.status(400).json({ error: 'This is a Paystack TEST secret key. This server takes live payments only: paste the live secret key (sk_live_…) from your Paystack dashboard.', code: 'PAYSTACK_TEST_KEY' });
      }
      if (body.paystack_public_key && isPaystackTestKey(body.paystack_public_key)) {
        return res.status(400).json({ error: 'This is a Paystack TEST public key. This server takes live payments only: paste the live public key (pk_live_…) from your Paystack dashboard.', code: 'PAYSTACK_TEST_KEY' });
      }
    }

    if (body.paystack_public_key !== undefined) {
      updates.paystack_public_key = body.paystack_public_key || null;
    }

    if (body.paystack_secret_key !== undefined) {
      const key = String(body.paystack_secret_key || '').trim();
      if (key) {
        updates.paystack_secret_key_encrypted = encrypt(key);
        updates.paystack_secret_key_last4 = last4(key);
      } else {
        updates.paystack_secret_key_encrypted = null;
        updates.paystack_secret_key_last4 = null;
      }
    }

    if (Object.keys(updates).length === 1) {
      return res.status(400).json({ error: 'No updatable fields provided' });
    }

    const { data, error } = await supabaseAdmin
      .from('re_org_settings')
      .upsert(updates, { onConflict: 'organization_id' })
      .select('paystack_public_key, paystack_secret_key_last4')
      .single();
    if (error) throw error;

    audit(req, {
      action: 'settings.paystack_updated',
      entityType: 're_org_settings',
      summary: body.paystack_secret_key !== undefined
        ? (data.paystack_secret_key_last4
          ? 'Workspace Paystack secret key updated'
          : 'Workspace Paystack secret key cleared — reverted to the platform key')
        : 'Workspace Paystack public key updated',
      metadata: { paystack_configured: !!data.paystack_secret_key_last4 },
    });

    res.json({
      paystack_public_key: data.paystack_public_key,
      paystack_secret_key_last4: data.paystack_secret_key_last4,
      paystack_configured: !!data.paystack_secret_key_last4,
    });
  } catch (e) { next(e); }
});

// The Settings "test these keys" button — tests the CANDIDATE value still
// sitting in the form, not whatever is already saved, so a typo is caught
// before it is committed. No side effects: verifyPaystackKey lists (at most)
// one existing transaction and nothing more.
router.post('/paystack/test', requirePermission('settings.write'), async (req, res, next) => {
  try {
    const secretKey = String(req.body?.secret_key || '').trim();
    res.json(await verifyPaystackKey(secretKey));
  } catch (e) { next(e); }
});

// ── Per-workspace email (Resend) ────────────────────────────────────────
// Same shape and the same owner-only gate as Paystack above. Configuring
// this is entirely optional — every send already works against the
// platform's own Resend account (see notificationService.js); the only
// thing this changes is whose name and domain a buyer sees it come from.
router.put('/email', requirePermission('settings.write'), async (req, res, next) => {
  try {
    const body = req.body || {};
    const updates = { organization_id: req.orgId };

    if (body.resend_from_email !== undefined) {
      updates.resend_from_email = body.resend_from_email || null;
    }

    if (body.resend_api_key !== undefined) {
      const key = String(body.resend_api_key || '').trim();
      if (key) {
        updates.resend_api_key_encrypted = encrypt(key);
        updates.resend_api_key_last4 = last4(key);
      } else {
        updates.resend_api_key_encrypted = null;
        updates.resend_api_key_last4 = null;
      }
    }

    if (Object.keys(updates).length === 1) {
      return res.status(400).json({ error: 'No updatable fields provided' });
    }

    // Resend rejects a send whose From-domain isn't verified under the
    // account the API key belongs to — so a workspace's own key with no own
    // From-address isn't "half configured", it fails on every single send,
    // silently (rule 1 in notificationService.js: a send never fails the
    // request that triggered it, so nothing surfaces this beyond the
    // notification log). Checked against the row this update would leave
    // behind, not just this request's body, since the key and the address
    // are often set on separate requests.
    if ('resend_api_key_encrypted' in updates || 'resend_from_email' in updates) {
      const { data: existing } = await supabaseAdmin
        .from('re_org_settings')
        .select('resend_from_email, resend_api_key_encrypted')
        .eq('organization_id', req.orgId)
        .maybeSingle();

      const willHaveKey = 'resend_api_key_encrypted' in updates
        ? Boolean(updates.resend_api_key_encrypted)
        : Boolean(existing?.resend_api_key_encrypted);
      const willHaveFrom = 'resend_from_email' in updates
        ? Boolean(updates.resend_from_email)
        : Boolean(existing?.resend_from_email);

      if (willHaveKey && !willHaveFrom) {
        return res.status(400).json({
          error: 'A From-email address is required alongside your own Resend key — '
            + 'Resend will refuse to send otherwise, since the From-domain has to be verified under that same account.',
        });
      }
    }

    const { data, error } = await supabaseAdmin
      .from('re_org_settings')
      .upsert(updates, { onConflict: 'organization_id' })
      .select('resend_from_email, resend_api_key_last4')
      .single();
    if (error) throw error;

    audit(req, {
      action: 'settings.email_updated',
      entityType: 're_org_settings',
      summary: body.resend_api_key !== undefined
        ? (data.resend_api_key_last4
          ? 'Workspace email (Resend) key updated'
          : 'Workspace email key cleared — reverted to the platform default')
        : 'Workspace From-email address updated',
      metadata: { resend_configured: !!data.resend_api_key_last4 },
    });

    res.json({
      resend_from_email: data.resend_from_email,
      resend_api_key_last4: data.resend_api_key_last4,
      resend_configured: !!data.resend_api_key_last4,
    });
  } catch (e) { next(e); }
});

// Sends one real email to the CALLING owner's own address — Resend has no
// no-side-effect validity check the way Paystack's transaction list does, so
// "does this work" and "send a test" are necessarily the same call. Tests the
// candidate form values, not whatever is already saved.
router.post('/email/test', requirePermission('settings.write'), async (req, res, next) => {
  try {
    const apiKey = String(req.body?.resend_api_key || '').trim();
    const from = String(req.body?.resend_from_email || '').trim();
    res.json(await sendTestEmail({ apiKey, from, to: req.user.email }));
  } catch (e) { next(e); }
});

// ── SECTION 14 — customizable email content ─────────────────────────────
// Owner only, same tier as every other piece of workspace configuration on
// this file. Unlike the Paystack/Email/Termii "test" buttons above, there
// is no default HTML to show as a baseline here — the built-in email for
// each type is generated in code with real data at send time
// (notify.emailShell), not a static template string — so an un-customized
// type simply reads as is_custom: false with empty fields, not a rendered
// preview of what it would otherwise send.
router.get('/email-templates', requirePermission('settings.write'), async (req, res, next) => {
  try {
    const { data: overrides, error } = await supabaseAdmin
      .from('re_email_templates')
      .select('template_type, subject, body_html, updated_at')
      .eq('organization_id', req.orgId);
    if (error) throw error;

    const byType = new Map((overrides || []).map((o) => [o.template_type, o]));
    const templates = EMAIL_TEMPLATE_TYPES.map((type) => {
      const override = byType.get(type);
      return {
        template_type: type,
        is_custom: Boolean(override),
        subject: override?.subject || '',
        body_html: override?.body_html || '',
        updated_at: override?.updated_at || null,
      };
    });
    res.json(templates);
  } catch (e) { next(e); }
});

// An empty/omitted subject AND body_html resets to the built-in default
// (deletes the override row) — same "blank clears it" convention
// routes/documents.js's own template routes and this file's own provider
// keys already use.
router.patch('/email-templates/:type', requirePermission('settings.write'), async (req, res, next) => {
  try {
    const type = req.params.type;
    if (!EMAIL_TEMPLATE_TYPES.includes(type)) {
      return res.status(400).json({ error: `type must be one of: ${EMAIL_TEMPLATE_TYPES.join(', ')}` });
    }

    const subject = String(req.body?.subject || '').trim();
    const bodyHtml = String(req.body?.body_html || '').trim();

    if (!subject && !bodyHtml) {
      await supabaseAdmin.from('re_email_templates')
        .delete().eq('organization_id', req.orgId).eq('template_type', type);
      audit(req, {
        action: 'email_template.reset',
        entityType: 're_email_templates',
        summary: `${type.replace(/_/g, ' ')} email template reset to the default`,
      });
      return res.json({ template_type: type, is_custom: false, subject: '', body_html: '' });
    }

    if (!subject || !bodyHtml) {
      return res.status(400).json({ error: 'Both subject and body_html are required — or leave both blank to reset to the default.' });
    }
    if (subject.length > 200) return res.status(400).json({ error: 'subject must be 200 characters or fewer.' });
    if (bodyHtml.length > 5000) return res.status(400).json({ error: 'body_html must be 5000 characters or fewer.' });

    const { data, error } = await supabaseAdmin
      .from('re_email_templates')
      .upsert(
        { organization_id: req.orgId, template_type: type, subject, body_html: bodyHtml, updated_at: new Date().toISOString() },
        { onConflict: 'organization_id,template_type' }
      )
      .select()
      .single();
    if (error) throw error;

    audit(req, {
      action: 'email_template.updated',
      entityType: 're_email_templates',
      entityId: data.id,
      summary: `${type.replace(/_/g, ' ')} email template customized`,
    });

    res.json({ template_type: type, is_custom: true, subject: data.subject, body_html: data.body_html, updated_at: data.updated_at });
  } catch (e) { next(e); }
});

// ── SECTION 5 — receipt header/footer customization ─────────────────────
// Owner only, same tier as every other piece of workspace configuration on
// this file. One row per org (unlike the five email template TYPES above),
// so this is read/written directly rather than through a list.
router.get('/receipt-template', requirePermission('settings.write'), async (req, res, next) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('re_receipt_templates')
      .select('header_html, footer_html, show_logo, show_developer_address, updated_at')
      .eq('organization_id', req.orgId)
      .maybeSingle();
    if (error) throw error;

    res.json(data || { header_html: null, footer_html: null, show_logo: true, show_developer_address: true, updated_at: null });
  } catch (e) { next(e); }
});

router.patch('/receipt-template', requirePermission('settings.write'), async (req, res, next) => {
  try {
    // Active content is removed before it is stored (see routes/documents.js's
    // template editor, same rule); the renderer strips it again regardless.
    const headerHtml = req.body?.header_html != null ? stripActiveContent(String(req.body.header_html)).trim() : null;
    const footerHtml = req.body?.footer_html != null ? stripActiveContent(String(req.body.footer_html)).trim() : null;
    const showLogo = req.body?.show_logo !== false;
    const showAddress = req.body?.show_developer_address !== false;

    if (headerHtml && headerHtml.length > 2000) {
      return res.status(400).json({ error: 'header_html must be 2000 characters or fewer.' });
    }
    if (footerHtml && footerHtml.length > 1000) {
      return res.status(400).json({ error: 'footer_html must be 1000 characters or fewer.' });
    }

    const { data, error } = await supabaseAdmin
      .from('re_receipt_templates')
      .upsert(
        {
          organization_id: req.orgId,
          header_html: headerHtml || null,
          footer_html: footerHtml || null,
          show_logo: showLogo,
          show_developer_address: showAddress,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'organization_id' }
      )
      .select()
      .single();
    if (error) throw error;

    audit(req, {
      action: 'receipt_template.updated',
      entityType: 're_receipt_templates',
      entityId: data.id,
      summary: 'Receipt header/footer customized',
    });

    res.json(data);
  } catch (e) { next(e); }
});

// ── VAT (SECTION 9 — feature expansion) ──────────────────────────────────
// Same owner-only gate as receipt-template just above — configuring how
// much of every payment gets shown as tax is a workspace financial policy,
// not a director-level operational decision.
router.get('/vat', requirePermission('settings.write'), async (req, res, next) => {
  try {
    res.json(await vat.getVatSettings(req.orgId));
  } catch (e) { next(e); }
});

router.patch('/vat', requirePermission('settings.write'), async (req, res, next) => {
  try {
    const { enabled, rate, inclusive } = req.body || {};
    const result = await vat.updateVatSettings(req.orgId, { enabled, rate, inclusive });

    audit(req, {
      action: 'vat_settings.updated',
      entityType: 're_org_settings',
      entityId: req.orgId,
      summary: `VAT ${result.enabled ? 'enabled' : 'disabled'} at ${result.rate}%, `
        + `prices ${result.inclusive ? 'VAT-inclusive' : 'VAT-exclusive'}`,
      metadata: result,
    });

    res.json(result);
  } catch (e) { next(e); }
});

// ── Per-workspace SMS (Termii) ──────────────────────────────────────────
// Same shape and the same owner-only gate as Paystack and Email above.
// This is the ONLY way a workspace sends SMS (#19, audit C2-H2): there is no
// platform Termii account behind it. Without a key and a sender ID here, every
// text (payment confirmations, reminders, SMS campaigns) is logged 'skipped'.
router.put('/termii', requirePermission('settings.write'), async (req, res, next) => {
  try {
    const body = req.body || {};
    const updates = { organization_id: req.orgId };

    if (body.termii_sender_id !== undefined) {
      updates.termii_sender_id = body.termii_sender_id || null;
    }

    if (body.termii_api_key !== undefined) {
      const key = String(body.termii_api_key || '').trim();
      if (key) {
        updates.termii_api_key_encrypted = encrypt(key);
        updates.termii_api_key_last4 = last4(key);
      } else {
        updates.termii_api_key_encrypted = null;
        updates.termii_api_key_last4 = null;
      }
    }

    if (Object.keys(updates).length === 1) {
      return res.status(400).json({ error: 'No updatable fields provided' });
    }

    const { data, error } = await supabaseAdmin
      .from('re_org_settings')
      .upsert(updates, { onConflict: 'organization_id' })
      .select('termii_sender_id, termii_api_key_last4')
      .single();
    if (error) throw error;

    audit(req, {
      action: 'settings.termii_updated',
      entityType: 're_org_settings',
      summary: body.termii_api_key !== undefined
        ? (data.termii_api_key_last4
          ? 'Workspace SMS (Termii) key updated'
          : 'Workspace SMS key cleared — this workspace sends no SMS until a key is added')
        : 'Workspace Termii sender ID updated',
      metadata: { termii_configured: !!data.termii_api_key_last4 },
    });

    res.json({
      termii_sender_id: data.termii_sender_id,
      termii_api_key_last4: data.termii_api_key_last4,
      termii_configured: !!data.termii_api_key_last4,
    });
  } catch (e) { next(e); }
});

// Sends one real, short text to a phone number the caller provides — unlike
// Resend's test (which always goes to the signed-in owner's own email),
// Termii has no account-level phone number to send to, so the form asks for
// one. Tests the candidate form values, not whatever is already saved.
router.post('/termii/test', requirePermission('settings.write'), async (req, res, next) => {
  try {
    const apiKey = String(req.body?.termii_api_key || '').trim();
    const senderId = String(req.body?.termii_sender_id || '').trim();
    const to = String(req.body?.to || '').trim();
    res.json(await sendTestSms({ apiKey, senderId, to }));
  } catch (e) { next(e); }
});

// ── Per-workspace WhatsApp (Meta Cloud API) ─────────────────────────────
// Same owner-only gate as Paystack/Email/SMS above, but unlike Resend and
// Termii there is NO platform account behind it: a workspace sends over WhatsApp
// only through the number it connects here (see
// notificationService.resolveWhatsAppCredentials). Sending an empty
// whatsapp_token clears it, which disconnects WhatsApp; omitting the field leaves
// whatever is already saved untouched.
//
// ANY change to the connection (token, phone number id, business account id)
// switches automatic sending off and clears the "test message succeeded" mark:
// what was proven about the old connection says nothing about the new one.
// Reconnecting never turns it back on — that needs a fresh test and an explicit
// enable (routes/whatsapp.js). Clearing the token also tells the workspace admin.
// Never says which workspace holds it.
const WHATSAPP_NUMBER_TAKEN = {
  code: 'whatsapp_number_taken',
  error: 'This WhatsApp number is already connected to another Archta workspace. Disconnect it there first, or contact support.',
};
router.put('/whatsapp', requirePermission('settings.write'), requireFeature('whatsapp'), async (req, res, next) => {
  try {
    const body = req.body || {};
    const updates = { organization_id: req.orgId };

    // Audit C2-M2 (#17): the number id is how an inbound message finds its
    // workspace and the App Secret that must have signed it, so one number belongs
    // to one workspace (migrations/123 makes that certain; this check answers it
    // in words first). Stored trimmed, as Meta shows it: digits only.
    if (body.whatsapp_phone_number_id !== undefined) {
      const numberId = String(body.whatsapp_phone_number_id ?? '').trim();
      if (numberId && !/^\d{5,32}$/.test(numberId)) {
        return res.status(400).json({ error: 'The phone number ID is the number Meta shows under WhatsApp → API Setup (digits only).' });
      }
      if (numberId) {
        const { data: holders, error: holderErr } = await supabaseAdmin
          .from('re_org_settings').select('organization_id')
          .eq('whatsapp_phone_number_id', numberId).neq('organization_id', req.orgId).limit(1);
        if (holderErr) throw holderErr;
        if (holders?.length) return res.status(409).json(WHATSAPP_NUMBER_TAKEN);
      }
      updates.whatsapp_phone_number_id = numberId || null;
    }
    if (body.whatsapp_business_account_id !== undefined) {
      updates.whatsapp_business_account_id = body.whatsapp_business_account_id || null;
    }

    if (body.whatsapp_token !== undefined) {
      const token = String(body.whatsapp_token || '').trim();
      if (token) {
        updates.whatsapp_token_encrypted = encrypt(token);
        updates.whatsapp_token_last4 = last4(token);
      } else {
        updates.whatsapp_token_encrypted = null;
        updates.whatsapp_token_last4 = null;
      }
    }

    // The App Secret Meta signs inbound webhook deliveries with. Since #17 a
    // delivery for this workspace's number is accepted only when signed with it
    // (or, with none saved, with the platform's WHATSAPP_APP_SECRET, if the
    // deployment has one) — so without it this workspace receives no replies,
    // STOP included, and automatic sending cannot be switched on
    // (whatsappPolicy.enableBlockers). Clearing it switches automation off.
    if (body.whatsapp_app_secret !== undefined) {
      const appSecret = String(body.whatsapp_app_secret || '').trim();
      if (appSecret) {
        updates.whatsapp_app_secret_encrypted = encrypt(appSecret);
        updates.whatsapp_app_secret_last4 = last4(appSecret);
      } else {
        updates.whatsapp_app_secret_encrypted = null;
        updates.whatsapp_app_secret_last4 = null;
      }
    }

    if (Object.keys(updates).length === 1) {
      return res.status(400).json({ error: 'No updatable fields provided' });
    }

    const { data: previous } = await supabaseAdmin
      .from('re_org_settings')
      .select('whatsapp_phone_number_id, whatsapp_business_account_id, whatsapp_token_last4')
      .eq('organization_id', req.orgId).maybeSingle();
    const wasConnected = Boolean(previous?.whatsapp_token_last4 && previous?.whatsapp_phone_number_id);

    const { data, error } = await supabaseAdmin
      .from('re_org_settings')
      .upsert(updates, { onConflict: 'organization_id' })
      .select('whatsapp_phone_number_id, whatsapp_business_account_id, whatsapp_token_last4, whatsapp_app_secret_last4')
      .single();
    // Two saves of the same number at the same moment: the unique index (123) refuses the second.
    if (error && error.code === '23505' && /whatsapp_phone_number_id/.test(`${error.message} ${error.details || ''}`)) {
      return res.status(409).json(WHATSAPP_NUMBER_TAKEN);
    }
    if (error) throw error;

    if (body.whatsapp_app_secret !== undefined && !data.whatsapp_app_secret_last4) {
      await automation.noteAppSecretRemoved(req.orgId, { req });
    }

    const nowConnected = Boolean(data.whatsapp_token_last4 && data.whatsapp_phone_number_id);
    const connectionChanged = (body.whatsapp_token !== undefined && String(body.whatsapp_token || '').trim() !== '')
      || (body.whatsapp_token !== undefined && wasConnected && !nowConnected)
      || (previous?.whatsapp_phone_number_id || null) !== (data.whatsapp_phone_number_id || null)
      || (previous?.whatsapp_business_account_id || null) !== (data.whatsapp_business_account_id || null);
    if (connectionChanged) {
      await automation.noteConnectionChange(req.orgId, { req, disconnected: wasConnected && !nowConnected });
    }

    audit(req, {
      action: 'settings.whatsapp_updated',
      entityType: 're_org_settings',
      summary: body.whatsapp_token !== undefined
        ? (data.whatsapp_token_last4
          ? 'Workspace WhatsApp token updated'
          : 'Workspace WhatsApp token cleared')
        : body.whatsapp_app_secret !== undefined
          ? (data.whatsapp_app_secret_last4
            ? 'Workspace WhatsApp app secret updated'
            : 'Workspace WhatsApp app secret cleared')
          : 'Workspace WhatsApp phone/business account id updated',
      metadata: { whatsapp_configured: !!data.whatsapp_token_last4 },
    });

    res.json({
      whatsapp_phone_number_id: data.whatsapp_phone_number_id,
      whatsapp_business_account_id: data.whatsapp_business_account_id,
      whatsapp_token_last4: data.whatsapp_token_last4,
      whatsapp_configured: !!data.whatsapp_token_last4,
      whatsapp_app_secret_last4: data.whatsapp_app_secret_last4,
      whatsapp_app_secret_configured: !!data.whatsapp_app_secret_last4,
      automation: await automation.getState(req.orgId),
    });
  } catch (e) { next(e); }
});

// ── Team ───────────────────────────────────────────────────────────────────

// Item 10 — "Active" in the Status column is team-MEMBERSHIP status (an
// accepted invite, as opposed to 'invited'/pending) — it says nothing about
// whether that person has the app open right now, but sitting next to a
// "Last active" column that only ever shows last_login_at (the last time
// someone typed a password, not the last time they used the app on an
// already-issued token) it reads as a presence indicator. re_sessions.
// last_used_at (migrations/047) is refreshed on every authenticated
// request regardless of how long ago login happened, so it is the real
// answer to "is this person in the app right now" — bucketed to a 5-minute
// window the same way any other "online now" indicator is, not compared
// live down to the second.
const ONLINE_THRESHOLD_MS = 5 * 60 * 1000;

async function presenceByUserId(organizationId, userIds) {
  const map = {};
  if (!userIds.length) return map;
  const { data: sessions, error } = await supabaseAdmin
    .from('re_sessions')
    .select('user_id, last_used_at')
    .eq('organization_id', organizationId)
    .in('user_id', userIds)
    .is('revoked_at', null)
    .order('last_used_at', { ascending: false });
  // 42703/42P01 = migration 047 not yet applied — degrades to "no presence
  // data" rather than failing the whole team screen over it.
  if (error) return map;
  (sessions || []).forEach((s) => {
    if (!(s.user_id in map)) map[s.user_id] = s.last_used_at;
  });
  return map;
}

function presenceFields(lastActiveAt) {
  return {
    last_active_at: lastActiveAt || null,
    online: Boolean(lastActiveAt) && (Date.now() - new Date(lastActiveAt).getTime()) < ONLINE_THRESHOLD_MS,
  };
}

router.get('/team', requirePermission('team.read'), async (req, res, next) => {
  try {
    // A solo workspace has organization_id === the user's own id and no team
    // row. Saying so plainly is more useful than an empty list.
    if (!req.user.team_id) {
      const { data: me } = await supabaseAdmin
        .from('users').select('id, email, full_name, last_login_at').eq('id', req.userId).maybeSingle();
      const presence = me ? await presenceByUserId(req.orgId, [me.id]) : {};
      return res.json({
        is_team: false,
        team: null,
        invitable_roles: [],
        members: me ? [{
          user_id: me.id, email: me.email, full_name: me.full_name,
          role: 'owner', status: 'active', last_login_at: me.last_login_at,
          ...presenceFields(presence[me.id]),
        }] : [],
      });
    }

    const [team, members] = await Promise.all([
      supabaseAdmin.from('teams').select('id, name, owner_id, logo_url, created_at, parent_organization_id').eq('id', req.orgId).maybeSingle(),
      // last_login_at answers the question an MD actually has about a team —
      // "is my collections officer working today?" — without any of the
      // keystroke-level monitoring that question usually turns into.
      supabaseAdmin.from('team_members')
        .select('id, role, invited_role, invite_expires_at, status, invited_email, joined_at, branch_permissions, users(id, email, full_name, last_login_at)')
        .eq('team_id', req.orgId),
    ]);
    if (team.error) throw team.error;
    if (members.error) throw members.error;

    const presence = await presenceByUserId(req.orgId, (members.data || []).map((m) => m.users?.id).filter(Boolean));
    // A Branch Manager only exists in a workspace that is a branch of a group
    // (migrations/021, 097) — the role is not offered anywhere else.
    const isBranch = Boolean(team.data?.parent_organization_id);
    const canConfigureBranchManagers = isBranch && canInviteRole(req.orgRole, 'branch_manager');

    res.json({
      is_team: true,
      team: team.data && { ...team.data, logo_url: isOwnPublicAssetUrl(team.data.logo_url) ? team.data.logo_url : null },
      is_branch: isBranch,
      can_configure_branch_managers: canConfigureBranchManagers,
      // Which roles THIS caller may hand out, so the invite form draws the
      // right dropdown rather than offering a Head of Sales to a Head of Sales
      // and letting the API refuse it after they have typed the address.
      invitable_roles: INVITABLE_ROLES
        .filter((role) => canInviteRole(req.orgRole, role))
        .filter((role) => role !== 'branch_manager' || isBranch)
        .map((role) => ({ role, label: ROLE_LABELS[role] })),
      members: (members.data || []).map((m) => ({
        id: m.id,
        user_id: m.users?.id || null,
        email: m.users?.email || m.invited_email,
        full_name: m.users?.full_name || null,
        role: m.role,
        role_label: ROLE_LABELS[m.role] || m.role,
        // A pending invite's `role` and `invited_role` are the same value; the
        // pair is carried so the UI can say "invited as Collections Officer"
        // for a row that grants nothing yet.
        invited_role: m.invited_role || null,
        invite_expires_at: m.invite_expires_at || null,
        // A waiting invitation whose link no longer works. It holds no staff seat.
        invite_expired: m.status === 'invited' && !inviteIsLive(m),
        status: m.status,
        joined_at: m.joined_at,
        last_login_at: m.users?.last_login_at || null,
        // Whether THIS caller may re-role or remove this row — the same
        // permissions.memberChangeRefusal PATCH /team/:id enforces.
        manageable: !memberChangeRefusal(req.orgRole, m.role, { status: 'removed' }),
        // The owner's toggle editor for a branch manager (migrations/097).
        branch_permissions: (m.role === 'branch_manager' || m.invited_role === 'branch_manager')
          ? branchToggleCatalog(m.branch_permissions) : undefined,
        ...presenceFields(m.users?.id ? presence[m.users.id] : null),
      })),
    });
  } catch (e) { next(e); }
});

// Renaming the team. The name is what staff see in the workspace switcher, on invitations and
// on the group dashboard. The letterhead (re_org_settings.company_name, what a buyer reads) is a
// separate field and is not touched.
router.patch('/team', requirePermission('settings.write'), async (req, res, next) => {
  try {
    if (!req.user.team_id) {
      return res.status(409).json({ error: 'Only a team workspace has a name. Turn this into a team first.' });
    }
    const name = workspaceName(req.body?.name, 'The team name');

    const { data: before, error: readErr } = await supabaseAdmin
      .from('teams').select('name').eq('id', req.orgId).maybeSingle();
    if (readErr) throw readErr;
    if (!before) return res.status(404).json({ error: 'Workspace not found.' });
    if (before.name === name) return res.json({ team: { id: req.orgId, name } });

    const { data: team, error } = await supabaseAdmin
      .from('teams').update({ name }).eq('id', req.orgId).select('id, name').single();
    if (error) throw error;

    audit(req, {
      action: 'team.renamed',
      entityType: 'teams',
      entityId: req.orgId,
      summary: `Team renamed from "${before.name}" to "${name}"`,
      metadata: { from: before.name, to: name },
    });
    res.json({ team });
  } catch (e) { next(e); }
});

// Turning a solo workspace into a team.
//
// THIS MOVES EVERY ROW. organization_id is the user's id for a solo account
// and the team's id for a team one, so creating the team without rewriting the
// existing rows would leave every project, buyer and payment addressed to an
// org nobody is a member of any more — the data would still be there and the
// dashboard would be empty. docs/DATABASE.md calls this the backfill.
//
// It is ONE database call (migrations/111, re_convert_solo_to_team): the team,
// the owner's membership and the move of every table that has an
// organization_id column happen in a single transaction, so a conversion is
// complete or it did not happen. This route used to loop over a hand-written
// list of 15 tables from Node — 52 others stayed behind — and recorded a
// failed table instead of stopping. There is no list here to go stale: the
// function reads the table list from the catalogue.
router.post('/team', async (req, res, next) => {
  try {
    if (req.user.team_id) {
      return res.status(409).json({ error: 'This workspace is already a team.' });
    }

    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'name is required' });

    // A solo workspace's logo lives in re_org_settings, keyed by the id that
    // is about to stop being the org id at all. Carrying it straight onto the
    // new team's own logo_url means the conversion doesn't read as "the logo
    // disappeared" — GET / falls back to this column whenever
    // re_org_settings.logo_url (unset on the fresh row below) is empty.
    const { data: soloSettings } = await supabaseAdmin
      .from('re_org_settings').select('logo_url').eq('organization_id', req.orgId).maybeSingle();

    const { data: converted, error: convertErr } = await supabaseAdmin.rpc('re_convert_solo_to_team', {
      p_user: req.userId, p_name: name, p_logo_url: soloSettings?.logo_url || null,
    });
    if (convertErr) {
      if (/TEAM_ALREADY_EXISTS/.test(convertErr.message || '')) {
        return res.status(409).json({ error: 'This workspace is already a team.' });
      }
      if (convertErr.code === '42883' || convertErr.code === 'PGRST202') {
        return res.status(503).json({ error: 'Creating a team needs a database update that has not been applied yet (migration 111). Nothing was changed.' });
      }
      throw convertErr;
    }

    const { data: team, error: teamErr } = await supabaseAdmin
      .from('teams').select().eq('id', converted.team_id).single();
    if (teamErr) throw teamErr;

    audit({ orgId: team.id, userId: req.userId, user: req.user, headers: req.headers, ip: req.ip }, {
      action: 'team.created',
      entityType: 'teams',
      entityId: team.id,
      summary: `Solo workspace converted to team "${name}"`,
      metadata: { moved: converted.moved, rows: converted.rows, previous_organization_id: req.orgId },
    });

    // No new token to issue: it carries no org scope of its own (id, email
    // and tv only — see authService.issueToken) and org scope is resolved
    // fresh from team_members on every request, not cached in the token. The
    // team_members row above already exists by the time this responds, so
    // the caller's EXISTING token already resolves to the new team id on its
    // very next use. What does go stale is the frontend's own cached
    // /auth/me snapshot — its job to refetch, not this endpoint's.
    //
    // `failed` is always empty now — a failure raises and undoes the whole
    // conversion — and stays in the response only because the screen reads it.
    res.status(201).json({ team, moved: converted.moved, rows: converted.rows, failed: [] });
  } catch (e) { next(e); }
});

// Invite by email. The invited row is 'invited', not 'active', so it grants
// nothing until they accept — src/middleware/auth.js only counts active
// membership when resolving the org scope.
//
// The rules that make this more than an insert live in
// src/services/inviteService.js: a seven-day signed link, the role it was
// issued for, and the ten-workspace cap. Which roles the CALLER may hand out
// is permissions.canInviteRole — an owner can appoint a Head of Sales, a Head
// of Sales can build their own team but cannot appoint a second one.
router.post('/team/invite', requirePermission('team.invite'), async (req, res, next) => {
  try {
    if (!req.user.team_id) {
      return res.status(409).json({ error: 'Create a team first, then invite people to it.' });
    }

    const email = auth.normalizeEmail(req.body?.email);
    if (!email) return res.status(400).json({ error: 'email is required' });

    const { data: team } = await supabaseAdmin
      .from('teams').select('name').eq('id', req.orgId).maybeSingle();

    const result = await invites.createInvite({
      orgId: req.orgId,
      inviterRole: req.orgRole,
      inviterUserId: req.userId,
      inviterEmail: req.user.email,
      email,
      role: req.body?.role || 'sales_rep',
      teamName: team?.name || null,
    });

    audit(req, {
      action: 'team.invited',
      entityType: 'team_members',
      entityId: result.member.id,
      summary: `Invited ${email} as ${ROLE_LABELS[result.invited_role] || result.invited_role}`,
      metadata: {
        email,
        role: result.invited_role,
        emailed: result.emailed,
        expires_at: result.expires_at,
      },
    });

    res.status(201).json(result);
  } catch (e) { next(e); }
});

// What is this person actually holding? Called before the removal is
// confirmed, so the modal can say "Emeka has 40 open reservations — reassign
// them to:" instead of removing him and leaving forty buyers with nobody
// chasing them, no commission accruing, and the morning brief naming a rep who
// no longer exists.
router.get('/team/:id/workload', requirePermission('team.workload'), async (req, res, next) => {
  try {
    const { data: member } = await supabaseAdmin
      .from('team_members')
      .select('id, user_id, role, users(full_name, email)')
      .eq('id', req.params.id)
      .eq('team_id', req.orgId)
      .maybeSingle();
    if (!member) return res.status(404).json({ error: 'Team member not found' });

    if (!member.user_id) {
      return res.json({ has_workload: false, reason: 'This invite was never accepted.', reps: [] });
    }

    // A person is a sales rep through re_sales_reps; their reservations hang
    // off that, not off the user id directly.
    //
    // Matched on user_id, not on the email address this used to compare. An
    // email is a mutable label: somebody who changes theirs would read as a
    // different person here, keep their reservations and lose their identity —
    // and worse, could inherit the rep record of whoever the old address was
    // later reassigned to.
    const { data: reps } = await supabaseAdmin
      .from('re_sales_reps')
      .select('id, user_id, active, commission_rate, users(full_name, email)')
      .eq('organization_id', req.orgId);

    const theirs = (reps || []).filter((r) => r.user_id && r.user_id === member.user_id);
    const repIds = theirs.map((r) => r.id);

    let openReservations = 0;
    let totalReservations = 0;
    let openValue = 0;

    if (repIds.length) {
      const { data: reservations } = await supabaseAdmin
        .from('re_reservations')
        .select('id, status, re_installment_plans(total_amount, original_total_amount)')
        .eq('organization_id', req.orgId)
        .in('sales_rep_id', repIds);

      for (const reservation of reservations || []) {
        totalReservations += 1;
        if (['reserved', 'confirmed'].includes(reservation.status)) {
          openReservations += 1;
          const plans = Array.isArray(reservation.re_installment_plans)
            ? reservation.re_installment_plans
            : [reservation.re_installment_plans].filter(Boolean);
          openValue += Number(plans[0]?.original_total_amount ?? plans[0]?.total_amount ?? 0);
        }
      }
    }

    res.json({
      member: {
        id: member.id,
        name: member.users?.full_name || member.users?.email || 'This person',
        email: member.users?.email || null,
      },
      sales_rep_ids: repIds,
      has_workload: openReservations > 0,
      open_reservations: openReservations,
      total_reservations: totalReservations,
      open_value: Math.round(openValue * 100) / 100,
      // Who the work can go to. The person being removed is excluded, and so is
      // anyone already inactive.
      reps: (reps || [])
        .filter((r) => r.active && !repIds.includes(r.id))
        .map((r) => ({
          id: r.id,
          name: r.users?.full_name || r.users?.email || 'Unnamed rep',
          commission_rate: Number(r.commission_rate || 0),
        })),
    });
  } catch (e) { next(e); }
});

// The owner can never be removed or demoted through PATCH /team/:id below —
// deliberately, so a workspace can't end up with nobody able to administer
// it. This is the one sanctioned way ownership actually moves: it promotes a
// target member and demotes the caller in the same request, rather than
// leaving "the owner left the company" with no route through the product at
// all. Owner-only — a Head of Sales can manage members, but handing off the
// workspace itself is the current owner's call alone.
// A branch manager's toggles (migrations/097), from the branch's own team
// settings. Whoever may appoint a Branch Manager (permissions.canInviteRole —
// the owner) may configure one; the whitelist and its validation live in
// permissions.js. Takes effect on the manager's very next request, since
// auth.js reads branch_permissions fresh every time.
router.patch('/team/:id/branch-permissions', requireFeature('branchManagers'), async (req, res, next) => {
  try {
    if (!canInviteRole(req.orgRole, 'branch_manager')) {
      return res.status(403).json({ error: 'Only the workspace owner can configure a Branch Manager.' });
    }
    const result = await groups.setBranchManagerPermissions(req.orgId, req.params.id, req.body?.permissions);
    audit(req, {
      action: 'team.branch_permissions_updated',
      entityType: 'team_members',
      entityId: req.params.id,
      summary: 'Branch Manager permissions updated',
      metadata: { before: result.before, after: result.after },
    });
    res.json({ id: result.id, permissions: result.permissions });
  } catch (e) { next(e); }
});

const TRANSFER_REFUSALS = {
  team_not_found: [404, 'This workspace has no team to transfer.'],
  member_not_found: [404, 'Team member not found'],
  member_not_active: [409, 'Only an active team member can become the owner.'],
  already_owner: [409, 'This person is already the owner.'],
  caller_not_owner: [404, 'Your own membership record could not be found.'],
};

router.post('/team/transfer-owner', requirePermission('settings.transferOwner'), async (req, res, next) => {
  try {
    // Audit C1-M13: ownership is the owner's alone to give away.
    if (require('../middleware/auth').refuseWhileImpersonating(req, res, 'transfer ownership')) return;
    const { member_id } = req.body || {};
    if (!member_id) return res.status(400).json({ error: 'member_id is required' });

    // Read for the audit line's name only; inviteService.transferOwnership decides,
    // in one transaction (audit C1-L14, migrations/130).
    const { data: target, error: targetErr } = await supabaseAdmin
      .from('team_members')
      .select('id, user_id, role, status, users(full_name, email)')
      .eq('id', member_id)
      .eq('team_id', req.orgId)
      .maybeSingle();
    if (targetErr) throw targetErr;
    if (!target) return res.status(404).json({ error: 'Team member not found' });

    // The outgoing owner becomes Head of Sales — the closest thing to what
    // 'admin' meant before this role model existed, and the only role that
    // still sees the whole sales book.
    const outcome = await invites.transferOwnership({ teamId: req.orgId, fromUserId: req.userId, toMemberId: target.id });
    if (!outcome.ok) {
      const refusal = TRANSFER_REFUSALS[outcome.code] || [409, 'Ownership could not be transferred.'];
      return res.status(refusal[0]).json({ error: refusal[1] });
    }

    audit(req, {
      action: 'team.owner_transferred',
      entityType: 'team_members',
      entityId: target.id,
      summary: `Ownership transferred to ${target.users?.full_name || target.users?.email || 'another member'}`,
      metadata: { from_user_id: req.userId, to_member_id: target.id, to_user_id: target.user_id },
    });

    res.json({ transferred: true });
  } catch (e) { next(e); }
});

// Changing somebody's role after they have joined, or removing them. The same
// tier that can invite can re-role, and the same restriction applies: only the
// owner can make somebody a Head of Sales, because that is the role that then
// sees the entire book.
router.patch('/team/:id', requirePermission('team.manageMembers'), async (req, res, next) => {
  try {
    const updates = {};
    if (req.body?.role) {
      if (!INVITABLE_ROLES.includes(req.body.role)) {
        return res.status(400).json({ error: `role must be one of: ${INVITABLE_ROLES.join(', ')}` });
      }
      if (!canInviteRole(req.orgRole, req.body.role)) {
        return res.status(403).json({
          error: req.body.role === 'sales_director'
            ? 'Only the workspace owner can make somebody a Head of Sales.'
            : `${ROLE_LABELS[req.orgRole] || 'This role'} cannot assign that role.`,
        });
      }
      updates.role = req.body.role;
      // A pending invite that is re-roled before it is accepted has to carry
      // the new role, or accepting it would quietly restore the old one.
      updates.invited_role = req.body.role;
    }
    if (req.body?.status) {
      if (!['active', 'removed'].includes(req.body.status)) {
        return res.status(400).json({ error: 'status must be active or removed' });
      }
      updates.status = req.body.status;
    }
    if (!Object.keys(updates).length) {
      return res.status(400).json({ error: 'No updatable fields provided' });
    }

    const { data: member } = await supabaseAdmin
      .from('team_members').select('id, user_id, role, status, users(full_name, email)')
      .eq('id', req.params.id).eq('team_id', req.orgId).maybeSingle();
    if (!member) return res.status(404).json({ error: 'Team member not found' });

    // canInviteRole above only checks the role being GRANTED, never the
    // target row's current one — so on its own it would let one director
    // demote or remove a peer director, or the owner who appointed them,
    // with nothing but their own confirm_downgrade click. Owner, Head of
    // Sales and Branch Manager rows are the owner's alone to change
    // (permissions.memberChangeRefusal — the one place this rule lives).
    const refusal = memberChangeRefusal(req.orgRole, member.role, updates);
    if (refusal) return res.status(403).json({ error: refusal });

    // Nobody is made active here who has not used their invitation link: a row with no
    // account on it is an invitation, and activating it would take a seat nobody holds.
    if (updates.status === 'active' && !member.user_id) {
      return res.status(409).json({ error: 'They have not accepted an invitation yet. Invite them again to send a new link.' });
    }
    // Withdrawing an invitation kills its link — the stored hash and any plain value
    // from before migrations/130 (audit C2-L8).
    if (updates.status === 'removed' && !member.user_id) {
      Object.assign(updates, CLEARED_TOKEN_FIELDS, { invite_expires_at: null });
    }

    // Plans: bringing a REMOVED member back takes a staff seat again, and making somebody a
    // Branch Manager is a plan feature. (Removing and re-roling between ordinary roles add
    // nobody.)
    const takesSeat = updates.status === 'active' && member.status === 'removed';
    const seat = takesSeat ? await entitlements.checkAdd(req.orgId, 'staff') : null;
    if (seat && !seat.allowed) throw entitlements.denialError(seat);
    if (updates.role === 'branch_manager' && member.role !== 'branch_manager') {
      await entitlements.assertFeature(req.orgId, 'branchManagers');
    }

    if (updates.role === 'branch_manager' && member.role !== 'branch_manager') {
      try {
        await invites.assertIsBranch(req.orgId);
      } catch (err) {
        return res.status(err.statusCode || 400).json({ error: err.message });
      }
    }

    // Removing or demoting the LAST owner leaves a workspace nobody can
    // administer. Checked as an actual count rather than trusting "there is
    // only ever one owner" as an invariant — INVITABLE_ROLES excludes 'owner'
    // and this route's own role-assignment check above only ever accepts a
    // role FROM that list, so today that invariant always holds, but this is
    // the one guard in the product where trusting it silently would be worse
    // than the one extra read confirming it.
    if (member.role === 'owner' && (updates.status === 'removed' || updates.role)) {
      const { data: activeOwners } = await supabaseAdmin
        .from('team_members').select('id')
        .eq('team_id', req.orgId).eq('role', 'owner').eq('status', 'active');
      if ((activeOwners || []).length <= 1) {
        return res.status(409).json({
          error: 'There must always be at least one owner. Transfer ownership first before changing this role.',
        });
      }
    }

    // A role change that is a step DOWN — owner→director, or director→any of
    // the three operational roles — needs the caller to have actually seen
    // and accepted what it costs, not just picked an option from a dropdown.
    // confirm_downgrade is what the confirmation modal sends after the
    // person clicks through it; a request arriving without it (a stale
    // client, or something calling this route directly) is answered with
    // exactly what that modal would have shown, so nothing is ever silently
    // downgraded.
    if (updates.role && updates.role !== member.role && isDowngrade(member.role, updates.role)
      && req.body?.confirm_downgrade !== true) {
      return res.status(409).json({
        error: `Changing this role from ${ROLE_LABELS[member.role] || member.role} to `
          + `${ROLE_LABELS[updates.role] || updates.role} takes away access immediately. Confirm to continue.`,
        downgrade: true,
        member_name: member.users?.full_name || member.users?.email || 'this person',
        current_role: member.role,
        new_role: updates.role,
        current_role_label: ROLE_LABELS[member.role] || member.role,
        new_role_label: ROLE_LABELS[updates.role] || updates.role,
        loses: capabilitiesLostGoingFrom(member.role, updates.role),
      });
    }

    const plainUpdate = (fields) => supabaseAdmin
      .from('team_members')
      .update(fields)
      .eq('id', req.params.id)
      .eq('team_id', req.orgId)
      .select()
      .single();
    // Bringing a removed member back takes a seat: counted and written under one lock
    // (audit C1-L4, migrations/131), so it cannot race an invitation past the limit.
    const { data, error } = await withHashFallback(async (fields) => {
      if (!takesSeat) return plainUpdate(fields);
      const r = await entitlements.writeWithinLimit(req.orgId, 'staff', {
        rows: [fields], updateId: req.params.id, verdict: seat,
        fallback: async () => { const p = await plainUpdate(fields); return { data: p.data ? [p.data] : [], error: p.error }; },
      });
      return r.error ? r : { data: r.data[0] || null, error: null };
    }, updates);
    if (error) throw error;

    // Removal has to take effect NOW. Team membership is read at authentication
    // time, so a removed member's existing token still resolves to this
    // workspace until it expires — up to 30 days of buyer lists, payment
    // histories and allocation letters, for somebody who left on Monday.
    // Bumping their token_version invalidates every token they hold.
    let sessionsEnded = false;
    let reassigned = null;

    if (updates.status === 'removed' && member.user_id) {
      const version = await auth.bumpTokenVersion(member.user_id);
      sessionsEnded = version !== null;

      // ── Hand over the work ────────────────────────────────────────────────
      // Without this, a departing rep's reservations keep pointing at a rep who
      // is gone: nobody is responsible, nobody is chasing, no commission
      // accrues, and the morning brief names them anyway. The client sends
      // reassign_to after the workload endpoint has told it what is at stake.
      reassigned = await reassignWork(req, member, req.body?.reassign_to || null);
    }

    audit(req, {
      action: 'team.member_updated',
      entityType: 'team_members',
      entityId: data.id,
      summary: `Team member updated: ${Object.entries(updates).map(([k, v]) => `${k}=${v}`).join(', ')}`
        + (sessionsEnded ? ' — their existing sessions were ended' : '')
        + (reassigned?.moved ? `; ${reassigned.moved} reservation(s) reassigned` : ''),
      metadata: { ...updates, sessions_ended: sessionsEnded, reassigned },
    });

    res.json({ ...invites.withoutToken(data), sessions_ended: sessionsEnded, reassigned });
  } catch (e) { next(e); }
});

// Moves a departing rep's OPEN reservations to another rep, and deactivates
// their rep record.
//
// Only open ones move. A completed or cancelled reservation is history and
// should keep the name of the person who actually sold it — reassigning those
// would rewrite who earned what.
//
// Commission already accrued does NOT move either. It was earned on payments
// that had already landed, at the rate in force then; moving it would take money
// from someone who has left and give it to someone who did not do the work.
// Future payments accrue to the new rep, which is the whole point.
async function reassignWork(req, member, targetRepId) {
  const summary = { moved: 0, deactivated: 0, target: targetRepId || null, orphaned: 0 };

  // By user_id, for the same reason the workload endpoint above is: an email
  // is a label somebody can change, and a departing rep's forty buyers must
  // not hinge on whether they ever updated their address.
  const { data: reps } = await supabaseAdmin
    .from('re_sales_reps')
    .select('id, user_id')
    .eq('organization_id', req.orgId);

  const theirRepIds = (reps || [])
    .filter((r) => r.user_id && r.user_id === member.user_id)
    .map((r) => r.id);

  if (!theirRepIds.length) return summary;

  if (targetRepId) {
    // The target has to be a live rep in THIS workspace, or a mistyped id would
    // move forty buyers somewhere unreachable.
    const { data: target } = await supabaseAdmin
      .from('re_sales_reps')
      .select('id, active')
      .eq('id', targetRepId)
      .eq('organization_id', req.orgId)
      .maybeSingle();

    if (!target || !target.active) {
      throw Object.assign(
        new Error('Reassign to an active sales rep in this workspace.'),
        { statusCode: 400 }
      );
    }

    const { data: moved, error } = await supabaseAdmin
      .from('re_reservations')
      .update({ sales_rep_id: targetRepId })
      .eq('organization_id', req.orgId)
      .in('sales_rep_id', theirRepIds)
      .in('status', ['reserved', 'confirmed'])
      .select('id');
    if (error) throw error;

    summary.moved = moved?.length || 0;
  } else {
    // No target given: the reservations stay unassigned, which is a legitimate
    // choice ("the MD will handle these"). It is counted and audited so it is a
    // decision on the record rather than an oversight.
    const { data: orphaned } = await supabaseAdmin
      .from('re_reservations')
      .select('id')
      .eq('organization_id', req.orgId)
      .in('sales_rep_id', theirRepIds)
      .in('status', ['reserved', 'confirmed']);
    summary.orphaned = orphaned?.length || 0;
  }

  // Deactivated, never deleted: reservations reference the rep, and who sold
  // what has to stay true after somebody leaves.
  const { data: deactivated } = await supabaseAdmin
    .from('re_sales_reps')
    .update({ active: false })
    .in('id', theirRepIds)
    .eq('organization_id', req.orgId)
    .select('id');

  summary.deactivated = deactivated?.length || 0;
  return summary;
}

// SECTION 25 — a full ZIP of the workspace's data: buyers, reservations,
// payments, documents, units, projects, commissions, activities, audit log —
// one CSV each. Owner only (settings.backup, permissions.js), rate-limited
// to once a day (backupLimiter, above).
router.post('/backup', backupLimiter, requirePermission('settings.backup'), async (req, res, next) => {
  try {
    const result = await buildBackup(req.orgId);

    await audit(req, {
      action: 'settings.backup_generated',
      entityType: 'organization',
      entityId: req.orgId,
      summary: `Downloaded a full workspace backup (${result.tables.length} tables, ${Math.round(result.size_bytes / 1024)} KB)`,
      metadata: { size_bytes: result.size_bytes, tables: result.tables },
    });

    res.json(result);
  } catch (e) { next(e); }
});

module.exports = router;
