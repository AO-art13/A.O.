// ─────────────────────────────────────────────────────────────
//  Strahl – Live-Uebertragungen (Livestream an viele Zuschauende)
//
//  Technik: Die sendende Person nimmt Kamera/Mikrofon (oder den Bildschirm) im Browser mit MediaRecorder auf und
//  schickt die Aufnahme im Sekundentakt an den Server. Der Server schneidet den Strom an den Containergrenzen
//  (WebM-Cluster bzw. MP4-Fragmente) in kleine, eigenstaendig abspielbare Segmente und haelt die letzten Segmente im
//  Arbeitsspeicher. Zuschauende holen Segmente per HTTP und spielen sie ueber Media Source Extensions ab.
//  Dadurch kann ein einzelner Sender beliebig viele Zuschauende erreichen (ohne dass der Sender mehrfach senden muss).
//
//  Regeln: Strahl ist (auf ausdruecklichen Wunsch) NICHT nach Geschlecht getrennt – alle angemeldeten Personen sehen alles. Pro Person hoechstens eine Uebertragung gleichzeitig. Chat, Herzen und
//  Zuschauerzahl leben nur waehrend der Uebertragung (nichts wird dauerhaft gespeichert, es gibt keine Aufzeichnung).
// ─────────────────────────────────────────────────────────────
import { now, newId, fail, str, rateLimit, readBody, corsHeaders } from './core.js';
import { isOwner, isMod } from './api-admin.js';
import { notify } from './api-users.js';

const MAX_SEGMENTS = 24;            // so viele Segmente bleiben im Speicher (rund 1 bis 2 Minuten)
const MAX_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const STALE_SENDER_MS = 30000;      // kommt so lange nichts vom Sender, endet die Uebertragung
const VIEWER_STALE_MS = 12000;
const MAX_VIEWERS = 400;
const MAX_CHAT = 200;

/** @type {Map<string, any>} */
const streams = new Map();           // id -> Zustand der laufenden Uebertragung

// Strahl ist nicht nach Geschlecht getrennt: alle angemeldeten Personen sehen alle Uebertragungen.
// Ausnahme: Frauen koennen beim Start waehlen, nur fuer verifizierte Frauen zu senden (audience 'verified-women').
// Diese sehen nur: die sendende Person selbst, verifizierte Frauen, der Inhaber und die Moderation.
const isVerifiedWoman = (u) => !!u && u.gender === 'female' && u.womenVerified === true;
const visibleTo = (u, s) => !!u && (!s || s.audience !== 'verified-women' || u._id === s.hostId || isVerifiedWoman(u) || isOwner(u) || isMod(u));
// Kommentare: Nur die sendende Person (sowie Inhaber/Moderation) sieht Maenner- und Frauen-Kommentare zusammen.
// Alle anderen sehen die eigenen Geschlechts-Kommentare und die der sendenden Person.
const chatVisible = (u, s, m) => m.host || u._id === s.hostId || isOwner(u) || isMod(u) || (m.g || '') === (u.gender || '');
const pushEv = (s, type, m, extra = {}) => { s.evSeq += 1; s.ev.push({ n: s.evSeq, type, id: m.id, host: !!m.host, userId: m.userId, g: m.g || '', ...extra }); while (s.ev.length > 400) s.ev.shift(); };
const canEnd = (u, s) => !!u && (u._id === s.hostId || isOwner(u) || isMod(u));

// ── Container-Schnitt ─────────────────────────────────────────
const CLUSTER_ID = Buffer.from([0x1f, 0x43, 0xb6, 0x75]);
/** Position des naechsten Segmentbeginns ab 'from' (WebM: Cluster, MP4: moof-Box) oder -1 */
function nextBoundary(buf, from, kind) {
  if (kind === 'mp4') {
    for (let i = Math.max(4, from + 4); i + 4 <= buf.length; i++) {
      if (buf[i] === 0x6d && buf[i + 1] === 0x6f && buf[i + 2] === 0x6f && buf[i + 3] === 0x66) return i - 4;   // 'moof'
    }
    return -1;
  }
  return buf.indexOf(CLUSTER_ID, from);
}

function pushSegment(s, data) {
  s.seq += 1;
  s.segs.push({ seq: s.seq, buf: data, at: Date.now() });
  while (s.segs.length > MAX_SEGMENTS) s.segs.shift();
}

/** Nimmt rohe Aufnahmebloecke entgegen und gibt vollstaendige Segmente frei */
function ingest(s, data) {
  s.pending = s.pending ? Buffer.concat([s.pending, data]) : data;
  if (s.pending.length > MAX_BUFFER_BYTES) { s.pending = null; fail(413, 'Der Datenstrom ist zu gross.'); }
  if (!s.init) {
    const b = nextBoundary(s.pending, 0, s.kind);
    if (b < 0) return;                       // Kopfdaten noch nicht komplett
    s.init = s.pending.subarray(0, b);
    s.pending = s.pending.subarray(b);
  }
  // Alles bis zum letzten Segmentbeginn ist abgeschlossen
  let start = 0, next;
  while ((next = nextBoundary(s.pending, start + 1, s.kind)) > 0) {
    if (next > start) pushSegment(s, Buffer.from(s.pending.subarray(start, next)));
    start = next;
  }
  s.pending = Buffer.from(s.pending.subarray(start));
}

function viewerCount(s) {
  const t = Date.now();
  for (const [id, at] of s.viewers) if (t - at > VIEWER_STALE_MS) s.viewers.delete(id);
  return s.viewers.size;
}

function finish(s, reason) {
  if (s.ended) return;
  s.ended = true; s.endReason = reason || 'host';
  s.endedAt = Date.now();
  s.segs = []; s.pending = null; s.init = null;
  setTimeout(() => streams.delete(s.id), 60000).unref?.();
}

function sweep() {
  const t = Date.now();
  for (const s of streams.values()) {
    if (!s.ended && t - s.lastFromHost > STALE_SENDER_MS) finish(s, 'lost');
  }
}
setInterval(sweep, 5000).unref?.();

const card = (s, u) => ({
  id: s.id, title: s.title, kind: s.source, startedAt: new Date(s.startedAt).toISOString(), viewers: viewerCount(s), hearts: s.hearts,
  host: { id: s.hostId, name: s.hostName, username: s.hostUsername, avatarUrl: s.hostAvatar },
  audience: s.audience, thumb: s.thumb || '', mine: !!u && u._id === s.hostId, gender: s.gender
});

function binary(res, buf, type = 'application/octet-stream') {
  res.writeHead(200, { ...corsHeaders(res), 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
  res.end(buf);
}

function get(ctx) {
  const s = streams.get(ctx.params.id);
  if (!s) fail(404, 'Diese Übertragung gibt es nicht (mehr).');
  if (!visibleTo(ctx.user, s)) fail(403, 'Diese Übertragung ist für dich nicht sichtbar.');
  return s;
}

export function registerLiveRoutes(r) {
  // Liste aller laufenden Uebertragungen (nur die fuer mich sichtbaren)
  r.get('/api/live', async ({ user }) => {
    const list = [...streams.values()].filter((s) => !s.ended && visibleTo(user, s)).sort((a, b) => viewerCount(b) - viewerCount(a) || b.startedAt - a.startedAt);
    return { streams: list.map((s) => card(s, user)) };
  }, { auth: true });

  // Uebertragung starten
  r.post('/api/live', async ({ db, user, body }) => {
    rateLimit('live-start:' + user._id, 6, 10 * 60 * 1000);
    for (const s of streams.values()) if (!s.ended && s.hostId === user._id) fail(409, 'Du sendest bereits live. Beende zuerst die andere Übertragung.', { id: s.id });
    const mime = str(body.mime, { max: 120, field: 'Format' });
    const kind = /mp4/i.test(mime) ? 'mp4' : /webm/i.test(mime) ? 'webm' : '';
    if (!kind) fail(400, 'Dieses Videoformat wird nicht unterstützt.');
    const title = str(body.title, { max: 80, min: 1, field: 'Titel' });
    const audience = body.audience === 'verified-women' ? 'verified-women' : 'all';
    if (audience === 'verified-women' && user.gender !== 'female') fail(400, 'Diese Einstellung gibt es nur für Frauen.');
    const s = {
      id: newId(), hostId: user._id, hostName: user.name || user.username || '?', hostUsername: user.username || '', hostAvatar: user.avatarUrl || '',
      gender: user.gender, audience, title, mime, kind, source: body.source === 'screen' ? 'screen' : 'camera',
      startedAt: Date.now(), lastFromHost: Date.now(), seq: 0, segs: [], init: null, pending: null,
      viewers: new Map(), peak: 0, hearts: 0, likers: new Set(), chat: [], chatSeq: 0, ev: [], evSeq: 0, banned: new Set(), thumb: '', ended: false,
      lastChatAt: new Map()
    };
    streams.set(s.id, s);
    // Abonnierende und Freunde benachrichtigen (nur Personen, die die Uebertragung auch sehen duerfen)
    try {
      const subs = await db.collection('follows').find({ followingId: user._id }).toArray();
      const ids = new Set(subs.map((f) => f.followerId));
      for (const id of ids) {
        if (audience === 'verified-women') { const fu = await db.collection('users').findOne({ _id: id }, { projection: { gender: 1, womenVerified: 1 } }); if (!isVerifiedWoman(fu)) continue; }
        await notify(db, id, 'live', user, { liveId: s.id, text: `${s.hostName} sendet jetzt live: ${title}`, textEn: `${s.hostName} is live now: ${title}`, link: '#/strahl/' + s.id });
      }
    } catch { /* Benachrichtigung ist optional */ }
    return { stream: card(s, user), id: s.id };
  }, { auth: true });

  // Aufnahmeblock des Senders
  r.post('/api/live/:id/chunk', async ({ req, user, params }) => {
    const s = streams.get(params.id);
    if (!s || s.ended) fail(410, 'Die Übertragung ist beendet.');
    if (s.hostId !== user._id) fail(403, 'Nur die sendende Person kann senden.');
    const data = await readBody(req, MAX_CHUNK_BYTES);
    s.lastFromHost = Date.now();
    if (data.length) ingest(s, data);
    return { ok: true, seq: s.seq };
  }, { auth: true, rawBody: true });

  // Vorschaubild (kleines JPEG als Data-URL), vom Sender alle paar Sekunden aktualisiert
  r.post('/api/live/:id/thumb', async ({ user, params, body }) => {
    const s = streams.get(params.id);
    if (!s || s.ended || s.hostId !== user._id) fail(403, 'Nicht erlaubt.');
    const d = String(body.data || '');
    if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(d) || d.length > 60000) fail(400, 'Ungültiges Vorschaubild.');
    s.thumb = d;
    return { ok: true };
  }, { auth: true });

  // Zustand: Segmentstand, Zuschauer, Chat ab einer Nummer. Gleichzeitig der "Ich bin noch da"-Ruf der Zuschauenden.
  r.get('/api/live/:id/state', async ({ user, params, query }) => {
    const s = get({ user, params });
    if (s.banned.has(user._id)) fail(403, 'Du wurdest von dieser Übertragung ausgeschlossen.');
    const host = user._id === s.hostId;
    if (!host) {
      if (!s.viewers.has(user._id) && viewerCount(s) >= MAX_VIEWERS) fail(429, 'Diese Übertragung ist gerade voll.');
      s.viewers.set(user._id, Date.now());
    }
    const n = viewerCount(s); s.peak = Math.max(s.peak, n);
    const after = Math.max(0, Number(query.chat) || 0);
    const evAfter = Math.max(0, Number(query.ev) || 0);
    const first = s.segs.length ? s.segs[0].seq : s.seq + 1;
    return {
      audience: s.audience, ended: s.ended, endReason: s.endReason || '', title: s.title, mime: s.mime, ready: !!s.init, latest: s.seq, first,
      viewers: n, peak: s.peak, hearts: s.hearts, liked: s.likers.has(user._id), startedAt: new Date(s.startedAt).toISOString(),
      chat: s.chat.filter((m) => m.n > after && chatVisible(user, s, m)), chatSeq: s.chatSeq,
      events: s.ev.filter((e) => e.n > evAfter && chatVisible(user, s, e)).map(({ n, type, id, text, silent }) => ({ n, type, id, text, silent })), evSeq: s.evSeq,
      host: { id: s.hostId, name: s.hostName, username: s.hostUsername, avatarUrl: s.hostAvatar }, canEnd: canEnd(user, s), mine: host
    };
  }, { auth: true });

  r.get('/api/live/:id/init', async (ctx) => {
    const s = get(ctx);
    if (!s.init) fail(425, 'Die Übertragung startet gleich …');
    binary(ctx.res, s.init);
  }, { auth: true });

  r.get('/api/live/:id/seg/:seq', async (ctx) => {
    const s = get(ctx);
    const seg = s.segs.find((x) => x.seq === Number(ctx.params.seq));
    if (!seg) fail(404, 'Segment nicht mehr vorhanden.');
    binary(ctx.res, seg.buf);
  }, { auth: true });

  // Chat
  r.post('/api/live/:id/chat', async ({ user, params, body }) => {
    const s = get({ user, params });
    if (s.ended) fail(410, 'Die Übertragung ist beendet.');
    if (s.banned.has(user._id)) fail(403, 'Du wurdest von dieser Übertragung ausgeschlossen.');
    rateLimit('live-chat:' + user._id, 20, 30 * 1000);
    let img = '';
    if (body.image) {
      img = String(body.image);
      if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(img) || img.length > 160000) fail(400, 'Ungültiges Bild.');
    }
    const text = img ? String(body.text || '').trim().slice(0, 200) : str(body.text, { max: 200, min: 1, field: 'Nachricht' });
    s.chatSeq += 1;
    const m = { n: s.chatSeq, id: newId(), userId: user._id, name: user.name || user.username || '?', username: user.username || '', avatarUrl: user.avatarUrl || '', host: user._id === s.hostId, g: user.gender || '', text, img, at: now() };
    s.chat.push(m);
    while (s.chat.length > MAX_CHAT) s.chat.shift();
    return { message: m };
  }, { auth: true });

  // Herz senden
  r.post('/api/live/:id/heart', async ({ user, params, body }) => {
    const s = get({ user, params });
    if (s.ended) fail(410, 'Die Übertragung ist beendet.');
    rateLimit('live-heart:' + user._id, 60, 30 * 1000);
    // Pro Person und Stream genau ein Like
    if (s.likers.has(user._id)) return { hearts: s.hearts, liked: true, already: true };
    s.likers.add(user._id);
    s.hearts += 1;
    return { hearts: s.hearts, liked: true };
  }, { auth: true });

  // Sender: Person ausschliessen und ihre Nachrichten entfernen
  r.post('/api/live/:id/ban', async ({ user, params, body }) => {
    const s = get({ user, params });
    if (user._id !== s.hostId && !isOwner(user) && !isMod(user)) fail(403, 'Nur die sendende Person darf das.');
    const uid = str(body.userId, { max: 60, min: 1, field: 'Person' });
    if (uid === s.hostId) fail(400, 'Das geht nicht.');
    s.banned.add(uid); s.viewers.delete(uid);
    for (const m of s.chat) if (m.userId === uid) pushEv(s, 'del', m, { silent: true });
    s.chat = s.chat.filter((m) => m.userId !== uid);
    return { ok: true };
  }, { auth: true });

  // Loeschen: Verfasser, Sender, Inhaber oder Moderation. Gilt fuer alle im Chat.
  r.post('/api/live/:id/delete-message', async ({ user, params, body }) => {
    const s = get({ user, params });
    const m = s.chat.find((x) => x.id === String(body.id || ''));
    if (!m) return { ok: true };
    if (m.userId !== user._id && user._id !== s.hostId && !isOwner(user) && !isMod(user)) fail(403, 'Nicht erlaubt.');
    s.chat = s.chat.filter((x) => x !== m);
    pushEv(s, 'del', m);
    return { ok: true };
  }, { auth: true });

  // Bearbeiten: nur die eigene Nachricht
  r.post('/api/live/:id/edit-message', async ({ user, params, body }) => {
    const s = get({ user, params });
    if (s.ended) fail(410, 'Die Übertragung ist beendet.');
    const m = s.chat.find((x) => x.id === String(body.id || ''));
    if (!m) fail(404, 'Nachricht nicht mehr vorhanden.');
    if (m.userId !== user._id) fail(403, 'Du kannst nur deine eigene Nachricht bearbeiten.');
    const text = m.img ? String(body.text || '').trim().slice(0, 200) : str(body.text, { max: 200, min: 1, field: 'Nachricht' });
    m.text = text; m.edited = true;
    pushEv(s, 'edit', m, { text });
    return { ok: true };
  }, { auth: true });

  // Beenden (Sender, Inhaber oder Moderation)
  r.post('/api/live/:id/end', async ({ user, params }) => {
    const s = streams.get(params.id);
    if (!s) return { ok: true };
    if (!canEnd(user, s)) fail(403, 'Nicht erlaubt.');
    finish(s, user._id === s.hostId ? 'host' : 'moderation');
    return { ok: true, peak: s.peak, hearts: s.hearts, duration: Math.round((Date.now() - s.startedAt) / 1000) };
  }, { auth: true });

  // Eigene Zusammenfassung nach dem Ende (Dauer, Spitze, Herzen)
  r.get('/api/live/:id/summary', async ({ user, params }) => {
    const s = streams.get(params.id);
    if (!s || s.hostId !== user._id) fail(404, 'Nicht gefunden.');
    return { peak: s.peak, hearts: s.hearts, duration: Math.round(((s.endedAt || Date.now()) - s.startedAt) / 1000), ended: s.ended };
  }, { auth: true });
}
