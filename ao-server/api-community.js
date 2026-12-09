// ─────────────────────────────────────────────────────────────
//  Community: Challenge-Gruppen (max. 50, ohne Admins, Beitritt nur ueber den Community-Tab),
//  News vom A.O.-Team und Hall of Honor
// ─────────────────────────────────────────────────────────────
import { now, newId, fail, str, rateLimit } from './core.js';
import { isOwner, isMod } from './api-admin.js';
import { addMember, memberCount, systemMessage } from './api-chats.js';

export const CHALLENGE_MAX = 50;
// Schluessel -> Symbol. Texte stehen in der Oberflaeche (DE/EN). "soon" = noch gesperrt.
export const CHALLENGES = [
  { key: 'wells', icon: '💧', name: 'Brunnenbau in Afrika' },
  { key: 'islam-edu', icon: '📖', name: 'Bildung Islam' },
  { key: 'dawah', icon: '🕌', name: 'Dawah Islam' },
  { key: 'muslim-unity', icon: '🤝', name: 'Das Bündnis der Muslime' },
  { key: 'christian-unity', icon: '✝️', name: 'Das Bündnis der Christen' },
  { key: 'poor', icon: '🍞', name: 'Den Armen helfen' },
  { key: 'orphans', icon: '🧒', name: 'Den Waisenkindern helfen' },
  { key: 'modest', icon: '🧕', name: 'Modest Fashion Business' },
  { key: 'clean', icon: '🧹', name: 'Saubere Straßen' },
  { key: 'special', icon: '⭐', name: 'Special Challenge', soon: true }
];
const chatId = (key, female) => (female ? 'chf_' : 'ch_') + key;

export async function ensureChallengeGroups(db) {
  for (const c of CHALLENGES) {
    for (const female of [false, true]) {
      const id = chatId(c.key, female);
      const ex = await db.collection('chats').findOne({ _id: id }, { projection: { _id: 1 } });
      if (ex) { await db.collection('chats').updateOne({ _id: id }, { $set: { name: c.name, icon: c.icon, challenge: true, challengeKey: c.key, isPublic: false, system: true } }); continue; }
      await db.collection('chats').insertOne({
        _id: id, type: 'group', system: true, challenge: true, challengeKey: c.key, name: c.name, icon: c.icon,
        description: 'Challenge-Gruppe der A.O.-Community – ohne Admins, mit einem gemeinsamen Ziel.',
        ownerId: null, isPublic: false, inviteCode: newId().slice(0, 10), pinned: null, womenOnly: female, genderRestriction: female ? 'female' : 'male',
        lastMessage: null, lastMessageAt: now(), createdAt: now()
      });
    }
  }
  if (!(await db.collection('news').findOne({}))) {
    await db.collection('news').insertOne({ _id: newId(), title: 'Willkommen bei den A.O. Challenges', text: 'Zehn Gruppen, zehn Ziele: Tritt einer Challenge bei und arbeite mit bis zu 50 Menschen an einem gemeinsamen Ziel. Die Gruppen, die ihre Arbeit am besten machen, erhalten eine große Belohnung und einen Platz in der Hall of Honor.', author: 'A.O. Team', createdAt: now() });
  }
}

const isStaff = (u) => isOwner(u) || isMod(u);

export function registerCommunityRoutes(r) {
  r.get('/api/challenges', async (ctx) => {
    const { db, user } = ctx;
    const female = !!user && user.gender === 'female';
    const eligible = !!user && ((user.gender === 'male') || (female && user.womenVerified));
    const mine = user ? new Set((await db.collection('memberships').find({ userId: user._id }).toArray()).map((m) => m.chatId)) : new Set();
    const out = [];
    for (const c of CHALLENGES) {
      // Zwei getrennte Welten: Maenner sehen nur ihre, Frauen nur ihre Gruppe
      const id = chatId(c.key, female);
      const members = await memberCount(db, id);
      out.push({ key: c.key, icon: c.icon, members, max: CHALLENGE_MAX, soon: !!c.soon, joined: mine.has(id), chatId: mine.has(id) ? id : null });
    }
    return { challenges: out, eligible, side: female ? 'female' : 'male' };
  });

  r.post('/api/challenges/:key/join', async (ctx) => {
    const { db, user, params } = ctx;
    rateLimit('chjoin:' + user._id, 30, 3600000);
    const c = CHALLENGES.find((x) => x.key === params.key);
    if (!c) fail(404, 'Challenge nicht gefunden.');
    if (c.soon) fail(403, 'Diese Challenge wird bald freigeschaltet.', { code: 'COMING_SOON' });
    const female = user.gender === 'female';
    if (!female && user.gender !== 'male') fail(403, 'Bitte waehle zuerst dein Geschlecht.', { code: 'GENDER_RESTRICTED' });
    if (female && !user.womenVerified) fail(403, 'Dieser Bereich ist nur fuer verifizierte Frauen.', { code: 'GENDER_RESTRICTED' });
    const id = chatId(c.key, female);
    const chat = await db.collection('chats').findOne({ _id: id });
    if (!chat) fail(404, 'Challenge nicht gefunden.');
    const has = await db.collection('memberships').findOne({ chatId: id, userId: user._id });
    if (has) return { chatId: id, already: true };
    if ((chat.bannedIds || []).includes(user._id)) fail(403, 'Du wurdest aus dieser Gruppe entfernt.');
    if ((await memberCount(db, id)) >= CHALLENGE_MAX) fail(409, 'Diese Challenge ist voll (50 von 50).', { code: 'GROUP_FULL' });
    await addMember(db, id, user._id, 'member');
    await systemMessage(db, chat, `${user.name} ist der Challenge beigetreten.`);
    return { chatId: id };
  }, { auth: true });

  // News vom A.O.-Team
  r.get('/api/community/news', async (ctx) => {
    const list = await ctx.db.collection('news').find({}).sort({ createdAt: -1 }).limit(30).toArray();
    return { news: list.map((n) => ({ id: n._id, title: n.title, text: n.text, author: n.author, createdAt: n.createdAt })), canPost: isStaff(ctx.user) };
  });
  r.post('/api/community/news', async (ctx) => {
    if (!isStaff(ctx.user)) fail(403, 'Nur das A.O.-Team kann News veroeffentlichen.');
    rateLimit('news:' + ctx.user._id, 30, 3600000);
    const doc = { _id: newId(), title: str(ctx.body.title, { max: 120, min: 2, field: 'Titel' }), text: str(ctx.body.text, { max: 3000, min: 2, field: 'Text' }), author: 'A.O. Team', createdAt: now() };
    await ctx.db.collection('news').insertOne(doc);
    return { id: doc._id };
  }, { auth: true });
  r.delete('/api/community/news/:id', async (ctx) => {
    if (!isStaff(ctx.user)) fail(403, 'Nur das A.O.-Team kann News loeschen.');
    await ctx.db.collection('news').deleteOne({ _id: ctx.params.id });
    return { ok: true };
  }, { auth: true });

  // Hall of Honor
  r.get('/api/community/honor', async (ctx) => {
    const list = await ctx.db.collection('honor').find({}).sort({ createdAt: -1 }).limit(50).toArray();
    return { honor: list.map((h) => ({ id: h._id, title: h.title, text: h.text, challenge: h.challenge || '', createdAt: h.createdAt })), canPost: isStaff(ctx.user) };
  });
  r.post('/api/community/honor', async (ctx) => {
    if (!isStaff(ctx.user)) fail(403, 'Nur das A.O.-Team kann die Hall of Honor pflegen.');
    const doc = { _id: newId(), title: str(ctx.body.title, { max: 120, min: 2, field: 'Titel' }), text: str(ctx.body.text || '', { max: 1500, field: 'Text' }), challenge: str(ctx.body.challenge || '', { max: 40, field: 'Challenge' }), createdAt: now() };
    await ctx.db.collection('honor').insertOne(doc);
    return { id: doc._id };
  }, { auth: true });
  r.delete('/api/community/honor/:id', async (ctx) => {
    if (!isStaff(ctx.user)) fail(403, 'Nur das A.O.-Team kann die Hall of Honor pflegen.');
    await ctx.db.collection('honor').deleteOne({ _id: ctx.params.id });
    return { ok: true };
  }, { auth: true });
}
