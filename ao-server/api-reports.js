// ─────────────────────────────────────────────────────────────
//  Melden von Beitraegen, Kommentaren und Profilen.
//  Ab 3 Meldungen VON VERSCHIEDENEN Nutzern wird ein Beitrag automatisch
//  offline genommen (auf "privat" gesetzt + underReview) und geht zur Pruefung ein.
//  Der Betreiber entscheidet im Admin-Cockpit: freigeben oder entfernen.
// ─────────────────────────────────────────────────────────────
import { now, newId, fail, str, oneOf, rateLimit } from './core.js';

export const REPORT_REASONS = ['spam', 'hate', 'sexual', 'violence', 'illegal', 'copyright', 'misinfo', 'other'];
export const REPORT_THRESHOLD = 3;

export function registerReportRoutes(r) {
  r.post('/api/reports', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('report:' + user._id, 30, 3600000);
    const type = oneOf(body.type, ['video', 'comment', 'user', 'group', 'picture', 'piccomment'], null);
    if (!type) fail(400, 'Unbekannte Meldungsart.');
    const reason = oneOf(body.reason, REPORT_REASONS, null);
    if (!reason) fail(400, 'Bitte einen Grund waehlen.');
    const note = str(body.note || '', { max: 500, field: 'Hinweis' });
    const targetId = String(body.targetId || '');

    let targetUserId = null;
    if (type === 'video') { const v = await db.collection('videos').findOne({ _id: targetId }); if (!v) fail(404, 'Beitrag nicht gefunden.'); targetUserId = v.authorId; }
    if (type === 'comment') { const c = await db.collection('comments').findOne({ _id: targetId }); if (!c || (c.section === 'women' && !user.womenVerified)) fail(404, 'Kommentar nicht gefunden.'); targetUserId = c.userId; }
    if (type === 'picture') {
      const v = await db.collection('pictures').findOne({ _id: targetId });
      if (!v || (v.visibility !== 'public' && v.authorId !== user._id)) fail(404, 'Bild nicht gefunden.');
      if (v.womenOnly && !user.womenVerified && v.authorId !== user._id) fail(404, 'Bild nicht gefunden.');
      targetUserId = v.authorId;
    }
    if (type === 'piccomment') {
      const c = await db.collection('pic_comments').findOne({ _id: targetId });
      if (!c || (c.section === 'women' && !user.womenVerified) || (c.section === 'men' && user.gender === 'female')) fail(404, 'Kommentar nicht gefunden.');
      targetUserId = c.userId;
    }
    if (type === 'user') { const u = await db.collection('users').findOne({ _id: targetId }, { projection: { _id: 1 } }); if (!u) fail(404, 'Profil nicht gefunden.'); targetUserId = u._id; }
    if (type === 'group') {
      const g = await db.collection('chats').findOne({ _id: targetId, type: 'group' });
      if (!g || g.system) fail(404, 'Gruppe nicht gefunden.');
      const mem = await db.collection('memberships').findOne({ chatId: g._id, userId: user._id });
      if (!mem && !(g.isPublic && (g.womenOnly ? user.womenVerified : g.genderRestriction === 'male' ? user.gender === 'male' : false))) fail(404, 'Gruppe nicht gefunden.');
      targetUserId = g.ownerId || null;
    }
    if (targetUserId === user._id) fail(400, 'Eigene Inhalte kannst du nicht melden.');

    // Jeder Nutzer zaehlt pro Ziel nur einmal (Schutz vor Mehrfach-Meldungen)
    const dup = await db.collection('reports').findOne({ type, targetId, reporterId: user._id, status: 'open' });
    if (!dup) await db.collection('reports').insertOne({ _id: newId(), type, targetId, targetUserId, reporterId: user._id, reason, note, status: 'open', createdAt: now() });

    let hidden = false;
    if (type === 'video') {
      const open = await db.collection('reports').find({ type: 'video', targetId, status: 'open' }).toArray();
      const unique = new Set(open.map((x) => x.reporterId));
      if (unique.size >= REPORT_THRESHOLD) {
        const v = await db.collection('videos').findOne({ _id: targetId });
        if (v && !v.underReview) {
          await db.collection('videos').updateOne({ _id: targetId }, { $set: { underReview: true, reviewAt: now(), prevVisibility: v.visibility, visibility: 'private' } });
          hidden = true;
        }
      }
    }
    if (type === 'picture') {
      const open = await db.collection('reports').find({ type: 'picture', targetId, status: 'open' }).toArray();
      if (new Set(open.map((x) => x.reporterId)).size >= REPORT_THRESHOLD) {
        const v = await db.collection('pictures').findOne({ _id: targetId });
        if (v && !v.underReview) {
          await db.collection('pictures').updateOne({ _id: targetId }, { $set: { underReview: true, reviewAt: now(), prevVisibility: v.visibility, visibility: 'private' } });
          hidden = true;
        }
      }
    }
    return { ok: true, hidden };
  }, { auth: true });
}
