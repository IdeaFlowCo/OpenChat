const domainPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/i;

// A bare dotted name ("j.smith", "ann.lee", "j.li") is far more often a person
// than a website. Without a scheme or a path, only treat it as a website when
// its last label is a real country code, a common/reserved top-level domain or
// a punycode TLD, and not an initial plus a country code ("j.li"). Anything
// else still works as https://… or with a path.
const commonTlds = new Set([
  'com', 'org', 'net', 'edu', 'gov', 'mil', 'int', 'io', 'ai', 'app', 'dev',
  'info', 'biz', 'xyz', 'online', 'site', 'tech', 'store', 'shop', 'blog',
  'cloud', 'travel', 'aero', 'news', 'media', 'social', 'agency', 'studio',
  'page', 'website', 'pro', 'coop', 'museum', 'health', 'bank', 'insurance',
  'example', 'test', 'invalid', 'localhost',
]);

// ISO 3166-1 alpha-2 country-code TLDs plus uk, eu and ac.
const countryTlds = new Set((
  'ac ad ae af ag ai al am ao aq ar as at au aw ax az ba bb bd be bf bg bh bi bj bm bn bo br bs bt bw by bz ' +
  'ca cc cd cf cg ch ci ck cl cm cn co cr cu cv cw cx cy cz de dj dk dm do dz ec ee eg er es et eu fi fj fk fm fo fr ' +
  'ga gd ge gf gg gh gi gl gm gn gp gq gr gs gt gu gw gy hk hm hn hr ht hu id ie il im in io iq ir is it je jm jo jp ' +
  'ke kg kh ki km kn kp kr kw ky kz la lb lc li lk lr ls lt lu lv ly ma mc md me mg mh mk ml mm mn mo mp mq mr ms mt mu mv mw mx my mz ' +
  'na nc ne nf ng ni nl no np nr nu nz om pa pe pf pg ph pk pl pm pn pr ps pt pw py qa re ro rs ru rw ' +
  'sa sb sc sd se sg sh si sk sl sm sn so sr ss st sv sx sy sz tc td tf tg th tj tk tl tm tn to tr tt tv tw tz ' +
  'ua ug uk us uy uz va vc ve vg vi vn vu wf ws ye yt za zm zw'
).split(' '));

const shortLinkTlds = new Set(['co', 'me', 'tv', 'ly', 'gg', 'fm']);

export function looksLikeBareDomain(authority: string) {
  if (!domainPattern.test(authority)) return false;
  const labels = authority.toLowerCase().split('.');
  const tld = labels[labels.length - 1];
  if (tld.startsWith('xn--') || commonTlds.has(tld)) return true;
  // "j.li": an initial plus a country code is a person, except on the country
  // codes widely used for short links (t.co, g.co, x.me).
  const initial = labels.length === 2 && labels[0].length === 1 && !shortLinkTlds.has(tld);
  return countryTlds.has(tld) && !initial;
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
