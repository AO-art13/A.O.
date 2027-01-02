// ─────────────────────────────────────────────────────────────
//  Merken, Reposts, Stories, Audioanrufe, verlaufseintrag loeschen
// ─────────────────────────────────────────────────────────────
import { createHmac } from 'node:crypto';
import { dmChatFor, systemMessage, pushNewMessage } from './api-chats.js';
import { pushToUser } from './api-push.js';
import { now, newId, fail, str, rateLimit, oneOf } from './core.js';
import { notify, loadUsersMap, canViewProfile } from './api-users.js';
import { assertCanDm } from './api-chats.js';
import { userCard } from './model.js';
import { isOwner, isMod } from './api-admin.js';

const STORY_TTL_MS = 24 * 3600 * 1000;
const TEXT_COLORS = ['#ffffff', '#111111', '#f5c542', '#ff6b6b', '#7ee081', '#6cb8ff', '#c9a7ff'];
const TEXT_POS = ['top', 'middle', 'bottom'];
const isHttpUrl = (u) => { try { const x = new URL(u); return x.protocol === 'https:' || x.protocol === 'http:'; } catch { return false; } };

// Text-Ebenen, Link und Sound einer Story pruefen; der Sound kommt immer aus der Datenbank (nur eigene Poem/Quran-Beitraege)
async function storyExtras(db, user, body, keep = {}, storage = null) {
  const out = {};
  if ('texts' in body) {
    const arr = Array.isArray(body.texts) ? body.texts.slice(0, 12) : [];
    const num = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n * 100) / 100)) : d; };
    out.texts = arr.map((t) => {
      const item = {
        text: str((t && t.text) || '', { max: 140, field: 'Text' }).trim(),
        color: oneOf(t && t.color, TEXT_COLORS, '#ffffff'),
        pos: oneOf(t && t.pos, TEXT_POS, 'middle'),
        size: oneOf(t && t.size, ['s', 'm', 'l'], 'm'),
        x: num(t && t.x, 0, 100, 50), y: num(t && t.y, 0, 100, 50), scale: num(t && t.scale, 0.4, 4, 1),
        rot: num(t && t.rot, -360, 360, 0)
      };
      if (t && t.emoji === true) item.emoji = true;
      if (t && t.img && typeof t.img.url === 'string' && typeof t.img.publicId === 'string') {
        const im = { url: t.img.url.slice(0, 600), publicId: t.img.publicId.slice(0, 200), mediaType: 'image' };
        if (storage) storage.assertOwnMedia(im);
        item.img = { url: im.url, publicId: im.publicId };
      }
      if (t && t.url) {
        const url = String(t.url).trim().slice(0, 500);
        if (!isHttpUrl(url)) fail(400, 'Der Link muss mit http:// oder https:// beginnen.');
        item.url = url;
      }
      return item;
    }).filter((t) => t.text || t.img);
  }
  if ('link' in body) {
    const l = body.link;
    if (!l || !l.url) out.link = null;
    else {
      const url = String(l.url).trim().slice(0, 500);
      if (!isHttpUrl(url)) fail(400, 'Der Link muss mit http:// oder https:// beginnen.');
      out.link = { url, label: str(l.label || '', { max: 40, field: 'Link-Name' }).trim() };
    }
  }
  if ('soundId' in body) {
    if (!body.soundId) out.sound = null;
    else {
      const v = await db.collection('videos').findOne({ _id: String(body.soundId), authorId: user._id, kind: 'nasheed' });
      if (!v || !v.mediaUrl) fail(404, 'Dieser Sound wurde nicht gefunden. Du kannst nur eigene Poem- und Quran-Beitraege nutzen.');
      out.sound = { id: v._id, title: String(v.title || '').slice(0, 80), url: v.mediaUrl };
    }
  }
  return { ...keep, ...out };
}
const destroyStory = (storage, s) => {
  try { storage.destroy(s.media.publicId, s.media.mediaType === 'video' ? 'video' : 'image'); } catch { /* egal */ }
  for (const t of s.texts || []) { if (t && t.img && t.img.publicId) { try { storage.destroy(t.img.publicId, 'image'); } catch { /* egal */ } } }
};
const extrasOut = (s) => ({ texts: s.texts || [], link: s.link || null, sound: s.sound || null });
const CALL_RING_MS = 45 * 1000;
const iso = (ms) => new Date(ms).toISOString();

async function visibleVideo(ctx, id) {
  const v = await ctx.db.collection('videos').findOne({ _id: id });
  if (!v || (v.visibility === 'private' && (!ctx.user || ctx.user._id !== v.authorId))) fail(404, 'Dieser Beitrag existiert nicht (mehr).');
  return v;
}

export function registerSocialRoutes(r) {
  // ── Merken (gespeicherte Videos) ──
  r.post('/api/videos/:id/save', async (ctx) => {
    const v = await visibleVideo(ctx, ctx.params.id);
    await ctx.db.collection('saves').updateOne({ _id: ctx.user._id + ':' + v._id }, { $set: { userId: ctx.user._id, videoId: v._id, createdAt: now() } }, { upsert: true });
    return { saved: true };
  }, { auth: true });
  r.delete('/api/videos/:id/save', async (ctx) => {
    await ctx.db.collection('saves').deleteOne({ _id: ctx.user._id + ':' + ctx.params.id });
    return { saved: false };
  }, { auth: true });
  r.get('/api/me/saved', async (ctx) => {
    const rows = await ctx.db.collection('saves').find({ userId: ctx.user._id }).sort({ createdAt: -1 }).limit(60).toArray();
    return { videoIds: rows.map((x) => x.videoId) };
  }, { auth: true });

  // ── Reposts ──
  r.post('/api/videos/:id/repost', async (ctx) => {
    const { db, user } = ctx;
    rateLimit('repost:' + user._id, 60, 3600000);
    const v = await visibleVideo(ctx, ctx.params.id);
    if (v.visibility !== 'public') fail(403, 'Nur oeffentliche Beitraege koennen geteilt werden.');
    if (v.authorId === user._id) fail(400, 'Du kannst deinen eigenen Beitrag nicht reposten.');
    const id = user._id + ':' + v._id;
    const had = await db.collection('reposts').findOne({ _id: id });
    if (!had) {
      await db.collection('reposts').insertOne({ _id: id, userId: user._id, videoId: v._id, createdAt: now() });
      await db.collection('videos').updateOne({ _id: v._id }, { $inc: { reposts: 1 } });
      await notify(db, v.authorId, 'repost', user, { videoId: v._id, title: v.title });
    }
    return { reposted: true };
  }, { auth: true });
  r.delete('/api/videos/:id/repost', async (ctx) => {
    const del = await ctx.db.collection('reposts').deleteOne({ _id: ctx.user._id + ':' + ctx.params.id });
    if (del.deletedCount) await ctx.db.collection('videos').updateOne({ _id: ctx.params.id }, { $inc: { reposts: -1 } });
    return { reposted: false };
  }, { auth: true });
  r.get('/api/users/:id/reposts', async (ctx) => {
    const { db, user } = ctx;
    const owner = await db.collection('users').findOne({ _id: ctx.params.id });
    if (!owner || !(await canViewProfile(db, user, owner))) return { videoIds: [] };
    const rows = await db.collection('reposts').find({ userId: owner._id }).sort({ createdAt: -1 }).limit(60).toArray();
    return { videoIds: rows.map((x) => x.videoId) };
  });
  // Mein Status zu einem Beitrag (gemerkt / repostet)
  r.get('/api/videos/:id/mystate', async (ctx) => {
    const k = ctx.user._id + ':' + ctx.params.id;
    const [s, rp] = await Promise.all([ctx.db.collection('saves').findOne({ _id: k }), ctx.db.collection('reposts').findOne({ _id: k })]);
    return { saved: !!s, reposted: !!rp };
  }, { auth: true });

  // ── Einzelnen Verlaufseintrag loeschen ──
  r.delete('/api/me/history/:videoId', async (ctx) => {
    await ctx.db.collection('views').updateMany({ userId: ctx.user._id, videoId: ctx.params.videoId }, { $set: { userId: null } });
    return { ok: true };
  }, { auth: true });

  // ── Stories (24 Stunden sichtbar) ──
  r.post('/api/stories', async (ctx) => {
    const { db, user, body, storage } = ctx;
    rateLimit('story:' + user._id, 30, 3600000);
    const media = body.media || {};
    storage.assertOwnMedia(media);
    const mediaType = oneOf(media.mediaType, ['image', 'video'], 'image');
    const story = {
      _id: newId(), authorId: user._id, media: { url: media.url, publicId: media.publicId, mediaType },
      caption: str(body.caption || '', { max: 200, field: 'Text' }), createdAt: now(), expiresAt: iso(Date.now() + STORY_TTL_MS), viewers: [],
      archive: body.archive !== false     // in der privaten Galerie behalten (Standard)
    };
    Object.assign(story, await storyExtras(db, user, body, {}, storage));
    // Nur in die private Galerie legen (nicht als Story zeigen)
    if (body.private === true) { story.archive = true; story.expiresAt = iso(Date.now() - 1000); }
    await db.collection('stories').insertOne(story);
    return { id: story._id };
  }, { auth: true });

  r.get('/api/stories', async (ctx) => {
    const { db, user } = ctx;
    const nowIso = now();
    const follows = await db.collection('follows').find({ followerId: user._id }).toArray();
    const authorIds = [user._id, ...follows.map((f) => f.followingId)];
    const all = await db.collection('stories').find({ authorId: { $in: authorIds } }).sort({ createdAt: 1 }).toArray();
    const live = all.filter((s) => s.expiresAt > nowIso);
    const map = await loadUsersMap(db, [...new Set(live.map((s) => s.authorId))]);
    const groups = new Map();
    for (const s of live) {
      const a = map.get(s.authorId); if (!a) continue;
      if ((a.blockedIds || []).includes(user._id) || (user.blockedIds || []).includes(a._id)) continue;
      if (a._id !== user._id && !(await canViewProfile(db, user, a))) continue;
      if (!groups.has(a._id)) groups.set(a._id, { author: userCard(a), items: [], allSeen: true });
      const g = groups.get(a._id);
      const seen = (s.viewers || []).includes(user._id);
      if (!seen) g.allSeen = false;
      g.items.push({ id: s._id, media: s.media, caption: s.caption, createdAt: s.createdAt, expiresAt: s.expiresAt, seen, ...extrasOut(s), views: a._id === user._id ? (s.viewers || []).length : undefined });
    }
    const out = [...groups.values()].sort((a, b) => (a.author.id === user._id ? -1 : b.author.id === user._id ? 1 : (a.allSeen - b.allSeen)));
    // Abgelaufene Stories nebenbei aufraeumen
    const dead = all.filter((s) => s.archive === false && s.expiresAt <= nowIso && s.expiresAt < iso(Date.now() - 6 * 3600 * 1000));
    for (const s of dead.slice(0, 20)) { destroyStory(ctx.storage, s); await db.collection('stories').deleteOne({ _id: s._id }); }
    return { stories: out };
  }, { auth: true });

  // Private Galerie: alle eigenen Stories (auch abgelaufene), nur fuer mich sichtbar
  r.get('/api/stories/gallery', async (ctx) => {
    const { db, user, query } = ctx;
    const q = { authorId: user._id, archive: { $ne: false } };
    if (query.before) q.createdAt = { $lt: String(query.before) };
    const limit = 60;
    const list = await db.collection('stories').find(q).sort({ createdAt: -1 }).limit(limit).toArray();
    const nowIso = now();
    return {
      items: list.map((s) => ({ id: s._id, media: s.media, caption: s.caption, createdAt: s.createdAt, expiresAt: s.expiresAt, live: s.expiresAt > nowIso, views: (s.viewers || []).length, ...extrasOut(s) })),
      hasMore: list.length === limit, cursor: list.length ? list[list.length - 1].createdAt : ''
    };
  }, { auth: true });

  // Eigene Story / Galerie-Eintrag bearbeiten: Text, Text-Ebenen, Link, Sound
  r.patch('/api/stories/:id', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('story-edit:' + user._id, 120, 3600000);
    const s = await db.collection('stories').findOne({ _id: ctx.params.id });
    if (!s || s.authorId !== user._id) fail(404, 'Story nicht gefunden.');
    const set = await storyExtras(db, user, body, {}, ctx.storage);
    if ('caption' in body) set.caption = str(body.caption || '', { max: 200, field: 'Text' });
    if (Object.keys(set).length) await db.collection('stories').updateOne({ _id: s._id }, { $set: set });
    return { ok: true };
  }, { auth: true });

  // Aus der Galerie noch einmal fuer 24 Stunden teilen
  r.post('/api/stories/:id/reshare', async (ctx) => {
    const { db, user } = ctx;
    rateLimit('story:' + user._id, 30, 3600000);
    const s = await db.collection('stories').findOne({ _id: ctx.params.id });
    if (!s || s.authorId !== user._id) fail(404, 'Story nicht gefunden.');
    await db.collection('stories').updateOne({ _id: s._id }, { $set: { createdAt: now(), expiresAt: iso(Date.now() + STORY_TTL_MS), viewers: [], archive: true } });
    return { ok: true };
  }, { auth: true });

  // Nur aus dem 24-Stunden-Feed nehmen, in der Galerie behalten
  r.post('/api/stories/:id/unshare', async (ctx) => {
    const { db, user } = ctx;
    const s = await db.collection('stories').findOne({ _id: ctx.params.id });
    if (!s || s.authorId !== user._id) fail(404, 'Story nicht gefunden.');
    if (s.archive === false) { destroyStory(ctx.storage, s); await db.collection('stories').deleteOne({ _id: s._id }); }
    else await db.collection('stories').updateOne({ _id: s._id }, { $set: { expiresAt: iso(Date.now() - 1000) } });
    return { ok: true };
  }, { auth: true });

  // Wer hat meine Story gesehen? Nur der Autor, neueste zuerst
  r.get('/api/stories/:id/viewers', async (ctx) => {
    const { db, user } = ctx;
    const s = await db.collection('stories').findOne({ _id: ctx.params.id });
    if (!s) fail(404, 'Story nicht gefunden.');
    if (s.authorId !== user._id) fail(403, 'Nur du siehst, wer deine Story gesehen hat.');
    const ids = [...(s.viewers || [])].reverse();
    const map = await loadUsersMap(db, ids);
    return { viewers: ids.map((id) => map.get(id)).filter(Boolean).map((u) => userCard(u)), total: ids.length };
  }, { auth: true });

  r.post('/api/stories/:id/view', async (ctx) => {
    const s = await ctx.db.collection('stories').findOne({ _id: ctx.params.id });
    if (!s) return { ok: true };
    if (s.authorId !== ctx.user._id && !(s.viewers || []).includes(ctx.user._id)) await ctx.db.collection('stories').updateOne({ _id: s._id }, { $set: { viewers: [...(s.viewers || []), ctx.user._id].slice(-500) } });
    return { ok: true };
  }, { auth: true });

  // Auf eine Story reagieren (Emoji) oder direkt antworten: kommt als Privatnachricht beim Autor an
  r.post('/api/stories/:id/reply', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('story-reply:' + user._id, 120, 3600000);
    const s = await db.collection('stories').findOne({ _id: ctx.params.id });
    if (!s || s.expiresAt <= now()) fail(404, 'Diese Story ist nicht mehr verfuegbar.');
    if (s.authorId === user._id) fail(400, 'Du kannst nicht auf deine eigene Story antworten.');
    const author = await db.collection('users').findOne({ _id: s.authorId });
    if (!author || !(await canViewProfile(db, user, author))) fail(404, 'Diese Story ist nicht mehr verfuegbar.');
    await assertCanDm(db, user, author);
    const emoji = body.emoji ? String(body.emoji).trim() : '';
    if (emoji && (emoji.length > 16 || !/^[\p{Extended_Pictographic}\uFE0F\u200D\p{Emoji_Modifier}]+$/u.test(emoji))) fail(400, 'Ungueltiges Emoji.');
    const text = emoji || str(body.text, { max: 1000, min: 1, field: 'Nachricht' });
    const chat = await dmChatFor(db, user, author);
    const label = emoji ? 'Hat auf deine Story reagiert' : 'Antwort auf deine Story';
    const msg = { _id: newId(), chatId: chat._id, type: 'text', senderId: user._id, text, reactions: [], hiddenFor: [], createdAt: now(), updatedAt: now(), replyTo: { id: null, text: (label + (s.caption ? ': ' + s.caption : '')).slice(0, 200), senderName: 'Story' }, storyId: s._id };
    await db.collection('messages').insertOne(msg);
    await db.collection('chats').updateOne({ _id: chat._id }, { $set: { lastMessage: { text: (emoji ? 'Story: ' : '') + text.slice(0, 110), senderName: user.name, senderId: user._id, type: 'text' }, lastMessageAt: msg.createdAt } });
    pushNewMessage(db, chat, msg, user, (emoji ? 'Reaktion auf deine Story: ' : '') + text.slice(0, 120)).catch(() => {});
    return { ok: true };
  }, { auth: true });

  r.delete('/api/stories/:id', async (ctx) => {
    const s = await ctx.db.collection('stories').findOne({ _id: ctx.params.id });
    if (!s || s.authorId !== ctx.user._id) fail(404, 'Story nicht gefunden.');
    destroyStory(ctx.storage, s);
    await ctx.db.collection('stories').deleteOne({ _id: s._id });
    return { ok: true };
  }, { auth: true });

  // ── Audioanrufe (WebRTC, Signalisierung ueber den Server) ──
  const callOut = (c, me, map) => {
    const peerId = c.callerId === me ? c.calleeId : c.callerId;
    return { id: c._id, state: c.state, incoming: c.calleeId === me, peer: userCard(map.get(peerId)), startedAt: c.answeredAt || null, endReason: c.endReason || null, video: !!c.video };
  };
  // Eintrag im Privatchat: wer wen angerufen hat und wie es ausging (einmal pro Anruf)
  const logCall = async (db, c, reason) => {
    try {
      if (await db.collection('messages').findOne({ 'call.id': c._id })) return;
      const [caller, callee] = await Promise.all([db.collection('users').findOne({ _id: c.callerId }), db.collection('users').findOne({ _id: c.calleeId })]);
      if (!caller || !callee) return;
      const chat = await dmChatFor(db, caller, callee);
      const kind = c.answeredAt ? 'ended' : reason === 'declined' ? 'declined' : reason === 'cancelled' ? 'cancelled' : 'missed';
      const seconds = c.answeredAt ? Math.max(0, Math.round((Date.now() - Date.parse(c.answeredAt)) / 1000)) : 0;
      const what = c.video ? 'Videoanruf' : 'Audioanruf';
      const text = kind === 'ended' ? `${what}, ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')} Min.` : kind === 'declined' ? (c.video ? 'Videoanruf abgelehnt' : 'Anruf abgelehnt') : kind === 'cancelled' ? (c.video ? 'Videoanruf abgebrochen' : 'Anruf abgebrochen') : (c.video ? 'Verpasster Videoanruf' : 'Verpasster Anruf');
      await systemMessage(db, chat, text, { call: { id: c._id, kind, callerId: c.callerId, seconds, video: !!c.video } });
    } catch { /* der Anruf selbst soll nie am Protokoll scheitern */ }
  };

  const activeCallOf = async (db, uid) => {
    const cutoff = iso(Date.now() - CALL_RING_MS);
    const list = await db.collection('calls').find({ $or: [{ callerId: uid }, { calleeId: uid }], state: { $in: ['ringing', 'active'] } }).sort({ createdAt: -1 }).limit(5).toArray();
    for (const c of list) {
      if (c.state === 'ringing' && c.createdAt < cutoff) { await db.collection('calls').updateOne({ _id: c._id }, { $set: { state: 'ended', endReason: 'missed', endedAt: now() } }); await logCall(db, c, 'missed'); continue; }
      return c;
    }
    return null;
  };

  // Klingeln auf dem Handy: ein Push loest nur EINEN Ton/Vibration aus. Damit es wie ein Anruf klingelt,
  // wird der Push waehrend des Klingelns alle paar Sekunden wiederholt (gleiches Tag + renotify).
  // Beendet/angenommen/abgelehnt -> "call-end" schliesst die Benachrichtigung; unbeantwortet -> "Verpasster Anruf".
  const RING_PUSH_EVERY_MS = 4500;
  const ringCallee = (db, call, caller, callee, url) => {
    const base = { callId: call._id, video: !!call.video, name: caller.name, url, ttl: 30 };
    pushToUser(db, callee._id, { type: 'call', ...base, at: Date.now() }, { ttl: 30 });
    let n = 0;
    const tick = async () => {
      try {
        const cur = await db.collection('calls').findOne({ _id: call._id });
        if (!cur || cur.state !== 'ringing') return;
        if (Date.now() - new Date(call.createdAt).getTime() >= CALL_RING_MS) {
          await db.collection('calls').updateOne({ _id: call._id, state: 'ringing' }, { $set: { state: 'ended', endReason: 'missed', endedAt: now() } });
          await logCall(db, call, 'missed');
          await pushToUser(db, callee._id, { type: 'call-end', callId: call._id }, { ttl: 30 });
          await pushToUser(db, callee._id, { type: 'missed', name: caller.name, video: !!call.video, url, at: Date.now() }, { ttl: 3600, urgency: 'normal' });
          return;
        }
        n++;
        pushToUser(db, callee._id, { type: 'call', ...base, at: Date.now(), again: n }, { ttl: 20 });
      } catch { /* naechster Versuch */ }
      setTimeout(tick, RING_PUSH_EVERY_MS).unref();
    };
    setTimeout(tick, RING_PUSH_EVERY_MS).unref();
  };
  const stopRinging = (db, call) => pushToUser(db, call.calleeId, { type: 'call-end', callId: call._id }, { ttl: 30 });

  // ICE-Server fuer Anrufe: STUN + TURN (Relay, damit Anrufe auch hinter strengen Routern/Mobilfunk klappen).
  // Eigener TURN-Server: TURN_URLS="turn:host:3478,turns:host:5349", dazu entweder TURN_USERNAME + TURN_CREDENTIAL
  // oder TURN_SECRET (coturn "use-auth-secret", zeitlich begrenzte Zugangsdaten). Ohne Angabe: oeffentlicher Open-Relay-Dienst als Notloesung.
  r.get('/api/calls/ice', async (ctx) => {
    const servers = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
    const urls = String(process.env.TURN_URLS || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (urls.length && process.env.TURN_SECRET) {
      const exp = Math.floor(Date.now() / 1000) + 6 * 3600;
      const username = exp + ':' + ctx.user._id;
      const credential = createHmac('sha1', process.env.TURN_SECRET).update(username).digest('base64');
      servers.push({ urls, username, credential });
    } else if (urls.length && process.env.TURN_USERNAME) {
      servers.push({ urls, username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL || '' });
    } else {
      servers.push({ urls: ['turn:openrelay.metered.ca:80', 'turn:openrelay.metered.ca:443', 'turns:openrelay.metered.ca:443?transport=tcp'], username: 'openrelayproject', credential: 'openrelayproject' });
    }
    return { iceServers: servers };
  }, { auth: true });

  r.post('/api/calls', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('call:' + user._id, 20, 600000);
    const to = await db.collection('users').findOne({ _id: String(body.to || '') });
    if (!to || to._id === user._id) fail(404, 'Nutzer nicht gefunden.');
    await assertCanDm(db, user, to);
    const video = body.video === true;
    // Videoanrufe zeigen Gesichter: nur zwischen Personen gleichen Geschlechts (zwei getrennte Welten).
    // Ausnahme: Admins (Betreiber und Moderator:innen) untereinander.
    const isAdm = (u) => isOwner(u) || isMod(u);
    if (video && !(isAdm(user) && isAdm(to)) && !(user.gender && user.gender === to.gender)) fail(403, 'Videoanrufe sind nur zwischen Personen gleichen Geschlechts moeglich.', { code: 'VIDEO_GENDER' });
    if (await activeCallOf(db, user._id)) fail(409, 'Du bist bereits in einem Anruf.', { code: 'BUSY' });
    if (await activeCallOf(db, to._id)) fail(409, `${to.name} telefoniert gerade.`, { code: 'BUSY' });
    const call = { _id: newId(), callerId: user._id, calleeId: to._id, state: 'ringing', video, signals: [], createdAt: now() };
    await db.collection('calls').insertOne(call);
    const chat = await dmChatFor(db, user, to);
    ringCallee(db, call, user, to, '/#/chat/' + chat._id);
    return { id: call._id };
  }, { auth: true });

  // Abfrage: eingehender/aktueller Anruf plus neue Signale (since = letzte gesehene Nummer)
  r.get('/api/calls/poll', async (ctx) => {
    const { db, user, query } = ctx;
    let c = await activeCallOf(db, user._id);
    if (!c && query.id) {
      const last = await db.collection('calls').findOne({ _id: String(query.id) });
      if (last && (last.callerId === user._id || last.calleeId === user._id)) c = last;   // Ende mitbekommen
    }
    if (!c) return { call: null, signals: [], last: 0 };
    const map = await loadUsersMap(db, [c.callerId, c.calleeId]);
    const since = parseInt(query.since || '0', 10) || 0;
    const sigs = (c.signals || []).filter((s) => s.to === user._id && s.n > since);
    return { call: callOut(c, user._id, map), signals: sigs.map((s) => ({ n: s.n, type: s.type, data: s.data })), last: (c.signals || []).length ? c.signals[c.signals.length - 1].n : 0 };
  }, { auth: true });

  r.post('/api/calls/:id/answer', async (ctx) => {
    const c = await ctx.db.collection('calls').findOne({ _id: ctx.params.id });
    if (!c || c.calleeId !== ctx.user._id || c.state !== 'ringing') fail(404, 'Anruf nicht mehr verfuegbar.');
    await ctx.db.collection('calls').updateOne({ _id: c._id }, { $set: { state: 'active', answeredAt: now() } });
    stopRinging(ctx.db, c);
    return { ok: true };
  }, { auth: true });

  r.post('/api/calls/:id/signal', async (ctx) => {
    const { db, user, body } = ctx;
    const c = await db.collection('calls').findOne({ _id: ctx.params.id });
    if (!c || (c.callerId !== user._id && c.calleeId !== user._id) || c.state === 'ended') fail(404, 'Anruf nicht mehr verfuegbar.');
    const type = oneOf(body.type, ['offer', 'answer', 'ice', 'cam', 'rejoin'], null);
    if (!type) fail(400, 'Ungueltiges Signal.');
    const data = JSON.stringify(body.data || {}).slice(0, 20000);
    const sigs = c.signals || [];
    sigs.push({ n: (sigs.length ? sigs[sigs.length - 1].n : 0) + 1, to: c.callerId === user._id ? c.calleeId : c.callerId, type, data: JSON.parse(data) });
    await db.collection('calls').updateOne({ _id: c._id }, { $set: { signals: sigs.slice(-200) } });
    return { ok: true };
  }, { auth: true });

  r.post('/api/calls/:id/end', async (ctx) => {
    const c = await ctx.db.collection('calls').findOne({ _id: ctx.params.id });
    if (!c || (c.callerId !== ctx.user._id && c.calleeId !== ctx.user._id)) fail(404, 'Anruf nicht gefunden.');
    if (c.state !== 'ended') {
      const reason = c.state === 'ringing' ? (c.callerId === ctx.user._id ? 'cancelled' : 'declined') : 'hangup';
      await ctx.db.collection('calls').updateOne({ _id: c._id }, { $set: { state: 'ended', endReason: reason, endedAt: now() } });
      await logCall(ctx.db, c, reason);
      if (c.state === 'ringing') stopRinging(ctx.db, c);
    }
    return { ok: true };
  }, { auth: true });
}
