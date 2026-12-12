// ─────────────────────────────────────────────────────────────
//  Live-Meetings in Gruppen: Video/Audio mit mehreren Personen, Meeting-Chat, Moderation.
//  Technik: WebRTC im "Mesh" (jede Person verbindet sich direkt mit jeder anderen), Signalisierung ueber
//  kurze Abfragen (Polling). Gedacht fuer kleine bis mittlere Runden (hoechstens MAX_PEOPLE gleichzeitig).
//  Regeln: nur Gruppen; Meeting starten und beitreten duerfen alle Mitglieder der Gruppe.
//  Moderation haben der Gastgeber (wer das Meeting gestartet hat) sowie Ersteller und Admins der Gruppe.
//  Jede Person hat ihren eigenen Datensatz (meetpeople) – so ueberschreiben sich gleichzeitige Abfragen nie.
//  Meeting-Chat und Verbindungsdaten werden beim Ende des Meetings geloescht.
// ─────────────────────────────────────────────────────────────
import { now, newId, fail, str, rateLimit } from './core.js';
import { getChat, getMembership, systemMessage } from './api-chats.js';

export const MAX_PEOPLE = 8;
const STALE_MS = 25000;            // wer sich so lange nicht meldet, gilt als weg
const EMPTY_GRACE_MS = 60000;      // ein Meeting ohne Teilnehmende wird nach dieser Zeit beendet
const isAdminM = (m) => !!m && (m.role === 'owner' || m.role === 'admin');
const ts = (v) => new Date(v).getTime();
const liveOf = (docs) => docs.filter((p) => !p.removed && ts(p.seenAt) > Date.now() - STALE_MS);

async function endMeeting(db, m) {
  await db.collection('meetings').updateOne({ _id: m._id }, { $set: { endedAt: now() } });
  await Promise.all(['meetpeople', 'meetsignals', 'meetchat'].map((c) => db.collection(c).deleteMany({ meetingId: m._id }).catch(() => {})));
}

// Veraltete Teilnehmende entfernen; leeres Meeting beenden
async function tidy(db, m) {
  if (!m || m.endedAt) return m;
  const all = await db.collection('meetpeople').find({ meetingId: m._id }).toArray();
  const cutoff = Date.now() - STALE_MS;
  for (const p of all) if (!p.removed && ts(p.seenAt) <= cutoff) await db.collection('meetpeople').deleteOne({ _id: p._id });
  if (!liveOf(all).length && (all.length > 0 || Date.now() - ts(m.startedAt) > EMPTY_GRACE_MS)) {
    await endMeeting(db, m);
    return { ...m, endedAt: now() };
  }
  return m;
}

export async function activeMeeting(db, chatId) {
  const m = await db.collection('meetings').findOne({ chatId, endedAt: null });
  return tidy(db, m);
}

async function isMod(db, m, userId) {
  if (m.hostId === userId) return true;
  return isAdminM(await getMembership(db, m.chatId, userId, false));
}

export async function meetingOut(db, m, viewerId) {
  if (!m || m.endedAt) return null;
  const live = liveOf(await db.collection('meetpeople').find({ meetingId: m._id }).toArray()).sort((a, b) => ts(a.joinedAt) - ts(b.joinedAt));
  const ids = live.map((p) => p.userId);
  const us = ids.length ? await db.collection('users').find({ _id: { $in: ids } }).toArray() : [];
  const byId = new Map(us.map((u) => [u._id, u]));
  const mods = await Promise.all(live.map((p) => isMod(db, m, p.userId).catch(() => false)));
  return {
    id: m._id, chatId: m.chatId, title: m.title || '', hostId: m.hostId, startedAt: m.startedAt, max: MAX_PEOPLE, locked: !!m.locked,
    count: live.length, joined: ids.includes(viewerId), canModerate: viewerId ? await isMod(db, m, viewerId).catch(() => false) : false,
    participants: live.map((p, i) => {
      const u = byId.get(p.userId) || {};
      return { id: p.userId, name: u.name || '?', username: u.username || '', avatarUrl: u.avatarUrl || '', joinedAt: p.joinedAt, mod: mods[i], host: p.userId === m.hostId, mic: !!p.mic, cam: !!p.cam, hand: !!p.hand, sharing: !!p.sharing };
    })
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

  // Meeting starten (jedes Mitglied)
  r.post('/api/chats/:id/meeting', async (ctx) => {
    const { db, user, params, body } = ctx;
    rateLimit('meetstart:' + user._id, 10, 3600000);
    const chat = await getChat(db, params.id);
    if (chat.type !== 'group') fail(400, 'Meetings gibt es nur in Gruppen.');
    await getMembership(db, chat._id, user._id);
    const running = await activeMeeting(db, chat._id);
    if (running) return { meeting: await meetingOut(db, running, user._id), existing: true };
    const m = { _id: newId(), chatId: chat._id, hostId: user._id, title: str((body && body.title) || '', { max: 80, field: 'Titel' }), startedAt: now(), endedAt: null, locked: false };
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
  const myDoc = (db, m, uid) => db.collection('meetpeople').findOne({ meetingId: m._id, userId: uid });
  const requireMod = async (ctx, m) => { if (!(await isMod(ctx.db, m, ctx.user._id))) fail(403, 'Das dürfen nur der Gastgeber sowie Ersteller und Admins der Gruppe.'); };

  // Beitreten (auch zum erneuten Verbinden)
  r.post('/api/meetings/:mid/join', async (ctx) => {
    const { db, user, body } = ctx;
    const m = await load(ctx);
    const mine = await myDoc(db, m, user._id);
    if (mine && mine.removed) fail(423, 'Du wurdest aus diesem Meeting entfernt.');
    const live = liveOf(await db.collection('meetpeople').find({ meetingId: m._id }).toArray());
    const already = live.some((p) => p.userId === user._id);
    if (!already) {
      if (m.locked && !(await isMod(db, m, user._id))) fail(403, 'Das Meeting ist gesperrt. Der Gastgeber muss es erst wieder öffnen.');
      if (live.length >= MAX_PEOPLE) fail(409, `Das Meeting ist voll (höchstens ${MAX_PEOPLE} Personen).`);
    }
    const st = { mic: !!(body && body.mic), cam: !!(body && body.cam) };
    if (mine) await db.collection('meetpeople').updateOne({ _id: mine._id }, { $set: { seenAt: now(), ...st, ...(already ? {} : { joinedAt: now(), hand: false, sharing: false }) } });
    else await db.collection('meetpeople').insertOne({ _id: newId(), meetingId: m._id, userId: user._id, joinedAt: now(), seenAt: now(), hand: false, sharing: false, ...st });
    return { meeting: await meetingOut(db, m, user._id) };
  }, { auth: true });

  // Abfrage (alle ~1,5 s): Lebenszeichen + Teilnehmerliste + neue Signale + neue Chat-Nachrichten
  r.get('/api/meetings/:mid/poll', async (ctx) => {
    const { db, user, query } = ctx;
    const m = await load(ctx);
    const mine = await myDoc(db, m, user._id);
    if (mine && mine.removed) fail(423, 'Du wurdest aus diesem Meeting entfernt.');
    if (!mine || ts(mine.seenAt) <= Date.now() - STALE_MS) fail(403, 'Du bist diesem Meeting nicht beigetreten.');
    await db.collection('meetpeople').updateOne({ _id: mine._id }, { $set: { seenAt: now() } });
    const sigs = await db.collection('meetsignals').find({ meetingId: m._id, to: user._id }).sort({ at: 1 }).limit(200).toArray();
    for (const s of sigs) await db.collection('meetsignals').deleteOne({ _id: s._id });
    const after = (query && query.after) || mine.joinedAt;
    const msgs = (await db.collection('meetchat').find({ meetingId: m._id }).toArray())
      .filter((c) => c.at >= after && c.at >= mine.joinedAt).sort((a, b) => (a.at < b.at ? -1 : 1)).slice(-200);
    const names = new Map();
    for (const c of msgs) if (!names.has(c.userId)) { const u = await db.collection('users').findOne({ _id: c.userId }); names.set(c.userId, u ? u.name : '?'); }
    return {
      meeting: await meetingOut(db, m, user._id),
      signals: sigs.map((s) => ({ from: s.from, data: s.data })),
      chat: msgs.map((c) => ({ id: c._id, userId: c.userId, name: names.get(c.userId), text: c.text, at: c.at }))
    };
  }, { auth: true });

  // Verbindungsdaten (oder Moderations-Befehle) an eine andere Person im Meeting
  r.post('/api/meetings/:mid/signal', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('meetsig:' + user._id, 1200, 60000);
    const m = await load(ctx);
    const live = liveOf(await db.collection('meetpeople').find({ meetingId: m._id }).toArray());
    const to = String((body && body.to) || '');
    if (!live.some((p) => p.userId === user._id) || !live.some((p) => p.userId === to) || to === user._id) fail(400, 'Ungültiges Ziel.');
    const data = JSON.stringify((body && body.data) || {});
    if (data.length > 20000) fail(413, 'Zu groß.');
    await db.collection('meetsignals').insertOne({ _id: newId(), meetingId: m._id, from: user._id, to, data, at: now() });
    return { ok: true };
  }, { auth: true });

  // Eigener Zustand: Mikrofon, Kamera, Hand, Bildschirmfreigabe
  r.post('/api/meetings/:mid/state', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('meetstate:' + user._id, 240, 60000);
    const m = await load(ctx);
    const mine = await myDoc(db, m, user._id);
    if (!mine || mine.removed) fail(403, 'Du bist diesem Meeting nicht beigetreten.');
    const set = {};
    for (const k of ['mic', 'cam', 'hand']) if (body && typeof body[k] === 'boolean') set[k] = body[k];
    if (body && typeof body.sharing === 'boolean') {
      if (body.sharing) {
        const other = liveOf(await db.collection('meetpeople').find({ meetingId: m._id }).toArray()).find((p) => p.sharing && p.userId !== user._id);
        if (other) {
          const u = await db.collection('users').findOne({ _id: other.userId });
          fail(409, `${u ? u.name : 'Jemand'} präsentiert bereits. Es kann immer nur eine Person den Bildschirm teilen.`);
        }
      }
      set.sharing = body.sharing;
    }
    set.seenAt = now();
    await db.collection('meetpeople').updateOne({ _id: mine._id }, { $set: set });
    return { ok: true };
  }, { auth: true });

  // Meeting-Chat
  r.post('/api/meetings/:mid/chat', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('meetchat:' + user._id, 40, 60000);
    const m = await load(ctx);
    const mine = await myDoc(db, m, user._id);
    if (!mine || mine.removed) fail(403, 'Du bist diesem Meeting nicht beigetreten.');
    const text = str((body && body.text) || '', { max: 1000, field: 'Nachricht' }).trim();
    if (!text) fail(400, 'Die Nachricht ist leer.');
    const c = { _id: newId(), meetingId: m._id, userId: user._id, text, at: now() };
    await db.collection('meetchat').insertOne(c);
    return { message: { id: c._id, userId: user._id, name: user.name, text, at: c.at } };
  }, { auth: true });

  // Moderation: stummschalten (eine Person oder alle anderen)
  r.post('/api/meetings/:mid/mute', async (ctx) => {
    const { db, user, body } = ctx;
    const m = await load(ctx);
    await requireMod(ctx, m);
    const live = liveOf(await db.collection('meetpeople').find({ meetingId: m._id }).toArray());
    const targets = body && body.all ? live.filter((p) => p.userId !== user._id) : live.filter((p) => p.userId === String((body && body.userId) || ''));
    if (!targets.length) fail(404, 'Diese Person ist nicht im Meeting.');
    for (const p of targets) await db.collection('meetsignals').insertOne({ _id: newId(), meetingId: m._id, from: user._id, to: p.userId, data: JSON.stringify({ type: 'ctl', action: 'mute' }), at: now() });
    return { ok: true, count: targets.length };
  }, { auth: true });

  // Moderation: Person aus dem Meeting entfernen (kann nicht wieder beitreten)
  r.post('/api/meetings/:mid/remove', async (ctx) => {
    const { db, user, body } = ctx;
    const m = await load(ctx);
    await requireMod(ctx, m);
    const uid = String((body && body.userId) || '');
    if (uid === user._id) fail(400, 'Du kannst dich nicht selbst entfernen.');
    if (uid === m.hostId) fail(403, 'Der Gastgeber kann nicht entfernt werden.');
    const doc = await myDoc(db, m, uid);
    if (!doc) fail(404, 'Diese Person ist nicht im Meeting.');
    await db.collection('meetpeople').updateOne({ _id: doc._id }, { $set: { removed: true, sharing: false, hand: false } });
    db.collection('meetsignals').deleteMany({ meetingId: m._id, to: uid }).catch(() => {});
    return { ok: true };
  }, { auth: true });

  // Moderation: Meeting sperren / entsperren
  r.post('/api/meetings/:mid/lock', async (ctx) => {
    const { db, body } = ctx;
    const m = await load(ctx);
    await requireMod(ctx, m);
    const locked = !!(body && body.locked);
    await db.collection('meetings').updateOne({ _id: m._id }, { $set: { locked } });
    return { ok: true, locked };
  }, { auth: true });

  // Verlassen
  r.post('/api/meetings/:mid/leave', async (ctx) => {
    const { db, user } = ctx;
    const m0 = await db.collection('meetings').findOne({ _id: ctx.params.mid });
    if (!m0 || m0.endedAt) return { ok: true };
    const mine = await myDoc(db, m0, user._id);
    if (mine && !mine.removed) await db.collection('meetpeople').deleteOne({ _id: mine._id });
    const left = liveOf(await db.collection('meetpeople').find({ meetingId: m0._id }).toArray());
    if (!left.length) await endMeeting(db, m0); else await tidy(db, m0);
    return { ok: true };
  }, { auth: true });

  // Fuer alle beenden (Gastgeber, Ersteller und Admins)
  r.post('/api/meetings/:mid/end', async (ctx) => {
    const { db } = ctx;
    const m = await db.collection('meetings').findOne({ _id: ctx.params.mid });
    if (!m || m.endedAt) return { ok: true };
    await requireMod(ctx, m);
    await endMeeting(db, m);
    return { ok: true };
  }, { auth: true });
}
