// ─────────────────────────────────────────────────────────────
//  Profile, Einstellungen, Folgen, Blockieren, Benachrichtigungen,
//  Datenexport und Konto loeschen
// ─────────────────────────────────────────────────────────────
import { purgeUserPictures } from './api-pictures.js';
import { purgeJobData } from './api-jobs.js';
import { isOwner, isMod, releaseOwner } from './api-admin.js';
import { now, newId, fail, str, rateLimit, intParam, checkPasswordAsync } from './core.js';
import { requestParentConsent } from './api-auth.js';
import { mailEnabled, sendMail, siteUrl, jobMailHtml } from './mailer.js';
import { syncMainGroup } from './maingroups.js';
import { userCard, privateUser, mergeSettings, sanitizeSettings, isOnline, USERNAME_RE, searchRegex, MIN_AGE, PARENT_AGE, parseBirthDate, usernameReserved } from './model.js';

const GENDER_VERSION = process.env.GENDER_VERSION || '2026-12-04-reset1';   // gleich zu GENDER_RESET im Browser (js/gender.js)

// ── Benachrichtigungen ──
export async function notify(db, recipientId, type, actor, data = {}) {
  if (!recipientId || (actor && recipientId === actor._id)) return;
  const recipient = await db.collection('users').findOne({ _id: recipientId }, { projection: { settings: 1, blockedIds: 1 } });
  if (!recipient) return;
  if (actor && (recipient.blockedIds || []).includes(actor._id)) return;
  const s = mergeSettings(recipient.settings).notifications;
  const allowed = { follow: s.followers, comment: s.comments, mention: s.mentions, like: s.likes }[type];
  if (allowed === false) return;
  await db.collection('notifications').insertOne({
    _id: newId(), userId: recipientId, type, actorId: actor ? actor._id : null, data, read: false, createdAt: now()
  });
  if (type === 'job' && s.jobsEmail !== false) mailJobNotice(db, recipientId, data).catch(() => {});
}

// Jobboerse: dieselbe Meldung zusaetzlich per E-Mail (nur wenn Versand eingerichtet, Adresse bestaetigt, Schalter an)
async function mailJobNotice(db, userId, data) {
  if (!mailEnabled() || !data || !data.text) return;
  const u = await db.collection('users').findOne({ _id: userId }, { projection: { email: 1, name: 1, emailVerified: 1, settings: 1, suspended: 1 } });
  if (!u || !u.email || u.emailVerified === false || u.suspended) return;
  const en = mergeSettings(u.settings).language === 'en';
  const link = siteUrl() + '/' + (data.link || '#/jobs');
  await sendMail({
    to: u.email,
    subject: (en ? 'Job board – ' : 'Jobbörse – ') + String(en ? data.textEn || data.text : data.text).slice(0, 90),
    html: jobMailHtml(u.name, en ? data.textEn || data.text : data.text, link, en),
    text: String(en ? data.textEn || data.text : data.text) + '\n' + link
  });
}

export async function loadUsersMap(db, ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const list = await db.collection('users').find({ _id: { $in: unique } }).toArray();
  return new Map(list.map((u) => [u._id, u]));
}

async function findUserByIdOrName(db, key) {
  const users = db.collection('users');
  return (await users.findOne({ _id: key })) || (await users.findOne({ usernameLower: String(key).toLowerCase().replace(/^@/, '') }));
}

export async function isFollowing(db, followerId, followingId) {
  if (!followerId || !followingId) return false;
  return !!(await db.collection('follows').findOne({ _id: followerId + ':' + followingId }));
}

// ── Familie: eine Frau gibt Maenner ihrer Familie frei (nur von der Frau ausgehend, der Mann muss annehmen) ──
export const familyLink = (db, womanId, manId) => db.collection('family_links').findOne({ womanId, manId });
export async function hasFamilyAccess(db, viewer, owner) {
  if (!viewer || !owner || owner.gender !== 'female' || viewer.gender !== 'male') return false;
  const l = await familyLink(db, owner._id, viewer._id);
  return !!l && l.status === 'accepted';
}
export async function removeFamilyBetween(db, x, y) {
  await db.collection('family_links').deleteMany({ $or: [{ womanId: x, manId: y }, { womanId: y, manId: x }] });
  await db.collection('notifications').deleteMany({ type: 'family-request', $or: [{ userId: x, actorId: y }, { userId: y, actorId: x }] });
}

// Darf der Betrachter die Inhalte dieses Profils sehen?
export async function canViewProfile(db, viewer, owner) {
  if (viewer && viewer._id === owner._id) return true;
  if (viewer && (isOwner(viewer) || isMod(viewer))) return true;   // Moderations-Team sieht alles
  if (viewer && (owner.blockedIds || []).includes(viewer._id)) return false;
  if (await hasFamilyAccess(db, viewer, owner)) return true;   // freigegebene Maenner der Familie sehen alles
  const vis = mergeSettings(owner.settings).privacy.profileVisibility;
  // Frauenprofile: fuer Maenner nur sichtbar, wenn die Frau ihr Profil ausdruecklich auf "oeffentlich" gestellt hat
  if (owner.gender === 'female' && viewer && (viewer.gender === 'male' || viewer.gender === 'neutral') && vis !== 'public') return false;
  if (vis === 'public') return true;
  if (vis === 'followers') return !!viewer && isFollowing(db, viewer._id, owner._id);
  return false;
}

// Familien-Beziehung fuer das Profil. Die Zahl der verbundenen Frauen sehen nur Frauen.
async function familyRelation(db, viewer, owner) {
  if (!viewer || viewer._id === owner._id) return null;
  if (viewer.gender === 'female' && owner.gender === 'male') {
    const l = await familyLink(db, viewer._id, owner._id);
    return { role: 'woman', status: !l ? 'none' : l.status === 'accepted' ? 'approved' : 'outgoing', womenCount: await db.collection('family_links').countDocuments({ manId: owner._id, status: 'accepted' }) };
  }
  if (viewer.gender === 'male' && owner.gender === 'female') {
    const l = await familyLink(db, owner._id, viewer._id);
    if (!l) return null;
    return { role: 'man', status: l.status === 'accepted' ? 'approved' : 'incoming' };
  }
  return null;
}

async function profileStats(db, userId, includePrivate, showLikes = false) {
  const query = { authorId: userId };
  if (!includePrivate) query.visibility = 'public';
  const list = await db.collection('videos').find(query, { projection: { kind: 1, format: 1, views: 1, adViews: 1, likes: 1 } }).toArray();
  const stats = { videos: 0, nasheeds: 0, views: 0, adViews: 0, likes: 0 };
  const tabs = { videos: 0, shorts: 0, nasheeds: 0 };
  list.forEach((v) => {
    if (v.kind === 'nasheed') stats.nasheeds++; else stats.videos++;
    stats.views += v.views || 0;
    stats.adViews += v.adViews || 0;
    stats.likes += v.likes || 0;
    if (v.kind === 'nasheed') tabs.nasheeds++;
    else if (v.kind === 'video' && v.format === 'short') tabs.shorts++;
    else if ((v.kind === 'video' || v.kind === 'image') && v.format !== 'short') tabs.videos++;
  });
  // Weitere Reiter: Bilder, Reposts, Likes (Likes nur, wenn sie sichtbar sind)
  const pq = { authorId: userId }; if (!includePrivate) { pq.visibility = 'public'; pq.womenOnly = { $ne: true }; }
  const count = async (col, q) => { try { const c = db.collection(col); return typeof c.countDocuments === 'function' ? await c.countDocuments(q) : (await c.find(q).toArray()).length; } catch { return 0; } };
  tabs.pictures = await count('pictures', pq);
  tabs.reposts = (await count('reposts', { userId })) + (await count('pic_reposts', { userId }));
  tabs.likes = includePrivate || showLikes ? await count('reactions', { userId, value: 1 }) : null;
  stats.tabs = tabs;
  return stats;
}

export function registerUserRoutes(r) {
  // Oeffentliches Profil (per ID oder @Benutzername)
  r.get('/api/users/:key', async (ctx) => {
    const { db, user: viewer, params } = ctx;
    if (params.key === 'me') fail(400, 'Bitte /api/auth/me verwenden.');
    const owner = await findUserByIdOrName(db, params.key);
    if (!owner) fail(404, 'Dieses Profil existiert nicht.');
    const isSelf = !!viewer && viewer._id === owner._id;
    const blockedByOwner = !!viewer && (owner.blockedIds || []).includes(viewer._id);
    const canView = await canViewProfile(db, viewer, owner);
    const settings = mergeSettings(owner.settings);
    return {
      profile: {
        ...userCard(owner),
        gender: owner.gender || null,
        bio: owner.bio || '',
        website: owner.website || '',
        location: owner.location || '',
        bannerUrl: owner.bannerUrl || '',
        createdAt: owner.createdAt,
        online: isOnline(owner),
        lastSeenAt: settings.privacy.showOnline ? owner.lastSeenAt : null,
        followersCount: owner.followersCount || 0,
        followingCount: owner.followingCount || 0,
        visibility: settings.privacy.profileVisibility,
        showLikes: settings.privacy.showLikes,
        stats: canView ? await profileStats(db, owner._id, isSelf, settings.privacy.showLikes !== false) : null
      },
      relation: {
        isSelf,
        canView,
        following: viewer ? await isFollowing(db, viewer._id, owner._id) : false,
        followsYou: viewer ? await isFollowing(db, owner._id, viewer._id) : false,
        blocked: !!viewer && (viewer.blockedIds || []).includes(owner._id),
        blockedByOwner,
        family: await familyRelation(db, viewer, owner)
      }
    };
  });

  // Eigenes Profil bearbeiten
  // Regeln: jede Person bestaetigt sie einmalig pro Konto (und erneut bei neuer Regel-Version)
  r.post('/api/users/me/rules', async (ctx) => {
    const { db, user, body } = ctx;
    const version = str(String(body.version || ''), { max: 40, field: 'Version' });
    if (!version) fail(400, 'Version fehlt.');
    if (body.accepted !== true) fail(400, 'Die Regeln muessen vollstaendig bestaetigt werden.');
    const at = now();
    await db.collection('users').updateOne({ _id: user._id }, { $set: { rulesVersion: version, rulesAcceptedAt: at } });
    return { ok: true, rulesVersion: version, rulesAcceptedAt: at };
  }, { auth: true });

  r.patch('/api/users/me', async (ctx) => {
    const { db, body, user, storage } = ctx;
    const set = {};
    if (body.name !== undefined) set.name = str(body.name, { max: 60, min: 1, field: 'Name' });
    if (body.username !== undefined) {
      const u = str(body.username, { max: 24, min: 3, field: 'Benutzername' }).replace(/^@/, '');
      if (!USERNAME_RE.test(u)) fail(400, 'Benutzername: 3–24 Zeichen, nur Buchstaben, Zahlen, Punkt und Unterstrich.');
      if (u.toLowerCase() !== user.usernameLower && usernameReserved(u, user._id)) fail(400, 'Dieser Benutzername ist reserviert.');
      rateLimit('uname:' + user._id, 6, 86400000);
      const taken = await db.collection('users').findOne({ usernameLower: u.toLowerCase(), _id: { $ne: user._id } });
      if (taken) fail(409, 'Dieser Benutzername ist bereits vergeben.');
      set.username = u;
      set.usernameLower = u.toLowerCase();
    }
    if (body.bio !== undefined) set.bio = str(body.bio, { max: 500, field: 'Bio' });
    if (body.website !== undefined) {
      const w = str(body.website, { max: 200, field: 'Webseite' });
      if (w && !/^https?:\/\/[^\s]+\.[^\s]+$/i.test(w)) fail(400, 'Webseite muss mit http:// oder https:// beginnen.');
      set.website = w;
    }
    if (body.location !== undefined) set.location = str(body.location, { max: 80, field: 'Ort' });
    if (body.gender !== undefined) {
      const g = ['male', 'female', 'neutral'].includes(body.gender) ? body.gender : null;   // neutral = Geschaefts-/Praesenzkonto ohne Identitaet
      // Aenderung nur erlaubt, solange das Geschlecht noch nicht in der aktuellen Version bestaetigt wurde.
      // Die Version bestimmt allein der Server (der Browser kann sich keine "neue Version" ausdenken).
      const locked = !!user.gender && user.genderVersion === GENDER_VERSION;
      if (g && !locked) {
        set.gender = g;
        set.genderVersion = GENDER_VERSION;
        if (g === 'female') {
          const cur = mergeSettings(user.settings);
          cur.privacy.profileVisibility = 'private';   // Frauen starten automatisch privat
          set.settings = cur;
        }
      }
    }
    for (const field of ['avatar', 'banner']) {
      const media = body[field];
      if (media === null) { set[field + 'Url'] = ''; set[field + 'PublicId'] = null; }
      else if (media) {
        storage.assertOwnMedia(media);
        set[field + 'Url'] = media.url;
        set[field + 'PublicId'] = media.publicId;
        if (user[field + 'PublicId'] && user[field + 'PublicId'] !== media.publicId) storage.destroy(user[field + 'PublicId'], 'image');
      }
    }
    if (Object.keys(set).length) await db.collection('users').updateOne({ _id: user._id }, { $set: set });
    const fresh = await db.collection('users').findOne({ _id: user._id });
    if (set.gender) await syncMainGroup(db, fresh);
    return { user: privateUser(fresh) };
  }, { auth: true });

  // Geburtsdatum nachtragen (Google-Konten und aeltere Konten) – nur einmal moeglich
  r.put('/api/users/me/birthdate', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('bd:' + user._id, 10, 3600000);
    if (user.birthDate) fail(403, 'Das Geburtsdatum kann nicht mehr geändert werden.');
    const bd = parseBirthDate(body.birthDate);
    if (bd.error) fail(400, bd.error);
    if (bd.age < MIN_AGE) {
      await db.collection('users').updateOne({ _id: user._id }, { $set: { suspended: true, suspendReason: 'underage' } });
      await db.collection('sessions').deleteMany({ userId: user._id });
      fail(403, `Du musst mindestens ${MIN_AGE} Jahre alt sein, um A.O. zu nutzen. Dein Konto wurde gesperrt.`, { code: 'UNDERAGE' });
    }
    if (bd.age < PARENT_AGE) {
      const pe = String(body.parentEmail || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(pe) || pe === user.emailLower) fail(400, 'Bitte eine gültige E-Mail-Adresse der Eltern eingeben.', { code: 'PARENT_EMAIL' });
      if (!mailEnabled()) fail(503, 'Für Konten unter 16 Jahren ist gerade keine Zustimmung der Eltern möglich (E-Mail-Versand nicht eingerichtet).');
      await db.collection('users').updateOne({ _id: user._id }, { $set: { birthDate: bd.iso } });
      const ok = await requestParentConsent(db, { ...user, birthDate: bd.iso }, pe, body.language === 'en' ? 'en' : 'de');
      if (!ok) { await db.collection('users').updateOne({ _id: user._id }, { $unset: { birthDate: '' } }); fail(503, 'Die E-Mail an deine Eltern konnte nicht gesendet werden. Bitte prüfe die Adresse und versuche es später erneut.'); }
      await db.collection('sessions').deleteMany({ userId: user._id });
      return { pendingParent: true, parentEmail: pe };
    }
    await db.collection('users').updateOne({ _id: user._id }, { $set: { birthDate: bd.iso } });
    const fresh = await db.collection('users').findOne({ _id: user._id });
    return { user: privateUser(fresh) };
  }, { auth: true });

  r.put('/api/users/me/settings', async (ctx) => {
    const settings = sanitizeSettings(ctx.body.settings || {}, mergeSettings(ctx.user.settings));
    if (settings.appearance && settings.appearance.color === 'gold' && ctx.user.plan !== 'gold') settings.appearance.color = 'purple';   // Gold-Farbe nur mit Gold A.O.
    await ctx.db.collection('users').updateOne({ _id: ctx.user._id }, { $set: { settings } });
    return { settings };
  }, { auth: true });

  // Nutzersuche (fuer Suche und "Neuer Chat")
  r.get('/api/search/users', async (ctx) => {
    const q = String(ctx.query.q || '').trim().replace(/^@/, '').slice(0, 60);
    if (!q) return { users: [] };
    const max = Math.min(20, Math.max(1, parseInt(ctx.query.limit, 10) || 20));
    const viewerId = ctx.user ? ctx.user._id : null;
    const owner = !!(ctx.user && isOwner(ctx.user));
    const found = await ctx.db.collection('users').find({ $or: [{ name: searchRegex(q) }, { username: searchRegex(q) }] }).limit(300).toArray();
    // Treffer-Guete: genauer Name/Benutzername zuerst, dann Anfang, dann Wortanfang, dann enthalten
    const ql = q.toLowerCase();
    const rank = (u) => {
      const n = String(u.name || '').toLowerCase(), un = String(u.username || '').toLowerCase();
      if (un === ql || n === ql) return 0;
      if (un.startsWith(ql)) return 1;
      if (n.startsWith(ql)) return 2;
      if (n.split(/\s+/).some((w) => w.startsWith(ql))) return 3;
      return 4;
    };
    const list = found
      .filter((u) => u._id !== viewerId)
      .filter((u) => owner || mergeSettings(u.settings).privacy.showInSearch)
      .filter((u) => owner || !viewerId || !(u.blockedIds || []).includes(viewerId))
      .filter((u) => owner || !(ctx.user && (ctx.user.gender === 'male' || ctx.user.gender === 'neutral') && u.gender === 'female' && mergeSettings(u.settings).privacy.profileVisibility !== 'public'))
      .sort((a, b) => (rank(a) - rank(b)) || ((b.followersCount || 0) - (a.followersCount || 0)) || String(a.name || '').localeCompare(String(b.name || '')))
      .slice(0, max);
    return { users: list.map((u) => ({ ...userCard(u), ...(owner ? { gender: u.gender || null } : {}), online: isOnline(u), followersCount: u.followersCount || 0 })) };
  });

  // Folgen / Entfolgen
  r.post('/api/users/:id/follow', async (ctx) => {
    const { db, user, params } = ctx;
    rateLimit('follow:' + user._id, 60, 60000);
    if (params.id === user._id) fail(400, 'Du kannst dir nicht selbst folgen.');
    const target = await db.collection('users').findOne({ _id: params.id });
    if (!target) fail(404, 'Nutzer nicht gefunden.');
    if ((target.blockedIds || []).includes(user._id) || (user.blockedIds || []).includes(target._id)) fail(403, 'Folgen ist nicht moeglich.');
    if ((user.gender === 'male' || user.gender === 'neutral') && target.gender === 'female' && mergeSettings(target.settings).privacy.profileVisibility !== 'public') fail(403, 'Dieses Profil ist privat.');
    const key = user._id + ':' + target._id;
    if (!(await db.collection('follows').findOne({ _id: key }))) {
      await db.collection('follows').insertOne({ _id: key, followerId: user._id, followingId: target._id, createdAt: now() });
      await db.collection('users').updateOne({ _id: target._id }, { $inc: { followersCount: 1 } });
      await db.collection('users').updateOne({ _id: user._id }, { $inc: { followingCount: 1 } });
      await notify(db, target._id, 'follow', user);
    }
    const fresh = await db.collection('users').findOne({ _id: target._id }, { projection: { followersCount: 1 } });
    return { following: true, followersCount: fresh.followersCount || 0 };
  }, { auth: true });

  r.delete('/api/users/:id/follow', async (ctx) => {
    const { db, user, params } = ctx;
    const res = await db.collection('follows').deleteOne({ _id: user._id + ':' + params.id });
    if (res.deletedCount) {
      await db.collection('users').updateOne({ _id: params.id }, { $inc: { followersCount: -1 } });
      await db.collection('users').updateOne({ _id: user._id }, { $inc: { followingCount: -1 } });
    }
    const fresh = await db.collection('users').findOne({ _id: params.id }, { projection: { followersCount: 1 } });
    return { following: false, followersCount: fresh ? Math.max(0, fresh.followersCount || 0) : 0 };
  }, { auth: true });

  r.get('/api/users/:id/followers', async (ctx) => listFollows(ctx, 'followers'));
  r.get('/api/users/:id/following', async (ctx) => listFollows(ctx, 'following'));

  // Blockieren
  r.post('/api/users/:id/block', async (ctx) => {
    const { db, user, params } = ctx;
    if (params.id === user._id) fail(400, 'Du kannst dich nicht selbst blockieren.');
    const target = await db.collection('users').findOne({ _id: params.id }, { projection: { _id: 1 } });
    if (!target) fail(404, 'Nutzer nicht gefunden.');
    await db.collection('users').updateOne({ _id: user._id }, { $addToSet: { blockedIds: params.id } });
    await db.collection('blocks').updateOne({ _id: user._id + ':' + params.id },
      { $set: { blockerId: user._id, blockedId: params.id, createdAt: now() } }, { upsert: true });
    await removeFamilyBetween(db, user._id, params.id);
    // Gegenseitiges Folgen aufheben
    for (const [a, b] of [[user._id, params.id], [params.id, user._id]]) {
      const del = await db.collection('follows').deleteOne({ _id: a + ':' + b });
      if (del.deletedCount) {
        await db.collection('users').updateOne({ _id: b }, { $inc: { followersCount: -1 } });
        await db.collection('users').updateOne({ _id: a }, { $inc: { followingCount: -1 } });
      }
    }
    return { blocked: true };
  }, { auth: true });

  r.delete('/api/users/:id/block', async (ctx) => {
    await ctx.db.collection('users').updateOne({ _id: ctx.user._id }, { $pull: { blockedIds: ctx.params.id } });
    await ctx.db.collection('blocks').deleteOne({ _id: ctx.user._id + ':' + ctx.params.id });
    return { blocked: false };
  }, { auth: true });

  r.get('/api/me/blocked', async (ctx) => {
    const rows = await ctx.db.collection('blocks').find({ blockerId: ctx.user._id }).sort({ createdAt: -1 }).toArray();
    const map = await loadUsersMap(ctx.db, rows.map((b) => b.blockedId));
    return { users: rows.map((b) => ({ ...userCard(map.get(b.blockedId)), id: b.blockedId, blockedAt: b.createdAt })) };
  }, { auth: true });

  // Benachrichtigungen
  r.get('/api/notifications', async (ctx) => {
    const { db, user } = ctx;
    const list = await db.collection('notifications').find({ userId: user._id }).sort({ createdAt: -1 }).limit(50).toArray();
    const actors = await loadUsersMap(db, list.map((n) => n.actorId));
    const unread = await db.collection('notifications').countDocuments({ userId: user._id, read: false });
    return {
      unread,
      notifications: list.map((n) => ({ id: n._id, type: n.type, read: n.read, createdAt: n.createdAt, data: n.data, actor: n.actorId ? userCard(actors.get(n.actorId)) : null }))
    };
  }, { auth: true });

  r.post('/api/notifications/read', async (ctx) => {
    await ctx.db.collection('notifications').updateMany({ userId: ctx.user._id, read: false }, { $set: { read: true } });
    return { ok: true };
  }, { auth: true });

  // Wiedergabeverlauf
  r.get('/api/me/history', async (ctx) => {
    const { db, user } = ctx;
    const rows = await db.collection('views').find({ userId: user._id }).sort({ lastAt: -1 }).limit(60).toArray();
    return { videoIds: rows.map((r2) => r2.videoId), entries: rows.map((r2) => ({ videoId: r2.videoId, lastAt: r2.lastAt })) };
  }, { auth: true });

  r.delete('/api/me/history', async (ctx) => {
    await ctx.db.collection('views').updateMany({ userId: ctx.user._id }, { $set: { userId: null } });
    return { ok: true };
  }, { auth: true });

  // Datenexport (DSGVO Art. 15 und 20): alle Daten, die zu deinem Konto gehoeren
  r.get('/api/me/export', async (ctx) => {
    const { db, user } = ctx;
    rateLimit('export:' + user._id, 5, 600000);
    const uid = user._id;
    const lim = (c, q, sort = { createdAt: 1 }, n = 10000) => db.collection(c).find(q).sort(sort).limit(n).toArray();
    const [videos, comments, follows, followers, memberships, messages, reactions, views, blocks, notifs, sessions, reports, orders, wish] = await Promise.all([
      lim('videos', { authorId: uid }),
      lim('comments', { userId: uid }),
      lim('follows', { followerId: uid }),
      lim('follows', { followingId: uid }),
      lim('memberships', { userId: uid }),
      lim('messages', { senderId: uid }, { createdAt: 1 }, 20000),
      lim('reactions', { userId: uid }),
      lim('views', { userId: uid }, { lastAt: -1 }, 2000),
      lim('blocks', { blockerId: uid }),
      lim('notifications', { userId: uid }, { createdAt: -1 }, 500),
      lim('sessions', { userId: uid }, { lastSeenAt: -1 }, 100),
      lim('reports', { reporterId: uid }),
      lim('orders', { userId: uid }),
      db.collection('wishlists').find({ _id: uid }).toArray()
    ]);
    const acc = privateUser(user);
    const verif = await db.collection('verifications').findOne({ _id: uid }, { projection: { _id: 1, status: 1, createdAt: 1, decidedAt: 1 } });
    return {
      exportedAt: now(),
      hinweis: 'Auskunft nach Art. 15 und 20 DSGVO. Gespeicherte Ausweis- und Gesichtsfotos der Frauen-Verifizierung werden nach der Entscheidung gelöscht und sind deshalb nicht enthalten.',
      account: { ...acc, termsAcceptedAt: user.termsAcceptedAt || null, lastSeenAt: user.lastSeenAt || null },
      verification: verif ? { status: verif.status || 'open', createdAt: verif.createdAt || null, decidedAt: verif.decidedAt || null } : null,
      videos: videos.map((v) => ({ id: v._id, kind: v.kind, title: v.title, description: v.description, category: v.category, tags: v.tags, visibility: v.visibility, url: v.mediaUrl, views: v.views, adViews: v.adViews, createdAt: v.createdAt })),
      comments: comments.map((c) => ({ videoId: c.videoId, text: c.text, section: c.section || 'main', createdAt: c.createdAt })),
      reactions: reactions.map((x) => ({ videoId: x.videoId, value: x.value })),
      history: views.map((x) => ({ videoId: x.videoId, lastAt: x.lastAt })),
      following: follows.map((f) => f.followingId),
      followers: followers.map((f) => f.followerId),
      blocked: blocks.map((b) => b.blockedId),
      chats: memberships.map((m) => ({ chatId: m.chatId, role: m.role, joinedAt: m.joinedAt })),
      messages: messages.filter((m) => !m.deletedForAll).map((m) => ({ chatId: m.chatId, text: m.text, createdAt: m.createdAt })),
      notifications: notifs.map((n) => ({ type: n.type, createdAt: n.createdAt, read: !!n.read })),
      sessions: sessions.map((s2) => ({ device: s2.device, createdAt: s2.createdAt, lastSeenAt: s2.lastSeenAt })),
      reportsFiled: reports.map((x) => ({ type: x.type, reason: x.reason, createdAt: x.createdAt })),
      orders,
      wishlist: wish
    };
  }, { auth: true });

  // Konto endgueltig loeschen
  r.delete('/api/users/me', async (ctx) => {
    const { db, user, body, storage } = ctx;
    rateLimit('delacc:' + user._id, 8, 3600000);
    if (String(body.confirm || '').trim().toLowerCase() !== String(user.username).toLowerCase()) {
      fail(400, 'Zur Bestaetigung bitte deinen Benutzernamen eingeben.');
    }
    // Wer ein Passwort hat, muss es zur Bestaetigung eingeben (ein gestohlenes Anmelde-Token reicht nicht zum Loeschen)
    if (user.passwordHash && !(await checkPasswordAsync(String(body.password || '').slice(0, 200), user.passwordHash))) fail(401, 'Das Passwort ist falsch.');
    if (isOwner(user)) await releaseOwner(db);
    const videos = await db.collection('videos').find({ authorId: user._id }).toArray();
    for (const v of videos) {
      await storage.destroy(v.mediaPublicId, v.resourceType);
      if (v.thumbnailPublicId) await storage.destroy(v.thumbnailPublicId, 'image');
    }
    const videoIds = videos.map((v) => v._id);
    await purgeUserPictures(db, storage, user._id).catch(() => {});
    if (user.avatarPublicId) await storage.destroy(user.avatarPublicId, 'image');
    if (user.bannerPublicId) await storage.destroy(user.bannerPublicId, 'image');

    const follows = await db.collection('follows').find({ $or: [{ followerId: user._id }, { followingId: user._id }] }).toArray();
    for (const f of follows) {
      if (f.followerId === user._id) await db.collection('users').updateOne({ _id: f.followingId }, { $inc: { followersCount: -1 } });
      else await db.collection('users').updateOne({ _id: f.followerId }, { $inc: { followingCount: -1 } });
    }
    await Promise.all([
      db.collection('videos').deleteMany({ authorId: user._id }),
      db.collection('comments').deleteMany({ $or: [{ userId: user._id }, { videoId: { $in: videoIds } }] }),
      db.collection('reactions').deleteMany({ $or: [{ userId: user._id }, { videoId: { $in: videoIds } }] }),
      db.collection('views').deleteMany({ $or: [{ userId: user._id }, { videoId: { $in: videoIds } }] }),
      db.collection('adviews').deleteMany({ videoId: { $in: videoIds } }),
      db.collection('follows').deleteMany({ $or: [{ followerId: user._id }, { followingId: user._id }] }),
      db.collection('friendships').deleteMany({ $or: [{ a: user._id }, { b: user._id }] }),
      db.collection('blocks').deleteMany({ $or: [{ blockerId: user._id }, { blockedId: user._id }] }),
      db.collection('memberships').deleteMany({ userId: user._id }),
      db.collection('messages').updateMany({ senderId: user._id }, { $set: { deletedForAll: true, text: '' } }),
      db.collection('notifications').deleteMany({ $or: [{ userId: user._id }, { actorId: user._id }] }),
      db.collection('sessions').deleteMany({ userId: user._id }),
      db.collection('chats').updateMany({ ownerId: user._id }, { $set: { ownerId: null } }),
      db.collection('mail_tokens').deleteMany({ userId: user._id }),
      db.collection('carts').deleteMany({ _id: user._id }),
      db.collection('wishlists').deleteMany({ _id: user._id }),
      db.collection('productreviews').deleteMany({ userId: user._id }),
      db.collection('verifications').deleteMany({ _id: user._id }),
      purgeJobData(db, user._id, storage)
    ]);
    await db.collection('users').deleteOne({ _id: user._id });
    return { ok: true };
  }, { auth: true });
}

async function listFollows(ctx, which) {
  const { db, params, user } = ctx;
  const owner = await db.collection('users').findOne({ _id: params.id });
  if (!owner) fail(404, 'Nutzer nicht gefunden.');
  if (!(await canViewProfile(db, user, owner))) fail(403, 'Dieses Profil ist privat.');
  const field = which === 'followers' ? 'followingId' : 'followerId';
  const other = which === 'followers' ? 'followerId' : 'followingId';
  const rows = await db.collection('follows').find({ [field]: owner._id }).sort({ createdAt: -1 }).limit(intParam(ctx.query.limit, { min: 1, max: 200, fallback: 100 })).toArray();
  const map = await loadUsersMap(db, rows.map((f) => f[other]));
  return { users: rows.map((f) => map.get(f[other])).filter(Boolean).map((u) => ({ ...userCard(u), online: isOnline(u) })) };
}
