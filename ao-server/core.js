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
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Viewer-Key, X-File-Name',
  'Access-Control-Max-Age': '86400'
};

export function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  res.end(body);
}

export function sendCorsPreflight(res) {
  res.writeHead(204, CORS);
  res.end();
}

export function corsHeaders() { return CORS; }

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

export async function readJson(req) {
  const raw = await readBody(req, 1024 * 1024);
  if (!raw.length) return {};
  let v;
  try { v = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'Ungueltiges JSON.'); }
  // Handler erwarten ein Objekt: null, Zahlen, Texte und Listen sind keine gueltigen Anfragekoerper
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'Ungueltiger Anfragekoerper.');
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
      r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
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
    const payload = JSON.parse(fromB64url(parts[1]).toString('utf8'));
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
export function rateLimit(key, maxHits, windowMs) {
  const t = Date.now();
  let b = buckets.get(key);
  if (!b || b.reset < t) { b = { hits: 0, reset: t + windowMs }; buckets.set(key, b); }
  b.hits++;
  if (b.hits > maxHits) fail(429, 'Zu viele Anfragen – bitte kurz warten.');
}
setInterval(() => {
  const t = Date.now();
  for (const [k, b] of buckets) if (b.reset < t) buckets.delete(k);
}, 60000).unref();

export function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  return (fwd ? String(fwd).split(',')[0] : req.socket.remoteAddress || '').trim();
}
