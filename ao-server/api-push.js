// ─────────────────────────────────────────────────────────────
//  Web-Push: damit das Handy bei einem Anruf auch bei geschlossener App klingelt/vibriert.
//  Die VAPID-Schluessel werden beim ersten Start erzeugt und in der Datenbank gespeichert
//  (oder per VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY vorgegeben).
// ─────────────────────────────────────────────────────────────
import { createRequire } from 'node:module';
const webpush = createRequire(import.meta.url)('web-push');
import { now, newId, fail, rateLimit } from './core.js';

// Bekannte Push-Dienste (Chrome/Edge/Android, Firefox, Safari/Apple, Windows)
const PUSH_HOSTS = [/^(fcm|android)\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)notify\.windows\.com$/, /^jmt17\.google\.com$/];

let ready = null;
async function init(db) {
  if (ready) return ready;
  ready = (async () => {
    let keys = null;
    if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) keys = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
    else {
      const doc = await db.collection('config').findOne({ _id: 'vapid' });
      if (doc && doc.publicKey) keys = { publicKey: doc.publicKey, privateKey: doc.privateKey };
      else { keys = webpush.generateVAPIDKeys(); await db.collection('config').updateOne({ _id: 'vapid' }, { $set: keys }, { upsert: true }); }
    }
    webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'https://ao-website.netlify.app', keys.publicKey, keys.privateKey);
    return keys;
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

// Push an alle Geraete eines Nutzers; tote Abos werden entfernt. Fehler nie nach aussen reichen.
export async function pushToUser(db, userId, payload, opts = {}) {
  try {
    if (process.env.PUSH_DEBUG) console.log('PUSH', userId, JSON.stringify(payload));
    await init(db);
    const subs = await db.collection('pushSubs').find({ userId }).toArray();
    await Promise.all(subs.map(async (s) => {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, JSON.stringify(payload), { TTL: opts.ttl || 30, urgency: opts.urgency || 'high' });
      } catch (e) {
        if (e && (e.statusCode === 404 || e.statusCode === 410)) await db.collection('pushSubs').deleteOne({ _id: s._id });
      }
    }));
  } catch { /* Push ist ein Zusatz */ }
}

export function registerPushRoutes(r) {
  r.get('/api/push/key', async (ctx) => {
    const keys = await init(ctx.db);
    return { publicKey: keys.publicKey };
  }, { auth: true });

  r.post('/api/push/subscribe', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('push:' + user._id, 30, 600000);
    const sub = body && body.subscription;
    if (!sub || typeof sub.endpoint !== 'string' || sub.endpoint.length > 600 || !sub.keys || typeof sub.keys.p256dh !== 'string' || typeof sub.keys.auth !== 'string' || sub.keys.p256dh.length > 200 || sub.keys.auth.length > 100) fail(400, 'Ungueltiges Push-Abo.');
    // Nur echte Push-Dienste der Browser-Hersteller zulassen (sonst koennte der Server zu beliebigen Adressen "pushen" = SSRF)
    let epHost = '';
    try { const u = new URL(sub.endpoint); if (u.protocol === 'https:' && !u.username && !u.password && (!u.port || u.port === '443')) epHost = u.hostname.toLowerCase(); } catch { /* ungueltig */ }
    if (!PUSH_HOSTS.some((re) => re.test(epHost))) fail(400, 'Ungueltiges Push-Abo.');
    await db.collection('pushSubs').deleteMany({ endpoint: sub.endpoint });
    await db.collection('pushSubs').insertOne({ _id: newId(), userId: user._id, endpoint: sub.endpoint, keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) }, createdAt: now() });
    return { ok: true };
  }, { auth: true });

  // Testnachricht an die eigenen Geraete (zeigt auch, wie viele Geraete angemeldet sind)
  r.post('/api/push/test', async (ctx) => {
    const { db, user } = ctx;
    rateLimit('push-test:' + user._id, 6, 600000);
    const devices = await db.collection('pushSubs').countDocuments({ userId: user._id });
    if (devices) await pushToUser(db, user._id, { type: 'msg', chatId: '', at: Date.now(), url: '/', title: 'A.O.', body: 'Test: Benachrichtigungen funktionieren.' }, { ttl: 120, urgency: 'high' });
    return { devices };
  }, { auth: true });

  r.post('/api/push/unsubscribe', async (ctx) => {
    const ep = ctx.body && ctx.body.endpoint;
    if (ep) await ctx.db.collection('pushSubs').deleteMany({ userId: ctx.user._id, endpoint: String(ep) });
    else await ctx.db.collection('pushSubs').deleteMany({ userId: ctx.user._id });
    return { ok: true };
  }, { auth: true });
}
