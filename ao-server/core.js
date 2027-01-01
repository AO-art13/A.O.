// ─────────────────────────────────────────────────────────────
//  Kern-Hilfsfunktionen: HTTP, Router, Fehler, IDs, JWT, Passwoerter
// ─────────────────────────────────────────────────────────────
import crypto from 'crypto';

export const now = () => new Date().toISOString();
export const newId = () => crypto.randomBytes(12).toString('hex');

// ── Fehler, die direkt als HTTP-Antwort zurueckgehen ──
export class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}
export const fail = (status, message, extra) => { throw new HttpError(status, message, extra); };

// ── HTTP-Antworten ──
// Erlaubte Browser-Herkuenfte (CORS). Zusaetzlich per Umgebungsvariable ALLOWED_ORIGINS (kommagetrennt) erweiterbar.
const ORIGIN_RES = [
  /^https:\/\/([a-z0-9-]+--)?ao-website\.netlify\.app$/,   // Hauptseite und Branch-Deploys (z. B. entwicklung--ao-website)
  /^https:\/\/([a-z0-9-]+--)?ao-letsgo\.netlify\.app$/,
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{2,5})?$/,
  /^capacitor:\/\/localhost$/
];
const originOf = (u) => { try { return new URL(u).origin; } catch { return ''; } };
const EXTRA_ORIGINS = new Set([
  ...String(process.env.ALLOWED_ORIGINS || '').split(',').map((x) => x.trim().replace(/\/$/, '')).filter(Boolean),
  originOf(process.env.SITE_URL || ''), originOf(process.env.PUBLIC_BASE_URL || '')
].filter(Boolean));
export const originAllowed = (o) => !!o && (EXTRA_ORIGINS.has(o) || ORIGIN_RES.some((re) => re.test(o)));

const CORS_BASE = {
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Viewer-Key, X-File-Name',
  'Access-Control-Max-Age': '86400'
};
// Sicherheits-Header fuer jede Antwort der API (sie liefert nur JSON und Mediendateien, nie Seiten)
const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'X-Permitted-Cross-Domain-Policies': 'none'
};

/** CORS- und Sicherheits-Header fuer eine Antwort; die Herkunft wird nur bei Treffer in der Liste gespiegelt. */
export function corsHeaders(res) {
  const o = res && res.req && res.req.headers ? res.req.headers.origin : '';
  const h = { ...SECURITY, Vary: 'Origin' };
  if (originAllowed(o)) Object.assign(h, CORS_BASE, { 'Access-Control-Allow-Origin': o });
  return h;
}

export function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { ...corsHeaders(res), 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

export function sendCorsPreflight(res) {
  res.writeHead(204, corsHeaders(res));
  res.end();
}

export async function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) { reject(new HttpError(413, 'Datei oder Anfrage zu gross.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Verbotene Schluessel: Mongo-Operatoren ($...), Pfad-Schluessel (a.b) und Prototype-Pollution
function assertSafeJson(v, depth = 0) {
  if (depth > 14) throw new HttpError(400, 'Ungueltiger Anfragekoerper.');
  if (Array.isArray(v)) {
    if (v.length > 5000) throw new HttpError(400, 'Ungueltiger Anfragekoerper.');
    for (const x of v) assertSafeJson(x, depth + 1);
  } else if (v && typeof v === 'object') {
    for (const k of Object.keys(v)) {
      if (k.charCodeAt(0) === 36 || k.includes('.') || k === '__proto__' || k === 'constructor' || k === 'prototype') throw new HttpError(400, 'Ungueltiger Anfragekoerper.');
      assertSafeJson(v[k], depth + 1);
    }
  }
}

export async function readJson(req) {
  const raw = await readBody(req, 1024 * 1024);
  if (!raw.length) return {};
  let v;
  try { v = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'Ungueltiges JSON.'); }
  // Handler erwarten ein Objekt: null, Zahlen, Texte und Listen sind keine gueltigen Anfragekoerper
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'Ungueltiger Anfragekoerper.');
  assertSafeJson(v);
  return v;
}

// ── Kleiner Router mit Pfad-Parametern (/api/videos/:id) ──
export class Router {
  constructor() { this.routes = []; }
  add(method, pattern, handler, opts = {}) {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/\/:([a-zA-Z]+)/g, (_, k) => { keys.push(k); return '/([^/]+)'; }) + '/?$');
    this.routes.push({ method, re, keys, handler, opts, pattern });
  }
  get(p, h, o) { this.add('GET', p, h, o); }
  post(p, h, o) { this.add('POST', p, h, o); }
  put(p, h, o) { this.add('PUT', p, h, o); }
  patch(p, h, o) { this.add('PATCH', p, h, o); }
  delete(p, h, o) { this.add('DELETE', p, h, o); }
  match(method, path) {
    let pathMatched = false;
    for (const r of this.routes) {
      const m = r.re.exec(path);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method) continue;
      const params = {};
      try { r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); }); } catch { return { badRequest: true }; }
      return { route: r, params };
    }
    return pathMatched ? { methodNotAllowed: true } : null;
  }
}

// ── JWT (HS256) ohne externe Bibliothek ──
const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const fromB64url = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

export function signJwt(payload, secret, ttlSeconds) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const iat = Math.floor(Date.now() / 1000);
  const body = { ...payload, iat, exp: iat + ttlSeconds };
  const data = b64url(JSON.stringify(header)) + '.' + b64url(JSON.stringify(body));
  const sig = b64url(crypto.createHmac('sha256', secret).update(data).digest());
  return data + '.' + sig;
}

export function verifyJwt(token, secret) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const data = parts[0] + '.' + parts[1];
  const expected = crypto.createHmac('sha256', secret).update(data).digest();
  const given = fromB64url(parts[2]);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const head = JSON.parse(fromB64url(parts[0]).toString('utf8'));
    if (!head || head.alg !== 'HS256') return null;
    const payload = JSON.parse(fromB64url(parts[1]).toString('utf8'));
    if (!payload || typeof payload.sub !== 'string' || typeof payload.sid !== 'string') return null;
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch { return null; }
}

// ── Passwoerter (scrypt) ──
export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64);
  return 'scrypt$' + salt.toString('hex') + '$' + hash.toString('hex');
}

export function checkPassword(password, stored) {
  if (!stored || !stored.startsWith('scrypt$')) return false;
  const [, saltHex, hashHex] = stored.split('$');
  const hash = crypto.scryptSync(String(password), Buffer.from(saltHex, 'hex'), 64);
  const expected = Buffer.from(hashHex, 'hex');
  return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
}

// Asynchrones Hashen: blockiert den Server nicht; hoechstens 4 gleichzeitig (Speicher), Warteschlange begrenzt
const scryptAsync = (pw, salt) => new Promise((resolve, reject) => crypto.scrypt(pw, salt, 64, (e, k) => (e ? reject(e) : resolve(k))));
let scryptActive = 0; const scryptWait = [];
async function scryptSlot() {
  if (scryptActive >= 4) {
    if (scryptWait.length > 60) throw new HttpError(503, 'Der Server ist gerade ausgelastet. Bitte gleich nochmal versuchen.');
    await new Promise((res) => scryptWait.push(res));
  }
  scryptActive++;
}
function scryptDone() { scryptActive--; const w = scryptWait.shift(); if (w) w(); }
const DUMMY_SALT = crypto.randomBytes(16);
export async function hashPasswordAsync(password) {
  await scryptSlot();
  try {
    const salt = crypto.randomBytes(16);
    const hash = await scryptAsync(String(password), salt);
    return 'scrypt$' + salt.toString('hex') + '$' + hash.toString('hex');
  } finally { scryptDone(); }
}
/** Rechnet IMMER einmal scrypt (auch ohne gespeicherten Hash), damit Antwortzeiten nichts ueber vorhandene Konten verraten. */
export async function checkPasswordAsync(password, stored) {
  const valid = !!stored && String(stored).startsWith('scrypt$') && String(stored).split('$').length === 3;
  const [, saltHex, hashHex] = valid ? stored.split('$') : ['', DUMMY_SALT.toString('hex'), ''];
  await scryptSlot();
  try {
    const hash = await scryptAsync(String(password), Buffer.from(saltHex, 'hex'));
    if (!valid) return false;
    const expected = Buffer.from(hashHex, 'hex');
    return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
  } finally { scryptDone(); }
}

// ── Eingaben pruefen ──
export function str(value, { max = 200, min = 0, field = 'Feld', trim = true } = {}) {
  if (value == null) value = '';
  if (typeof value !== 'string') fail(400, `${field} ist ungueltig.`);
  const v = trim ? value.trim() : value;
  if (v.length < min) fail(400, min === 1 ? `${field} darf nicht leer sein.` : `${field} muss mindestens ${min} Zeichen haben.`);
  if (v.length > max) fail(400, `${field} darf hoechstens ${max} Zeichen haben.`);
  return v;
}

export function oneOf(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

export function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

export function intParam(value, { min = 0, max = 1000, fallback = 0 } = {}) {
  const n = parseInt(value, 10);
  if (isNaN(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function hashKey(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 32);
}

// ── Einfache Rate-Limits pro Schluessel (z. B. IP + Aktion) ──
const buckets = new Map();
const RL_MULT = Math.max(1, Number(process.env.RATE_LIMIT_MULT) || 1);   // nur fuer automatische Tests erhoehen
export function rateLimit(key, maxHits, windowMs) {
  const t = Date.now();
  let b = buckets.get(key);
  if (!b || b.reset < t) {
    // Speicher-Obergrenze: bei Flut mit erfundenen Schluesseln die aeltesten Eintraege verwerfen
    if (buckets.size > 150000) { let n = 0; for (const k of buckets.keys()) { buckets.delete(k); if (++n >= 20000) break; } }
    b = { hits: 0, reset: t + windowMs }; buckets.set(key, b);
  }
  b.hits++;
  if (b.hits > maxHits * RL_MULT) fail(429, 'Zu viele Anfragen – bitte kurz warten.');
}
setInterval(() => {
  const t = Date.now();
  for (const [k, b] of buckets) if (b.reset < t) buckets.delete(k);
}, 60000).unref();

// IP des Aufrufers. Hinter einem Proxy ist X-Forwarded-For vom Aufrufer faelschbar: TRUST_PROXY_HOPS=n nimmt den n-ten Eintrag von rechts
// (den der eigene Proxy gesetzt hat). Ohne Angabe gilt der erste Eintrag. Ungueltige Werte werden verworfen.
const IP_RE = /^[0-9a-fA-F:.]{3,45}$/;
export function clientIp(req) {
  const hops = parseInt(process.env.TRUST_PROXY_HOPS || '0', 10);
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
  let ip = fwd.length ? (hops > 0 ? fwd[Math.max(0, fwd.length - hops)] : fwd[0]) : '';
  if (!IP_RE.test(ip || '')) ip = req.socket.remoteAddress || 'unknown';
  return ip;
}
