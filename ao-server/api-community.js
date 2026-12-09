// ─────────────────────────────────────────────────────────────
//  Community: Challenge-Gruppen (max. 50, ohne Admins, Beitritt nur ueber den Community-Tab),
//  News vom A.O.-Team und Hall of Honor
// ─────────────────────────────────────────────────────────────
import { now, newId, fail, str, rateLimit } from './core.js';
import { isOwner, isMod } from './api-admin.js';
import { addMember, memberCount, systemMessage } from './api-chats.js';

export const CHALLENGE_MAX = 50;
// Schluessel -> Symbol. Texte stehen in der Oberflaeche (DE/EN). Alle sehen alle Challenges,
// beitreten koennen nur Maenner (1-10) bzw. verifizierte Frauen (Frauen-Gruppe).
export const CHALLENGES = [
  { key: 'wells', icon: '💧', name: 'Brunnenbau in Afrika', side: 'male' },
  { key: 'islam-edu', icon: '📖', name: 'Bildung Islam', side: 'male' },
  { key: 'dawah', icon: '🕌', name: 'Dawah Islam', side: 'male' },
  { key: 'muslim-unity', icon: '🤝', name: 'Das Bündnis der Muslime', side: 'male' },
  { key: 'christian-unity', icon: '✝️', name: 'Das Bündnis der Christen', side: 'male' },
  { key: 'poor', icon: '🍞', name: 'Den Armen helfen', side: 'male' },
  { key: 'orphans', icon: '🧒', name: 'Den Waisenkindern helfen', side: 'male' },
  { key: 'modest', icon: '🧕', name: 'Modest Fashion Business', side: 'male' },
  { key: 'clean', icon: '🧹', name: 'Saubere Straßen', side: 'male' },
  { key: 'burial', icon: '🕊️', name: 'Bestattungen & Hilfe für Hilflose', side: 'male' },
  { key: 'women', icon: '🌸', name: 'Frauen helfen Frauen', side: 'female' }
];
const chatId = (key) => 'ch_' + key;

export async function ensureChallengeGroups(db) {
  // Aeltere Entwuerfe aufraeumen (Frauen-Zwillinge, Special-Gruppe)
  for (const old of ['ch_special', 'chf_special', ...CHALLENGES.filter((c) => c.side === 'male').map((c) => 'chf_' + c.key)]) {
    const ex = await db.collection('chats').findOne({ _id: old }, { projection: { _id: 1 } });
    if (ex) { await db.collection('memberships').deleteMany({ chatId: old }); await db.collection('messages').deleteMany({ chatId: old }); await db.collection('chats').deleteOne({ _id: old }); }
  }
  for (const c of CHALLENGES) {
    const id = chatId(c.key), female = c.side === 'female';
    const base = { name: c.name, icon: c.icon, challenge: true, challengeKey: c.key, isPublic: false, system: true, genderRestriction: c.side, womenOnly: female };
    const ex = await db.collection('chats').findOne({ _id: id }, { projection: { _id: 1 } });
    if (ex) { await db.collection('chats').updateOne({ _id: id }, { $set: base }); continue; }
    await db.collection('chats').insertOne({
      ...base, _id: id, type: 'group',
      description: 'Challenge-Gruppe der A.O.-Community – ohne Admins, mit einem gemeinsamen Ziel.',
      ownerId: null, inviteCode: newId().slice(0, 10), pinned: null,
      lastMessage: null, lastMessageAt: now(), createdAt: now()
    });
  }
  if (!(await db.collection('news').findOne({}))) {
    await db.collection('news').insertOne({ _id: newId(), title: 'Willkommen bei den A.O. Challenges', text: 'Elf Gruppen, elf Ziele: Tritt einer Challenge bei und arbeite mit bis zu 50 Menschen an einem gemeinsamen Ziel. Die Gruppen, die ihre Arbeit am besten machen, erhalten eine große Belohnung und einen Platz in der Hall of Honor.', author: 'A.O. Team', createdAt: now() });
  }
}

const isStaff = (u) => isOwner(u) || isMod(u);
// Die Challenges sind zunaechst nur zu sehen ("noch nicht"); der Betreiber schaltet sie spaeter frei.
async function challengesOpen(db) {
  if (process.env.CHALLENGES_OPEN === '1') return true;
  const c = await db.collection('config').findOne({ _id: 'challenges' });
  return !!(c && c.open);
}

export function registerCommunityRoutes(r) {
  r.get('/api/challenges', async (ctx) => {
    const { db, user } = ctx;
    const mine = user ? new Set((await db.collection('memberships').find({ userId: user._id }).toArray()).map((m) => m.chatId)) : new Set();
    const out = [];
    for (const c of CHALLENGES) {
      const id = chatId(c.key);
      const members = await memberCount(db, id);
      let access = 'ok';
      if (user) {
        if (user.gender !== 'male' && user.gender !== 'female') access = 'nogender';
        else if (user.gender !== c.side) access = c.side === 'female' ? 'women-only' : 'men-only';
        else if (c.side === 'female' && !user.womenVerified) access = 'unverified';
      }
      out.push({ key: c.key, icon: c.icon, side: c.side, members, max: CHALLENGE_MAX, joined: mine.has(id), chatId: mine.has(id) ? id : null, access });
    }
    return { challenges: out, open: await challengesOpen(db), canToggle: isOwner(user) };
  });

  r.post('/api/community/challenges-open', async (ctx) => {
    if (!isOwner(ctx.user)) fail(403, 'Nur der Betreiber kann die Challenges freischalten.');
    const open = ctx.body.open === true;
    await ctx.db.collection('config').updateOne({ _id: 'challenges' }, { $set: { open } }, { upsert: true });
    return { open };
  }, { auth: true });

  r.post('/api/challenges/:key/join', async (ctx) => {
    const { db, user, params } = ctx;
    rateLimit('chjoin:' + user._id, 30, 3600000);
    const c = CHALLENGES.find((x) => x.key === params.key);
    if (!c) fail(404, 'Challenge nicht gefunden.');
    if (!(await challengesOpen(db))) fail(403, 'Die Challenges sind noch nicht freigeschaltet.', { code: 'COMING_SOON' });
    if (user.gender !== 'male' && user.gender !== 'female') fail(403, 'Bitte waehle zuerst dein Geschlecht.', { code: 'GENDER_RESTRICTED' });
    if (user.gender !== c.side) fail(403, c.side === 'female' ? 'Diese Challenge ist nur fuer Frauen.' : 'Diese Challenge ist nur fuer Maenner.', { code: 'GENDER_RESTRICTED' });
    if (c.side === 'female' && !user.womenVerified) fail(403, 'Dieser Bereich ist nur fuer verifizierte Frauen.', { code: 'GENDER_RESTRICTED' });
    const id = chatId(c.key);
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
