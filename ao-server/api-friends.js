// ─────────────────────────────────────────────────────────────
//  Freunde: gegenseitig bestaetigte Verbindungen (anders als „Abonnieren“, das einseitig ist).
//  Wer befreundet ist, kann den anderen ohne Rueckfrage in Gruppen aufnehmen (siehe api-chats.js).
//  Strikte Geschlechtertrennung: Freundschaften gibt es nur unter gleichem Geschlecht (Ausnahme: der Betreiber).
// ─────────────────────────────────────────────────────────────
import { now, newId, fail, rateLimit } from './core.js';
import { userCard, isOnline } from './model.js';
import { notify } from './api-users.js';
import { isOwner, isMod } from './api-admin.js';

export const MAX_FRIENDS = 500;
const col = (db) => db.collection('friendships');

// Eintrag zwischen zwei Personen (egal, wer angefragt hat)
async function between(db, x, y) {
  return (await col(db).findOne({ a: x, b: y })) || (await col(db).findOne({ a: y, b: x }));
}
export async function areFriends(db, x, y) {
  const f = await between(db, x, y);
  return !!f && f.status === 'accepted';
}
export async function friendIds(db, userId) {
  const list = await col(db).find({ status: 'accepted', $or: [{ a: userId }, { b: userId }] }).toArray();
  return list.map((f) => (f.a === userId ? f.b : f.a));
}
async function friendCount(db, userId) {
  return col(db).countDocuments({ status: 'accepted', $or: [{ a: userId }, { b: userId }] });
}

export function registerFriendRoutes(r) {
  // Admin-Team (Betreiber + Moderation) zum direkten Auswaehlen – nur fuer das Team selbst
  r.get('/api/team', async (ctx) => {
    const { db, user } = ctx;
    if (!isOwner(user) && !isMod(user)) fail(403, 'Nur das Admin-Team hat Zugriff.');
    const list = (await db.collection('users').find({ $or: [{ moderator: true }, { usernameLower: String(process.env.OWNER_USERNAME || 'berhanor').toLowerCase() }] }).toArray())
      .filter((u) => u._id !== user._id && (isOwner(u) || u.moderator));
    return { team: list.map((u) => ({ ...userCard(u), gender: u.gender || null, online: isOnline(u), role: isOwner(u) ? 'owner' : 'moderator' })) };
  }, { auth: true });

  // Meine Freunde, eingehende und ausgehende Anfragen
  r.get('/api/friends', async (ctx) => {
    const { db, user } = ctx;
    const all = await col(db).find({ $or: [{ a: user._id }, { b: user._id }] }).toArray();
    const otherOf = (f) => (f.a === user._id ? f.b : f.a);
    const users = await db.collection('users').find({ _id: { $in: all.map(otherOf) } }).toArray();
    const byId = new Map(users.map((u) => [u._id, u]));
    const card = (f) => { const u = byId.get(otherOf(f)); return u ? { ...userCard(u), online: isOnline(u), since: f.createdAt } : null; };
    const pick = (fn) => all.filter(fn).map(card).filter(Boolean);
    return {
      friends: pick((f) => f.status === 'accepted').sort((p, q) => p.name.localeCompare(q.name)),
      incoming: pick((f) => f.status === 'pending' && f.b === user._id),
      outgoing: pick((f) => f.status === 'pending' && f.a === user._id)
    };
  }, { auth: true });

  // Beziehung zu einer Person: none | friends | outgoing | incoming
  r.get('/api/friends/status/:userId', async (ctx) => {
    const { db, user, params } = ctx;
    const f = await between(db, user._id, params.userId);
    if (!f) return { status: 'none' };
    return { status: f.status === 'accepted' ? 'friends' : (f.a === user._id ? 'outgoing' : 'incoming') };
  }, { auth: true });

  // Freundschaftsanfrage senden (hat die andere Person schon angefragt, wird sie direkt bestaetigt)
  r.post('/api/friends/:userId', async (ctx) => {
    const { db, user, params } = ctx;
    rateLimit('frreq:' + user._id, 40, 3600000);
    const t = await db.collection('users').findOne({ _id: params.userId });
    if (!t || t._id === user._id) fail(404, 'Diese Person gibt es nicht.');
    if ((t.blockedIds || []).includes(user._id) || (user.blockedIds || []).includes(t._id)) fail(403, 'Eine Freundschaft ist mit dieser Person nicht möglich.');
    if (!isOwner(user) && !isOwner(t) && (!user.gender || user.gender !== t.gender)) fail(403, 'Freundschaften gibt es nur unter dem gleichen Geschlecht.');
    const ex = await between(db, user._id, t._id);
    if (ex && ex.status === 'accepted') return { status: 'friends' };
    if (ex && ex.a === user._id) return { status: 'outgoing' };
    if ((await friendCount(db, user._id)) >= MAX_FRIENDS) fail(409, `Du kannst höchstens ${MAX_FRIENDS} Freunde haben.`);
    if (ex) {   // die andere Person hatte schon angefragt -> bestaetigt
      await col(db).updateOne({ _id: ex._id }, { $set: { status: 'accepted', acceptedAt: now() } });
      await notify(db, t._id, 'friend-accept', user, { text: `${user.name} hat deine Freundschaftsanfrage angenommen.`, textEn: `${user.name} accepted your friend request.`, link: '#/profile/' + user._id });
      return { status: 'friends' };
    }
    await col(db).insertOne({ _id: newId(), a: user._id, b: t._id, status: 'pending', createdAt: now() });
    await notify(db, t._id, 'friend-request', user, { text: `${user.name} möchte dein Freund sein.`, textEn: `${user.name} wants to be your friend.`, link: '#/profile/' + user._id });
    return { status: 'outgoing' };
  }, { auth: true });

  // Anfrage annehmen
  r.post('/api/friends/:userId/accept', async (ctx) => {
    const { db, user, params } = ctx;
    const f = await col(db).findOne({ a: params.userId, b: user._id, status: 'pending' });
    if (!f) fail(404, 'Diese Anfrage gibt es nicht mehr.');
    if ((await friendCount(db, user._id)) >= MAX_FRIENDS) fail(409, `Du kannst höchstens ${MAX_FRIENDS} Freunde haben.`);
    await col(db).updateOne({ _id: f._id }, { $set: { status: 'accepted', acceptedAt: now() } });
    await notify(db, params.userId, 'friend-accept', user, { text: `${user.name} hat deine Freundschaftsanfrage angenommen.`, textEn: `${user.name} accepted your friend request.`, link: '#/profile/' + user._id });
    return { status: 'friends' };
  }, { auth: true });

  // Anfrage ablehnen, eigene Anfrage zurueckziehen oder Freundschaft beenden
  r.delete('/api/friends/:userId', async (ctx) => {
    const { db, user, params } = ctx;
    const f = await between(db, user._id, params.userId);
    if (f) await col(db).deleteOne({ _id: f._id });
    return { status: 'none' };
  }, { auth: true });
}
