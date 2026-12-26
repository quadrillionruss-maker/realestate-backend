// brandingService.js — whose letterhead goes on the document.
//
// This used to live inside documentService, which was fine while allocation
// letters were the only thing printed. Receipts need the same answer, and two
// copies of "which company name wins" is exactly how a receipt ends up branded
// differently from the letter that accompanies it.
//
// RESOLUTION ORDER, most specific first:
//   1. re_org_settings for this organization_id  (migrations/003)
//   2. the users row whose id IS the organization_id  (solo account)
//   3. the owner of the team whose id IS the organization_id  (team account)
//   4. nothing — a plain heading, because a letter with no logo beats a 500
//
// logo_url alone follows a DIFFERENT order for a team account (migrations/015):
//   teams.logo_url  >  re_org_settings.logo_url  >  the owner's brand_logo_url
// — see resolveLogoUrl(). A solo account has no teams row, so it stays exactly
// re_org_settings.logo_url, then the user's own brand_logo_url.

const { supabaseAdmin } = require('../middleware/orgContext');
const brandLib = require('../utils/brand');

const PROFILE_COLUMNS =
  'full_name, company_name, brand_company_name, brand_logo_url, brand_address, brand_phone, brand_website';

// Normalized shape every template builder consumes, so neither of them has to
// know which of the three sources answered.
const shape = (source) => ({
  company_name: source.company_name || null,
  logo_url: source.logo_url || null,
  address: source.address || null,
  phone: source.phone || null,
  website: source.website || null,
  registration_number: source.registration_number || null,
  reply_to: source.reply_to || null,
});

async function resolveBranding(orgId) {
  // The logo has its own precedence chain, resolved independently of every
  // other field below: a team's own upload (teams.logo_url) beats the shared
  // re_org_settings logo, which beats the owner's personal profile. It has to
  // run unconditionally — not only when branch 1 skips its early return —
  // because that early return fires on company_name/address alone, and
  // without this a team's uploaded logo would be silently dropped in favour
  // of a blank one whenever re_org_settings has a name but no logo.
  const logoUrl = await resolveLogoUrl(orgId);

  // 1. Org settings — the only source keyed by organization_id, so it answers
  // the same way for a solo account and a team.
  const { data: settings } = await supabaseAdmin
    .from('re_org_settings')
    .select('company_name, logo_url, address, phone, website, registration_number, reply_to_email')
    .eq('organization_id', orgId)
    .maybeSingle();

  if (settings && (settings.company_name || settings.logo_url || settings.address)) {
    return { ...shape({ ...settings, reply_to: settings.reply_to_email }), logo_url: logoUrl };
  }

  // 2. Solo account: organization_id is the user's own id.
  const { data: soloUser } = await supabaseAdmin
    .from('users')
    .select(PROFILE_COLUMNS)
    .eq('id', orgId)
    .maybeSingle();

  if (soloUser) return { ...fromProfile(soloUser), logo_url: logoUrl };

  // 3. Team account: organization_id is a team id; the letterhead belongs to
  // its owner, but the TEAM's name wins over the owner's personal company.
  const { data: team } = await supabaseAdmin
    .from('teams')
    .select('name, owner_id, logo_url')
    .eq('id', orgId)
    .maybeSingle();

  if (team?.owner_id) {
    const { data: owner } = await supabaseAdmin
      .from('users')
      .select(PROFILE_COLUMNS)
      .eq('id', team.owner_id)
      .maybeSingle();
    if (owner) {
      const branding = fromProfile(owner);
      return { ...branding, company_name: team.name || branding.company_name, logo_url: logoUrl };
    }
  }

  return team
    ? { ...shape({ company_name: team.name }), logo_url: logoUrl }
    : { ...shape({}), logo_url: logoUrl };
}

// teams.logo_url > re_org_settings.logo_url > the owner's (or, for a solo
// account, the user's own) brand_logo_url. Kept separate from the rest of
// resolveBranding so this order applies no matter which branch answers
// company_name/address/phone/website.
async function resolveLogoUrl(orgId) {
  const { data: team } = await supabaseAdmin
    .from('teams')
    .select('logo_url, owner_id')
    .eq('id', orgId)
    .maybeSingle();
  if (team?.logo_url) return team.logo_url;

  const { data: settings } = await supabaseAdmin
    .from('re_org_settings')
    .select('logo_url')
    .eq('organization_id', orgId)
    .maybeSingle();
  if (settings?.logo_url) return settings.logo_url;

  // Team with no logo of its own yet: the owner's profile. Solo account:
  // organization_id IS the user's own id.
  const { data: profile } = await supabaseAdmin
    .from('users')
    .select('brand_logo_url')
    .eq('id', team?.owner_id || orgId)
    .maybeSingle();
  return profile?.brand_logo_url || null;
}

const fromProfile = (user) => shape({
  company_name: user.brand_company_name || user.company_name || user.full_name,
  logo_url: user.brand_logo_url,
  address: user.brand_address,
  phone: user.brand_phone,
  website: user.brand_website,
});

// A logo is used only if it is a file in our own public-assets bucket (audit C2-L9 —
// documentStorage.isOwnPublicAssetUrl says exactly what passes). Anything else — another
// host, a data: or file: URL, a value stored before the rule — is treated as no logo,
// in the app, on the buyer portal and signing page, and in every generated document.
const safeLogoUrl = (url) =>
  require('./documentStorage').isOwnPublicAssetUrl(url) ? url : null;

// The line along the bottom of every generated document.
const contactLine = (branding) =>
  [branding.registration_number, branding.address, branding.phone, branding.website].filter(Boolean).join(' · ');

// ── The buyer-facing brand ─────────────────────────────────────────────────
// What a buyer sees on the portal and the signing page: the developer's name, logo
// and accent colour, and whether the "Powered by Archta" line is shown. It extends
// the letterhead resolution above rather than repeating it — the name falls back to
// the letterhead company name and the logo IS the letterhead logo — so a document
// and the page that links to it can never name two different companies.
//
// orgId is always the BUYER'S OWN workspace: the portal passes the organization_id
// of the customer row its verified token names, the signing page passes the one
// the signed token names. Nothing here accepts an id from a URL or a body.
//
// Everything stored is validated again on the way out. The columns have CHECK
// constraints and the settings route validates first, but a value that arrives any
// other way (a restored backup, a hand-run SQL) must not be able to reach a buyer's
// page as anything but a colour and a name.
// PostgREST reports a column that does not exist two ways: 42703 (Postgres itself, on a read) and
// PGRST204 ("Could not find the 'x' column … in the schema cache", on a write). Either one, on
// a brand column, means migrations/119 has not been applied.
function isMissingBrandColumn(error) {
  if (!error) return false;
  if (error.code === '42703' || error.code === 'PGRST204') return true;
  return /schema cache|does not exist/i.test(error.message || '') && /brand_|show_powered_by/.test(error.message || '');
}

// OFF. The footer is shown by default and only a platform admin switches it off. No plan hides
// it: portalNoFooter is a RESERVED flag (config/plans.js) that no plan includes. A pilot holds
// every flag, reserved ones too, so turning this on would hide "Powered by Archta" from every
// pilot's buyers — plans.test.js and brand.test.js both fail if anything does.
const PLAN_MAY_HIDE_FOOTER = false;

async function resolvePortalBrand(orgId) {
  const { data: stored, error } = await supabaseAdmin
    .from('re_org_settings')
    .select('brand_display_name, brand_accent_color, show_powered_by')
    .eq('organization_id', orgId)
    .maybeSingle();
  // Until migrations/119 is applied the columns do not exist. The portal must not fail
  // for it: it shows the default brand and the default footer, as it did before.
  if (error && !isMissingBrandColumn(error)) throw error;
  const settings = error ? null : stored;

  const branding = await resolveBranding(orgId);

  let name = null;
  if (settings?.brand_display_name) {
    const checked = brandLib.validateDisplayName(settings.brand_display_name);
    if (checked.ok) name = checked.value;
  }
  // The letterhead name is free text from before this feature: trimmed and capped,
  // and escaped wherever it is drawn, but not held to the stricter brand-name rules.
  if (!name && branding.company_name) {
    name = String(branding.company_name).replace(/\s+/g, ' ').trim().slice(0, 120) || null;
  }

  let theme = null;
  if (settings?.brand_accent_color) {
    const t = brandLib.themeFor(settings.brand_accent_color);
    if (t.ok) {
      theme = {
        accent: t.accent, accent_2: t.accent_2, accent_soft: t.accent_soft, accent_faint: t.accent_faint,
        on_accent: t.on_accent, accent_rgb: t.accent_rgb,
      };
    }
  }

  return {
    name,
    logo_url: safeLogoUrl(branding.logo_url),
    theme,
    // Only an explicit false (the platform admin's switch) hides it; a missing column or row
    // means "shown". No plan has a say: PLAN_MAY_HIDE_FOOTER above.
    show_powered_by: (settings ? settings.show_powered_by !== false : true)
      && !(PLAN_MAY_HIDE_FOOTER && await require('./entitlements').portalFooterHidden(orgId)),
  };
}

module.exports = { resolveBranding, resolvePortalBrand, isMissingBrandColumn, safeLogoUrl, contactLine, PROFILE_COLUMNS };
