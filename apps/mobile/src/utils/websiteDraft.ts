const domainPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/i;

// A bare dotted name ("j.smith", "ann.lee") is far more often a person than a
// website. Without a scheme or a path, only treat it as a website when its last
// label is a country code or a common/reserved top-level domain; anything else
// still works as https://… or with a path.
const commonTlds = new Set([
  'com', 'org', 'net', 'edu', 'gov', 'mil', 'int', 'io', 'ai', 'app', 'dev',
  'info', 'biz', 'xyz', 'online', 'site', 'tech', 'store', 'shop', 'blog',
  'cloud', 'travel', 'aero', 'news', 'media', 'social', 'agency', 'studio',
  'page', 'website', 'pro', 'coop', 'museum', 'health', 'bank', 'insurance',
  'example', 'test', 'invalid', 'localhost',
]);

export function looksLikeBareDomain(authority: string) {
  if (!domainPattern.test(authority)) return false;
  const tld = authority.slice(authority.lastIndexOf('.') + 1).toLowerCase();
  return tld.length === 2 || commonTlds.has(tld);
}

export function websiteDraft(input: string) {
  const text = input.trim();
  const scheme = text.match(/^https?:\/\//i)?.[0];
  const address = text.slice(scheme?.length ?? 0);
  const authority = address.split(/[/?#]/, 1)[0];
  const bare = authority.replace(/:\d+$/, '');
  const hasPath = address.length > authority.length;
  if (!scheme && !(hasPath ? domainPattern.test(bare) : looksLikeBareDomain(bare))) return null;
  if (!domainPattern.test(authority) || address.length > 2048 || /[\\\s\u0000-\u001f]/.test(address)) {
    return { domain: 'Website', url: null };
  }
  const domain = authority.toLowerCase();
  // Drop these before contacting OpenChat too. React Native's URL has getter-only fields.
  const path = address.slice(authority.length).split(/[?#]/, 1)[0];
  return { domain, url: `https://${domain}${path}` };
}
