// ─────────────────────────────────────────────────────────────
//  Familie (nur fuer Frauen): Eine Frau gibt Maenner aus ihrer Familie frei.
//  Die Anfrage geht immer von der Frau aus. Der Mann muss sie annehmen (Glocke oder Profil).
//  Erst nach der Annahme sieht er ihr Profil mit allen Beitraegen (siehe canViewProfile in api-users.js).
//  Nur Frauen sehen, mit wie vielen Frauen ein Mann verbunden ist.
// ─────────────────────────────────────────────────────────────
import { now, newId, fail, rateLimit } from './core.js';
import { userCard, isOnline, searchRegex } from './model.js';
import { notify, familyLink, removeFamilyBetween } from './api-users.js';

export const MAX_FAMILY_MEN = 30;
const col = (db) => db.collection('family_links');
const isWoman = (u) => !!u && u.gender === 'female';
const isMan = (u) => !!u && u.gender === 'male';
const womenCountOf = (db, manId) => col(db).countDocuments({ manId, status: 'accepted' });

export function registerFamilyRoutes(r) {
  // Uebersicht: Frau sieht ihre Freigaben, Mann sieht Anfragen an sich und Frauen, die ihn freigegeben haben
  r.get('/api/family', async (ctx) => {
    const { db, user } = ctx;
    if (isWoman(user)) {
      const links = await col(db).find({ womanId: user._id }).sort({ createdAt: -1 }).toArray();
      const men = new Map((await db.collection('users').find({ _id: { $in: links.map((l) => l.manId) } }).toArray()).map((u) => [u._id, u]));
      const out = [];
      for (const l of links) {
        const m = men.get(l.manId); if (!m) continue;
        out.push({ ...userCard(m), online: isOnline(m), status: l.status === 'accepted' ? 'approved' : 'pending', since: l.acceptedAt || l.createdAt, womenCount: await womenCountOf(db, m._id) });
      }
      return { role: 'woman', max: MAX_FAMILY_MEN, members: out.filter((x) => x.status === 'approved'), pending: out.filter((x) => x.status === 'pending') };
    }
    if (isMan(user)) {
      const links = await col(db).find({ manId: user._id }).sort({ createdAt: -1 }).toArray();
      const women = new Map((await db.collection('users').find({ _id: { $in: links.map((l) => l.womanId) } }).toArray()).map((u) => [u._id, u]));
      const out = links.map((l) => ({ l, w: women.get(l.womanId) })).filter((x) => x.w).map(({ l, w }) => ({ ...userCard(w), status: l.status === 'accepted' ? 'approved' : 'incoming', since: l.acceptedAt || l.createdAt }));
      return { role: 'man', incoming: out.filter((x) => x.status === 'incoming'), women: out.filter((x) => x.status === 'approved') };
    }
    return { role: null, members: [], pending: [], incoming: [], women: [] };
  }, { auth: true });

  // Maenner suchen, um sie freizugeben (nur Frauen). Zeigt pro Mann, mit wie vielen Frauen er verbunden ist.
  r.get('/api/family/search', async (ctx) => {
    const { db, user } = ctx;
    if (!isWoman(user)) fail(403, 'Der Familienbereich ist nur für Frauen.');
    rateLimit('famsearch:' + user._id, 60, 600000);
    const q = String(ctx.query.q || '').trim().replace(/^@/, '').slice(0, 40);
    if (q.length < 2) return { users: [] };
    const list = await db.collection('users').find({ gender: 'male', $or: [{ username: searchRegex(q) }, { name: searchRegex(q) }] }).limit(20).toArray();
    const out = [];
    for (const m of list) {
      if ((m.blockedIds || []).includes(user._id) || (user.blockedIds || []).includes(m._id) || m.suspended) continue;
      const l = await familyLink(db, user._id, m._id);
      out.push({ ...userCard(m), status: !l ? 'none' : l.status === 'accepted' ? 'approved' : 'pending', womenCount: await womenCountOf(db, m._id) });
      if (out.length >= 10) break;
    }
    return { users: out };
  }, { auth: true });

  // Anfrage senden (nur Frau -> Mann)
  r.post('/api/family/:manId', async (ctx) => {
    const { db, user, params } = ctx;
    if (!isWoman(user)) fail(403, 'Nur Frauen können Männer für die Familie freigeben.');
    rateLimit('famreq:' + user._id, 30, 3600000);
    const m = await db.collection('users').findOne({ _id: params.manId });
    if (!m || !isMan(m)) fail(404, 'Diese Person gibt es nicht.');
    if ((m.blockedIds || []).includes(user._id) || (user.blockedIds || []).includes(m._id)) fail(403, 'Eine Freigabe ist mit dieser Person nicht möglich.');
    const ex = await familyLink(db, user._id, m._id);
    if (ex) return { status: ex.status === 'accepted' ? 'approved' : 'pending' };
    if ((await col(db).countDocuments({ womanId: user._id })) >= MAX_FAMILY_MEN) fail(409, `Du kannst höchstens ${MAX_FAMILY_MEN} Männer freigeben.`);
    await col(db).insertOne({ _id: newId(), womanId: user._id, manId: m._id, status: 'pending', createdAt: now() });
    await notify(db, m._id, 'family-request', user, {
      text: `${user.name} möchte dich als Familie freigeben. Nach deiner Zustimmung siehst du ihr Profil und alle ihre Beiträge.`,
      textEn: `${user.name} wants to add you as family. Once you accept, you can see her profile and all her posts.`,
      link: '#/profile/' + user.username, familyRequest: true, womanId: user._id
    });
    return { status: 'pending' };
  }, { auth: true });

  // Mann nimmt die Anfrage an
  r.post('/api/family/:womanId/accept', async (ctx) => {
    const { db, user, params } = ctx;
    if (!isMan(user)) fail(403, 'Nur der eingeladene Mann kann annehmen.');
    const l = await familyLink(db, params.womanId, user._id);
    if (!l) fail(404, 'Diese Anfrage gibt es nicht mehr.');
    if (l.status !== 'accepted') {
      await col(db).updateOne({ _id: l._id }, { $set: { status: 'accepted', acceptedAt: now() } });
      await db.collection('notifications').deleteMany({ type: 'family-request', userId: user._id, actorId: params.womanId });
      await notify(db, params.womanId, 'family-accept', user, { text: `${user.name} hat deine Familien-Freigabe angenommen.`, textEn: `${user.name} accepted your family approval.`, link: '#/family' });
    }
    return { status: 'approved' };
  }, { auth: true });

  // Ablehnen (Mann), Zurueckziehen oder Freigabe entfernen (Frau oder Mann)
  r.delete('/api/family/:otherId', async (ctx) => {
    const { db, user, params } = ctx;
    await removeFamilyBetween(db, user._id, params.otherId);
    return { status: 'none' };
  }, { auth: true });
}
