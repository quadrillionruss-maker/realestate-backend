// src/middleware/proxyCheck.js — does `trust proxy` match the proxies really in
// front of the API? (audit C1-M15)
//
// Every rate limit, the audit log's IP, the session list and a buyer's
// signature evidence read req.ip. Express takes req.ip from X-Forwarded-For,
// counting `trust proxy` hops back from the right. If the host puts MORE proxies
// in front than that (a CDN in front of Render's own proxy), req.ip becomes a
// proxy's address, shared by every user: the 600-per-15-minutes limit and the
// sign-in limit turn platform-wide. If it trusts too MANY, the client can choose
// its own address. TRUST_PROXY_HOPS (env.js, default 1) sets the count.
//
// This cannot be decided from inside the process for certain — a client may
// send its own X-Forwarded-For — so it reports, it does not change anything:
//   * once per process, a warning when a request arrives with more forwarded
//     addresses than the hops trusted (counts only, never an address);
//   * GET /api/admin/proxy-check answers the same for the admin's own request.
// The definitive check is still two networks against /health (the audit's P14).

const net = require('net');

// Loopback, private, link-local, carrier-grade NAT, and their IPv6 forms: an
// address no real visitor has, so the app is seeing a proxy.
function isInternalAddress(ip) {
  if (!ip) return false;
  let addr = String(ip).trim();
  if (addr.startsWith('::ffff:') && net.isIPv4(addr.slice(7))) addr = addr.slice(7);
  if (net.isIPv4(addr)) {
    const [a, b] = addr.split('.').map(Number);
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) || a === 0;
  }
  if (net.isIPv6(addr)) {
    const lower = addr.toLowerCase();
    return lower === '::1' || lower === '::' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80');
  }
  return false;
}

function forwardedEntries(header) {
  if (typeof header !== 'string' || !header.trim()) return 0;
  return header.split(',').map((s) => s.trim()).filter(Boolean).length;
}

// Pure: what one request says about the chain in front of the app.
function assessProxyChain({ forwardedFor, hops, ip }) {
  const entries = forwardedEntries(forwardedFor);
  const internal = isInternalAddress(ip);
  let verdict;
  if (internal) {
    verdict = 'The address the app sees for you is an internal one, so it is a proxy\'s: every visitor would share one rate limit. '
      + `Raise TRUST_PROXY_HOPS (now ${hops}) by one per extra proxy, then check again.`;
  } else if (entries > hops) {
    verdict = `${entries} forwarded addresses arrived and ${hops} hop(s) are trusted. If you did not send X-Forwarded-For yourself `
      + '(a VPN or office proxy can), there is an extra proxy in front: check from a second network (the audit\'s P14).';
  } else if (entries < hops) {
    verdict = `Fewer forwarded addresses (${entries}) than trusted hops (${hops}): the app may be trusting an address the visitor chose. Lower TRUST_PROXY_HOPS.`;
  } else {
    verdict = 'One trusted hop per forwarded address, and the address seen is a public one. Confirm from a second network (the audit\'s P14).';
  }
  return { trust_proxy_hops: hops, forwarded_for_entries: entries, seen_address_is_internal: internal, verdict };
}

// Once per process: a warning in the logs the first time a request arrives
// through MORE proxies than trusted, or through the trusted ones and still from
// an internal address. Fewer is not warned about: local development and the
// host's own health checks arrive with no forwarded address at all. Counts only.
function proxyHopCheck(hops) {
  let warned = false;
  return function proxyHopCheckMiddleware(req, _res, next) {
    if (!warned) {
      const entries = forwardedEntries(req.headers && req.headers['x-forwarded-for']);
      const internal = isInternalAddress(req.ip);
      if (entries > hops || (entries >= hops && entries > 0 && internal)) {
        warned = true;
        console.warn(`[proxy] a request arrived with ${entries} forwarded address(es); TRUST_PROXY_HOPS is ${hops}`
          + `${internal ? '; the address seen is an internal one (a proxy)' : ''}. See GET /api/admin/proxy-check.`);
      }
    }
    next();
  };
}

module.exports = { assessProxyChain, proxyHopCheck, isInternalAddress, forwardedEntries };
