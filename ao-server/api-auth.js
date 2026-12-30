// ─────────────────────────────────────────────────────────────
//  Anmeldung: Google, E-Mail/Passwort, Sitzungen, Passwort
// ─────────────────────────────────────────────────────────────
import crypto from 'crypto';
import { now, newId, fail, signJwt, hashPasswordAsync, checkPasswordAsync, str, rateLimit } from './core.js';
import { verifyGoogleIdToken, verifyFirebasePhoneToken } from './google.js';
import { defaultSettings, privateUser, uniqueUsername, MIN_AGE, PARENT_AGE, parseBirthDate } from './model.js';
import { syncMainGroup } from './maingroups.js';
import { smsMode, normalizePhone, sendCode, checkCode } from './sms.js';
import { mailEnabled, sendMail, verifyMail, resetMail, parentMail } from './mailer.js';

const VERIFY_TTL = 48 * 3600 * 1000;
const RESET_TTL = 3600 * 1000;
const PARENT_TTL = 7 * 24 * 3600 * 1000;
const sha = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const mailLang = (body) => (body && body.language === 'en' ? 'en' : 'de');

// Einmal-Links per E-Mail: in der Datenbank steht nur der Hash, nicht der Link selbst
async function issueToken(db, userId, type, ttlMs) {
  const raw = crypto.randomBytes(32).toString('hex');
  await db.collection('mail_tokens').deleteMany({ userId, type });
  await db.collection('mail_tokens').insertOne({ _id: sha(raw), userId, type, createdAt: now(), expiresAt: new Date(Date.now() + ttlMs).toISOString() });
  return raw;
}

async function consumeToken(db, raw, type) {
  const row = await db.collection('mail_tokens').findOne({ _id: sha(raw), type });
  if (!row || row.expiresAt < now()) fail(400, 'Dieser Link ist abgelaufen oder ungültig. Bitte fordere einen neuen an.');
  await db.collection('mail_tokens').deleteOne({ _id: row._id });
  return row;
}

// Zustimmung der Eltern (13-15 Jahre): Link per E-Mail an die Eltern, Konto bleibt bis dahin gesperrt
export async function requestParentConsent(db, user, parentEmail, lang) {
  const token = await issueToken(db, user._id, 'parent', PARENT_TTL);
  const m = parentMail(user, token, lang);
  const ok = await sendMail({ to: parentEmail, ...m }).catch(() => false);
  if (ok) await db.collection('users').updateOne({ _id: user._id }, { $set: { parentConsent: { email: parentEmail, status: 'pending', sentAt: now() } } });
  return ok;
}

function checkParentEmail(body, ownEmail) {
  const pe = str(body.parentEmail, { max: 120, min: 3, field: 'E-Mail der Eltern' }).toLowerCase();
  if (!EMAIL_RE.test(pe)) fail(400, 'Bitte eine gültige E-Mail-Adresse der Eltern eingeben.');
  if (ownEmail && pe === ownEmail) fail(400, 'Die E-Mail-Adresse der Eltern muss sich von deiner eigenen unterscheiden.');
  return pe;
}

async function sendVerification(db, user, lang) {
  if (!user.email) return false;
  const token = await issueToken(db, user._id, 'verify', VERIFY_TTL);
  const m = verifyMail(user, token, lang);
  return sendMail({ to: user.email, ...m });
}

const TOKEN_TTL = 90 * 24 * 3600; // 90 Tage
const loginFails = new Map();
const MAX_SESSIONS = 25;           // aeltere Sitzungen werden beendet, damit Konten nicht unbegrenzt Sitzungen sammeln

// Haeufige Passwoerter (Auszug der am meisten benutzten) – diese werden abgelehnt
const COMMON_PASSWORDS = new Set(['password', 'passwort', '12345678', '123456789', '1234567890', 'qwertzui', 'qwertyui', 'qwerty123', 'abcd1234', 'password1', 'password123', 'passwort1', 'passwort123',
  'iloveyou', '11111111', '00000000', '87654321', 'letmein1', 'welcome1', 'admin123', 'administrator', 'football', 'baseball', 'monkey123', 'dragon123', 'sunshine', 'princess', 'master123', 'hallo1234', 'test1234', 'allahallah', 'bismillah', 'muhammad', 'ao123456', 'abc12345', 'aaaaaaaa', 'qazwsxedc', '1q2w3e4r', '1qaz2wsx', 'zaq12wsx', 'passw0rd', 'p@ssw0rd', 'p@ssword', 'changeme', 'trustno1']);
export function checkPasswordStrength(password, email = '') {
  const pw = String(password);
  const low = pw.toLowerCase();
  if (COMMON_PASSWORDS.has(low)) fail(400, 'Dieses Passwort ist zu bekannt und unsicher. Bitte wähle ein anderes.');
  if (/^(.)\1+$/.test(pw)) fail(400, 'Das Passwort darf nicht nur aus einem wiederholten Zeichen bestehen.');
  if (new Set(pw).size < 4) fail(400, 'Das Passwort ist zu einfach. Bitte verwende mehr verschiedene Zeichen.');
  const local = String(email).split('@')[0].toLowerCase();
  if (local.length >= 4 && low.includes(local)) fail(400, 'Das Passwort darf deine E-Mail-Adresse nicht enthalten.');
}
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
  if (user.parentConsent && user.parentConsent.status === 'pending') fail(403, 'Dein Konto wartet noch auf die Zustimmung deiner Eltern.', { code: 'PARENT_PENDING' });
  const device = describeDevice(req.headers['user-agent']);
  const session = { _id: newId(), userId: user._id, device: device.label, mobile: device.mobile, createdAt: now(), lastSeenAt: now() };
  await db.collection('sessions').insertOne(session);
  // Hoechstens MAX_SESSIONS Sitzungen pro Konto: die aeltesten werden beendet
  const mine = await db.collection('sessions').find({ userId: user._id }).sort({ lastSeenAt: -1 }).toArray();
  for (const old of mine.slice(MAX_SESSIONS)) await db.collection('sessions').deleteOne({ _id: old._id });
  const token = signJwt({ sub: user._id, sid: session._id }, config.jwtSecret, TOKEN_TTL);
  return { token, user: privateUser(user) };
}

// Neue Nutzer automatisch der Hauptgruppe hinzufuegen
async function joinMainGroup(db, user) {
  await syncMainGroup(db, user);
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
    emailVerified: fields.emailVerified !== false,
    birthDate: fields.birthDate || null,
    termsAcceptedAt: fields.termsAcceptedAt || null,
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
  await joinMainGroup(db, user);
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
      if (user && user.googleSub && user.googleSub !== g.sub) fail(409, 'Diese E-Mail-Adresse gehoert zu einem anderen Google-Konto.');
      if (user) {
        // Konto war nie per E-Mail bestaetigt: Ein Fremder koennte es mit dieser Adresse vorab angelegt haben ("Pre-Registration").
        // Darum werden das alte Passwort und alle Sitzungen verworfen, sobald die Adresse ueber Google bewiesen ist.
        const unproven = user.emailVerified === false && user.passwordHash;
        await users.updateOne({ _id: user._id }, { $set: { googleSub: g.sub, emailVerified: true, ...(unproven ? { passwordHash: null } : {}) } });
        if (unproven) await db.collection('sessions').deleteMany({ userId: user._id });
      }
    }
    if (!user) {
      user = await createUser(db, { name: g.name || g.email.split('@')[0], email: g.email, googleSub: g.sub, avatarUrl: g.picture, emailVerified: !!g.emailVerified, termsAcceptedAt: now() });
    } else {
      await joinMainGroup(db, user);
      user = await users.findOne({ _id: user._id });
    }
    return createSession(ctx, user);
  });

  // Registrierung mit E-Mail und Passwort
  r.post('/api/auth/register', async (ctx) => {
    const { db, body, ip } = ctx;
    rateLimit('auth:' + ip, 20, 60000);
    rateLimit('reg:' + ip, 12, 3600000);
    const email = str(body.email, { max: 120, min: 3, field: 'E-Mail' }).toLowerCase();
    if (!EMAIL_RE.test(email)) fail(400, 'Bitte eine gueltige E-Mail-Adresse eingeben.');
    const password = str(body.password, { max: 200, min: 8, field: 'Passwort', trim: false });
    checkPasswordStrength(password, email);
    const name = str(body.name || email.split('@')[0], { max: 60, min: 1, field: 'Name' });
    if (body.acceptTerms !== true) fail(400, 'Bitte akzeptiere die Nutzungsbedingungen und die Datenschutzerklärung.');
    const bd = parseBirthDate(body.birthDate);
    if (bd.error) fail(400, bd.error);
    if (bd.age < MIN_AGE) fail(403, `Du musst mindestens ${MIN_AGE} Jahre alt sein, um A.O. zu nutzen.`, { code: 'UNDERAGE' });
    if (await db.collection('users').findOne({ emailLower: email })) fail(409, 'Fuer diese E-Mail gibt es bereits ein Konto. Bitte anmelden.');
    const minor = bd.age < PARENT_AGE;
    const parentEmail = minor ? checkParentEmail(body, email) : null;
    if (minor && !mailEnabled()) fail(503, 'Für Konten unter 16 Jahren ist gerade keine Zustimmung der Eltern möglich (E-Mail-Versand nicht eingerichtet).');
    const user = await createUser(db, { name, email, passwordHash: await hashPasswordAsync(password), emailVerified: false, birthDate: bd.iso, termsAcceptedAt: now() });
    if (minor) {
      const ok = await requestParentConsent(db, user, parentEmail, mailLang(body));
      if (!ok) {
        await db.collection('users').deleteOne({ _id: user._id });
        await db.collection('memberships').deleteMany({ userId: user._id });
        fail(503, 'Die E-Mail an deine Eltern konnte nicht gesendet werden. Bitte prüfe die Adresse und versuche es später erneut.');
      }
      return { pendingParent: true, parentEmail };
    }
    if (mailEnabled()) {
      const sent = await sendVerification(db, user, mailLang(body)).catch(() => false);
      if (!sent) {
        // Der E-Mail-Dienst streikt (z. B. falscher Schluessel, Absender-Domain nicht freigeschaltet): niemanden aussperren
        console.warn('Bestaetigungsmail konnte nicht gesendet werden – Konto wird ohne Bestaetigung freigeschaltet:', user.emailLower);
        await db.collection('users').updateOne({ _id: user._id }, { $set: { emailVerified: true } });
        user.emailVerified = true;
      }
    }
    return createSession(ctx, user);
  });

  // Anmeldung mit E-Mail und Passwort
  r.post('/api/auth/login', async (ctx) => {
    const { db, body, ip } = ctx;
    rateLimit('auth:' + ip, 20, 60000);
    const email = str(body.email, { max: 120, field: 'E-Mail' }).toLowerCase();
    // Sperre gegen Passwort-Raten pro Konto (unabhaengig von der IP): nach 8 Fehlversuchen 15 Minuten Pause
    const lockKey = 'login:' + email;
    const lock = loginFails.get(lockKey);
    if (lock && lock.until > Date.now()) fail(429, 'Zu viele falsche Anmeldeversuche. Bitte warte etwa 15 Minuten oder setze dein Passwort zurück.');
    const user = await db.collection('users').findOne({ emailLower: email });
    const pwOk = await checkPasswordAsync(String(body.password || '').slice(0, 200), user ? user.passwordHash : null);
    if (!user || !pwOk) {
      const f = loginFails.get(lockKey) || { n: 0, until: 0 };
      f.n = f.until && f.until < Date.now() ? 1 : f.n + 1;
      if (f.n >= 8) { f.until = Date.now() + 15 * 60 * 1000; f.n = 0; }
      loginFails.set(lockKey, f);
      if (loginFails.size > 50000) loginFails.delete(loginFails.keys().next().value);
      fail(401, 'E-Mail oder Passwort ist falsch.');
    }
    loginFails.delete(lockKey);
    await joinMainGroup(db, user);
    return createSession(ctx, user);
  });

  // Eltern: Anfrage ansehen / entscheiden (Link aus der E-Mail)
  r.post('/api/auth/parent-info', async (ctx) => {
    const { db, body, ip } = ctx;
    rateLimit('parent-ip:' + ip, 30, 600000);
    const row = await db.collection('mail_tokens').findOne({ _id: sha(body.token), type: 'parent' });
    if (!row || row.expiresAt < now()) fail(400, 'Dieser Link ist abgelaufen oder ungültig. Bitte fordere einen neuen an.');
    const u = await db.collection('users').findOne({ _id: row.userId });
    if (!u) fail(400, 'Dieser Link ist abgelaufen oder ungültig. Bitte fordere einen neuen an.');
    return { name: u.name };
  });

  r.post('/api/auth/parent-consent', async (ctx) => {
    const { db, body, ip } = ctx;
    rateLimit('parent-ip:' + ip, 20, 600000);
    const row = await consumeToken(db, body.token, 'parent');
    const u = await db.collection('users').findOne({ _id: row.userId });
    if (!u) fail(400, 'Dieser Link ist abgelaufen oder ungültig. Bitte fordere einen neuen an.');
    if (body.approve === true) {
      await db.collection('users').updateOne({ _id: u._id }, { $set: { 'parentConsent.status': 'approved', 'parentConsent.at': now() } });
      if (mailEnabled()) sendVerification(db, u, mailLang(body)).catch(() => {});
      return { ok: true, approved: true };
    }
    await db.collection('users').deleteOne({ _id: u._id });
    await db.collection('memberships').deleteMany({ userId: u._id });
    await db.collection('sessions').deleteMany({ userId: u._id });
    return { ok: true, approved: false };
  });

  // Neuer Link an die Eltern (z. B. abgelaufen)
  r.post('/api/auth/parent-resend', async (ctx) => {
    const { db, body, ip } = ctx;
    rateLimit('parent-resend:' + ip, 5, 3600000);
    const email = str(body.email, { max: 120, field: 'E-Mail' }).toLowerCase();
    const u = await db.collection('users').findOne({ emailLower: email });
    if (u && u.parentConsent && u.parentConsent.status === 'pending' && await checkPasswordAsync(String(body.password || ''), u.passwordHash)) {
      await requestParentConsent(db, u, u.parentConsent.email, mailLang(body));
    }
    return { ok: true };
  });

  // Oeffentliche Angaben fuer die Anmeldemasken
  r.get('/api/auth/config', async () => ({ mail: mailEnabled(), minAge: MIN_AGE, parentAge: PARENT_AGE }));

  // Passwort vergessen: schickt immer dieselbe Antwort (verraet nicht, ob die Adresse existiert)
  r.post('/api/auth/forgot', async (ctx) => {
    const { db, body, ip } = ctx;
    rateLimit('forgot-ip:' + ip, 10, 600000);
    const email = str(body.email, { max: 120, min: 3, field: 'E-Mail' }).toLowerCase();
    if (!EMAIL_RE.test(email)) fail(400, 'Bitte eine gueltige E-Mail-Adresse eingeben.');
    if (!mailEnabled()) fail(503, 'Der E-Mail-Versand ist noch nicht eingerichtet. Bitte wende dich an den Support.');
    rateLimit('forgot:' + email, 3, 3600000);
    const user = await db.collection('users').findOne({ emailLower: email });
    if (user && !user.suspended) {
      const token = await issueToken(db, user._id, 'reset', RESET_TTL);
      await sendMail({ to: user.email, ...resetMail(user, token, mailLang(body)) });
    }
    return { ok: true };
  });

  r.post('/api/auth/reset', async (ctx) => {
    const { db, body, ip } = ctx;
    rateLimit('reset-ip:' + ip, 15, 600000);
    const password = str(body.password, { max: 200, min: 8, field: 'Passwort', trim: false });
    checkPasswordStrength(password);
    const row = await consumeToken(db, body.token, 'reset');
    // Wer den Link aus dem Postfach nutzt, hat die Adresse bewiesen
    await db.collection('users').updateOne({ _id: row.userId }, { $set: { passwordHash: await hashPasswordAsync(password), emailVerified: true } });
    await db.collection('sessions').deleteMany({ userId: row.userId });
    return { ok: true };
  });

  r.post('/api/auth/verify-email', async (ctx) => {
    const { db, body, ip } = ctx;
    rateLimit('verify-ip:' + ip, 20, 600000);
    const row = await consumeToken(db, body.token, 'verify');
    await db.collection('users').updateOne({ _id: row.userId }, { $set: { emailVerified: true } });
    return { ok: true };
  });

  r.post('/api/auth/resend-verification', async (ctx) => {
    const { db, user, body } = ctx;
    if (user.emailVerified !== false) return { ok: true, already: true };
    if (!mailEnabled()) fail(503, 'Der E-Mail-Versand ist noch nicht eingerichtet. Bitte wende dich an den Support.');
    rateLimit('rv:' + user._id, 3, 3600000);
    const sent = await sendVerification(db, user, mailLang(body));
    if (!sent) fail(502, 'Die E-Mail konnte nicht gesendet werden. Bitte versuche es später erneut.');
    return { ok: true };
  }, { auth: true });

  r.get('/api/auth/me', async (ctx) => ({ user: privateUser(ctx.user) }), { auth: true });

  // Telefonnummer bestaetigen (Pflicht fuer jedes Konto, sobald ein SMS-Anbieter eingerichtet ist)
  r.post('/api/auth/phone/send', async (ctx) => {
    const { db, user, body } = ctx;
    if (smsMode() === 'off' || smsMode() === 'firebase') fail(503, 'Die Telefon-Bestätigung ist noch nicht eingerichtet.');
    if (user.phoneVerifiedAt) fail(400, 'Deine Nummer ist schon bestätigt.');
    const phone = normalizePhone(body.phone);
    if (!phone) fail(400, 'Bitte gib die Nummer mit Ländervorwahl ein, zum Beispiel +49 151 2345678.');
    rateLimit('phone:' + user._id, 6, 3600000);
    rateLimit('phoneip:' + ctx.ip, 20, 3600000);
    const taken = await db.collection('users').findOne({ phone, phoneVerifiedAt: { $exists: true, $ne: null }, _id: { $ne: user._id } });
    if (taken) fail(409, 'Diese Nummer ist schon bei einem anderen Konto bestätigt.');
    const last = await db.collection('phone_codes').findOne({ _id: user._id });
    if (last && last.sentAt && Date.now() - Date.parse(last.sentAt) < 30000) fail(429, 'Bitte warte kurz, bevor du einen neuen Code anforderst.');
    try { await sendCode(db, user._id, phone); } catch (e) { console.error('SMS-Versand fehlgeschlagen:', e.twilioStatus, e.twilioCode); fail(502, 'Die SMS konnte nicht gesendet werden. Prüfe die Nummer und versuche es erneut.'); }
    return { ok: true, resendAfter: 30 };
  }, { auth: true });

  // Firebase-Weg: Der Browser hat Code-Versand und Pruefung mit Firebase erledigt, hier wird nur das Token geprueft
  r.post('/api/auth/phone/firebase', async (ctx) => {
    const { db, user, body } = ctx;
    if (smsMode() !== 'firebase') fail(503, 'Die Telefon-Bestätigung ist noch nicht eingerichtet.');
    if (user.phoneVerifiedAt) fail(400, 'Deine Nummer ist schon bestätigt.');
    rateLimit('phonefb:' + user._id, 15, 3600000);
    const phone = await verifyFirebasePhoneToken(body.idToken, process.env.FIREBASE_PROJECT_ID);
    const taken = await db.collection('users').findOne({ phone, phoneVerifiedAt: { $exists: true, $ne: null }, _id: { $ne: user._id } });
    if (taken) fail(409, 'Diese Nummer ist schon bei einem anderen Konto bestätigt.');
    const at = now();
    await db.collection('users').updateOne({ _id: user._id }, { $set: { phone, phoneVerifiedAt: at, updatedAt: at } });
    return { ok: true, user: privateUser({ ...user, phone, phoneVerifiedAt: at }) };
  }, { auth: true });

  r.post('/api/auth/phone/verify', async (ctx) => {
    const { db, user, body } = ctx;
    if (smsMode() === 'off') fail(503, 'Die Telefon-Bestätigung ist noch nicht eingerichtet.');
    const phone = normalizePhone(body.phone);
    const code = String(body.code || '').replace(/\D/g, '');
    if (!phone || code.length < 4 || code.length > 8) fail(400, 'Bitte gib den Code aus der SMS ein.');
    rateLimit('phonev:' + user._id, 15, 3600000);
    const ok = await checkCode(db, user._id, phone, code);
    if (!ok) fail(400, 'Der Code ist falsch oder abgelaufen.');
    const taken = await db.collection('users').findOne({ phone, phoneVerifiedAt: { $exists: true, $ne: null }, _id: { $ne: user._id } });
    if (taken) fail(409, 'Diese Nummer ist schon bei einem anderen Konto bestätigt.');
    const at = now();
    await db.collection('users').updateOne({ _id: user._id }, { $set: { phone, phoneVerifiedAt: at, updatedAt: at } });
    return { ok: true, user: privateUser({ ...user, phone, phoneVerifiedAt: at }) };
  }, { auth: true });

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
    if (user.passwordHash && !(await checkPasswordAsync(String(body.current || '').slice(0, 200), user.passwordHash))) fail(401, 'Das aktuelle Passwort ist falsch.');
    checkPasswordStrength(next, user.email);
    await db.collection('users').updateOne({ _id: user._id }, { $set: { passwordHash: await hashPasswordAsync(next) } });
    // Alle anderen Sitzungen beenden – Sicherheitsstandard nach Passwortwechsel
    await db.collection('sessions').deleteMany({ userId: user._id, _id: { $ne: ctx.session._id } });
    return { ok: true };
  }, { auth: true });
}
