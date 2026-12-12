// ─────────────────────────────────────────────────────────────
//  Live-Meetings in Gruppen (wie Zoom): Video/Audio mit mehreren Personen.
//  Technik: WebRTC im "Mesh" (jede Person verbindet sich direkt mit jeder anderen), Signalisierung ueber
//  kurze Abfragen (Polling). Gedacht fuer kleine bis mittlere Runden (hoechstens MAX_PEOPLE gleichzeitig).
//  Regeln: nur Gruppen; Meeting starten duerfen Ersteller und Admins; beitreten duerfen alle Mitglieder.
//  Maenner- und Frauengruppen bleiben getrennt, weil Gruppen schon nach Geschlecht getrennt sind.
// ─────────────────────────────────────────────────────────────
import { now, newId, fail, str, rateLimit } from './core.js';
import { getChat, getMembership, systemMessage } from './api-chats.js';

export const MAX_PEOPLE = 8;
const STALE_MS = 25000;            // wer sich so lange nicht meldet, gilt als weg
const isAdminM = (m) => !!m && (m.role === 'owner' || m.role === 'admin');

// Veraltete Teilnehmer entfernen; leeres Meeting beenden
async function tidy(db, m) {
  if (!m || m.endedAt) return m;
  const cutoff = Date.now() - STALE_MS;
  const alive = (m.participants || []).filter((p) => new Date(p.seenAt).getTime() > cutoff);
  if (alive.length !== (m.participants || []).length) {
    if (!alive.length) {
      await db.collection('meetings').updateOne({ _id: m._id }, { $set: { participants: [], endedAt: now() } });
      db.collection('meetsignals').deleteMany({ meetingId: m._id }).catch(() => {});
      return { ...m, participants: [], endedAt: now() };
    }
    await db.collection('meetings').updateOne({ _id: m._id }, { $set: { participants: alive } });
    return { ...m, participants: alive };
  }
  return m;
}

export async function activeMeeting(db, chatId) {
  const m = await db.collection('meetings').findOne({ chatId, endedAt: null });
  return tidy(db, m);
}

async function names(db, ids) {
  if (!ids.length) return new Map();
  const us = await db.collection('users').find({ _id: { $in: ids } }).toArray();
  return new Map(us.map((u) => [u._id, { id: u._id, name: u.name, username: u.username, avatarUrl: u.avatarUrl || '' }]));
}

export async function meetingOut(db, m, viewerId) {
  if (!m || m.endedAt) return null;
  const ppl = await names(db, (m.participants || []).map((p) => p.userId));
  return {
    id: m._id, chatId: m.chatId, title: m.title || '', hostId: m.hostId, startedAt: m.startedAt, max: MAX_PEOPLE,
    count: (m.participants || []).length, joined: (m.participants || []).some((p) => p.userId === viewerId),
    participants: (m.participants || []).map((p) => ({ ...(ppl.get(p.userId) || { id: p.userId, name: '?', username: '', avatarUrl: '' }), joinedAt: p.joinedAt }))
  };
}

export function registerMeetingRoutes(r) {
  // Laufendes Meeting einer Gruppe (null, wenn keins laeuft)
  r.get('/api/chats/:id/meeting', async (ctx) => {
    const { db, user, params } = ctx;
    const chat = await getChat(db, params.id);
    if (chat.type !== 'group') return { meeting: null };
    await getMembership(db, chat._id, user._id);
    return { meeting: await meetingOut(db, await activeMeeting(db, chat._id), user._id) };
  }, { auth: true });

  // Meeting starten (Ersteller/Admins)
  r.post('/api/chats/:id/meeting', async (ctx) => {
    const { db, user, params, body } = ctx;
    rateLimit('meetstart:' + user._id, 10, 3600000);
    const chat = await getChat(db, params.id);
    if (chat.type !== 'group') fail(400, 'Meetings gibt es nur in Gruppen.');
    const me = await getMembership(db, chat._id, user._id);
    if (!isAdminM(me)) fail(403, 'Nur Ersteller und Admins können ein Meeting starten.');
    const running = await activeMeeting(db, chat._id);
    if (running) return { meeting: await meetingOut(db, running, user._id) };
    const m = { _id: newId(), chatId: chat._id, hostId: user._id, title: str((body && body.title) || '', { max: 80, field: 'Titel' }), startedAt: now(), endedAt: null, participants: [] };
    await db.collection('meetings').insertOne(m);
    await systemMessage(db, chat, `${user.name} hat ein Live-Meeting gestartet.`, { meetingId: m._id }).catch(() => {});
    return { meeting: await meetingOut(db, m, user._id) };
  }, { auth: true });

  const load = async (ctx) => {
    const m0 = await ctx.db.collection('meetings').findOne({ _id: ctx.params.mid });
    if (!m0) fail(404, 'Dieses Meeting gibt es nicht.');
    await getMembership(ctx.db, m0.chatId, ctx.user._id);
    const m = await tidy(ctx.db, m0);
    if (m.endedAt) fail(410, 'Dieses Meeting ist beendet.');
    return m;
  };

  // Beitreten
  r.post('/api/meetings/:mid/join', async (ctx) => {
    const { db, user } = ctx;
    const m = await load(ctx);
    const ps = m.participants || [];
    if (!ps.some((p) => p.userId === user._id)) {
      if (ps.length >= MAX_PEOPLE) fail(409, `Das Meeting ist voll (höchstens ${MAX_PEOPLE} Personen).`);
      ps.push({ userId: user._id, joinedAt: now(), seenAt: now() });
    } else ps.find((p) => p.userId === user._id).seenAt = now();
    await db.collection('meetings').updateOne({ _id: m._id }, { $set: { participants: ps } });
    return { meeting: await meetingOut(db, { ...m, participants: ps }, user._id) };
  }, { auth: true });

  // Abfrage (alle ~1,5 s): Lebenszeichen + Teilnehmerliste + neue Signale fuer mich
  r.get('/api/meetings/:mid/poll', async (ctx) => {
    const { db, user } = ctx;
    const m = await load(ctx);
    const ps = m.participants || [];
    const mine = ps.find((p) => p.userId === user._id);
    if (!mine) fail(403, 'Du bist diesem Meeting nicht beigetreten.');
    mine.seenAt = now();
    await db.collection('meetings').updateOne({ _id: m._id }, { $set: { participants: ps } });
    const sigs = await db.collection('meetsignals').find({ meetingId: m._id, to: user._id }).sort({ at: 1 }).limit(200).toArray();
    for (const s of sigs) await db.collection('meetsignals').deleteOne({ _id: s._id });
    return { meeting: await meetingOut(db, { ...m, participants: ps }, user._id), signals: sigs.map((s) => ({ from: s.from, data: s.data })) };
  }, { auth: true });

  // Verbindungsdaten an eine andere Person im Meeting
  r.post('/api/meetings/:mid/signal', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('meetsig:' + user._id, 1200, 60000);
    const m = await load(ctx);
    const ps = m.participants || [];
    const to = String((body && body.to) || '');
    if (!ps.some((p) => p.userId === user._id) || !ps.some((p) => p.userId === to) || to === user._id) fail(400, 'Ungültiges Ziel.');
    const data = JSON.stringify((body && body.data) || {});
    if (data.length > 20000) fail(413, 'Zu groß.');
    await db.collection('meetsignals').insertOne({ _id: newId(), meetingId: m._id, from: user._id, to, data, at: now() });
    return { ok: true };
  }, { auth: true });

  // Verlassen
  r.post('/api/meetings/:mid/leave', async (ctx) => {
    const { db, user } = ctx;
    const m0 = await db.collection('meetings').findOne({ _id: ctx.params.mid });
    if (!m0 || m0.endedAt) return { ok: true };
    const ps = (m0.participants || []).filter((p) => p.userId !== user._id);
    await db.collection('meetings').updateOne({ _id: m0._id }, { $set: { participants: ps, ...(ps.length ? {} : { endedAt: now() }) } });
    if (!ps.length) db.collection('meetsignals').deleteMany({ meetingId: m0._id }).catch(() => {});
    return { ok: true };
  }, { auth: true });

  // Fuer alle beenden (Ersteller/Admin der Gruppe)
  r.post('/api/meetings/:mid/end', async (ctx) => {
    const { db, user } = ctx;
    const m = await db.collection('meetings').findOne({ _id: ctx.params.mid });
    if (!m || m.endedAt) return { ok: true };
    const me = await getMembership(db, m.chatId, user._id);
    if (!isAdminM(me)) fail(403, 'Nur Ersteller und Admins können das Meeting für alle beenden.');
    await db.collection('meetings').updateOne({ _id: m._id }, { $set: { endedAt: now(), participants: [] } });
    db.collection('meetsignals').deleteMany({ meetingId: m._id }).catch(() => {});
    return { ok: true };
  }, { auth: true });
}
