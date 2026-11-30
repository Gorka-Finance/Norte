/* Norte · intermediario de datos de mercado (Cloudflare Worker)
   - /isin?i=ISIN         → qué es: nombre, tipo (fondo, ETF, acción) y dónde cotiza
   - /precios?s=SYM,SYM   → último precio de cada símbolo: fecha, apertura, máximo, mínimo, cierre y cierre anterior
   - /salud               → comprobación rápida (sin sesión)
   Solo responde a la app Norte y a personas con sesión iniciada que estén en la lista de invitados:
   lo comprueba preguntando a Firestore con el propio token de la persona (las reglas de Firestore deciden).
   Fuentes, en cadena: EODHD (clave en el secreto EODHD_KEY) → OpenFIGI (sin clave, solo para identificar)
   → Alpha Vantage (opcional, secreto AV_KEY, solo acciones y ETFs). Las respuestas se guardan en la caché
   de Cloudflare para no gastar consultas: ISIN 30 días, precios 6 horas. */

const VER = '1.0';
const PROJECT = 'norte-c5cdb';
const ORIGINS = ['https://gorka-finance.github.io'];
const ISIN_RE = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
const SYM_RE = /^[A-Z0-9][A-Z0-9.\-]{0,24}\.[A-Z]{1,8}$/;

class HttpErr extends Error { constructor(status, code, msg) { super(msg || code); this.status = status; this.code = code; } }

function isinOk(s) {
  if (!ISIN_RE.test(s)) return false;
  const d = s.split('').map(c => (/[A-Z]/.test(c) ? String(c.charCodeAt(0) - 55) : c)).join('');
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = +d[d.length - 1 - i];
    if (i % 2 === 1) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}

function cors(req) {
  const o = req.headers.get('Origin') || '';
  return {
    'Access-Control-Allow-Origin': ORIGINS.includes(o) ? o : ORIGINS[0],
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}
const json = (data, status, h) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...h } });

/* --- quién pregunta: token de Firebase + reglas de Firestore --- */
function claims(tok) {
  try { const p = tok.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'); return JSON.parse(atob(p + '='.repeat((4 - p.length % 4) % 4))); }
  catch (e) { return null; }
}
async function checkUser(req, env, deps) {
  const m = (req.headers.get('Authorization') || '').match(/^Bearer\s+(.+)$/);
  if (!m) throw new HttpErr(401, 'unauthenticated', 'Falta la sesión');
  const c = claims(m[1]);
  if (!c || !c.user_id || c.aud !== (env.PROJECT || PROJECT)) throw new HttpErr(401, 'unauthenticated', 'Sesión no válida');
  if (c.exp && c.exp * 1000 < Date.now()) throw new HttpErr(401, 'unauthenticated', 'Sesión caducada');
  const u = `https://firestore.googleapis.com/v1/projects/${env.PROJECT || PROJECT}/databases/(default)/documents/users/${encodeURIComponent(c.user_id)}/meta/idx`;
  const r = await deps.fetch(u, { headers: { Authorization: 'Bearer ' + m[1] } });
  if (r.status === 200 || r.status === 404) return { uid: c.user_id, email: c.email || '' };
  if (r.status === 401) throw new HttpErr(401, 'unauthenticated', 'Sesión caducada');
  if (r.status === 403) throw new HttpErr(403, 'denied', 'Sin acceso');
  throw new HttpErr(503, 'unavailable', 'No se pudo comprobar la sesión');
}

/* --- caché de Cloudflare --- */
async function cached(deps, key, ttl, make) {
  const k = new Request('https://cache.norte/' + encodeURIComponent(key));
  if (deps.cache) { const hit = await deps.cache.match(k); if (hit) return hit.json(); }
  const val = await make();
  const keep = val != null && !val.error && !(Array.isArray(val.listings) && !val.listings.length);
  if (keep && deps.cache) {
    const res = new Response(JSON.stringify(val), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${ttl}` } });
    const p = deps.cache.put(k, res);
    if (deps.waitUntil) deps.waitUntil(p); else await p;
  }
  return val;
}

async function getJSON(deps, url, opt) {
  const r = await deps.fetch(url, opt);
  if (!r.ok) { const e = new Error('http ' + r.status); e.http = r.status; throw e; }
  return r.json();
}

/* --- identificar un ISIN --- */
const EOD_TYPE = { 'FUND': 'fondo', 'ETF': 'etf', 'COMMON STOCK': 'accion', 'PREFERRED STOCK': 'accion' };
const FIGI_TYPE = { 'OPEN-END FUND': 'fondo', 'FUND OF FUNDS': 'fondo', 'MUTUAL FUND': 'fondo', 'ETP': 'etf', 'COMMON STOCK': 'accion', 'PREFERENCE': 'accion' };
/* Código de bolsa de Bloomberg (OpenFIGI) → código de EODHD */
const FIGI_EX = { GY: 'XETRA', GR: 'XETRA', GF: 'F', LN: 'LSE', NA: 'AS', FP: 'PA', SM: 'MC', IM: 'MI', SW: 'SW', SE: 'SW', BB: 'BR', ID: 'IR', AV: 'VI', US: 'US', UN: 'US', UW: 'US', UQ: 'US', UP: 'US' };
const EX_NAME = { XETRA: 'Xetra (Alemania)', F: 'Fráncfort', LSE: 'Londres', AS: 'Ámsterdam', PA: 'París', MC: 'Madrid', MI: 'Milán', SW: 'Suiza', BR: 'Bruselas', IR: 'Dublín', VI: 'Viena', US: 'EE. UU.', EUFUND: 'Fondo (VL diario)' };
const titleCase = s => String(s || '').toLowerCase().replace(/(^|[\s\-(/])([a-zà-ÿ])/g, (m, a, b) => a + b.toUpperCase()).replace(/\b(Etf|Ucits|Msci|S&p|Usd|Eur|Gbp|Acc|Dist|Inc|Ie|Lu)\b/gi, w => w.toUpperCase());

async function fromEodhd(isin, env, deps) {
  if (!env.EODHD_KEY) return null;
  const a = await getJSON(deps, `https://eodhd.com/api/search/${isin}?api_token=${env.EODHD_KEY}&fmt=json&limit=20`);
  if (!Array.isArray(a)) return null;
  const rows = a.filter(r => !r.ISIN || String(r.ISIN).toUpperCase() === isin);
  if (!rows.length) return null;
  const listings = rows.map(r => ({ sym: `${r.Code}.${r.Exchange}`, ex: r.Exchange, exName: EX_NAME[r.Exchange] || r.Exchange, cur: r.Currency || '', last: r.previousClose != null ? +r.previousClose : null, lastD: r.previousCloseDate || null }))
    .filter(l => SYM_RE.test(l.sym));
  const t = EOD_TYPE[String(rows[0].Type || '').toUpperCase()] || 'otro';
  return { isin, name: rows[0].Name || '', type: t, listings, src: 'EODHD' };
}
async function fromFigi(isin, env, deps) {
  const h = { 'Content-Type': 'application/json' };
  if (env.OPENFIGI_KEY) h['X-OPENFIGI-APIKEY'] = env.OPENFIGI_KEY;
  const a = await getJSON(deps, 'https://api.openfigi.com/v3/mapping', { method: 'POST', headers: h, body: JSON.stringify([{ idType: 'ID_ISIN', idValue: isin }]) });
  const d = a && a[0] && Array.isArray(a[0].data) ? a[0].data : [];
  if (!d.length) return null;
  const st = String(d[0].securityType || d[0].securityType2 || '').toUpperCase();
  const t = FIGI_TYPE[st] || (/FUND/.test(st) ? 'fondo' : 'otro');
  const seen = new Set(), listings = [];
  if (t === 'fondo') listings.push({ sym: `${isin}.EUFUND`, ex: 'EUFUND', exName: EX_NAME.EUFUND, cur: '', last: null, lastD: null });
  else for (const r of d) {
    const ex = FIGI_EX[r.exchCode]; if (!ex || !r.ticker) continue;
    const sym = `${String(r.ticker).toUpperCase().replace(/\s+/g, '-')}.${ex}`;
    if (seen.has(sym) || !SYM_RE.test(sym)) continue; seen.add(sym);
    listings.push({ sym, ex, exName: EX_NAME[ex] || ex, cur: '', last: null, lastD: null });
  }
  return { isin, name: titleCase(d[0].name), type: t, listings, src: 'OpenFIGI' };
}
async function lookupIsin(isin, env, deps) {
  isin = String(isin || '').toUpperCase().replace(/\s/g, '');
  if (!isinOk(isin)) throw new HttpErr(400, 'bad_isin', 'ISIN no válido');
  return cached(deps, 'isin2:' + isin, 30 * 86400, async () => {
    let r = null;
    try { r = await fromEodhd(isin, env, deps); } catch (e) { r = null; }
    if (!r || !r.listings.length) { try { const f = await fromFigi(isin, env, deps); if (f && (!r || f.listings.length)) r = { ...f, name: (r && r.name) || f.name }; } catch (e) {} }
    if (r && r.type === 'fondo' && !r.listings.some(l => l.ex === 'EUFUND')) r.listings.unshift({ sym: `${isin}.EUFUND`, ex: 'EUFUND', exName: EX_NAME.EUFUND, cur: '', last: null, lastD: null });
    return r || { isin, name: '', type: '', listings: [], src: '' };
  });
}

/* --- precios --- */
const AV_SFX = { XETRA: '.DEX', LSE: '.LON', US: '' };
const dayUTC = (off = 0) => new Date(Date.now() - off * 86400000).toISOString().slice(0, 10);
async function pxEodhd(sym, env, deps) {
  if (!env.EODHD_KEY) return null;
  const a = await getJSON(deps, `https://eodhd.com/api/eod/${sym}?api_token=${env.EODHD_KEY}&fmt=json&order=d&from=${dayUTC(21)}`);
  if (!Array.isArray(a) || !a.length) return null;
  const s = a.filter(r => r && r.date && r.close > 0).sort((x, y) => (x.date < y.date ? 1 : -1));
  if (!s.length) return null;
  const r = s[0], p = s[1];
  return { d: r.date, o: +r.open || +r.close, h: +r.high || +r.close, l: +r.low || +r.close, c: +r.close, pc: p ? +p.close : null, src: 'EODHD' };
}
async function pxAlpha(sym, env, deps) {
  if (!env.AV_KEY) return null;
  const [code, ex] = [sym.slice(0, sym.lastIndexOf('.')), sym.slice(sym.lastIndexOf('.') + 1)];
  if (!(ex in AV_SFX)) return null;
  const j = await getJSON(deps, `https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=${encodeURIComponent(code + AV_SFX[ex])}&apikey=${env.AV_KEY}`);
  const q = j && j['Global Quote']; if (!q || !(+q['05. price'] > 0)) return null;
  return { d: q['07. latest trading day'], o: +q['02. open'], h: +q['03. high'], l: +q['04. low'], c: +q['05. price'], pc: +q['08. previous close'] || null, src: 'Alpha Vantage' };
}
async function quote(sym, env, deps) {
  return cached(deps, `px2:${sym}:${dayUTC()}:${new Date().getUTCHours() < 12 ? 'am' : 'pm'}`, 6 * 3600, async () => {
    let r = null, err = null;
    try { r = await pxEodhd(sym, env, deps); } catch (e) { err = e; }
    if (!r && !sym.endsWith('.EUFUND')) { try { r = await pxAlpha(sym, env, deps); } catch (e) { err = err || e; } }
    if (!r && err && err.http === 403) return { error: 'plan' };
    return r || { error: 'sin_datos' };
  });
}
async function prices(list, env, deps) {
  const syms = [...new Set(String(list || '').toUpperCase().split(',').map(s => s.trim()).filter(Boolean))];
  if (!syms.length || syms.length > 25 || !syms.every(s => SYM_RE.test(s))) throw new HttpErr(400, 'bad_symbols', 'Símbolos no válidos');
  const out = {};
  for (const s of syms) out[s] = await quote(s, env, deps);
  return out;
}

async function handle(req, env, deps) {
  const h = cors(req);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
  if (req.method !== 'GET') return json({ error: 'method' }, 405, h);
  const url = new URL(req.url);
  try {
    if (url.pathname === '/salud') return json({ ok: true, v: VER, fuentes: { eodhd: !!env.EODHD_KEY, alphavantage: !!env.AV_KEY, openfigi: true } }, 200, h);
    await checkUser(req, env, deps);
    if (url.pathname === '/isin') return json(await lookupIsin(url.searchParams.get('i'), env, deps), 200, h);
    if (url.pathname === '/precios') return json(await prices(url.searchParams.get('s'), env, deps), 200, h);
    return json({ error: 'not_found' }, 404, h);
  } catch (e) {
    const st = e instanceof HttpErr ? e.status : 502;
    return json({ error: e.code || 'upstream', msg: String(e.message || e) }, st, h);
  }
}

export default {
  async fetch(req, env, ctx) {
    return handle(req, env, { fetch: (u, o) => fetch(u, o), cache: caches.default, waitUntil: p => ctx.waitUntil(p) });
  },
};
