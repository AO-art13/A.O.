// ─────────────────────────────────────────────────────────────
//  A.O. Pictures: Bilder-Beitraege mit Herz (1 pro Person), Kommentaren,
//  Reposts, Merken, Teilen – und die "Bildstaffel":
//  Jemand startet eine Staffel mit Thema und erstem Bild, andere fuehren sie mit
//  eigenen Bildern weiter und geben den Staffelstab per @Name an Freunde weiter.
//  Staffeln bleiben innerhalb eines Geschlechts (Frauen-Staffeln nur fuer verifizierte Frauen).
//
//  Geschlechter-Regeln (hart, serverseitig):
//   • Bilder von Maennern: fuer Maenner und Frauen sichtbar.
//   • Bilder von Frauen: ausschliesslich fuer verifizierte Frauen sichtbar.
//   • Kommentare sind nach Geschlecht getrennt: Maenner sehen nur Maenner-Kommentare,
//     verifizierte Frauen nur Frauen-Kommentare (Moderation sieht beides).
//   • Frauen muessen verifiziert sein, um zu posten und zu kommentieren.
// ─────────────────────────────────────────────────────────────
import { now, newId, fail, str, oneOf, bool, intParam, rateLimit } from './core.js';
import { userCard } from './model.js';
import { notify, loadUsersMap, canViewProfile } from './api-users.js';
import { isOwner as isOwnerUser, isMod as isModUser } from './api-admin.js';

const isStaff = (u) => !!u && (isOwnerUser(u) || isModUser(u));
const MAX_IMAGES = 10;
const CAPTION_MAX = 2200;
const COMMENT_MAX = 1000;
const LQIP_RE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
export const PICTURE_REPORT_THRESHOLD = 3;

// ── Sichtbarkeit ────────────────────────────────────────────
const isWomanAuthor = (a) => !!a && a.gender === 'female';
const sectionOfUser = (u) => (u && u.gender === 'female' ? 'women' : 'men');

/** Liefert eine Funktion, die pro Bild entscheidet, ob der Betrachter es sehen darf (mit Zwischenspeicher je Autor). */
function makeGate(db, viewer, authors) {
  const memo = new Map();
  const staff = isStaff(viewer);
  return async (p) => {
    if (viewer && viewer._id === p.authorId) return true;
    if (staff) return true;
    if (p.visibility !== 'public') return false;
    const a = authors.get(p.authorId);
    if (!a || a.suspended) return false;
    if (viewer && ((a.blockedIds || []).includes(viewer._id) || (viewer.blockedIds || []).includes(a._id))) return false;
    if (p.womenOnly || isWomanAuthor(a)) return !!viewer && !!viewer.womenVerified;
    if (!memo.has(a._id)) memo.set(a._id, await canViewProfile(db, viewer, a));
    return memo.get(a._id);
  };
}

async function loadPicture(ctx) {
  const p = await ctx.db.collection('pictures').findOne({ _id: ctx.params.id });
  if (!p) fail(404, 'Dieses Bild existiert nicht (mehr).');
  const author = await ctx.db.collection('users').findOne({ _id: p.authorId });
  const gate = makeGate(ctx.db, ctx.user, new Map(author ? [[author._id, author]] : []));
  if (!(await gate(p))) fail(404, 'Dieses Bild ist nicht verfuegbar.');
  return { p, author };
}

// ── Staffel ─────────────────────────────────────────────────
const RELAY_TITLE_MAX = 80;
const RELAY_MAX = 10;
const relayRoot = (p) => (p.relay ? p.relay.rootId : null);
const batonKey = (rootId, userId) => rootId + ':' + userId;
const relayLink = (rootId) => '#/pictures/relay/' + rootId;

async function afterRelayJoin(db, user, doc, head) {
  const entries = await relayEntries(db, doc.relay.rootId);
  await db.collection('pictures').updateOne({ _id: head._id }, { $set: { relayLastAt: now() } });
  await db.collection('pic_batons').updateOne({ _id: batonKey(doc.relay.rootId, user._id) }, { $set: { done: true, doneAt: now() } }).catch(() => {});
  const targets = new Set(entries.filter((e) => e._id !== doc._id).map((e) => e.authorId).filter(Boolean));
  targets.delete(user._id);
  for (const uid of targets) {
    await notify(db, uid, 'pic-relay', user, { pictureId: doc._id, rootId: doc.relay.rootId, title: doc.relay.title, link: relayLink(doc.relay.rootId) }).catch(() => {});
  }
}

async function relayEntries(db, rootId) {
  return db.collection('pictures').find({ 'relay.rootId': rootId }).sort({ 'relay.seq': 1 }).limit(500).toArray();
}

async function relayCounts(db, rootIds) {
  const map = new Map();
  if (!rootIds.length) return map;
  const rows = await db.collection('pictures').find({ 'relay.rootId': { $in: rootIds }, visibility: 'public' }).limit(5000).toArray();
  rows.forEach((x) => map.set(x.relay.rootId, (map.get(x.relay.rootId) || 0) + 1));
  return map;
}

// ── Ausgabe ─────────────────────────────────────────────────
function imageOut(im) {
  const out = { width: im.width || 0, height: im.height || 0, lqip: im.lqip || '', color: im.color || '#1c1830', alt: im.alt || '' };
  out.url = im.url; out.thumb = im.thumb || im.url;
  return out;
}

async function pictureOut(db, p, author, viewer, extra = {}) {
  const mine = !!viewer && viewer._id === p.authorId;
  const womenSection = p.womenOnly || isWomanAuthor(author);
  const viewerSection = viewer ? sectionOfUser(viewer) : 'men';
  const commentCount = womenSection || viewerSection === 'women' ? (p.commentsWomen || 0) : (p.commentsMen || 0);
  return {
    id: p._id,
    author: { ...userCard(author), gender: author ? author.gender || null : null },
    caption: p.caption || '',
    tags: p.tags || [],
    images: (p.images || []).map((im) => imageOut(im)),
    likes: p.likes || 0,
    comments: commentCount,
    reposts: Math.max(0, p.reposts || 0),
    shares: p.shares || 0,
    womenOnly: !!womenSection,
    commentsEnabled: p.commentsEnabled !== false,
    downloadEnabled: p.downloadEnabled !== false,
    canDownload: mine || (p.downloadEnabled !== false && !womenSection),
    visibility: p.visibility,
    underReview: !!p.underReview,
    createdAt: p.createdAt,
    relay: p.relay ? { rootId: p.relay.rootId, title: p.relay.title, seq: p.relay.seq, count: p.relay.seq } : null,
    mine,
    ...extra
  };
}

/** Mehrere Bilder fuer einen Betrachter aufbereiten (inkl. gelikt/gemerkt/repostet) – Sichtbarkeit wird hier erzwungen. */
async function present(db, list, viewer) {
  const authors = await loadUsersMap(db, list.map((p) => p.authorId));
  const gate = makeGate(db, viewer, authors);
  const visible = [];
  for (const p of list) if (await gate(p)) visible.push(p);
  const ids = visible.map((p) => p._id);
  let liked = new Set(), saved = new Set(), reposted = new Set();
  if (viewer && ids.length) {
    const keys = ids.map((id) => viewer._id + ':' + id);
    const [a, b, c] = await Promise.all([
      db.collection('pic_likes').find({ _id: { $in: keys } }).toArray(),
      db.collection('pic_saves').find({ _id: { $in: keys } }).toArray(),
      db.collection('pic_reposts').find({ _id: { $in: keys } }).toArray()
    ]);
    liked = new Set(a.map((x) => x.pictureId)); saved = new Set(b.map((x) => x.pictureId)); reposted = new Set(c.map((x) => x.pictureId));
  }
  const out = [];
  const counts = await relayCounts(db, [...new Set(visible.map(relayRoot).filter(Boolean))]);
  for (const p of visible) {
    const o = await pictureOut(db, p, authors.get(p.authorId), viewer, viewer ? { liked: liked.has(p._id), saved: saved.has(p._id), reposted: reposted.has(p._id) } : {});
    if (o.relay) o.relay.count = counts.get(o.relay.rootId) || 1;
    out.push(o);
  }
  return out;
}

function parseTags(caption) {
  const found = [...String(caption).matchAll(/(?:^|[\s(])#([\p{L}\p{N}_]{2,30})/gu)].map((m) => m[1].toLowerCase());
  return [...new Set(found)].slice(0, 15);
}

function requirePoster(user) {
  if (!user.gender) fail(403, 'Bitte lege zuerst in deinem Profil dein Geschlecht fest.');
  if (user.gender === 'female' && !user.womenVerified) fail(403, 'Frauen muessen zuerst verifiziert sein, bevor sie Bilder posten koennen.');
}

function cleanImage(raw, storage) {
  const media = raw && raw.media;
  storage.assertOwnMedia(media);
  const lqip = typeof raw.lqip === 'string' && raw.lqip.length <= 6000 && LQIP_RE.test(raw.lqip) ? raw.lqip : '';
  const color = typeof raw.color === 'string' && COLOR_RE.test(raw.color) ? raw.color : '#1c1830';
  const dim = (v) => Math.max(0, Math.min(10000, parseInt(v, 10) || 0));
  return {
    url: media.url, publicId: media.publicId, resourceType: media.resourceType || 'image',
    width: dim(raw.width || media.width), height: dim(raw.height || media.height), lqip, color,
    alt: str(raw.alt || '', { max: 300, field: 'Bildbeschreibung' })
  };
}

// ── Routen ──────────────────────────────────────────────────
export function registerPictureRoutes(r) {
  // Feed: entdecken | following | unveil | saved | author=<id> | reposts (von author)
  r.get('/api/pictures', async (ctx) => {
    const { db, query, user } = ctx;
    const tab = oneOf(query.tab, ['explore', 'following', 'relays', 'saved', 'reposts'], 'explore');
    const limit = intParam(query.limit, { min: 1, max: 40, fallback: 12 });
    const before = query.before ? String(query.before) : '';
    const base = { visibility: 'public' };
    if (!user || !user.womenVerified) base.womenOnly = { $ne: true };   // Frauen-Bilder nie an andere ausliefern
    if (query.tag) base.tags = String(query.tag).replace(/^#/, '').toLowerCase().slice(0, 30);
    if (query.q) {
      const s = String(query.q).trim().slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (s) {
        const authors = await db.collection('users').find({ $or: [{ name: new RegExp(s, 'i') }, { username: new RegExp(s, 'i') }] }, { projection: { _id: 1 } }).limit(40).toArray();
        base.$or = [{ caption: new RegExp(s, 'i') }, { tags: new RegExp(s.replace(/^#/, ''), 'i') }, { authorId: { $in: authors.map((a) => a._id) } }];
      }
    }

    const finish = async (items) => {
      const shown = await present(db, items.map((x) => x.p), user);
      const byId = new Map(shown.map((s) => [s.id, s]));
      return items.map((x) => (byId.has(x.p._id) ? { ...byId.get(x.p._id), repostedBy: x.by || null, activityAt: x.at } : null)).filter(Boolean);
    };

    // Staffeln: Startbilder, nach letzter Aktivitaet
    if (tab === 'relays') {
      const rows = await db.collection('pictures').find({ ...base, relayHead: true }).sort({ relayLastAt: -1 }).limit(limit * 3).toArray();
      const list = (await finish(rows.map((p) => ({ p, at: p.relayLastAt || p.createdAt })))).slice(0, limit);
      return { pictures: list, more: false, next: null };
    }

    // Gemerkt: nur eigene Merkliste
    if (tab === 'saved') {
      if (!user) return { pictures: [], more: false, next: null };
      const q = { userId: user._id }; if (before) q.createdAt = { $lt: before };
      const rows = await db.collection('pic_saves').find(q).sort({ createdAt: -1 }).limit(limit * 2).toArray();
      const pics = await db.collection('pictures').find({ _id: { $in: rows.map((x) => x.pictureId) } }).toArray();
      const map = new Map(pics.map((p) => [p._id, p]));
      const items = rows.map((x) => ({ p: map.get(x.pictureId), at: x.createdAt })).filter((x) => x.p);
      const list = (await finish(items)).slice(0, limit);
      return { pictures: list, more: rows.length >= limit * 2, next: list.length ? list[list.length - 1].activityAt : null };
    }

    // Reposts eines Profils
    if (tab === 'reposts') {
      const owner = query.author ? await db.collection('users').findOne({ _id: String(query.author) }) : null;
      if (!owner) return { pictures: [], more: false, next: null };
      if (owner.gender === 'female' && !isStaff(user) && !(user && (user._id === owner._id || user.womenVerified))) return { pictures: [], more: false, next: null, hidden: true };
      const q = { userId: owner._id }; if (before) q.createdAt = { $lt: before };
      const rows = await db.collection('pic_reposts').find(q).sort({ createdAt: -1 }).limit(limit * 2).toArray();
      const pics = await db.collection('pictures').find({ _id: { $in: rows.map((x) => x.pictureId) } }).toArray();
      const map = new Map(pics.map((p) => [p._id, p]));
      const items = rows.map((x) => ({ p: map.get(x.pictureId), at: x.createdAt })).filter((x) => x.p);
      const list = (await finish(items)).slice(0, limit);
      return { pictures: list, more: rows.length >= limit * 2, next: list.length ? list[list.length - 1].activityAt : null };
    }

    // Bilder eines Profils
    if (query.author) {
      const owner = await db.collection('users').findOne({ _id: String(query.author) });
      if (!owner) return { pictures: [], more: false, next: null };
      base.authorId = owner._id;
      if (user && (user._id === owner._id || isStaff(user)) && query.includeAll === '1') { delete base.visibility; delete base.womenOnly; }
    }

    // Folge ich: Bilder + Reposts der Personen, denen ich folge
    if (tab === 'following') {
      if (!user) return { pictures: [], more: false, next: null, needLogin: true };
      const follows = await db.collection('follows').find({ followerId: user._id }).toArray();
      const ids = follows.map((f) => f.followingId);
      if (!ids.length) return { pictures: [], more: false, next: null, empty: 'nofollow' };
      const qp = { ...base, authorId: { $in: ids } }; if (before) qp.createdAt = { $lt: before };
      const qr = { userId: { $in: ids } }; if (before) qr.createdAt = { $lt: before };
      const [own, reps] = await Promise.all([
        db.collection('pictures').find(qp).sort({ createdAt: -1 }).limit(limit * 2).toArray(),
        db.collection('pic_reposts').find(qr).sort({ createdAt: -1 }).limit(limit * 2).toArray()
      ]);
      const repPics = await db.collection('pictures').find({ _id: { $in: reps.map((x) => x.pictureId) }, visibility: 'public' }).toArray();
      const repMap = new Map(repPics.map((p) => [p._id, p]));
      const reposters = await loadUsersMap(db, reps.map((x) => x.userId));
      const events = new Map();
      own.forEach((p) => events.set(p._id, { p, at: p.createdAt }));
      reps.forEach((x) => {
        const p = repMap.get(x.pictureId); if (!p || p.authorId === user._id) return;
        if (base.womenOnly && p.womenOnly) return;
        const cur = events.get(p._id);
        if (!cur || x.createdAt > cur.at) events.set(p._id, { p, at: x.createdAt, by: userCard(reposters.get(x.userId)) });
      });
      const items = [...events.values()].sort((a, b) => (a.at < b.at ? 1 : -1));
      const list = (await finish(items)).slice(0, limit);
      return { pictures: list, more: items.length > limit, next: list.length ? list[list.length - 1].activityAt : null };
    }

    // Entdecken / Profil-Raster
    const q = { ...base }; if (before) q.createdAt = { $lt: before };
    if (query.sort === 'top') {
      q.createdAt = { $gte: new Date(Date.now() - 14 * 86400000).toISOString() };
      const top = await db.collection('pictures').find(q).sort({ likes: -1, createdAt: -1 }).limit(limit * 3).toArray();
      return { pictures: (await finish(top.map((p) => ({ p, at: p.createdAt })))).slice(0, limit), more: false, next: null };
    }
    const rows = await db.collection('pictures').find(q).sort({ createdAt: -1 }).limit(limit * 3).toArray();
    const list = (await finish(rows.map((p) => ({ p, at: p.createdAt })))).slice(0, limit);
    let next = null, more = false;
    if (list.length >= limit) { next = list[list.length - 1].createdAt; more = true; }
    else if (rows.length >= limit * 3) { next = rows[rows.length - 1].createdAt; more = true; }
    return { pictures: list, more, next };
  });

  // Beliebte Hashtags (nur aus Bildern, die der Betrachter sehen darf)
  r.get('/api/pictures/tags', async (ctx) => {
    const q = { visibility: 'public', createdAt: { $gte: new Date(Date.now() - 21 * 86400000).toISOString() } };
    if (!ctx.user || !ctx.user.womenVerified) q.womenOnly = { $ne: true };
    const rows = await ctx.db.collection('pictures').find(q).sort({ createdAt: -1 }).limit(400).toArray();
    const count = new Map();
    rows.forEach((p) => (p.tags || []).forEach((t) => count.set(t, (count.get(t) || 0) + 1 + Math.min(3, (p.likes || 0) / 20))));
    return { tags: [...count.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14).map(([tag, n]) => ({ tag, count: Math.round(n) })) };
  });

  // ── Staffel: Verlauf ──
  r.get('/api/pictures/relay/:rootId', async (ctx) => {
    const { db, user } = ctx;
    const entries = await relayEntries(db, ctx.params.rootId);
    if (!entries.length) fail(404, 'Diese Staffel gibt es nicht (mehr).');
    const authors = await loadUsersMap(db, entries.map((e) => e.authorId));
    const gate = makeGate(db, user, authors);
    const visible = [];
    for (const e of entries) if (await gate(e)) visible.push(e);
    if (!visible.length) fail(404, 'Diese Staffel ist nicht verfuegbar.');
    const shown = await present(db, visible, user);
    const head = entries[0];
    const starter = authors.get(head.authorId);
    const joined = !!user && entries.some((e) => e.authorId === user._id);
    const sameGender = !!user && !!user.gender && (starter.gender || null) === user.gender && (user.gender !== 'female' || !!user.womenVerified);
    const baton = user && !joined ? await db.collection('pic_batons').findOne({ _id: batonKey(head.relay.rootId, user._id), done: false }) : null;
    const from = baton ? await db.collection('users').findOne({ _id: baton.fromId }) : null;
    const people = [];
    for (const e of visible) { const a = authors.get(e.authorId); if (a && !people.some((x) => x.id === a._id)) people.push(userCard(a)); }
    return {
      relay: {
        full: entries.length >= RELAY_MAX, max: RELAY_MAX,
        rootId: head.relay.rootId, title: head.relay.title, count: visible.length, starter: userCard(starter), people: people.slice(0, 14),
        womenOnly: !!head.womenOnly, joined, canJoin: head.visibility === 'public' && (sameGender || (!!baton && !!baton.byStaff && !!user.gender && (user.gender !== 'female' || !!user.womenVerified))) && !joined && entries.length < RELAY_MAX,
        canBaton: joined || isStaff(user),
        baton: from ? { from: userCard(from), at: baton.createdAt } : null
      },
      entries: shown
    };
  });

  // Staffelstab an andere weitergeben (nur wer selbst mitgemacht hat)
  r.post('/api/pictures/relay/:rootId/baton', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('pic-baton:' + user._id, 20, 3600000);
    const entries = await relayEntries(db, ctx.params.rootId);
    if (!entries.length) fail(404, 'Diese Staffel gibt es nicht (mehr).');
    const staff = isStaff(user);
    if (!staff && !entries.some((e) => e.authorId === user._id)) fail(403, 'Du kannst den Staffelstab erst weitergeben, nachdem du mitgemacht hast.');
    const head = entries[0];
    const names = [...new Set((Array.isArray(body.usernames) ? body.usernames : []).map((x) => String(x).trim().replace(/^@/, '').toLowerCase()).filter(Boolean))].slice(0, 5);
    if (!names.length) fail(400, 'Bitte gib mindestens einen Namen an.');
    const results = [];
    for (const name of names) {
      const t = await db.collection('users').findOne({ username: name });
      const no = (reason) => results.push({ username: name, ok: false, reason });
      if (!t || t.suspended) { no('Nicht gefunden'); continue; }
      if (t._id === user._id) { no('Das bist du'); continue; }
      if ((t.blockedIds || []).includes(user._id) || (user.blockedIds || []).includes(t._id)) { no('Nicht moeglich'); continue; }
      if (!t.gender || (t.gender === 'female' && !t.womenVerified)) { no(t.gender ? 'Frau nicht verifiziert' : 'Kein Geschlecht im Profil'); continue; }
      if (staff && head.womenOnly && t.gender !== 'female') { no('Frauen-Staffel: nur verifizierte Frauen'); continue; }
      if (!staff && (t.gender || null) !== (head.womenOnly ? 'female' : 'male')) { no(head.womenOnly ? 'Nur verifizierte Frauen' : 'Nur Maenner'); continue; }
      if (entries.some((e) => e.authorId === t._id)) { no('Schon dabei'); continue; }
      const key = batonKey(head.relay.rootId, t._id);
      if (await db.collection('pic_batons').findOne({ _id: key, done: false })) { no('Hat den Staffelstab schon'); continue; }
      await db.collection('pic_batons').deleteOne({ _id: key }).catch(() => {});
      await db.collection('pic_batons').insertOne({ _id: key, rootId: head.relay.rootId, fromId: user._id, toId: t._id, done: false, byStaff: staff, createdAt: now() });
      await notify(db, t._id, 'pic-baton', user, { rootId: head.relay.rootId, title: head.relay.title, link: relayLink(head.relay.rootId) }).catch(() => {});
      results.push({ username: t.username, name: t.name, ok: true });
    }
    return { results };
  }, { auth: true });

  // Meine offenen Staffelstaebe ("Du bist dran")
  r.get('/api/pictures/batons', async (ctx) => {
    const { db, user } = ctx;
    const rows = await db.collection('pic_batons').find({ toId: user._id, done: false }).sort({ createdAt: -1 }).limit(10).toArray();
    const out = [];
    for (const b of rows) {
      const entries = await relayEntries(db, b.rootId);
      const head = entries[0];
      if (!head) continue;
      const [pic] = await present(db, [head], user);
      if (!pic) continue;
      const from = await db.collection('users').findOne({ _id: b.fromId });
      out.push({ rootId: b.rootId, title: head.relay.title, count: pic.relay ? pic.relay.count : 1, from: from ? userCard(from) : null, picture: pic, at: b.createdAt });
    }
    return { batons: out };
  }, { auth: true });

  r.get('/api/pictures/:id', async (ctx) => {
    const { p, author } = await loadPicture(ctx);
    const [out] = await present(ctx.db, [p], ctx.user);
    if (!out) fail(404, 'Dieses Bild ist nicht verfuegbar.');
    return { picture: out, author: !!author };
  });

  // Veroeffentlichen
  r.post('/api/pictures', async (ctx) => {
    const { db, user, body, storage } = ctx;
    rateLimit('pic-post:' + user._id, 30, 3600000);
    requirePoster(user);
    if (body.pledge !== true) fail(400, 'Bitte bestaetige die A.O.-Regeln fuer Bilder.');
    const raw = Array.isArray(body.images) ? body.images : [];
    if (!raw.length) fail(400, 'Bitte waehle mindestens ein Bild.');
    if (raw.length > MAX_IMAGES) fail(400, `Hoechstens ${MAX_IMAGES} Bilder pro Beitrag.`);
    const images = raw.map((x) => cleanImage(x, storage));
    const caption = str(body.caption || '', { max: CAPTION_MAX, field: 'Beschreibung' });
    let relay = null, root = null;
    if (body.relayOf) {
      const entries = await relayEntries(db, String(body.relayOf));
      root = entries[0] || null;
      const firstAuthor = root ? await db.collection('users').findOne({ _id: root.authorId }) : null;
      if (!root || !firstAuthor || root.visibility !== 'public' || !(await makeGate(db, user, new Map([[firstAuthor._id, firstAuthor]]))(root))) fail(404, 'Diese Staffel gibt es nicht (mehr).');
      const staffBaton = await db.collection('pic_batons').findOne({ _id: batonKey(root.relay.rootId, user._id), done: false, byStaff: true });
      if ((firstAuthor.gender || null) !== user.gender && !staffBaton) fail(403, user.gender === 'female' ? 'Diese Staffel ist nur fuer Maenner.' : 'Diese Staffel ist nur fuer verifizierte Frauen.');
      if (entries.some((e) => e.authorId === user._id)) fail(409, 'Du bist in dieser Staffel schon dabei.');
      if (entries.length >= RELAY_MAX) fail(400, `Diese Staffel ist voll (maximal ${RELAY_MAX} Beitraege).`);
      relay = { rootId: root._id, title: root.relay.title, seq: Math.max(...entries.map((e) => e.relay.seq)) + 1 };
    } else if (body.relay && body.relay.title !== undefined) {
      const title = str(body.relay.title, { max: RELAY_TITLE_MAX, field: 'Staffel-Titel' }).trim();
      if (title.length < 3) fail(400, 'Der Staffel-Titel braucht mindestens 3 Zeichen.');
      relay = { rootId: null, title, seq: 1 };
    }
    const doc = {
      _id: newId(), authorId: user._id, caption, tags: parseTags(caption), images,
      womenOnly: user.gender === 'female', commentsEnabled: bool(body.commentsEnabled, true), downloadEnabled: bool(body.downloadEnabled, true), visibility: 'public',
      likes: 0, commentsMen: 0, commentsWomen: 0, reposts: 0, shares: 0, createdAt: now(), ...(relay ? { relay, relayLastAt: now() } : {})
    };
    if (relay && !relay.rootId) { doc.relay.rootId = doc._id; doc.relayHead = true; }
    await db.collection('pictures').insertOne(doc);
    if (root) await afterRelayJoin(db, user, doc, root);
    const out = await pictureOut(db, doc, user, user, { liked: false, saved: false, reposted: false });
    if (out.relay) out.relay.count = relay.seq === 1 ? 1 : (await relayCounts(db, [relay.rootId])).get(relay.rootId) || 1;
    return { picture: out };
  }, { auth: true });

  // Bearbeiten (nur Beschreibung, Kommentare, Archivieren)
  r.patch('/api/pictures/:id', async (ctx) => {
    const { db, user, body } = ctx;
    const p = await db.collection('pictures').findOne({ _id: ctx.params.id });
    if (!p || p.authorId !== user._id) fail(404, 'Dieses Bild existiert nicht (mehr).');
    const set = {};
    if (body.caption !== undefined) { set.caption = str(body.caption, { max: CAPTION_MAX, field: 'Beschreibung' }); set.tags = parseTags(set.caption); }
    if (body.commentsEnabled !== undefined) set.commentsEnabled = bool(body.commentsEnabled, true);
    if (body.downloadEnabled !== undefined) set.downloadEnabled = bool(body.downloadEnabled, true);
    if (body.visibility !== undefined) {
      if (p.underReview) fail(403, 'Dieses Bild wird gerade geprueft.');
      set.visibility = oneOf(body.visibility, ['public', 'private'], p.visibility);
    }
    if (Object.keys(set).length) await db.collection('pictures').updateOne({ _id: p._id }, { $set: { ...set, editedAt: now() } });
    const fresh = await db.collection('pictures').findOne({ _id: p._id });
    const [out] = await present(db, [fresh], user);
    return { picture: out };
  }, { auth: true });

  r.delete('/api/pictures/:id', async (ctx) => {
    const { db, user } = ctx;
    const p = await db.collection('pictures').findOne({ _id: ctx.params.id });
    if (!p) fail(404, 'Dieses Bild existiert nicht (mehr).');
    if (p.authorId !== user._id && !isStaff(user)) fail(403, 'Nur der Ersteller darf dieses Bild loeschen.');
    await removePicture(ctx, p);
    return { ok: true };
  }, { auth: true });

  // ── Herz: genau eines pro Person und Bild ──
  const setLike = async (ctx, want) => {
    const { db, user } = ctx;
    rateLimit('pic-like:' + user._id, 150, 60000);
    const { p } = await loadPicture(ctx);
    const key = user._id + ':' + p._id;
    const had = await db.collection('pic_likes').findOne({ _id: key });
    let cur = p;
    if (want && !had) {
      try { await db.collection('pic_likes').insertOne({ _id: key, userId: user._id, pictureId: p._id, createdAt: now() }); } catch { /* doppelter Klick */ return finishLike(ctx, p, true); }
      await db.collection('pictures').updateOne({ _id: p._id }, { $inc: { likes: 1 } });
      cur = await db.collection('pictures').findOne({ _id: p._id });
      const recent = await db.collection('notifications').findOne({ userId: p.authorId, type: 'pic-like', actorId: user._id, 'data.pictureId': p._id });
      if (!recent) await notify(db, p.authorId, 'pic-like', user, { pictureId: p._id, link: '#/picture/' + p._id, title: (p.caption || '').slice(0, 80) }).catch(() => {});
    } else if (!want && had) {
      await db.collection('pic_likes').deleteOne({ _id: key });
      await db.collection('pictures').updateOne({ _id: p._id }, { $inc: { likes: -1 } });
      cur = await db.collection('pictures').findOne({ _id: p._id });
      if ((cur.likes || 0) < 0) await db.collection('pictures').updateOne({ _id: p._id }, { $set: { likes: 0 } });
    }
    return finishLike(ctx, cur, want);
  };
  const finishLike = async (ctx, p, liked) => {
    const [out] = await present(ctx.db, [await db_fresh(ctx, p)], ctx.user);
    return { picture: out, liked: out ? out.liked : liked };
  };
  const db_fresh = async (ctx, p) => (await ctx.db.collection('pictures').findOne({ _id: p._id })) || p;
  r.post('/api/pictures/:id/like', (ctx) => setLike(ctx, true), { auth: true });
  r.delete('/api/pictures/:id/like', (ctx) => setLike(ctx, false), { auth: true });

  // ── Merken (privat) ──
  const setSave = async (ctx, want) => {
    const { db, user } = ctx;
    rateLimit('pic-save:' + user._id, 120, 60000);
    const { p } = await loadPicture(ctx);
    const key = user._id + ':' + p._id;
    const had = await db.collection('pic_saves').findOne({ _id: key });
    if (want && !had) { try { await db.collection('pic_saves').insertOne({ _id: key, userId: user._id, pictureId: p._id, createdAt: now() }); } catch { /* doppelt */ } }
    if (!want && had) await db.collection('pic_saves').deleteOne({ _id: key });
    return { saved: want };
  };
  r.post('/api/pictures/:id/save', (ctx) => setSave(ctx, true), { auth: true });
  r.delete('/api/pictures/:id/save', (ctx) => setSave(ctx, false), { auth: true });

  // ── Reposten ──
  const setRepost = async (ctx, want) => {
    const { db, user } = ctx;
    rateLimit('pic-repost:' + user._id, 60, 3600000);
    const { p } = await loadPicture(ctx);
    if (p.authorId === user._id) fail(400, 'Eigene Bilder kannst du nicht reposten.');
    if (p.visibility !== 'public') fail(400, 'Dieses Bild kann nicht gepostet werden.');
    const key = user._id + ':' + p._id;
    const had = await db.collection('pic_reposts').findOne({ _id: key });
    if (want && !had) {
      try { await db.collection('pic_reposts').insertOne({ _id: key, userId: user._id, pictureId: p._id, createdAt: now() }); } catch { return { reposted: true, reposts: p.reposts || 0 }; }
      await db.collection('pictures').updateOne({ _id: p._id }, { $inc: { reposts: 1 } });
      await notify(db, p.authorId, 'pic-repost', user, { pictureId: p._id, link: '#/picture/' + p._id, title: (p.caption || '').slice(0, 80) }).catch(() => {});
    } else if (!want && had) {
      await db.collection('pic_reposts').deleteOne({ _id: key });
      await db.collection('pictures').updateOne({ _id: p._id }, { $inc: { reposts: -1 } });
    }
    const fresh = await db.collection('pictures').findOne({ _id: p._id });
    return { reposted: want, reposts: Math.max(0, (fresh && fresh.reposts) || 0) };
  };
  r.post('/api/pictures/:id/repost', (ctx) => setRepost(ctx, true), { auth: true });
  r.delete('/api/pictures/:id/repost', (ctx) => setRepost(ctx, false), { auth: true });

  // ── Teilen (zaehlt nur) ──
  r.post('/api/pictures/:id/share', async (ctx) => {
    rateLimit('pic-share:' + (ctx.user ? ctx.user._id : ctx.ip), 60, 3600000);
    const { p } = await loadPicture(ctx);
    await ctx.db.collection('pictures').updateOne({ _id: p._id }, { $inc: { shares: 1 } });
    return { shares: (p.shares || 0) + 1 };
  });

  // ── Kommentare: nach Geschlecht getrennt ──
  const commentShape = (c, map, viewer, p, section) => ({
    id: c._id, parentId: c.parentId || null, text: c.text, createdAt: c.createdAt,
    likes: (c.likedBy || []).length, liked: !!viewer && (c.likedBy || []).includes(viewer._id),
    canDelete: !!viewer && (viewer._id === c.userId || isStaff(viewer) || (viewer._id === p.authorId && sectionOfUser(viewer) === section)),
    author: userCard(map.get(c.userId)), isCreator: c.userId === p.authorId
  });

  r.get('/api/pictures/:id/comments', async (ctx) => {
    const { db, user, query } = ctx;
    const { p } = await loadPicture(ctx);
    const womenPic = !!p.womenOnly;
    let section;
    if (isStaff(user)) section = womenPic ? 'women' : oneOf(query.section, ['men', 'women'], sectionOfUser(user));
    else if (womenPic) section = 'women';
    else if (!user) section = 'men';
    else section = sectionOfUser(user);
    if (section === 'women' && !isStaff(user) && !(user && user.womenVerified)) {
      return { commentsEnabled: p.commentsEnabled !== false, section: null, comments: [], needVerify: true };
    }
    const list = await db.collection('pic_comments').find({ pictureId: p._id, section }).sort({ createdAt: -1 }).limit(300).toArray();
    const map = await loadUsersMap(db, list.map((c) => c.userId));
    const blocked = new Set(user ? user.blockedIds || [] : []);
    return {
      commentsEnabled: p.commentsEnabled !== false, section, canSwitch: isStaff(user) && !womenPic,
      comments: list.filter((c) => !blocked.has(c.userId) && map.has(c.userId)).map((c) => commentShape(c, map, user, p, section))
    };
  });

  r.post('/api/pictures/:id/comments', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('pic-comment:' + user._id, 20, 60000);
    const { p } = await loadPicture(ctx);
    if (p.commentsEnabled === false) fail(403, 'Kommentare sind fuer dieses Bild deaktiviert.');
    if (!user.gender) fail(403, 'Bitte lege zuerst in deinem Profil dein Geschlecht fest.');
    const author = await db.collection('users').findOne({ _id: p.authorId }, { projection: { blockedIds: 1 } });
    if (author && (author.blockedIds || []).includes(user._id)) fail(403, 'Du kannst hier nicht kommentieren.');
    const section = sectionOfUser(user);
    if (section === 'women' && !user.womenVerified) fail(403, 'Nur verifizierte Frauen koennen kommentieren.');
    if (p.womenOnly && section !== 'women') fail(403, 'Dieses Bild ist nur fuer verifizierte Frauen.');
    const text = str(body.text || '', { max: COMMENT_MAX, min: 1, field: 'Kommentar' });
    let parentId = null;
    if (body.parentId) {
      const par = await db.collection('pic_comments').findOne({ _id: String(body.parentId), pictureId: p._id });
      if (par && par.section === section) parentId = par.parentId || par._id;
    }
    const c = { _id: newId(), pictureId: p._id, userId: user._id, section, text, likedBy: [], createdAt: now(), ...(parentId ? { parentId } : {}) };
    await db.collection('pic_comments').insertOne(c);
    await db.collection('pictures').updateOne({ _id: p._id }, { $inc: { [section === 'women' ? 'commentsWomen' : 'commentsMen']: 1 } });
    // Ersteller benachrichtigen – nur wenn er diesen Bereich auch lesen darf (gleiches Geschlecht)
    const authorUser = await db.collection('users').findOne({ _id: p.authorId }, { projection: { gender: 1, womenVerified: 1 } });
    const authorSees = authorUser && sectionOfUser(authorUser) === section;
    if (authorSees) await notify(db, p.authorId, 'pic-comment', user, { pictureId: p._id, link: '#/picture/' + p._id, title: (p.caption || '').slice(0, 60), text: text.slice(0, 120) }).catch(() => {});
    try {
      const names = [...new Set([...text.matchAll(/(?:^|[\s(])@([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*)/g)].map((m) => m[1].toLowerCase()).filter((n) => n.length >= 3 && n.length <= 24))].slice(0, 5);
      if (names.length) {
        const tagged = await db.collection('users').find({ usernameLower: { $in: names } }, { projection: { _id: 1, gender: 1, womenVerified: 1 } }).toArray();
        for (const u of tagged) {
          if (u._id === user._id || (u._id === p.authorId && authorSees)) continue;
          if (section === 'women' ? !u.womenVerified : u.gender === 'female') continue;
          await notify(db, u._id, 'mention', user, { pictureId: p._id, link: '#/picture/' + p._id, title: (p.caption || '').slice(0, 60), text: text.slice(0, 120) }).catch(() => {});
        }
      }
    } catch { /* Markierung ist nur Zusatz */ }
    const map = new Map([[user._id, user]]);
    return { section, comment: commentShape(c, map, user, p, section) };
  }, { auth: true });

  const loadComment = async (ctx) => {
    const c = await ctx.db.collection('pic_comments').findOne({ _id: ctx.params.id });
    if (!c) fail(404, 'Kommentar nicht gefunden.');
    if (c.section === 'women' && !isStaff(ctx.user) && !ctx.user.womenVerified) fail(404, 'Kommentar nicht gefunden.');
    if (c.section === 'men' && !isStaff(ctx.user) && ctx.user.gender === 'female') fail(404, 'Kommentar nicht gefunden.');
    return c;
  };

  r.delete('/api/pic-comments/:id', async (ctx) => {
    const { db, user } = ctx;
    const c = await loadComment(ctx);
    const p = await db.collection('pictures').findOne({ _id: c.pictureId }, { projection: { authorId: 1 } });
    const allowed = c.userId === user._id || isStaff(user) || (p && p.authorId === user._id);
    if (!allowed) fail(403, 'Diesen Kommentar darfst du nicht loeschen.');
    const kids = c.parentId ? 0 : await db.collection('pic_comments').countDocuments({ parentId: c._id });
    if (kids) await db.collection('pic_comments').deleteMany({ parentId: c._id });
    await db.collection('pic_comments').deleteOne({ _id: c._id });
    if (p) await db.collection('pictures').updateOne({ _id: c.pictureId }, { $inc: { [c.section === 'women' ? 'commentsWomen' : 'commentsMen']: -(1 + kids) } });
    return { ok: true };
  }, { auth: true });

  r.post('/api/pic-comments/:id/like', async (ctx) => {
    const { db, user } = ctx;
    rateLimit('pic-clike:' + user._id, 120, 60000);
    const c = await loadComment(ctx);
    const liked = (c.likedBy || []).includes(user._id);
    await db.collection('pic_comments').updateOne({ _id: c._id }, liked ? { $pull: { likedBy: user._id } } : { $addToSet: { likedBy: user._id } });
    return { liked: !liked, likes: (c.likedBy || []).length + (liked ? -1 : 1) };
  }, { auth: true });
}

export async function removePicture(ctx, p) {
  const { db, storage } = ctx;
  if (p.relayHead) {
    const rest = (await relayEntries(db, p.relay.rootId)).filter((e) => e._id !== p._id);
    if (rest.length) await db.collection('pictures').updateOne({ _id: rest[0]._id }, { $set: { relayHead: true, relayLastAt: now() } });
    else await db.collection('pic_batons').deleteMany({ rootId: p.relay.rootId });
  }
  for (const im of p.images || []) { try { await storage.destroy(im.publicId, im.resourceType || 'image'); } catch { /* egal */ } }
  await Promise.all([
    db.collection('pictures').deleteOne({ _id: p._id }),
    ...['pic_likes', 'pic_saves', 'pic_reposts', 'pic_comments'].map((n) => db.collection(n).deleteMany({ pictureId: p._id }))
  ]);
}

/** Beim Loeschen/Sperren eines Kontos: Bilder und alle Spuren entfernen (Zaehler der fremden Bilder korrigieren). */
export async function purgeUserPictures(db, storage, userId) {
  const mine = await db.collection('pictures').find({ authorId: userId }).toArray();
  for (const p of mine) await removePicture({ db, storage }, p);
  const fix = async (col, field) => {
    const rows = await db.collection(col).find({ userId }).toArray();
    for (const x of rows) await db.collection('pictures').updateOne({ _id: x.pictureId }, { $inc: { [field]: -1 } });
    await db.collection(col).deleteMany({ userId });
  };
  await fix('pic_likes', 'likes');
  await fix('pic_reposts', 'reposts');
  await db.collection('pic_saves').deleteMany({ userId });
  const cs = await db.collection('pic_comments').find({ userId }).toArray();
  for (const c of cs) {
    const kids = c.parentId ? 0 : await db.collection('pic_comments').countDocuments({ parentId: c._id });
    if (kids) await db.collection('pic_comments').deleteMany({ parentId: c._id });
    await db.collection('pic_comments').deleteOne({ _id: c._id });
    await db.collection('pictures').updateOne({ _id: c.pictureId }, { $inc: { [c.section === 'women' ? 'commentsWomen' : 'commentsMen']: -(1 + kids) } });
  }
}
