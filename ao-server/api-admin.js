// ─────────────────────────────────────────────────────────────
//  Owner-Kontrollzentrum: nur fuer den Betreiber (@berhanor).
//  Jede Route prueft SERVERSEITIG, ob der angemeldete Nutzer der
//  Owner ist. Das Widget im Browser ist nur Komfort, keine Sicherheit.
//  Owner-Benutzername ueberschreibbar mit der Umgebungsvariable OWNER_USERNAME.
// ─────────────────────────────────────────────────────────────
import { restrictionOf, systemMessage } from './api-chats.js';
import zlib from 'zlib';
import { removePicture, purgeUserPictures } from './api-pictures.js';
import { moderationNotice, EMERGENCY_STRIKES_FOR_BAN, EMERGENCY_BAN_MS } from './api-reports.js';
import { now, newId, fail, str, bool, intParam } from './core.js';
import { corsHeaders } from './core.js';
import { streamBackup } from './backup.js';
import { userCard, searchRegex, ONLINE_WINDOW_MS, ownerGuard } from './model.js';
import { removeFromWomenChats } from './api-verify.js';
import { purgeJobData } from './api-jobs.js';

const OWNER = String(process.env.OWNER_USERNAME || 'berhanor').toLowerCase();
// Der Betreiber wird an die Konto-ID gebunden (nicht nur an den Namen): Wer spaeter den Benutzernamen bekommt, wird dadurch nie Betreiber.
// Feste ID per OWNER_ID; sonst wird die ID beim ersten Start gemerkt (Sammlung "meta", Eintrag "owner").
let ownerDb = null;
export async function initOwner(db) {
  ownerDb = db;
  if (ownerGuard.id) return;
  const meta = await db.collection('meta').findOne({ _id: 'owner' });
  if (meta && meta.userId && await db.collection('users').findOne({ _id: meta.userId }, { projection: { _id: 1 } })) { ownerGuard.id = meta.userId; return; }
  const u = await db.collection('users').findOne({ usernameLower: OWNER }, { projection: { _id: 1 } });
  if (u) { ownerGuard.id = u._id; await db.collection('meta').updateOne({ _id: 'owner' }, { $set: { userId: u._id, at: now() } }, { upsert: true }); }
}
/** Konto des Betreibers wurde geloescht: Bindung loesen, damit sich der Betreiber neu anmelden kann */
export async function releaseOwner(db) {
  if (!process.env.OWNER_ID) ownerGuard.id = null;
  await db.collection('meta').deleteOne({ _id: 'owner' }).catch(() => {});
}
export const isOwner = (u) => {
  if (!u) return false;
  if (ownerGuard.id) return u._id === ownerGuard.id;
  // Noch keine feste Bindung (Betreiber hat sich noch nicht angemeldet): erster Treffer auf den Namen wird gebunden
  if (String(u.usernameLower || u.username || '').toLowerCase() !== OWNER) return false;
  ownerGuard.id = u._id;
  if (ownerDb) ownerDb.collection('meta').updateOne({ _id: 'owner' }, { $set: { userId: u._id, at: now() } }, { upsert: true }).catch(() => {});
  return true;
};

function owner(ctx) {
  if (!isOwner(ctx.user)) fail(403, 'Nur der Betreiber hat Zugriff.');
  return ctx.user;
}
// Moderation: Betreiber ODER vom Betreiber ernannte Moderator:innen (Rolle "moderator")
export const isMod = (u) => !!u && u.moderator === true && !u.suspended;
function staff(ctx) {
  if (!isOwner(ctx.user) && !isMod(ctx.user)) fail(403, 'Nur das Moderations-Team hat Zugriff.');
  return ctx.user;
}

async function logAction(db, user, action, target, extra = {}) {
  await db.collection('adminlog').insertOne({ _id: newId(), at: now(), by: user._id, action, target, ...extra }).catch(() => {});
}

async function purgeUser(ctx, userId) {
  const { db, storage } = ctx;
  const videos = await db.collection('videos').find({ authorId: userId }).toArray();
  for (const v of videos) {
    try { await storage.destroy(v.mediaPublicId, v.resourceType); if (v.thumbnailPublicId) await storage.destroy(v.thumbnailPublicId, 'image'); } catch {}
  }
  const ids = videos.map((v) => v._id);
  await purgeUserPictures(db, storage, userId).catch(() => {});
  await purgeJobData(db, userId, storage).catch(() => {});
  const follows = await db.collection('follows').find({ $or: [{ followerId: userId }, { followingId: userId }] }).toArray();
  for (const f of follows) {
    if (f.followerId === userId) await db.collection('users').updateOne({ _id: f.followingId }, { $inc: { followersCount: -1 } });
    else await db.collection('users').updateOne({ _id: f.followerId }, { $inc: { followingCount: -1 } });
  }
  await Promise.all([
    db.collection('videos').deleteMany({ authorId: userId }),
    db.collection('comments').deleteMany({ $or: [{ userId }, { videoId: { $in: ids } }] }),
    db.collection('reactions').deleteMany({ $or: [{ userId }, { videoId: { $in: ids } }] }),
    db.collection('views').deleteMany({ $or: [{ userId }, { videoId: { $in: ids } }] }),
    db.collection('adviews').deleteMany({ videoId: { $in: ids } }),
    db.collection('follows').deleteMany({ $or: [{ followerId: userId }, { followingId: userId }] }),
    db.collection('blocks').deleteMany({ $or: [{ blockerId: userId }, { blockedId: userId }] }),
    db.collection('memberships').deleteMany({ userId }),
    db.collection('messages').updateMany({ senderId: userId }, { $set: { deletedForAll: true, text: '' } }),
    db.collection('notifications').deleteMany({ $or: [{ userId }, { actorId: userId }] }),
    db.collection('sessions').deleteMany({ userId }),
    db.collection('chats').updateMany({ ownerId: userId }, { $set: { ownerId: null } }),
    db.collection('users').deleteOne({ _id: userId })
  ]);
}

export function registerAdminRoutes(r) {
  r.get('/api/admin/me', async (ctx) => ({ owner: isOwner(ctx.user), moderator: isMod(ctx.user) }), { auth: true });

  // Moderator:innen ernennen / entfernen (nur Betreiber)
  r.get('/api/admin/moderators', async (ctx) => {
    staff(ctx);
    const list = await ctx.db.collection('users').find({ moderator: true }).toArray();
    return { moderators: list.map((u) => ({ ...userCard(u), gender: u.gender || null })) };
  }, { auth: true });
  r.post('/api/admin/moderators', async (ctx) => {
    const me = owner(ctx); const { db, body } = ctx;
    const uname = String(body.username || '').replace(/^@/, '').trim().toLowerCase();
    const u = await db.collection('users').findOne({ usernameLower: uname });
    if (!u) fail(404, 'Nutzer:in nicht gefunden.');
    if (isOwner(u)) fail(400, 'Das ist der Betreiber.');
    const on = bool(body.on, true);
    await db.collection('users').updateOne({ _id: u._id }, { $set: { moderator: on } });
    await logAction(db, me, on ? 'moderator.add' : 'moderator.remove', u._id, { username: u.username });
    return { ok: true };
  }, { auth: true });

  r.get('/api/admin/overview', async (ctx) => {
    staff(ctx); const { db } = ctx;
    const c = (n, q = {}) => db.collection(n).countDocuments(q);
    const [users, videos, comments, chats, messages, suspended, openReports, underReview, pendingWomen, pendingPlans, pendingFamily] = await Promise.all([
      c('users'), c('videos'), c('comments'), c('chats'), c('messages'), c('users', { suspended: true }), c('reports', { status: 'open' }), c('videos', { underReview: true }),
      c('verifications', { status: 'pending' }), c('idverifications', { status: 'pending' }), c('family_requests', { status: 'open' })
    ]);
    const recent = await db.collection('users').find({}).sort({ createdAt: -1 }).limit(8).toArray();
    const bk = await db.collection('meta').findOne({ _id: 'backup' });
    const staffUsers = (await db.collection('users').find({ $or: [{ moderator: true }, { usernameLower: OWNER }] }).toArray()).filter((u) => isOwner(u) || u.moderator);
    const admins = staffUsers.map((u) => {
      const seen = u.lastSeenAt || null;
      return { ...userCard(u), owner: isOwner(u), online: !!seen && Date.now() - Date.parse(seen) < ONLINE_WINDOW_MS, lastSeenAt: seen };
    }).sort((a, b) => (b.owner - a.owner) || (b.online - a.online) || String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || '')));
    return { admins, counts: { users, videos, comments, chats, messages, suspended, openReports, underReview, pendingWomen, pendingPlans, pendingFamily }, recentUsers: recent.map(userCard), lastBackupAt: bk ? bk.at : null, dbKind: ctx.config.dbKind || '' };
  }, { auth: true });

  // Datensicherung herunterladen (gepackte Textdatei, nur Betreiber)
  r.get('/api/admin/backup', async (ctx) => {
    const me = owner(ctx);
    const { db, res } = ctx;
    const name = `ao-backup-${new Date().toISOString().slice(0, 10)}.ndjson.gz`;
    res.writeHead(200, { ...corsHeaders(res), 'Content-Type': 'application/gzip', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' });
    const gz = zlib.createGzip();
    gz.pipe(res);
    try {
      const rows = await streamBackup(db, gz);
      await db.collection('meta').updateOne({ _id: 'backup' }, { $set: { at: now(), rows } }, { upsert: true });
      await logAction(db, me, 'backup.download', String(rows));
    } catch (e) { console.error('Backup fehlgeschlagen:', e); }
    gz.end();
  }, { auth: true });

  // ── Frauen-Team (Pruefer-Rolle) und Verifizierungs-Verwaltung ──
  // Der Betreiber sieht NIE die Ausweis-/Gesichtsfotos. Er bestimmt nur, welche Frauen pruefen duerfen.
  r.get('/api/admin/verifiers', async (ctx) => {
    staff(ctx); const { db } = ctx;
    const list = await db.collection('users').find({ verifier: true }).toArray();
    const pending = await db.collection('verifications').countDocuments({ status: 'pending' });
    return { verifiers: list.map((u) => ({ ...userCard(u), gender: u.gender || null })), pending };
  }, { auth: true });

  r.post('/api/admin/verifiers', async (ctx) => {
    const me = owner(ctx); const { db, body } = ctx;
    const uname = String(body.username || '').replace(/^@/, '').trim().toLowerCase();
    const u = await db.collection('users').findOne({ usernameLower: uname });
    if (!u) fail(404, 'Nutzerin nicht gefunden.');
    const on = bool(body.on, true);
    if (on && u.gender !== 'female') fail(400, 'Nur Frauen koennen Pruefende sein (Geschlecht muss „weiblich“ sein).');
    await db.collection('users').updateOne({ _id: u._id }, { $set: { verifier: on } });
    await logAction(db, me, on ? 'verifier.add' : 'verifier.remove', u._id, { username: u.username });
    return { ok: true };
  }, { auth: true });

  // Verifizierung entziehen bzw. Sperre aufheben (ohne Bilder-Einsicht)
  r.post('/api/admin/users/:id/women', async (ctx) => {
    const me = owner(ctx); const { db, params, body } = ctx;
    const u = await db.collection('users').findOne({ _id: params.id });
    if (!u) fail(404, 'Nutzer nicht gefunden.');
    if (body.action === 'revoke') { await db.collection('users').updateOne({ _id: u._id }, { $set: { womenVerified: false } }); await removeFromWomenChats(db, u._id); }
    else if (body.action === 'unblock') await db.collection('users').updateOne({ _id: u._id }, { $set: { verifyBlocked: false } });
    else fail(400, 'Unbekannte Aktion.');
    await logAction(db, me, 'women.' + body.action, u._id, { username: u.username });
    return { ok: true };
  }, { auth: true });

  // ── Meldungen (Cockpit) ──
  r.get('/api/admin/reports', async (ctx) => {
    staff(ctx); const { db } = ctx;
    const rows = await db.collection('reports').find({ status: 'open' }).sort({ createdAt: -1 }).limit(500).toArray();
    const groups = new Map();
    for (const x of rows) {
      const k = x.type + ':' + x.targetId;
      const g = groups.get(k) || { type: x.type, targetId: x.targetId, reporters: new Set(), reasons: {}, notes: [], latestAt: x.createdAt, emergency: false };
      if (x.emergency || x.reason === 'emergency') g.emergency = true;
      g.reporters.add(x.reporterId); g.reasons[x.reason] = (g.reasons[x.reason] || 0) + 1; if (x.note && g.notes.length < 5) g.notes.push(x.note);
      groups.set(k, g);
    }
    const items = [];
    for (const g of groups.values()) {
      let target = null;
      if (g.type === 'video') { const v = await db.collection('videos').findOne({ _id: g.targetId }); if (v) { const a = await db.collection('users').findOne({ _id: v.authorId }); target = { title: v.title, kind: v.kind, visibility: v.visibility, underReview: !!v.underReview, mediaUrl: v.mediaUrl, thumbnailUrl: v.thumbnailUrl, author: userCard(a) }; } }
      if (g.type === 'comment') { const c = await db.collection('comments').findOne({ _id: g.targetId }); if (c) { const a = await db.collection('users').findOne({ _id: c.userId }); target = { text: c.text, voice: c.voice ? { url: c.voice.url, duration: c.voice.duration } : null, author: userCard(a) }; } }
      if (g.type === 'picture') { const v = await db.collection('pictures').findOne({ _id: g.targetId }); if (v) { const a = await db.collection('users').findOne({ _id: v.authorId }); const im = (v.images || [])[0] || {}; target = { title: (v.caption || 'Bild').slice(0, 80), kind: 'Pictures' + (v.womenOnly ? ' (nur Frauen)' : ''), visibility: v.visibility, underReview: !!v.underReview, mediaUrl: im.url, thumbnailUrl: im.url, author: userCard(a) }; } }
      if (g.type === 'piccomment') { const c = await db.collection('pic_comments').findOne({ _id: g.targetId }); if (c) { const a = await db.collection('users').findOne({ _id: c.userId }); target = { text: c.text, author: userCard(a) }; } }
      if (g.type === 'user') { const u = await db.collection('users').findOne({ _id: g.targetId }); if (u) target = { author: userCard(u), suspended: !!u.suspended }; }
      if (g.type === 'group') { const c = await db.collection('chats').findOne({ _id: g.targetId }); if (c) { const a = c.ownerId ? await db.collection('users').findOne({ _id: c.ownerId }) : null; target = { title: c.name, text: c.description || '', author: a ? userCard(a) : null }; } }
      items.push({ type: g.type, targetId: g.targetId, emergency: g.emergency, count: g.reporters.size, reasons: g.reasons, notes: g.notes, latestAt: g.latestAt, target });
    }
    items.sort((a, b) => (b.emergency ? 1 : 0) - (a.emergency ? 1 : 0) || (b.target && b.target.underReview ? 1 : 0) - (a.target && a.target.underReview ? 1 : 0) || b.count - a.count);
    return { items };
  }, { auth: true });

  // action: dismiss (Meldung unbegruendet → Beitrag wieder freigeben) | remove (Inhalt entfernen / Nutzer sperren)
  r.post('/api/admin/reports/resolve', async (ctx) => {
    const me = staff(ctx); const { db, body } = ctx;
    const type = String(body.type || ''), targetId = String(body.targetId || '');
    const action = body.action === 'remove' ? 'remove' : 'dismiss';
    if (!['video', 'comment', 'user', 'group', 'picture', 'piccomment'].includes(type)) fail(400, 'Unbekannte Meldungsart.');
    // Verfasser fuer die Rueckmeldung merken (vor dem Loeschen)
    let authorId = null, label = '';
    if (type === 'video' || type === 'picture') {
      const t0 = await db.collection(type === 'video' ? 'videos' : 'pictures').findOne({ _id: targetId });
      if (t0) { authorId = t0.authorId; label = String(t0.title || t0.caption || '').slice(0, 50); }
    }
    const openReps = await db.collection('reports').find({ type, targetId, status: 'open' }).toArray();
    const emergencyReps = openReps.filter((x) => x.emergency || x.reason === 'emergency');
    if (type === 'picture') {
      const v = await db.collection('pictures').findOne({ _id: targetId });
      if (v && action === 'dismiss' && v.underReview) await db.collection('pictures').updateOne({ _id: v._id }, { $set: { underReview: false, visibility: v.prevVisibility || 'public' }, $unset: { prevVisibility: '', reviewAt: '' } });
      if (v && action === 'remove') await removePicture(ctx, v);
    }
    if (type === 'piccomment' && action === 'remove') {
      const c = await db.collection('pic_comments').findOne({ _id: targetId });
      if (c) {
        const kids = c.parentId ? 0 : await db.collection('pic_comments').countDocuments({ parentId: c._id });
        if (kids) await db.collection('pic_comments').deleteMany({ parentId: c._id });
        await db.collection('pic_comments').deleteOne({ _id: c._id });
        await db.collection('pictures').updateOne({ _id: c.pictureId }, { $inc: { [c.section === 'women' ? 'commentsWomen' : 'commentsMen']: -(1 + kids) } });
      }
    }
    if (type === 'video') {
      const v = await db.collection('videos').findOne({ _id: targetId });
      if (v && action === 'dismiss' && v.underReview) await db.collection('videos').updateOne({ _id: v._id }, { $set: { underReview: false, visibility: v.prevVisibility || 'public' }, $unset: { prevVisibility: '', reviewAt: '' } });
      if (v && action === 'remove') {
        try { await ctx.storage.destroy(v.mediaPublicId, v.resourceType); if (v.thumbnailPublicId) await ctx.storage.destroy(v.thumbnailPublicId, 'image'); } catch { /* egal */ }
        await Promise.all(['videos', 'comments', 'reactions', 'views', 'adviews'].map((n) => db.collection(n).deleteMany(n === 'videos' ? { _id: v._id } : { videoId: v._id })));
      }
    }
    if (type === 'group' && action === 'remove') {
      const gc = await db.collection('chats').findOne({ _id: targetId, type: 'group' });
      if (gc && !gc.system) { await db.collection('chats').deleteOne({ _id: gc._id }); await Promise.all(['memberships', 'messages', 'joinRequests'].map((n) => db.collection(n).deleteMany({ chatId: gc._id }))); }
    }
    if (type === 'comment' && action === 'remove') await db.collection('comments').deleteOne({ _id: targetId });
    if (type === 'user' && action === 'remove') {
      if (targetId === me._id) fail(400, 'Das Owner-Konto kann nicht gesperrt werden.');
      await db.collection('users').updateOne({ _id: targetId }, { $set: { suspended: true } });
      await db.collection('sessions').deleteMany({ userId: targetId });
    }
    await db.collection('reports').updateMany({ type, targetId, status: 'open' }, { $set: { status: action === 'remove' ? 'actioned' : 'dismissed', resolvedAt: now(), resolvedBy: me._id } });
    await logAction(db, me, 'report.' + action, targetId, { type, abuse: action === 'dismiss' && body.abuse === true });
    // Rueckmeldung an den Verfasser
    if (authorId && emergencyReps.length) {
      const nm = label ? ' „' + label + '“' : '', nmEn = label ? ' “' + label + '”' : '';
      if (action === 'dismiss') await moderationNotice(db, authorId, `Wir haben deinen Beitrag${nm} geprüft: Die Notfall-Meldung war unbegründet, der Beitrag ist wieder online.`, `We reviewed your post${nmEn}: the emergency report was unfounded and the post is back online.`);
      else await moderationNotice(db, authorId, `Dein Beitrag${nm} wurde nach Prüfung entfernt, weil er gegen die Regeln verstößt.`, `Your post${nmEn} was removed after review because it breaks the rules.`);
    }
    // Eindeutig absichtlicher Missbrauch: Verwarnung, ab der zweiten Sperre der Notfall-Funktion
    if (action === 'dismiss' && body.abuse === true) {
      const reporterIds = [...new Set(emergencyReps.map((x) => x.reporterId))];
      for (const rid of reporterIds) {
        const ru = await db.collection('users').findOne({ _id: rid }, { projection: { emergencyStrikes: 1 } });
        if (!ru) continue;
        const strikes = (ru.emergencyStrikes || 0) + 1;
        const set = { emergencyStrikes: strikes };
        let tail = ' Bei weiterem Missbrauch wird die Notfall-Funktion für dich gesperrt.', tailEn = ' If this happens again, the emergency function will be blocked for you.';
        if (strikes >= EMERGENCY_STRIKES_FOR_BAN) { set.emergencyBanUntil = new Date(Date.now() + EMERGENCY_BAN_MS).toISOString(); tail = ' Die Notfall-Funktion ist für 30 Tage gesperrt. Weitere Verstöße können zur Sperrung deines Kontos führen.'; tailEn = ' The emergency function is blocked for 30 days. Further violations can lead to your account being suspended.'; }
        await db.collection('users').updateOne({ _id: rid }, { $set: set });
        await moderationNotice(db, rid, 'Verwarnung: Deine Notfall-Meldung war eindeutig unbegründet und missbräuchlich. Notfall-Meldungen sind nur für echte Gefahr gedacht.' + tail, 'Warning: your emergency report was clearly unfounded and abusive. Emergency reports are only for real danger.' + tailEn);
      }
    }
    return { ok: true };
  }, { auth: true });

  // ── Nutzer ──
  r.get('/api/admin/users', async (ctx) => {
    staff(ctx); const { db, query } = ctx;
    const q = String(query.q || '').trim().slice(0, 60);
    const filter = q ? { $or: [{ username: searchRegex(q) }, { name: searchRegex(q) }, { email: searchRegex(q) }] } : {};
    const list = await db.collection('users').find(filter).sort({ createdAt: -1 }).limit(intParam(query.limit, { min: 1, max: 100, fallback: 40 })).toArray();
    return { users: list.map((u) => ({ ...userCard(u), email: u.email || '', gender: u.gender || null, suspended: !!u.suspended, createdAt: u.createdAt, lastSeenAt: u.lastSeenAt || null })) };
  }, { auth: true });

  r.get('/api/admin/users/:id', async (ctx) => {
    staff(ctx); const { db, params } = ctx;
    const u = await db.collection('users').findOne({ _id: params.id });
    if (!u) fail(404, 'Nutzer nicht gefunden.');
    const ms = await db.collection('memberships').find({ userId: u._id }).toArray();
    const chats = await db.collection('chats').find({ _id: { $in: ms.map((m) => m.chatId) } }).toArray();
    const cm = new Map(chats.map((c) => [c._id, c]));
    const videos = await db.collection('videos').find({ authorId: u._id }).sort({ createdAt: -1 }).limit(30).toArray();
    return {
      user: { ...userCard(u), email: u.email || '', bio: u.bio || '', gender: u.gender || null, suspended: !!u.suspended, createdAt: u.createdAt, lastSeenAt: u.lastSeenAt || null, followersCount: u.followersCount || 0, followingCount: u.followingCount || 0, settings: u.settings || {} },
      groups: ms.map((m) => { const c = cm.get(m.chatId); return c ? { id: c._id, name: c.type === 'dm' ? 'Privatchat' : c.name, type: c.type, role: m.role } : null; }).filter(Boolean),
      videos: videos.map((v) => ({ id: v._id, title: v.title, kind: v.kind, views: v.views || 0, visibility: v.visibility, createdAt: v.createdAt }))
    };
  }, { auth: true });

  r.patch('/api/admin/users/:id', async (ctx) => {
    const me = staff(ctx); const { db, params, body } = ctx;
    const u = await db.collection('users').findOne({ _id: params.id });
    if (!u) fail(404, 'Nutzer nicht gefunden.');
    if (!isOwner(me) && (isOwner(u) || u.moderator)) fail(403, 'Dieses Konto kann nur der Betreiber ändern.');
    const set = {};
    if (body.name !== undefined) set.name = str(body.name, { max: 60, min: 1, field: 'Name' });
    if (body.bio !== undefined) set.bio = str(body.bio, { max: 500, field: 'Bio' });
    if (body.verified !== undefined) set.verified = bool(body.verified, !!u.verified);
    if (isOwner(me) && body.gender !== undefined && ['male', 'female', null].includes(body.gender)) set.gender = body.gender;
    if (body.suspended !== undefined) {
      if (u._id === me._id) fail(400, 'Du kannst dich nicht selbst sperren.');
      set.suspended = bool(body.suspended, false);
    }
    await db.collection('users').updateOne({ _id: u._id }, { $set: set });
    if (set.suspended) await db.collection('sessions').deleteMany({ userId: u._id });
    await logAction(db, me, 'user.update', u._id, { fields: Object.keys(set) });
    return { ok: true };
  }, { auth: true });

  r.delete('/api/admin/users/:id', async (ctx) => {
    const me = owner(ctx);
    if (ctx.params.id === me._id) fail(400, 'Das Owner-Konto kann hier nicht geloescht werden.');
    const u = await ctx.db.collection('users').findOne({ _id: ctx.params.id }, { projection: { username: 1 } });
    if (!u) fail(404, 'Nutzer nicht gefunden.');
    await purgeUser(ctx, u._id);
    await logAction(ctx.db, me, 'user.delete', u._id, { username: u.username });
    return { ok: true };
  }, { auth: true });

  // ── Beitraege & Kommentare ──
  r.get('/api/admin/videos', async (ctx) => {
    staff(ctx); const { db, query } = ctx;
    const q = String(query.q || '').trim().slice(0, 60);
    const list = await db.collection('videos').find(q ? { title: searchRegex(q) } : {}).sort({ createdAt: -1 }).limit(60).toArray();
    const authors = await db.collection('users').find({ _id: { $in: [...new Set(list.map((v) => v.authorId))] } }).toArray();
    const am = new Map(authors.map((a) => [a._id, a]));
    return { videos: list.map((v) => ({ id: v._id, title: v.title, description: v.description || '', kind: v.kind, category: v.category, views: v.views || 0, visibility: v.visibility, createdAt: v.createdAt, mediaUrl: v.mediaUrl, mediaType: v.mediaType, thumbnailUrl: v.thumbnailUrl || '', author: userCard(am.get(v.authorId)) })) };
  }, { auth: true });

  // Stories: alle ansehen (auch abgelaufene und private), nur Moderations-Team
  r.get('/api/admin/stories', async (ctx) => {
    staff(ctx); const { db, query } = ctx;
    const f = {};
    if (query.author) f.authorId = String(query.author);
    const list = await db.collection('stories').find(f).sort({ createdAt: -1 }).limit(120).toArray();
    const authors = await db.collection('users').find({ _id: { $in: [...new Set(list.map((s) => s.authorId))] } }).toArray();
    const am = new Map(authors.map((a) => [a._id, a]));
    const t = new Date().toISOString();
    await logAction(db, ctx.user, 'stories.view', null, { count: list.length });
    return { stories: list.map((s) => ({ id: s._id, media: s.media, caption: s.caption || '', createdAt: s.createdAt, expiresAt: s.expiresAt, active: s.expiresAt > t, archived: s.archive !== false, views: (s.viewers || []).length, author: userCard(am.get(s.authorId)) })) };
  }, { auth: true });

  r.delete('/api/admin/stories/:id', async (ctx) => {
    const me = staff(ctx); const { db, storage, params } = ctx;
    const s = await db.collection('stories').findOne({ _id: params.id });
    if (!s) fail(404, 'Story nicht gefunden.');
    try { await storage.destroy(s.media.publicId, s.media.mediaType === 'video' ? 'video' : 'image'); } catch { /* egal */ }
    await db.collection('stories').deleteOne({ _id: s._id });
    await logAction(db, me, 'story.delete', s._id, { author: s.authorId });
    return { ok: true };
  }, { auth: true });


  r.patch('/api/admin/videos/:id', async (ctx) => {
    const me = staff(ctx); const { db, params, body } = ctx;
    const set = {};
    if (body.title !== undefined) set.title = str(body.title, { max: 120, min: 1, field: 'Titel' });
    if (body.visibility !== undefined && ['public', 'unlisted', 'private'].includes(body.visibility)) set.visibility = body.visibility;
    const res = await db.collection('videos').updateOne({ _id: params.id }, { $set: set });
    await logAction(db, me, 'video.update', params.id, { fields: Object.keys(set) });
    return { ok: true };
  }, { auth: true });

  r.delete('/api/admin/videos/:id', async (ctx) => {
    const me = staff(ctx); const { db, storage, params } = ctx;
    const v = await db.collection('videos').findOne({ _id: params.id });
    if (!v) fail(404, 'Beitrag nicht gefunden.');
    try { await storage.destroy(v.mediaPublicId, v.resourceType); if (v.thumbnailPublicId) await storage.destroy(v.thumbnailPublicId, 'image'); } catch {}
    await Promise.all(['videos', 'comments', 'reactions', 'views', 'adviews'].map((n) => db.collection(n).deleteMany(n === 'videos' ? { _id: v._id } : { videoId: v._id })));
    await logAction(db, me, 'video.delete', v._id, { title: v.title });
    return { ok: true };
  }, { auth: true });

  r.get('/api/admin/videos/:id/comments', async (ctx) => {
    staff(ctx); const { db, params } = ctx;
    const list = await db.collection('comments').find({ videoId: params.id }).sort({ createdAt: -1 }).limit(100).toArray();
    const us = await db.collection('users').find({ _id: { $in: [...new Set(list.map((c) => c.userId))] } }).toArray();
    const um = new Map(us.map((x) => [x._id, x]));
    return { comments: list.map((c) => ({ id: c._id, text: c.text, createdAt: c.createdAt, author: userCard(um.get(c.userId)) })) };
  }, { auth: true });

  r.delete('/api/admin/comments/:id', async (ctx) => {
    const me = staff(ctx);
    await ctx.db.collection('comments').deleteOne({ _id: ctx.params.id });
    await logAction(ctx.db, me, 'comment.delete', ctx.params.id);
    return { ok: true };
  }, { auth: true });

  // ── Gruppen & Chats ──
  r.get('/api/admin/groups', async (ctx) => {
    staff(ctx); const { db } = ctx;
    const chats = await db.collection('chats').find({ type: 'group' }).sort({ lastMessageAt: -1 }).toArray();
    const out = [];
    for (const c of chats) out.push({ id: c._id, name: c.name, icon: c.icon, side: restrictionOf(c), system: !!c.system, isPublic: !!c.isPublic, members: await db.collection('memberships').countDocuments({ chatId: c._id }) });
    return { groups: out };
  }, { auth: true });

  r.get('/api/admin/groups/:id', async (ctx) => {
    staff(ctx); const { db, params } = ctx;
    const chat = await db.collection('chats').findOne({ _id: params.id });
    if (!chat) fail(404, 'Chat nicht gefunden.');
    const ms = await db.collection('memberships').find({ chatId: chat._id }).sort({ joinedAt: 1 }).toArray();
    const us = await db.collection('users').find({ _id: { $in: ms.map((m) => m.userId) } }).toArray();
    const um = new Map(us.map((x) => [x._id, x]));
    return {
      group: { id: chat._id, name: chat.name || 'Privatchat', type: chat.type, icon: chat.icon, system: !!chat.system, description: chat.description || '' },
      members: ms.map((m) => ({ ...userCard(um.get(m.userId)), role: m.role, gender: um.get(m.userId)?.gender || null }))
    };
  }, { auth: true });

  r.patch('/api/admin/groups/:id', async (ctx) => {
    const me = staff(ctx); const { db, params, body } = ctx;
    const set = {};
    if (body.name !== undefined) set.name = str(body.name, { max: 60, min: 2, field: 'Name' });
    if (body.description !== undefined) set.description = str(body.description, { max: 300, field: 'Beschreibung' });
    await db.collection('chats').updateOne({ _id: params.id }, { $set: set });
    await logAction(db, me, 'group.update', params.id, { fields: Object.keys(set) });
    return { ok: true };
  }, { auth: true });

  r.delete('/api/admin/groups/:id', async (ctx) => {
    const me = owner(ctx); const { db, params } = ctx;
    const chat = await db.collection('chats').findOne({ _id: params.id });
    if (!chat) fail(404, 'Chat nicht gefunden.');
    if (chat.system) fail(400, 'Systemgruppen koennen nicht geloescht werden.');
    await Promise.all([
      db.collection('chats').deleteOne({ _id: chat._id }),
      db.collection('memberships').deleteMany({ chatId: chat._id }),
      db.collection('messages').deleteMany({ chatId: chat._id })
    ]);
    await logAction(db, me, 'group.delete', chat._id, { name: chat.name });
    return { ok: true };
  }, { auth: true });

  // Mitglied hinzufuegen oder verschieben (from -> to)
  r.post('/api/admin/groups/:id/members', async (ctx) => {
    const me = staff(ctx); const { db, params, body } = ctx;
    const chat = await db.collection('chats').findOne({ _id: params.id, type: 'group' });
    if (!chat) fail(404, 'Gruppe nicht gefunden.');
    const u = await db.collection('users').findOne({ _id: String(body.userId || '') }, { projection: { _id: 1, gender: 1, username: 1, usernameLower: 1 } });
    if (!u) fail(404, 'Nutzer nicht gefunden.');
    { const rr = restrictionOf(chat); if (rr !== 'all' && u.gender !== rr && !isOwner(u)) fail(400, 'Geschlechtertrennung: Dieser Nutzer darf dieser Gruppe nicht angehoeren.'); }
    if (!(await db.collection('memberships').findOne({ chatId: chat._id, userId: u._id }))) {
      await db.collection('memberships').insertOne({ _id: newId(), chatId: chat._id, userId: u._id, role: 'member', joinedAt: now(), lastReadAt: now(), muted: false, archived: false, pinned: false, markedUnread: false, clearedAt: null, hidden: false });
    }
    if (body.fromChatId && body.fromChatId !== chat._id && body.fromChatId !== 'main' && body.fromChatId !== 'main_f') {
      await db.collection('memberships').deleteOne({ chatId: String(body.fromChatId), userId: u._id });
    }
    await db.collection('chats').updateOne({ _id: chat._id }, { $pull: { bannedIds: u._id } });
    await logAction(db, me, 'member.move', u._id, { to: chat._id, from: body.fromChatId || null });
    return { ok: true };
  }, { auth: true });

  r.delete('/api/admin/groups/:id/members/:userId', async (ctx) => {
    const me = staff(ctx); const { db, params, query } = ctx;
    if (params.id === 'main' || params.id === 'main_f') fail(400, 'Aus der Hauptgruppe wird nicht entfernt.');
    const ban = query && (query.ban === '1' || query.ban === 'true');
    const target = await db.collection('users').findOne({ _id: params.userId }, { projection: { name: 1 } });
    await db.collection('memberships').deleteOne({ chatId: params.id, userId: params.userId });
    if (ban) await db.collection('chats').updateOne({ _id: params.id }, { $addToSet: { bannedIds: params.userId } });
    const chat = await db.collection('chats').findOne({ _id: params.id });
    if (chat && chat.type === 'group') {
      await systemMessage(db, chat, `${target ? target.name : 'Ein Mitglied'} wurde vom Moderations-Team ${ban ? 'aus der Gruppe verbannt' : 'aus der Gruppe entfernt'}.`).catch(() => {});
    }
    await logAction(db, me, ban ? 'member.ban' : 'member.remove', params.userId, { chat: params.id });
    return { ok: true };
  }, { auth: true });

  // Moderator: Mitglied stummschalten (0 = aufheben, -1 = unbegrenzt)
  r.post('/api/admin/groups/:id/members/:userId/silence', async (ctx) => {
    const me = staff(ctx); const { db, params, body } = ctx;
    const mem = await db.collection('memberships').findOne({ chatId: params.id, userId: params.userId });
    if (!mem) fail(404, 'Dieses Mitglied ist nicht in der Gruppe.');
    const minutes = intParam(body.minutes, { min: -1, max: 60 * 24 * 30, fallback: 0 });
    const until = minutes === 0 ? null : minutes < 0 ? '9999-12-31T00:00:00.000Z' : new Date(Date.now() + minutes * 60000).toISOString();
    await db.collection('memberships').updateOne({ _id: mem._id }, { $set: { mutedUntil: until } });
    await logAction(db, me, 'member.silence', params.userId, { chat: params.id, minutes });
    return { ok: true };
  }, { auth: true });

  // Moderator: Gruppen-Admin ernennen / entziehen
  r.post('/api/admin/groups/:id/members/:userId/role', async (ctx) => {
    const me = staff(ctx); const { db, params, body } = ctx;
    const mem = await db.collection('memberships').findOne({ chatId: params.id, userId: params.userId });
    if (!mem) fail(404, 'Dieses Mitglied ist nicht in der Gruppe.');
    if (mem.role === 'owner') fail(400, 'Der Ersteller bleibt Ersteller.');
    await db.collection('memberships').updateOne({ _id: mem._id }, { $set: { role: body.role === 'admin' ? 'admin' : 'member' } });
    await logAction(db, me, 'member.role', params.userId, { chat: params.id, role: body.role });
    return { ok: true };
  }, { auth: true });

  // Einsicht in alle Nachrichten eines Chats (auch Privatchats)
  r.get('/api/admin/chats/:id/messages', async (ctx) => {
    const me = owner(ctx); const { db, params } = ctx;
    const list = await db.collection('messages').find({ chatId: params.id }).sort({ createdAt: -1 }).limit(100).toArray();
    const us = await db.collection('users').find({ _id: { $in: [...new Set(list.map((m) => m.senderId).filter(Boolean))] } }).toArray();
    const um = new Map(us.map((x) => [x._id, x]));
    await logAction(db, me, 'chat.view', params.id);
    return { messages: list.reverse().map((m) => ({ id: m._id, text: m.text, type: m.type, deleted: !!m.deletedForAll, createdAt: m.createdAt, sender: userCard(um.get(m.senderId)) })) };
  }, { auth: true });

  r.delete('/api/admin/messages/:id', async (ctx) => {
    const me = owner(ctx);
    await ctx.db.collection('messages').updateOne({ _id: ctx.params.id }, { $set: { deletedForAll: true, text: '' } });
    await logAction(ctx.db, me, 'message.delete', ctx.params.id);
    return { ok: true };
  }, { auth: true });

  r.get('/api/admin/log', async (ctx) => {
    staff(ctx);
    const list = await ctx.db.collection('adminlog').find({}).sort({ at: -1 }).limit(60).toArray();
    return { log: list.map((l) => ({ at: l.at, action: l.action, target: l.target, extra: l.fields || l.username || l.title || l.name || '' })) };
  }, { auth: true });
}
