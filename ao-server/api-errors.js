// ─────────────────────────────────────────────────────────────
//  Fehlerueberwachung: Browser- und Serverfehler werden zusammengefasst gespeichert
//  (gleicher Fehler = ein Eintrag mit Zaehler) und sind fuer den Betreiber einsehbar.
//  Optional zusaetzlich an Sentry weiterleiten: Umgebungsvariable SENTRY_DSN setzen.
// ─────────────────────────────────────────────────────────────
import crypto from 'node:crypto';
import { now, fail, str, rateLimit } from './core.js';
import { isOwner, isMod } from './api-admin.js';

const KEEP = 500;         // so viele verschiedene Fehler werden hoechstens gehalten
let dbRef = null;

const fp = (source, message, stack) => crypto.createHash('sha1').update(source + '|' + message.slice(0, 200) + '|' + String(stack || '').split('\n').slice(0, 3).join('|')).digest('hex').slice(0, 24);

// Sentry-Weiterleitung (nur wenn SENTRY_DSN gesetzt ist); Fehler dabei werden verschluckt
function toSentry(e) {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) return;
  try {
    const u = new URL(dsn); const pid = u.pathname.replace(/\//g, '');
    const body = { message: e.message, level: 'error', platform: 'javascript', timestamp: Date.now() / 1000, tags: { source: e.source }, extra: { stack: e.stack, url: e.url, ua: e.ua }, event_id: crypto.randomBytes(16).toString('hex') };
    fetch(`${u.protocol}//${u.host}/api/${pid}/store/?sentry_version=7&sentry_key=${u.username}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => {});
  } catch { /* egal */ }
}

/** Fehler speichern; wirft nie */
export async function recordError(db, { source, message, stack = '', url = '', ua = '', userId = null }) {
  try {
    message = String(message || 'Unbekannter Fehler').slice(0, 400); stack = String(stack || '').slice(0, 3000);
    const id = fp(source, message, stack);
    const col = db.collection('errors');
    const existing = await col.findOne({ _id: id });
    if (existing) {
      await col.updateOne({ _id: id }, { $set: { lastAt: now(), count: (existing.count || 1) + 1, lastUrl: url, lastUser: userId, resolved: false } });
    } else {
      await col.insertOne({ _id: id, source, message, stack, url, lastUrl: url, ua: String(ua).slice(0, 200), firstAt: now(), lastAt: now(), count: 1, lastUser: userId, resolved: false });
      toSentry({ source, message, stack, url, ua });
      const n = await col.countDocuments({});
      if (n > KEEP) { const old = await col.find({}).sort({ lastAt: 1 }).limit(n - KEEP).toArray(); for (const o of old) await col.deleteOne({ _id: o._id }); }
    }
  } catch { /* Fehlerprotokoll darf nie selbst Fehler erzeugen */ }
}
// ── Tracing: Dauer jeder (stichprobenartigen) API-Anfrage als Sentry-Transaktion ──
// Aus ohne SENTRY_DSN. Anteil per SENTRY_TRACES_RATE (Standard 0.2 = jede 5. Anfrage). Laufende Abfragen (Poll) und Medien zaehlen nicht mit.
const hex = (n) => crypto.randomBytes(n).toString('hex');
export function traceRequest({ method, name, status, start, end, ip }) {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn || /\/(poll|health)\/?$/.test(name) || name.startsWith('/api/media/')) return;
  const rate = Number.isFinite(parseFloat(process.env.SENTRY_TRACES_RATE)) ? parseFloat(process.env.SENTRY_TRACES_RATE) : 0.2;
  if (Math.random() >= rate) return;
  try {
    const u = new URL(dsn); const pid = u.pathname.replace(/\//g, '');
    const event = {
      type: 'transaction', event_id: hex(16), platform: 'node', environment: process.env.SENTRY_ENV || 'production',
      transaction: method + ' ' + name, transaction_info: { source: 'route' },
      start_timestamp: start / 1000, timestamp: end / 1000,
      contexts: { trace: { trace_id: hex(16), span_id: hex(8), op: 'http.server', status: status >= 500 ? 'internal_error' : status === 404 ? 'not_found' : status === 429 ? 'resource_exhausted' : status >= 400 ? 'invalid_argument' : 'ok' } },
      tags: { status_code: String(status), method }, spans: []
    };
    const body = JSON.stringify({ event_id: event.event_id, sent_at: new Date().toISOString() }) + '\n' + JSON.stringify({ type: 'transaction' }) + '\n' + JSON.stringify(event);
    fetch(`${u.protocol}//${u.host}/api/${pid}/envelope/?sentry_version=7&sentry_key=${u.username}`, { method: 'POST', headers: { 'Content-Type': 'application/x-sentry-envelope' }, body }).catch(() => {});
  } catch { /* egal */ }
}
export const setErrorDb = (db) => { dbRef = db; };
export const recordServerError = (err, where = '') => { if (dbRef) recordError(dbRef, { source: 'server', message: (err && err.message) || String(err), stack: (err && err.stack) || '', url: where }); };

export function registerErrorRoutes(r) {
  // Browser meldet einen Fehler (auch ohne Anmeldung); stark begrenzt
  r.post('/api/errors', async (ctx) => {
    rateLimit('err:' + ctx.ip, 20, 600000);
    const b = ctx.body || {};
    await recordError(ctx.db, { source: 'browser', message: str(b.message || '', { max: 400, field: 'Fehler' }) || 'Fehler', stack: str(b.stack || '', { max: 3000, field: 'Stack' }), url: str(b.url || '', { max: 300, field: 'URL' }), ua: String(ctx.req.headers['user-agent'] || ''), userId: ctx.user ? ctx.user._id : null });
    return { ok: true };
  });
  const staff = (ctx) => { if (!isOwner(ctx.user) && !isMod(ctx.user)) fail(403, 'Nur das Moderations-Team hat Zugriff.'); };
  r.get('/api/admin/errors', async (ctx) => {
    staff(ctx);
    const rows = await ctx.db.collection('errors').find({}).sort({ lastAt: -1 }).limit(100).toArray();
    return { sentry: !!process.env.SENTRY_DSN, errors: rows.map((e) => ({ id: e._id, source: e.source, message: e.message, stack: e.stack, url: e.lastUrl || e.url, count: e.count, firstAt: e.firstAt, lastAt: e.lastAt, resolved: !!e.resolved })) };
  }, { auth: true });
  r.post('/api/admin/errors/:id/resolve', async (ctx) => {
    staff(ctx); await ctx.db.collection('errors').updateOne({ _id: ctx.params.id }, { $set: { resolved: true } }); return { ok: true };
  }, { auth: true });
  r.delete('/api/admin/errors', async (ctx) => {
    staff(ctx); const all = await ctx.db.collection('errors').find({}).toArray(); for (const e of all) await ctx.db.collection('errors').deleteOne({ _id: e._id }); return { ok: true };
  }, { auth: true });
}
