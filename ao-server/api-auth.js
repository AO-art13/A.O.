// ─────────────────────────────────────────────────────────────
//  Anmeldung: Google, E-Mail/Passwort, Sitzungen, Passwort
// ─────────────────────────────────────────────────────────────
import { now, newId, fail, signJwt, hashPassword, checkPassword, str, rateLimit } from './core.js';
import { verifyGoogleIdToken } from './google.js';
import { defaultSettings, privateUser, uniqueUsername } from './model.js';

const TOKEN_TTL = 90 * 24 * 3600; // 90 Tage
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function describeDevice(ua) {
  ua = String(ua || '');
  const os = /Windows/i.test(ua) ? 'Windows' : /Android/i.test(ua) ? 'Android' : /iPhone|iPad/i.test(ua) ? 'iOS'
    : /Mac OS/i.test(ua) ? 'macOS' : /Linux/i.test(ua) ? 'Linux' : 'Unbekanntes System';
  const browser = /Edg\//i.test(ua) ? 'Edge' : /OPR\//i.test(ua) ? 'Opera' : /Chrome\//i.test(ua) ? 'Chrome'
    : /Firefox\//i.test(ua) ? 'Firefox' : /Safari\//i.test(ua) ? 'Safari' : 'Browser';
  const mobile = /Mobile|Android|iPhone/i.test(ua);
  return { label: `${os} · ${browser}`, mobile };
}

async function createSession(ctx, user) {
  const { db, config, req } = ctx;
  if (user.suspended) fail(403, 'Dieses Konto wurde gesperrt.');
  const device = describeDevice(req.headers['user-agent']);
  const session = { _id: newId(), userId: user._id, device: device.label, mobile: device.mobile, createdAt: now(), lastSeenAt: now() };
  await db.collection('sessions').insertOne(session);
  const token = signJwt({ sub: user._id, sid: session._id }, config.jwtSecret, TOKEN_TTL);
  return { token, user: privateUser(user) };
}

// Neue Nutzer automatisch der Hauptgruppe hinzufuegen
async function joinMainGroup(db, userId) {
  const exists = await db.collection('memberships').findOne({ chatId: 'main', userId });
  if (!exists) {
    await db.collection('memberships').insertOne({
      _id: newId(), chatId: 'main', userId, role: 'member', joinedAt: now(), lastReadAt: now(),
      muted: false, archived: false, pinned: false, markedUnread: false, clearedAt: null
    });
  }
}

async function createUser(db, fields) {
  const username = await uniqueUsername(db, fields.name || (fields.email || '').split('@')[0]);
  const user = {
    _id: newId(),
    name: fields.name || username,
    username,
    usernameLower: username.toLowerCase(),
    email: fields.email || '',
    emailLower: (fields.email || '').toLowerCase(),
    googleSub: fields.googleSub || null,
    passwordHash: fields.passwordHash || null,
    avatarUrl: fields.avatarUrl || '',
    bannerUrl: '',
    bio: '',
    website: '',
    location: '',
    gender: null,
    settings: defaultSettings(),
    blockedIds: [],
    followersCount: 0,
    followingCount: 0,
    createdAt: now(),
    lastSeenAt: now()
  };
  await db.collection('users').insertOne(user);
  await joinMainGroup(db, user._id);
  return user;
}

export function registerAuthRoutes(r) {
  // Anmeldung mit Google
  r.post('/api/auth/google', async (ctx) => {
    const { db, body, config, ip } = ctx;
    rateLimit('auth:' + ip, 30, 60000);
    const g = await verifyGoogleIdToken(body.idToken, config.googleClientId);
    const users = db.collection('users');
    let user = await users.findOne({ googleSub: g.sub });
    if (!user && g.email && g.emailVerified) {
      // Bestehendes E-Mail-Konto mit Google verknuepfen
      user = await users.findOne({ emailLower: g.email });
      if (user) await users.updateOne({ _id: user._id }, { $set: { googleSub: g.sub } });
    }
    if (!user) {
      user = await createUser(db, { name: g.name || g.email.split('@')[0], email: g.email, googleSub: g.sub, avatarUrl: g.picture });
    } else {
      await joinMainGroup(db, user._id);
      user = await users.findOne({ _id: user._id });
    }
    return createSession(ctx, user);
  });

  // Registrierung mit E-Mail und Passwort
  r.post('/api/auth/register', async (ctx) => {
    const { db, body, ip } = ctx;
    rateLimit('auth:' + ip, 20, 60000);
    const email = str(body.email, { max: 120, min: 3, field: 'E-Mail' }).toLowerCase();
    if (!EMAIL_RE.test(email)) fail(400, 'Bitte eine gueltige E-Mail-Adresse eingeben.');
    const password = str(body.password, { max: 200, min: 8, field: 'Passwort', trim: false });
    const name = str(body.name || email.split('@')[0], { max: 60, min: 1, field: 'Name' });
    if (await db.collection('users').findOne({ emailLower: email })) fail(409, 'Fuer diese E-Mail gibt es bereits ein Konto. Bitte anmelden.');
    const user = await createUser(db, { name, email, passwordHash: hashPassword(password) });
    return createSession(ctx, user);
  });

  // Anmeldung mit E-Mail und Passwort
  r.post('/api/auth/login', async (ctx) => {
    const { db, body, ip } = ctx;
    rateLimit('auth:' + ip, 20, 60000);
    const email = str(body.email, { max: 120, field: 'E-Mail' }).toLowerCase();
    const user = await db.collection('users').findOne({ emailLower: email });
    if (!user || !checkPassword(String(body.password || ''), user.passwordHash)) {
      if (user && !user.passwordHash && user.googleSub) fail(401, 'Dieses Konto nutzt Google-Anmeldung. Bitte mit Google anmelden.');
      fail(401, 'E-Mail oder Passwort ist falsch.');
    }
    await joinMainGroup(db, user._id);
    return createSession(ctx, user);
  });

  r.get('/api/auth/me', async (ctx) => ({ user: privateUser(ctx.user) }), { auth: true });

  r.post('/api/auth/logout', async (ctx) => {
    await ctx.db.collection('sessions').deleteOne({ _id: ctx.session._id });
    return { ok: true };
  }, { auth: true });

  r.post('/api/auth/logout-all', async (ctx) => {
    await ctx.db.collection('sessions').deleteMany({ userId: ctx.user._id, _id: { $ne: ctx.session._id } });
    return { ok: true };
  }, { auth: true });

  r.get('/api/auth/sessions', async (ctx) => {
    const list = await ctx.db.collection('sessions').find({ userId: ctx.user._id }).sort({ lastSeenAt: -1 }).toArray();
    return {
      sessions: list.map((s) => ({ id: s._id, device: s.device, mobile: !!s.mobile, createdAt: s.createdAt, lastSeenAt: s.lastSeenAt, current: s._id === ctx.session._id }))
    };
  }, { auth: true });

  r.delete('/api/auth/sessions/:id', async (ctx) => {
    if (ctx.params.id === ctx.session._id) fail(400, 'Die aktuelle Sitzung beendest du ueber „Abmelden“.');
    await ctx.db.collection('sessions').deleteOne({ _id: ctx.params.id, userId: ctx.user._id });
    return { ok: true };
  }, { auth: true });

  // Passwort aendern oder (bei Google-Konten) erstmals festlegen
  r.post('/api/auth/password', async (ctx) => {
    const { db, body, user } = ctx;
    rateLimit('pw:' + user._id, 10, 600000);
    const next = str(body.next, { max: 200, min: 8, field: 'Neues Passwort', trim: false });
    if (user.passwordHash && !checkPassword(String(body.current || ''), user.passwordHash)) fail(401, 'Das aktuelle Passwort ist falsch.');
    await db.collection('users').updateOne({ _id: user._id }, { $set: { passwordHash: hashPassword(next) } });
    // Alle anderen Sitzungen beenden – Sicherheitsstandard nach Passwortwechsel
    await db.collection('sessions').deleteMany({ userId: user._id, _id: { $ne: ctx.session._id } });
    return { ok: true };
  }, { auth: true });
}
