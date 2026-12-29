// ─────────────────────────────────────────────────────────────
//  Videos, Bilder & Nasheeds: Feed, Upload, Bearbeiten, Loeschen,
//  Aufrufe (verzoegert & entdoppelt), Reaktionen, Kommentare,
//  Werbe-Aufrufe fuer Creator
// ─────────────────────────────────────────────────────────────
import { now, newId, fail, str, oneOf, bool, intParam, rateLimit, hashKey, readBody } from './core.js';
import { CATEGORIES, userCard, searchRegex } from './model.js';
import { notify, loadUsersMap, canViewProfile } from './api-users.js';
import { isOwner as isOwnerUser, isMod as isModUser } from './api-admin.js';
const isStaff = (u) => !!u && (isOwnerUser(u) || isModUser(u));

const VIEW_DEDUP_MS = 20 * 1000;   // jede komplett angesehene Wiedergabe zaehlt; nur Doppelsendungen binnen 20 s werden ignoriert
const AD_DEDUP_MS = 10 * 60 * 1000;      // Werbe-Aufruf pro Zuschauer & Video alle 10 Min.
const EDIT_FIELDS = ['title', 'description', 'category', 'tags', 'visibility', 'format', 'commentsEnabled', 'allowDownload', 'language'];

function viewerKeyOf(ctx) {
  if (ctx.user) return 'u:' + ctx.user._id;
  const anon = String(ctx.req.headers['x-viewer-key'] || '').slice(0, 64);
  return 'a:' + hashKey(anon + '|' + ctx.ip);
}

// SRT oder WebVTT annehmen und als sauberes WebVTT speichern
function toVtt(text) {
  let t = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!/^WEBVTT/.test(t)) {
    t = 'WEBVTT\n\n' + t.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  }
  if (!/-->/.test(t)) fail(400, 'Die Datei enthaelt keine Untertitel (erwartet: .vtt oder .srt).');
  return t.replace(/<script[\s\S]*?<\/script>/gi, '');
}

export function videoOut(v, author, extra = {}) {
  return {
    id: v._id,
    kind: v.kind,
    format: v.format,
    title: v.title,
    description: v.description || '',
    category: v.category,
    tags: v.tags || [],
    visibility: v.visibility,
    mediaUrl: v.mediaUrl,
    mediaType: v.mediaType,
    thumbnailUrl: v.thumbnailUrl || '',
    duration: v.duration || 0,
    width: v.width || 0,
    height: v.height || 0,
    views: v.views || 0,
    adViews: v.adViews || 0,
    likes: v.likes || 0,
    dislikes: v.dislikes || 0,
    comments: v.commentsCount || 0,
    reposts: Math.max(0, v.reposts || 0),
    commentsEnabled: v.commentsEnabled !== false,
    underReview: !!v.underReview,
    allowDownload: v.allowDownload !== false,
    language: v.language || '',
    captions: (v.captions || []).map((c) => ({ lang: c.lang, label: c.label })),
    createdAt: v.createdAt,
    updatedAt: v.updatedAt,
    author: userCard(author),
    ...extra
  };
}

async function withAuthors(db, list, viewer) {
  const map = await loadUsersMap(db, list.map((v) => v.authorId));
  let reactions = new Map(); let myReposts = new Set();
  if (viewer && list.length) {
    const rows = await db.collection('reactions').find({ userId: viewer._id, videoId: { $in: list.map((v) => v._id) } }).toArray();
    reactions = new Map(rows.map((r) => [r.videoId, r.value]));
    const rp = await db.collection('reposts').find({ userId: viewer._id, videoId: { $in: list.map((v) => v._id) } }).toArray();
    myReposts = new Set(rp.map((r) => r.videoId));
  }
  return list
    .filter((v) => map.has(v.authorId))
    .filter((v) => !viewer || isStaff(viewer) || !(map.get(v.authorId).blockedIds || []).includes(viewer._id))
    .filter((v) => !viewer || isStaff(viewer) || !(viewer.blockedIds || []).includes(v.authorId))
    .map((v) => videoOut(v, map.get(v.authorId), viewer ? { myReaction: reactions.get(v._id) || 0, myRepost: myReposts.has(v._id) } : {}));
}

async function loadVideo(ctx, { mustOwn = false } = {}) {
  const v = await ctx.db.collection('videos').findOne({ _id: ctx.params.id });
  if (!v) fail(404, 'Dieser Beitrag existiert nicht (mehr).');
  const isOwner = ctx.user && ctx.user._id === v.authorId;
  if (mustOwn && !isOwner) fail(403, 'Nur der Ersteller darf diesen Beitrag bearbeiten.');
  if (v.visibility === 'private' && !isOwner && !isStaff(ctx.user)) fail(404, 'Dieser Beitrag ist privat.');
  return v;
}

const LANG_RE = /^[a-zA-Z]{2,3}(-[a-zA-Z]{2,4})?$/;

function cleanTags(tags) {
  const arr = Array.isArray(tags) ? tags : String(tags || '').split(',');
  return [...new Set(arr.map((t) => String(t).trim().replace(/^#/, '')).filter(Boolean).map((t) => t.slice(0, 30)))].slice(0, 12);
}

function validateEdit(body, current) {
  const out = {};
  if (body.title !== undefined) out.title = str(body.title, { max: 120, min: 1, field: 'Titel' });
  if (body.description !== undefined) out.description = str(body.description, { max: 5000, field: 'Beschreibung' });
  if (body.category !== undefined) out.category = oneOf(body.category, CATEGORIES, current ? current.category : 'Community');
  if (body.tags !== undefined) out.tags = cleanTags(body.tags);
  if (body.visibility !== undefined) out.visibility = oneOf(body.visibility, ['public', 'unlisted', 'private'], current ? current.visibility : 'public');
  if (body.format !== undefined) out.format = oneOf(body.format, ['standard', 'short'], current ? current.format : 'standard');
  if (body.commentsEnabled !== undefined) out.commentsEnabled = bool(body.commentsEnabled, true);
  if (body.allowDownload !== undefined) out.allowDownload = bool(body.allowDownload, true);
  if (body.language !== undefined) out.language = LANG_RE.test(String(body.language)) ? String(body.language).toLowerCase() : '';
  return out;
}

export const VOICE_MAX_SECONDS = 120;

export function registerVideoRoutes(r) {
  // Upload vorbereiten (signiert den direkten Upload zum Speicher)
  r.post('/api/uploads/sign', async (ctx) => {
    rateLimit('sign:' + ctx.user._id, 60, 600000);
    const kind = oneOf(ctx.body.kind, ['video', 'audio', 'image', 'file'], null);
    if (!kind) fail(400, 'Unbekannter Dateityp.');
    return ctx.storage.signUpload(kind);
  }, { auth: true });

  // Nur im lokalen Testmodus: Datei direkt auf den Server laden
  r.put('/api/uploads/local', async (ctx) => {
    if (ctx.storage.provider !== 'local') fail(404, 'Nicht verfuegbar.');
    const kind = oneOf(ctx.query.kind, ['video', 'audio', 'image', 'file'], null);
    if (!kind) fail(400, 'Unbekannter Dateityp.');
    const buf = await readBody(ctx.req, ctx.storage.limits[kind] + 1024);
    const ext = String(ctx.req.headers['x-file-name'] || '').split('.').pop();
    return ctx.storage.saveLocal(kind, ext, buf);
  }, { auth: true, rawBody: true });

  // Feed / Suche / Kanal-Videos
  r.get('/api/videos', async (ctx) => {
    const { db, query, user } = ctx;
    const limit = intParam(query.limit, { min: 1, max: 60, fallback: 24 });
    const q = { visibility: 'public' };
    if (query.kind) q.kind = query.kind === 'media' ? { $in: ['video', 'image'] } : oneOf(query.kind, ['video', 'image', 'nasheed', 'podcast'], 'video');
    if (query.format) q.format = oneOf(query.format, ['standard', 'short'], 'standard');
    if (query.category && query.category !== 'Alle') q.category = String(query.category);
    if (query.before) q.createdAt = { $lt: String(query.before) };
    if (query.author) {
      const owner = await db.collection('users').findOne({ _id: String(query.author) });
      if (!owner) return { videos: [] };
      if (!(await canViewProfile(db, user, owner))) return { videos: [], private: true };
      q.authorId = owner._id;
      if (user && (user._id === owner._id || isStaff(user)) && query.includeAll === '1') delete q.visibility;
    }
    if (query.following === '1') {
      if (!user) return { videos: [] };
      const follows = await db.collection('follows').find({ followerId: user._id }).toArray();
      q.authorId = { $in: follows.map((f) => f.followingId) };
    }
    if (query.q) {
      const s = String(query.q).trim().slice(0, 80);
      if (s) {
        const authors = await db.collection('users').find({ $or: [{ name: searchRegex(s) }, { username: searchRegex(s) }] }, { projection: { _id: 1 } }).limit(50).toArray();
        q.$or = [{ title: searchRegex(s) }, { description: searchRegex(s) }, { tags: searchRegex(s) }, { category: searchRegex(s) }, { authorId: { $in: authors.map((a) => a._id) } }];
      }
    }
    let sort = { createdAt: -1 };
    if (query.sort === 'popular') sort = { views: -1, likes: -1, createdAt: -1 };
    if (query.sort === 'trending') {
      q.createdAt = { ...(q.createdAt || {}), $gte: new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString() };
      sort = { views: -1, likes: -1, createdAt: -1 };
    }
    if (query.ids) {
      // Gezielte Abfrage (z. B. Verlauf): auch nicht gelistete Beitraege
      q._id = { $in: String(query.ids).split(',').slice(0, 60) };
      q.visibility = { $in: ['public', 'unlisted'] };
    }
    const list = await db.collection('videos').find(q).sort(sort).skip(intParam(query.skip, { min: 0, max: 5000, fallback: 0 })).limit(limit).toArray();
    return { videos: await withAuthors(db, list, user) };
  });

  // Startseite: 3 Pro-Clips, die zum zuletzt angesehenen Video passen
  r.get('/api/videos/pro-picks', async (ctx) => {
    const { db, user } = ctx;
    const pool = await db.collection('videos').find({ visibility: 'public', format: 'short', kind: 'video' }).sort({ createdAt: -1 }).limit(300).toArray();
    let basis = null; let watched = new Set();
    if (user) {
      const rows = await db.collection('views').find({ userId: user._id }).sort({ lastAt: -1 }).limit(60).toArray();
      watched = new Set(rows.map((x) => x.videoId));
      for (const row of rows) { basis = await db.collection('videos').findOne({ _id: row.videoId }); if (basis) break; }
    }
    const tags = new Set(((basis && basis.tags) || []).map((x) => String(x).toLowerCase()));
    const words = new Set(basis ? String(basis.title || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 3) : []);
    const score = (v) => {
      let sc = 0;
      if (basis) {
        if (v.category && v.category === basis.category) sc += 3;
        if (v.authorId === basis.authorId) sc += 2.5;
        (v.tags || []).forEach((x) => { if (tags.has(String(x).toLowerCase())) sc += 2; });
        String(v.title || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).forEach((w) => { if (words.has(w)) sc += 1; });
        if (v.language && basis.language && v.language === basis.language) sc += 0.5;
      }
      const age = (Date.now() - Date.parse(v.createdAt || 0)) / 86400000;
      sc += Math.log10(1 + (v.views || 0)) * 0.6 + Math.max(0, 1 - age / 30) * 0.8;
      if (watched.has(v._id)) sc -= 4;
      return sc;
    };
    const cands = pool.filter((v) => !basis || v._id !== basis._id).map((v) => ({ v, sc: score(v) })).sort((a, b) => b.sc - a.sc);
    const picked = [];
    const perAuthor = new Map();
    for (const c of cands) {                       // hoechstens 2 Clips derselben Person
      if ((perAuthor.get(c.v.authorId) || 0) >= 2) continue;
      perAuthor.set(c.v.authorId, (perAuthor.get(c.v.authorId) || 0) + 1);
      picked.push(c.v);
      if (picked.length >= 12) break;
    }
    const shown = (await withAuthors(db, picked, user)).slice(0, 3);
    return { videos: shown, basis: basis ? { id: basis._id, title: basis.title } : null };
  });

  // Studio: alle eigenen Beitraege inkl. privater
  r.get('/api/studio/videos', async (ctx) => {
    const list = await ctx.db.collection('videos').find({ authorId: ctx.user._id }).sort({ createdAt: -1 }).limit(500).toArray();
    return { videos: list.map((v) => videoOut(v, ctx.user)) };
  }, { auth: true });

  // Von mir oder einem Profil gelikte Beitraege
  r.get('/api/users/:id/likes', async (ctx) => {
    const { db, params, user } = ctx;
    const owner = await db.collection('users').findOne({ _id: params.id });
    if (!owner) fail(404, 'Nutzer nicht gefunden.');
    const isSelf = user && user._id === owner._id;
    if (!isSelf) {
      const settings = (owner.settings && owner.settings.privacy) || {};
      if (settings.showLikes === false || !(await canViewProfile(db, user, owner))) return { videos: [], hidden: true };
    }
    const rows = await db.collection('reactions').find({ userId: owner._id, value: 1 }).sort({ createdAt: -1 }).limit(60).toArray();
    const q = { _id: { $in: rows.map((x) => x.videoId) }, visibility: 'public' };
    if (ctx.query.kind) q.kind = String(ctx.query.kind);
    const vids = await db.collection('videos').find(q).toArray();
    const order = new Map(rows.map((x, i) => [x.videoId, i]));
    vids.sort((a, b) => order.get(a._id) - order.get(b._id));
    return { videos: await withAuthors(db, vids, user) };
  });

  r.get('/api/videos/:id', async (ctx) => {
    const v = await loadVideo(ctx);
    if (!ctx.user || ctx.user._id !== v.authorId) {
      const owner = await ctx.db.collection('users').findOne({ _id: v.authorId });
      if (owner && !(await canViewProfile(ctx.db, ctx.user, owner))) fail(404, 'Dieser Beitrag ist nicht verfuegbar.');
    }
    const [out] = await withAuthors(ctx.db, [v], ctx.user);
    if (!out) fail(404, 'Dieser Beitrag ist nicht verfuegbar.');
    return { video: out };
  });

  // Neuen Beitrag veroeffentlichen
  r.post('/api/videos', async (ctx) => {
    const { db, body, user, storage } = ctx;
    rateLimit('post:' + user._id, 30, 3600000);
    const kind = oneOf(body.kind, ['video', 'image', 'nasheed', 'podcast'], null);
    if (!kind) fail(400, 'Unbekannte Beitragsart.');
    const media = body.media || {};
    storage.assertOwnMedia(media);
    const expected = kind === 'image' ? 'image' : (kind === 'nasheed' || kind === 'podcast') ? 'audio' : 'video';
    const mediaType = oneOf(media.mediaType, ['video', 'image', 'audio'], expected);
    if (mediaType !== expected) fail(400, 'Die Datei passt nicht zur Beitragsart.');
    const fields = validateEdit({ visibility: 'public', category: kind === 'nasheed' ? 'Nasheed' : kind === 'podcast' ? 'Podcast' : 'Community', ...body }, null);
    if (!fields.title) fail(400, 'Bitte einen Titel angeben.');
    // Poem / Quran: Untertitel sind Pflicht
    const capsIn = Array.isArray(body.captions) ? body.captions.slice(0, 12) : [];
    const newCaps = [];
    for (const c of capsIn) {
      const lang = String((c && c.lang) || '').toLowerCase();
      if (!LANG_RE.test(lang)) fail(400, 'Bitte eine gueltige Sprache angeben (z. B. de, en, ar).');
      const label = str((c && c.label) || lang.toUpperCase(), { max: 40, min: 1, field: 'Name' });
      const vtt = toVtt(str((c && c.content) || '', { max: 400000, min: 1, field: 'Untertitel-Datei', trim: false }));
      if (!newCaps.some((x) => x.lang === lang)) newCaps.push({ lang, label, vtt });
    }
    if (kind === 'nasheed' && !newCaps.length) fail(400, 'Bei Poem und Quran sind Untertitel Pflicht. Bitte lade mindestens eine Untertitel-Datei hoch.', { code: 'CAPTIONS_REQUIRED' });
    let thumb = null;
    if (body.thumbnail) { storage.assertOwnMedia(body.thumbnail); thumb = body.thumbnail; }
    const doc = {
      _id: newId(),
      authorId: user._id,
      kind,
      format: (kind === 'nasheed' || kind === 'podcast') ? 'standard' : (fields.format || 'standard'),
      title: fields.title,
      description: fields.description || '',
      category: fields.category,
      tags: fields.tags || [],
      visibility: fields.visibility,
      commentsEnabled: fields.commentsEnabled !== false,
      allowDownload: fields.allowDownload !== false,
      language: fields.language || '',
      captions: newCaps,
      mediaUrl: media.url,
      mediaPublicId: media.publicId,
      mediaType,
      resourceType: mediaType === 'image' ? 'image' : 'video',
      thumbnailUrl: thumb ? thumb.url : (storage.autoThumbnail({ ...media, resourceType: 'video', mediaType }) || (mediaType === 'image' ? media.url : '')),
      thumbnailPublicId: thumb ? thumb.publicId : null,
      duration: Math.max(0, Math.min(86400, Number(media.duration) || 0)),
      width: intParam(media.width, { min: 0, max: 10000, fallback: 0 }),
      height: intParam(media.height, { min: 0, max: 10000, fallback: 0 }),
      bytes: intParam(media.bytes, { min: 0, max: 2e9, fallback: 0 }),
      views: 0, adViews: 0, likes: 0, dislikes: 0, commentsCount: 0,
      createdAt: now(), updatedAt: now()
    };
    await db.collection('videos').insertOne(doc);
    return { video: videoOut(doc, user) };
  }, { auth: true });

  // Beitrag bearbeiten (wie im YouTube Studio)
  r.patch('/api/videos/:id', async (ctx) => {
    const { db, body, storage } = ctx;
    const v = await loadVideo(ctx, { mustOwn: true });
    if (v.underReview) fail(403, 'Dieser Beitrag wird gerade geprueft und kann nicht geaendert werden.');
    const set = validateEdit(Object.fromEntries(EDIT_FIELDS.filter((k) => body[k] !== undefined).map((k) => [k, body[k]])), v);
    if (v.kind === 'nasheed' || v.kind === 'podcast') delete set.format;
    if (body.thumbnail !== undefined) {
      if (body.thumbnail === null) {
        if (v.thumbnailPublicId) storage.destroy(v.thumbnailPublicId, 'image');
        set.thumbnailUrl = storage.autoThumbnail({ url: v.mediaUrl, resourceType: v.resourceType, mediaType: v.mediaType }) || (v.mediaType === 'image' ? v.mediaUrl : '');
        set.thumbnailPublicId = null;
      } else {
        storage.assertOwnMedia(body.thumbnail);
        if (v.thumbnailPublicId && v.thumbnailPublicId !== body.thumbnail.publicId) storage.destroy(v.thumbnailPublicId, 'image');
        set.thumbnailUrl = body.thumbnail.url;
        set.thumbnailPublicId = body.thumbnail.publicId;
      }
    }
    set.updatedAt = now();
    await db.collection('videos').updateOne({ _id: v._id }, { $set: set });
    const fresh = await db.collection('videos').findOne({ _id: v._id });
    return { video: videoOut(fresh, ctx.user) };
  }, { auth: true });

  // Untertitel: Liste, Abruf (als WebVTT-Text), Hochladen/Ersetzen, Loeschen
  r.get('/api/videos/:id/captions/:lang', async (ctx) => {
    const v = await loadVideo(ctx);
    const c = (v.captions || []).find((x) => x.lang === String(ctx.params.lang).toLowerCase());
    if (!c) fail(404, 'Keine Untertitel in dieser Sprache.');
    return { lang: c.lang, label: c.label, vtt: c.vtt };
  });

  r.post('/api/videos/:id/captions', async (ctx) => {
    const v = await loadVideo(ctx, { mustOwn: true });
    const lang = String(ctx.body.lang || '').toLowerCase();
    if (!LANG_RE.test(lang)) fail(400, 'Bitte eine gueltige Sprache angeben (z. B. de, en, ar).');
    const label = str(ctx.body.label || lang.toUpperCase(), { max: 40, min: 1, field: 'Name' });
    const vtt = toVtt(str(ctx.body.content || '', { max: 400000, min: 1, field: 'Untertitel-Datei', trim: false }));
    const caps = (v.captions || []).filter((c) => c.lang !== lang);
    if (caps.length >= 12) fail(400, 'Es sind hoechstens 12 Untertitel-Sprachen moeglich.');
    caps.push({ lang, label, vtt });
    await ctx.db.collection('videos').updateOne({ _id: v._id }, { $set: { captions: caps, updatedAt: now() } });
    return { captions: caps.map((c) => ({ lang: c.lang, label: c.label })) };
  }, { auth: true });

  r.delete('/api/videos/:id/captions/:lang', async (ctx) => {
    const v = await loadVideo(ctx, { mustOwn: true });
    const caps = (v.captions || []).filter((c) => c.lang !== String(ctx.params.lang).toLowerCase());
    if (v.kind === 'nasheed' && !caps.length && (v.captions || []).length) fail(400, 'Bei Poem und Quran muss mindestens eine Untertitel-Datei bleiben.', { code: 'CAPTIONS_REQUIRED' });
    await ctx.db.collection('videos').updateOne({ _id: v._id }, { $set: { captions: caps, updatedAt: now() } });
    return { captions: caps.map((c) => ({ lang: c.lang, label: c.label })) };
  }, { auth: true });

  r.delete('/api/videos/:id', async (ctx) => {
    const { db, storage } = ctx;
    const v = await loadVideo(ctx, { mustOwn: true });
    await storage.destroy(v.mediaPublicId, v.resourceType);
    if (v.thumbnailPublicId) await storage.destroy(v.thumbnailPublicId, 'image');
    await Promise.all([
      db.collection('videos').deleteOne({ _id: v._id }),
      db.collection('comments').deleteMany({ videoId: v._id }),
      db.collection('reactions').deleteMany({ videoId: v._id }),
      db.collection('views').deleteMany({ videoId: v._id }),
      db.collection('adviews').deleteMany({ videoId: v._id })
    ]);
    return { ok: true };
  }, { auth: true });

  // Aufruf zaehlen – der Browser meldet erst nach echter Wiedergabezeit,
  // der Server zaehlt denselben Zuschauer hoechstens alle 6 Stunden.
  r.post('/api/videos/:id/view', async (ctx) => {
    const { db, user, ip } = ctx;
    rateLimit('view:' + ip, 120, 60000);
    const v = await loadVideo(ctx);
    const key = viewerKeyOf(ctx);
    const id = v._id + ':' + key;
    const prev = await db.collection('views').findOne({ _id: id });
    const t = Date.now();
    let counted = false;
    if (!prev || t - Date.parse(prev.lastCountedAt) >= VIEW_DEDUP_MS) {
      await db.collection('videos').updateOne({ _id: v._id }, { $inc: { views: 1 } });
      counted = true;
    }
    const saveHistory = !user || !(user.settings && user.settings.privacy && user.settings.privacy.saveHistory === false);
    await db.collection('views').updateOne({ _id: id }, {
      $set: { videoId: v._id, viewerKey: key, userId: user && saveHistory ? user._id : null, lastAt: now(), ...(counted ? { lastCountedAt: now() } : {}) }
    }, { upsert: true });
    const fresh = await db.collection('videos').findOne({ _id: v._id }, { projection: { views: 1 } });
    return { counted, views: fresh.views || 0 };
  });

  // Like / Dislike (value: 1, -1 oder 0 zum Entfernen)
  r.post('/api/videos/:id/reaction', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('react:' + user._id, 120, 60000);
    const v = await loadVideo(ctx);
    const value = [1, -1, 0].includes(body.value) ? body.value : 0;
    const id = v._id + ':' + user._id;
    const prev = await db.collection('reactions').findOne({ _id: id });
    const before = prev ? prev.value : 0;
    if (before !== value) {
      const inc = { likes: (value === 1 ? 1 : 0) - (before === 1 ? 1 : 0), dislikes: (value === -1 ? 1 : 0) - (before === -1 ? 1 : 0) };
      await db.collection('videos').updateOne({ _id: v._id }, { $inc: inc });
      if (value === 0) await db.collection('reactions').deleteOne({ _id: id });
      else await db.collection('reactions').updateOne({ _id: id }, { $set: { videoId: v._id, userId: user._id, value, createdAt: now() } }, { upsert: true });
      if (value === 1 && !prev) await notify(db, v.authorId, 'like', user, { videoId: v._id, title: v.title });
    }
    const fresh = await db.collection('videos').findOne({ _id: v._id }, { projection: { likes: 1, dislikes: 1 } });
    return { myReaction: value, likes: Math.max(0, fresh.likes || 0), dislikes: Math.max(0, fresh.dislikes || 0) };
  }, { auth: true });

  // Werbe-Aufruf fuer den Creator (Werbung selbst folgt spaeter)
  r.post('/api/videos/:id/ad-view', async (ctx) => {
    const { db, ip } = ctx;
    rateLimit('ad:' + ip, 30, 60000);
    const v = await loadVideo(ctx);
    const key = viewerKeyOf(ctx);
    const id = v._id + ':' + key;
    const prev = await db.collection('adviews').findOne({ _id: id });
    let counted = false;
    if (!prev || Date.now() - Date.parse(prev.lastAt) >= AD_DEDUP_MS) {
      await db.collection('videos').updateOne({ _id: v._id }, { $inc: { adViews: 1 } });
      await db.collection('adviews').updateOne({ _id: id }, { $set: { videoId: v._id, creatorId: v.authorId, viewerKey: key, lastAt: now() }, $inc: { count: 1 } }, { upsert: true });
      counted = true;
    }
    const fresh = await db.collection('videos').findOne({ _id: v._id }, { projection: { adViews: 1 } });
    const all = await db.collection('videos').find({ authorId: v.authorId }, { projection: { adViews: 1 } }).toArray();
    return {
      counted,
      adViews: fresh.adViews || 0,
      creatorAdViews: all.reduce((s, x) => s + (x.adViews || 0), 0),
      nextAllowedInSeconds: counted ? Math.round(AD_DEDUP_MS / 1000) : Math.max(0, Math.round((AD_DEDUP_MS - (Date.now() - Date.parse(prev.lastAt))) / 1000))
    };
  });

  // Kommentare – zwei getrennte Bereiche: normal und Frauen (nur fuer verifizierte Frauen sichtbar)
  r.get('/api/videos/:id/comments', async (ctx) => {
    const { db, user } = ctx;
    const v = await loadVideo(ctx);
    const seesWomen = !!user && !!user.womenVerified;
    const blocked = new Set(user ? user.blockedIds || [] : []);
    const load = async (q) => {
      const list = await db.collection('comments').find({ videoId: v._id, ...q }).sort({ createdAt: -1 }).limit(200).toArray();
      const map = await loadUsersMap(db, list.map((c) => c.userId));
      return list.filter((c) => !blocked.has(c.userId)).map((c) => ({
        id: c._id, parentId: c.parentId || null, text: c.text, voice: c.voice ? { url: c.voice.url, duration: c.voice.duration } : null, createdAt: c.createdAt, likes: (c.likedBy || []).length,
        liked: !!user && (c.likedBy || []).includes(user._id),
        canDelete: !!user && (user._id === c.userId || (user._id === v.authorId && (!c.section || seesWomen))),
        author: userCard(map.get(c.userId)), isCreator: c.userId === v.authorId
      }));
    };
    const out = { commentsEnabled: v.commentsEnabled !== false, comments: await load({ section: { $ne: 'women' } }) };
    if (seesWomen) out.womenComments = await load({ section: 'women' });
    return out;
  });

  r.post('/api/videos/:id/comments', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('comment:' + user._id, 20, 60000);
    const v = await loadVideo(ctx);
    if (v.commentsEnabled === false) fail(403, 'Kommentare sind fuer diesen Beitrag deaktiviert.');
    const author = await db.collection('users').findOne({ _id: v.authorId }, { projection: { blockedIds: 1 } });
    if (author && (author.blockedIds || []).includes(user._id)) fail(403, 'Du kannst hier nicht kommentieren.');
    // Verifizierte Frauen schreiben ausschliesslich in den Frauen-Bereich, alle anderen in den normalen
    const women = !!user.womenVerified;
    // Sprachmemo: nur Maenner, nur im Maenner-Bereich, hoechstens 2 Minuten
    let voice = null;
    if (body.voice) {
      if (women || user.gender !== 'male') fail(403, 'Sprachmemos sind nur im Maenner-Bereich fuer Maenner moeglich.');
      const dur = Number(body.voice.duration);
      if (!Number.isFinite(dur) || dur <= 0) fail(400, 'Die Dauer des Sprachmemos fehlt.');
      if (dur > VOICE_MAX_SECONDS + 1) fail(400, 'Sprachmemos dauern hoechstens 2 Minuten.');
      ctx.storage.assertOwnMedia(body.voice);
      voice = { url: body.voice.url, publicId: body.voice.publicId, resourceType: body.voice.resourceType || 'video', duration: Math.min(VOICE_MAX_SECONDS, Math.round(dur * 10) / 10) };
    }
    const text = str(body.text || '', { max: 1000, min: voice ? 0 : 1, field: 'Kommentar' });
    // Antwort: gehoert als Unterpunkt zum obersten Kommentar (nur eine Ebene)
    let parentId = null;
    if (body.parentId) {
      const par = await db.collection('comments').findOne({ _id: String(body.parentId), videoId: v._id });
      if (par && (par.section === 'women') === women) parentId = par.parentId || par._id;
    }
    const c = { _id: newId(), videoId: v._id, userId: user._id, text, likedBy: [], createdAt: now(), ...(parentId ? { parentId } : {}), ...(voice ? { voice } : {}), ...(women ? { section: 'women' } : {}) };
    await db.collection('comments').insertOne(c);
    if (!women) {
      await db.collection('videos').updateOne({ _id: v._id }, { $inc: { commentsCount: 1 } });
      await notify(db, v.authorId, 'comment', user, { videoId: v._id, title: v.title, text: text.slice(0, 120) });
    }
    // @-Markierungen: markierte Personen werden benachrichtigt (Frauen-Bereich nur verifizierte Frauen)
    try {
      const names = [...new Set([...text.matchAll(/(?:^|[\s(])@([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*)/g)].map((m) => m[1].toLowerCase()).filter((n) => n.length >= 3 && n.length <= 24))].slice(0, 5);
      if (names.length) {
        const tagged = await db.collection('users').find({ usernameLower: { $in: names } }, { projection: { _id: 1, womenVerified: 1 } }).toArray();
        for (const u of tagged) {
          if (u._id === user._id || (u._id === v.authorId && !women)) continue;   // Autor bekommt schon die Kommentar-Meldung
          if (women && !u.womenVerified) continue;
          await notify(db, u._id, 'mention', user, { videoId: v._id, title: v.title, text: text.slice(0, 120) }).catch(() => {});
        }
      }
    } catch { /* Markierung ist nur Zusatz */ }
    return { section: women ? 'women' : 'main', comment: { id: c._id, parentId, text, voice: voice ? { url: voice.url, duration: voice.duration } : null, createdAt: c.createdAt, likes: 0, liked: false, canDelete: true, author: userCard(user), isCreator: user._id === v.authorId } };
  }, { auth: true });

  r.delete('/api/comments/:id', async (ctx) => {
    const { db, user, params } = ctx;
    const c = await db.collection('comments').findOne({ _id: params.id });
    if (!c || (c.section === 'women' && !user.womenVerified)) fail(404, 'Kommentar nicht gefunden.');
    const v = await db.collection('videos').findOne({ _id: c.videoId }, { projection: { authorId: 1 } });
    if (c.userId !== user._id && (!v || v.authorId !== user._id)) fail(403, 'Diesen Kommentar darfst du nicht loeschen.');
    const kids = c.parentId ? 0 : await db.collection('comments').countDocuments({ parentId: c._id });
    if (kids) await db.collection('comments').deleteMany({ parentId: c._id });
    await db.collection('comments').deleteOne({ _id: c._id });
    if (v && c.section !== 'women') await db.collection('videos').updateOne({ _id: c.videoId }, { $inc: { commentsCount: -(1 + kids) } });
    return { ok: true };
  }, { auth: true });

  r.post('/api/comments/:id/like', async (ctx) => {
    const { db, user, params } = ctx;
    const c = await db.collection('comments').findOne({ _id: params.id });
    if (!c || (c.section === 'women' && !user.womenVerified)) fail(404, 'Kommentar nicht gefunden.');
    const liked = (c.likedBy || []).includes(user._id);
    await db.collection('comments').updateOne({ _id: c._id }, liked ? { $pull: { likedBy: user._id } } : { $addToSet: { likedBy: user._id } });
    return { liked: !liked, likes: (c.likedBy || []).length + (liked ? -1 : 1) };
  }, { auth: true });
}
