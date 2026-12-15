'use strict';

// Match the ERP and SCM shard families separately, including erp4 and erpc2.
const ERP_ORIGIN = /^https:\/\/(?:vip)?erp[a-z]?\d*\.superboss\.cc$/;
const SCM_ORIGIN = /^https:\/\/(?:vip)?scm[a-z]?\d*\.superboss\.cc$/;

function serviceOrigin(url, pattern) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    return pattern.test(parsed.origin) ? parsed.origin : null;
  } catch {
    return null;
  }
}

function isErpCookieDomain(domain) {
  const host = domain?.replace(/^\./, '').toLowerCase();
  return host === 'superboss.cc' || ERP_ORIGIN.test('https://' + host);
}

module.exports = {ERP_ORIGIN, SCM_ORIGIN, serviceOrigin, isErpCookieDomain};
