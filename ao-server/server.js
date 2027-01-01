// ─────────────────────────────────────────────────────────────
//  A.O. Backend – Einstiegspunkt
//  Start:  node server.js
//  Umgebungsvariablen (auf Render unter "Environment"):
//    MONGO_URI        Verbindungs-URL zur MongoDB (Pflicht im Betrieb)
//    CLOUDINARY_URL   cloudinary://KEY:SECRET@CLOUDNAME (fuer Uploads)
//    PORT             wird von Render automatisch gesetzt
//    STORAGE=local    nur fuer lokale Tests (Dateien auf der Festplatte)
// ─────────────────────────────────────────────────────────────
import { cleanFaces } from './facefilter.js';
import http from 'http';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { Router, HttpError, sendJson, sendCorsPreflight, corsHeaders, readJson, verifyJwt, clientIp, rateLimit, now } from './core.js';
import { MemoryDb } from './memdb.js';
import { createStorage } from './storage.js';
import { registerAuthRoutes } from './api-auth.js';
import { phoneRequired } from './sms.js';
import { registerUserRoutes } from './api-users.js';
import { registerVideoRoutes } from './api-videos.js';
import { registerChatRoutes, ensureSystemGroups } from './api-chats.js';
import { migrateMainGroups } from './maingroups.js';
import { registerAdminRoutes, initOwner } from './api-admin.js';
import { registerShopRoutes } from './api-shop.js';
import { registerJobRoutes, prepareJobs, JOB_INDEXES } from './api-jobs.js';
import { registerMeetingRoutes } from './api-meetings.js';
import { registerFriendRoutes } from './api-friends.js';
import { registerFamilyRoutes } from './api-family.js';
import { registerLiveRoutes } from './api-live.js';
import { registerErrorRoutes, setErrorDb, recordServerError, traceRequest } from './api-errors.js';
import { registerReportRoutes } from './api-reports.js';
import { registerVerifyRoutes } from './api-verify.js';
import { registerPlanRoutes } from './api-plans.js';
import { registerSocialRoutes } from './api-social.js';
import { registerPushRoutes } from './api-push.js';
import { registerPictureRoutes } from './api-pictures.js';
import { registerCommunityRoutes, ensureChallengeGroups } from './api-community.js';
import { mailEnabled, debugOutbox } from './mailer.js';
import { startMediaGc, MEDIA_INDEXES } from './media-gc.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const env = process.env;
const PORT = parseInt(env.PORT || '8080', 10);
const MONGO_URI = env.MONGO_URI || env.MONGODB_URI || env.MONGO_URL || env.MONGO || env.DATABASE_URL || '';

// Aktionen, die auch ohne bestaetigte E-Mail-Adresse erlaubt sind
const UNVERIFIED_OK = [
  /^\/api\/auth\//, /^\/api\/users\/me(\/settings|\/birthdate|\/rules)?\/?$/, /^\/api\/notifications\/read\/?$/,
  /^\/api\/videos\/[^/]+\/(view|ad-view)\/?$/, /^\/api\/chats\/[^/]+\/state\/?$/, /^\/api\/reports\/?$/, /^\/api\/errors\/?$/, /^\/api\/me\/history\/?$/
];

const config = {
  googleClientId: env.GOOGLE_CLIENT_ID || '39886214336-k1vqu4of00726fb21qbubf73vke2siff.apps.googleusercontent.com',
  publicBaseUrl: (env.PUBLIC_BASE_URL || env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`).replace(/\/$/, ''),
  jwtSecret: null
};

async function connectDatabase() {
  if (MONGO_URI) {
    const { MongoClient } = await import('mongodb');
    const client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 15000 });
    await client.connect();
    const db = client.db(env.MONGO_DB || 'ao');
    console.log('MongoDB verbunden.');
    return { db, kind: 'mongo' };
  }
  console.warn('WARNUNG: Keine MONGO_URI gesetzt – Daten liegen nur im Arbeitsspeicher und gehen beim Neustart verloren.');
  return { db: new MemoryDb(), kind: 'memory' };
}

async function createIndexes(db) {
  const idx = [
    ['mail_tokens', { userId: 1 }], ['users', { usernameLower: 1 }], ['users', { emailLower: 1 }], ['users', { googleSub: 1 }], ['users', { phone: 1 }],
    ['sessions', { userId: 1 }], ['products', { active: 1, createdAt: -1 }], ['reports', { status: 1, type: 1, targetId: 1 }], ['orders', { userId: 1, createdAt: -1 }], ['orders', { status: 1, expiresAt: 1 }],
    ['videos', { visibility: 1, createdAt: -1 }], ['videos', { authorId: 1, createdAt: -1 }], ['videos', { kind: 1, views: -1 }],
    ['comments', { videoId: 1, createdAt: -1 }], ['reactions', { userId: 1, value: 1 }], ['views', { userId: 1, lastAt: -1 }],
    ['follows', { followerId: 1 }], ['follows', { followingId: 1 }], ['blocks', { blockerId: 1 }],
    ['memberships', { userId: 1 }], ['memberships', { chatId: 1 }], ['chats', { dmKey: 1 }], ['chats', { type: 1, isPublic: 1 }],
    ['messages', { chatId: 1, createdAt: -1 }], ['messages', { chatId: 1, updatedAt: 1 }],
    ['notifications', { userId: 1, createdAt: -1 }],
    ['pictures', { visibility: 1, createdAt: -1 }], ['pictures', { authorId: 1, createdAt: -1 }], ['pictures', { tags: 1 }],
    ['pic_comments', { pictureId: 1, section: 1, createdAt: -1 }], ['pic_likes', { pictureId: 1 }], ['pic_reposts', { userId: 1, createdAt: -1 }], ['pic_saves', { userId: 1, createdAt: -1 }], ['pic_batons', { toId: 1, done: 1 }], ['pictures', { 'relay.rootId': 1 }]
  ];
  idx.push(...JOB_INDEXES, ...MEDIA_INDEXES);
  for (const [col, spec] of idx) {
    try { await db.collection(col).createIndex(spec); } catch (e) { console.warn('Index', col, e.message); }
  }
}

// Geheimer JWT-Schluessel wird einmalig erzeugt und in der Datenbank gespeichert
async function loadJwtSecret(db) {
  if (env.JWT_SECRET) return env.JWT_SECRET;
  const meta = db.collection('meta');
  const existing = await meta.findOne({ _id: 'jwt' });
  if (existing) return existing.secret;
  const secret = crypto.randomBytes(48).toString('hex');
  await meta.updateOne({ _id: 'jwt' }, { $setOnInsert: { secret } }, { upsert: true });
  return (await meta.findOne({ _id: 'jwt' })).secret;
}

async function main() {
  const { db, kind: dbKind } = await connectDatabase();
  if (dbKind === 'mongo') await createIndexes(db);
  prepareJobs(db).catch((e) => console.warn('Jobboerse-Vorbereitung:', e.message));
  config.jwtSecret = await loadJwtSecret(db);
  config.dbKind = dbKind;
  await initOwner(db);
  await ensureSystemGroups(db);
  await migrateMainGroups(db);
  await ensureChallengeGroups(db);

  const storage = createStorage({
    cloudinaryUrl: env.CLOUDINARY_URL,
    localDir: env.STORAGE === 'local' ? path.join(__dirname, 'data', 'uploads') : null,
    publicBaseUrl: config.publicBaseUrl
  });
  console.log('Datei-Speicher:', storage.provider);
  startMediaGc(db, storage);

  const router = new Router();
  const NEUTRAL_BLOCKED = /^\/api\/(chats|messages|friends|family|family-limit-request|calls|meetings|pictures|live)(\/|$)/;
  router.get('/api/health', async () => ({ ok: true, db: dbKind, storage: storage.provider, mail: mailEnabled(), time: now() }));
  if (env.MAIL_DEBUG === '1') router.get('/api/dev/mails', async () => ({ mails: debugOutbox }));
  registerAuthRoutes(router);
  registerUserRoutes(router);
  registerVideoRoutes(router);
  registerChatRoutes(router);
  registerAdminRoutes(router);
  registerShopRoutes(router);
  registerJobRoutes(router);
  registerMeetingRoutes(router);
  registerFriendRoutes(router);
  registerFamilyRoutes(router);
  registerLiveRoutes(router);
  registerErrorRoutes(router);
  setErrorDb(db);
  registerReportRoutes(router);
  registerVerifyRoutes(router);
  registerPlanRoutes(router);
  registerSocialRoutes(router);
  registerPushRoutes(router);
  registerPictureRoutes(router);
  registerCommunityRoutes(router);

  const lastSeenWrites = new Map();

  async function authenticate(req) {
    const header = String(req.headers.authorization || '');
    if (!header.startsWith('Bearer ')) return {};
    const payload = verifyJwt(header.slice(7), config.jwtSecret);
    if (!payload) return {};
    const session = await db.collection('sessions').findOne({ _id: payload.sid, userId: payload.sub });
    if (!session) return {};
    const user = await db.collection('users').findOne({ _id: payload.sub });
    if (!user || user.suspended) return {};
    // "Zuletzt online" hoechstens alle 45 Sekunden schreiben
    const last = lastSeenWrites.get(session._id) || 0;
    if (Date.now() - last > 45000) {
      lastSeenWrites.set(session._id, Date.now());
      const t = now();
      db.collection('users').updateOne({ _id: user._id }, { $set: { lastSeenAt: t } }).catch(() => {});
      db.collection('sessions').updateOne({ _id: session._id }, { $set: { lastSeenAt: t } }).catch(() => {});
      user.lastSeenAt = t;
    }
    return { user, session };
  }

  function serveLocalMedia(req, res, name) {
    const file = storage.localFilePath(name);
    if (!file) { sendJson(res, 404, { message: 'Datei nicht gefunden.' }); return; }
    const stat = fs.statSync(file);
    const ext = path.extname(file).slice(1).toLowerCase();
    const types = { mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' };
    // Unbekannte Endungen werden nie im Browser angezeigt, sondern nur als Download ausgeliefert
    const type = types[ext] || 'application/octet-stream';
    const base = { ...corsHeaders(res), 'Content-Type': type, 'Accept-Ranges': 'bytes', ...(types[ext] ? {} : { 'Content-Disposition': 'attachment' }) };
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range && (range[1] || range[2])) {
      let start = range[1] ? parseInt(range[1], 10) : Math.max(0, stat.size - parseInt(range[2], 10));
      let end = range[1] && range[2] ? Math.min(parseInt(range[2], 10), stat.size - 1) : stat.size - 1;
      if (!range[1]) end = stat.size - 1;
      if (!(start <= end) || start >= stat.size) { res.writeHead(416, { ...base, 'Content-Range': `bytes */${stat.size}` }); res.end(); return; }
      res.writeHead(206, { ...base, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
      fs.createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
    } else {
      res.writeHead(200, { ...base, 'Content-Length': stat.size, 'Cache-Control': 'public, max-age=86400' });
      fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
    }
  }

  const server = http.createServer(async (req, res) => {
    const t0 = Date.now(); let traceName = '';
    res.on('finish', () => { if (traceName) traceRequest({ method: req.method, name: traceName, status: res.statusCode, start: t0, end: Date.now() }); });
    try {
      if (req.method === 'OPTIONS') { sendCorsPreflight(res); return; }
      const url = new URL(req.url, 'http://localhost');
      const pathname = url.pathname;

      if (pathname === '/' || pathname === '') {
        sendJson(res, 200, { name: 'A.O. API', ok: true, docs: '/api/health' });
        return;
      }
      if (req.method === 'GET' && pathname.startsWith('/api/media/')) {
        serveLocalMedia(req, res, pathname.slice('/api/media/'.length));
        return;
      }

      // Grobe Flut-Bremse pro Adresse (Lesen grosszuegig, Schreiben strenger); feinere Grenzen setzen die einzelnen Routen
      const ipKey = clientIp(req);
      rateLimit('g:' + ipKey, 2400, 60000);
      if (req.method !== 'GET' && req.method !== 'HEAD') rateLimit('gw:' + ipKey, 600, 60000);
      const found = router.match(req.method, pathname);
      if (found && found.route) traceName = found.route.pattern;
      if (!found) { sendJson(res, 404, { message: 'Nicht gefunden.' }); return; }
      if (found.badRequest) { sendJson(res, 400, { message: 'Ungueltige Anfrage.' }); return; }
      if (found.methodNotAllowed) { sendJson(res, 405, { message: 'Methode nicht erlaubt.' }); return; }

      const { user, session } = await authenticate(req);
      if (found.route.opts.auth && !user) { sendJson(res, 401, { message: 'Bitte melde dich an.', code: 'AUTH_REQUIRED' }); return; }

      // Neutrale Konten (Geschaefts-/Praesenzkonten ohne Identitaet): keine privaten Kontakte, Gruppen, Anrufe oder Pictures.
      // So bleibt die Trennung von Maennern und Frauen auch mit neutralen Konten erhalten. Lesen (GET) bleibt moeglich, ausser bei Pictures.
      if (user && user.gender === 'neutral' && NEUTRAL_BLOCKED.test(pathname) && (req.method !== 'GET' || /^\/api\/pictures(\/|$)/.test(pathname)) && !/^\/api\/chats\/unread/.test(pathname)) {
        sendJson(res, 403, { message: 'Neutrale Konten sind für Unternehmen und Beiträge gedacht. Private Nachrichten, Gruppen, Freundschaften, Anrufe und A.O. Pictures sind hier nicht verfügbar.', code: 'NEUTRAL_RESTRICTED' });
        return;
      }

      // Unbestaetigte E-Mail-Konten duerfen lesen, aber nichts veroeffentlichen, bis die Adresse bestaetigt ist
      if (user && user.emailVerified === false && mailEnabled() && !['GET', 'HEAD'].includes(req.method) && !UNVERIFIED_OK.some((re) => re.test(pathname))) {
        sendJson(res, 403, { message: 'Bitte bestätige zuerst deine E-Mail-Adresse (Link in der E-Mail, die wir dir geschickt haben).', code: 'EMAIL_UNVERIFIED' });
        return;
      }

      // Ohne bestaetigte Telefonnummer darf niemand etwas veroeffentlichen oder senden (Lesen bleibt moeglich)
      if (user && phoneRequired() && !user.phoneVerifiedAt && !['GET', 'HEAD'].includes(req.method) && !UNVERIFIED_OK.some((re) => re.test(pathname))) {
        sendJson(res, 403, { message: 'Bitte bestätige zuerst deine Telefonnummer.', code: 'PHONE_REQUIRED' });
        return;
      }

      const ctx = {
        req, res, db, storage, config, user: user || null, session: session || null,
        params: found.params, query: Object.fromEntries(url.searchParams), ip: clientIp(req), body: {}
      };
      if (!found.route.opts.rawBody && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) ctx.body = cleanFaces(await readJson(req));
      const result = await found.route.handler(ctx);
      if (!res.headersSent) sendJson(res, 200, result === undefined ? { ok: true } : result);
    } catch (err) {
      if (res.headersSent) { res.end(); return; }
      if (err instanceof HttpError) {
        sendJson(res, err.status, { message: err.message, ...(err.extra || {}) });
      } else {
        console.error('Serverfehler:', err);
        recordServerError(err, req.method + ' ' + String(req.url || '').split('?')[0]);
        sendJson(res, 500, { message: 'Interner Serverfehler. Bitte spaeter erneut versuchen.' });
      }
    }
  });

  // Schutz vor langsamen/haengenden Verbindungen (Slowloris) und uebergrossen Kopfzeilen
  server.headersTimeout = 20000;
  server.requestTimeout = 15 * 60 * 1000;   // Uploads im lokalen Modus koennen laenger dauern
  server.keepAliveTimeout = 65000;
  server.maxHeadersCount = 60;
  server.listen(PORT, () => console.log(`A.O. API laeuft auf Port ${PORT}`));
  return server;
}

process.on('unhandledRejection', (e) => { console.error('Unbehandelte Zusage:', e); recordServerError(e, 'unhandledRejection'); });
process.on('uncaughtException', (e) => { console.error('Unbehandelter Fehler:', e); recordServerError(e, 'uncaughtException'); setTimeout(() => process.exit(1), 800); });
main().catch((err) => {
  console.error('Start fehlgeschlagen:', err);
  process.exit(1);
});
