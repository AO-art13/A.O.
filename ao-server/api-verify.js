// ─────────────────────────────────────────────────────────────
//  Frauen-Verifizierung
//  - Frauen laden Ausweisfoto + Gesichtsfoto (mit Code-Zettel) hoch.
//  - NUR Frauen aus dem Team ("Pruefer-Rolle", vom Betreiber vergeben) sehen die Bilder.
//    Der Betreiber selbst sieht die Bilder NICHT.
//  - Die Bilder liegen NICHT oeffentlich (kein Cloudinary), sondern nur in der Datenbank
//    und werden nach der Entscheidung sofort geloescht (Datensparsamkeit).
//  - Unentschiedene Antraege werden nach 30 Tagen automatisch geloescht.
//  - Entscheidung: freigeben | ablehnen | Betrugsverdacht (sperrt weitere Antraege).
// ─────────────────────────────────────────────────────────────
import { syncMainGroup } from './maingroups.js';
import crypto from 'crypto';
import { now, newId, fail, str, oneOf, rateLimit } from './core.js';

const MAX_IMG_CHARS = 850000;          // ca. 600 KB Bild pro Anfrage (JSON-Limit 1 MB)
const KEEP_DAYS = 30;
const IMG_RE = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/;

import { isReviewer } from './model.js';
import { notify } from './api-users.js';

export function checkImage(data) {
  const s = String(data || '');
  if (s.length > MAX_IMG_CHARS) fail(413, 'Das Bild ist zu gross. Bitte ein kleineres Foto waehlen.');
  const m = IMG_RE.exec(s);
  if (!m) fail(400, 'Bitte ein Foto (JPEG, PNG oder WebP) senden.');
  const buf = Buffer.from(m[2], 'base64');
  const ok = (m[1] === 'jpeg' && buf[0] === 0xff && buf[1] === 0xd8) || (m[1] === 'png' && buf[0] === 0x89 && buf[1] === 0x50) || (m[1] === 'webp' && buf.slice(0, 4).toString() === 'RIFF');
  if (!ok || buf.length < 4000) fail(400, 'Das ist kein gueltiges Foto.');
  return s;
}

async function sweep(db) {
  const limit = new Date(Date.now() - KEEP_DAYS * 86400000).toISOString();
  await db.collection('verifications').updateMany(
    { status: { $in: ['draft', 'pending'] }, updatedAt: { $lt: limit } },
    { $set: { idImage: null, faceImage: null, status: 'none', updatedAt: now() } }
  ).catch(() => {});
}

function stateOut(user, doc) {
  const status = user.womenVerified ? 'approved' : user.verifyBlocked ? 'blocked' : (doc ? doc.status : 'none');
  return {
    status,
    gender: user.gender || null,
    womenVerified: !!user.womenVerified,
    code: doc ? doc.code : null,
    hasId: !!(doc && doc.idImage),
    hasFace: !!(doc && doc.faceImage),
    reason: doc && status === 'rejected' ? doc.reason || '' : '',
    message: doc && (status === 'rejected' || status === 'approved' || status === 'blocked') ? doc.message || '' : '',
    isReviewer: isReviewer(user)
  };
}

function reviewer(ctx) {
  if (!isReviewer(ctx.user)) fail(403, 'Nur Pruefende aus dem Team koennen Antraege pruefen.');
  return ctx.user;
}

export function registerVerifyRoutes(r) {
  r.get('/api/verify/me', async (ctx) => {
    const { db, user } = ctx;
    await sweep(db);
    let doc = await db.collection('verifications').findOne({ _id: user._id });
    if (!doc && user.gender === 'female' && !user.womenVerified) {
      doc = { _id: user._id, userId: user._id, status: 'none', code: String(crypto.randomInt(10000, 99999)), idImage: null, faceImage: null, createdAt: now(), updatedAt: now() };
      await db.collection('verifications').insertOne(doc);
    }
    return stateOut(user, doc);
  }, { auth: true });

  // Ein Foto (Ausweis oder Gesicht) hochladen
  r.put('/api/verify/image', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('verimg:' + user._id, 20, 3600000);
    if (user.gender !== 'female') fail(403, 'Die Verifizierung ist nur fuer Frauen.');
    if (user.womenVerified) fail(400, 'Du bist bereits verifiziert.');
    if (user.verifyBlocked) fail(403, 'Fuer dein Konto ist keine Verifizierung moeglich.');
    const which = oneOf(body.which, ['id', 'face'], null);
    if (!which) fail(400, 'Unbekannte Bildart.');
    const image = checkImage(body.image);
    let doc = await db.collection('verifications').findOne({ _id: user._id });
    if (doc && doc.status === 'pending') fail(400, 'Dein Antrag wird gerade geprueft.');
    const set = { [which === 'id' ? 'idImage' : 'faceImage']: image, status: 'draft', updatedAt: now() };
    if (!doc) await db.collection('verifications').insertOne({ _id: user._id, userId: user._id, code: String(crypto.randomInt(10000, 99999)), idImage: null, faceImage: null, createdAt: now(), ...set });
    else {
      if (doc.status === 'rejected') { set.idImage = which === 'id' ? image : null; set.faceImage = which === 'face' ? image : null; set.code = String(crypto.randomInt(10000, 99999)); set.reason = ''; }
      await db.collection('verifications').updateOne({ _id: user._id }, { $set: set });
    }
    doc = await db.collection('verifications').findOne({ _id: user._id });
    return stateOut(user, doc);
  }, { auth: true });

  r.post('/api/verify/submit', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('versub:' + user._id, 5, 86400000);
    if (user.gender !== 'female') fail(403, 'Die Verifizierung ist nur fuer Frauen.');
    if (user.verifyBlocked) fail(403, 'Fuer dein Konto ist keine Verifizierung moeglich.');
    if (body.consent !== true) fail(400, 'Bitte stimme der Verarbeitung deiner Fotos zur Verifizierung zu.');
    const doc = await db.collection('verifications').findOne({ _id: user._id });
    if (!doc || !doc.idImage || !doc.faceImage) fail(400, 'Bitte lade beide Fotos hoch.');
    if (doc.status === 'pending') return stateOut(user, doc);
    await db.collection('verifications').updateOne({ _id: user._id }, { $set: { status: 'pending', submittedAt: now(), updatedAt: now(), consentAt: now() } });
    // Glocken-Meldung an alle Pruefenden (ohne Inhalt der Fotos)
    const all = await db.collection('users').find({ $or: [{ verifier: true }, { moderator: true }, { usernameLower: String(process.env.OWNER_USERNAME || 'berhanor').toLowerCase() }] }).toArray();
    for (const rv of all) if (rv._id !== user._id && isReviewer(rv)) await notify(db, rv._id, 'verify', user, { text: 'Neuer Verifizierungs-Antrag von ' + user.name, link: '#/women' }).catch(() => {});
    return stateOut(user, { ...doc, status: 'pending' });
  }, { auth: true });

  // Antrag zurueckziehen: Bilder werden sofort geloescht
  r.delete('/api/verify/me', async (ctx) => {
    const { db, user } = ctx;
    await db.collection('verifications').updateOne({ _id: user._id }, { $set: { idImage: null, faceImage: null, status: 'none', updatedAt: now() } });
    const doc = await db.collection('verifications').findOne({ _id: user._id });
    return stateOut(user, doc);
  }, { auth: true });

  // ── Pruefer-Bereich (nur Frauen im Team) ──
  r.get('/api/verify/queue', async (ctx) => {
    const { db } = ctx;
    reviewer(ctx);
    await sweep(db);
    const docs = await db.collection('verifications').find({ status: 'pending' }).sort({ submittedAt: 1 }).limit(100).toArray();
    const out = [];
    for (const d of docs) {
      if (d.userId === ctx.user._id) continue;
      const u = await db.collection('users').findOne({ _id: d.userId }, { projection: { name: 1, username: 1, gender: 1 } });
      out.push({ userId: d.userId, name: u ? u.name : '?', username: u ? u.username : '', submittedAt: d.submittedAt, code: d.code });
    }
    return { items: out };
  }, { auth: true });

  r.get('/api/verify/:userId/images', async (ctx) => {
    const { db, params } = ctx;
    const me = reviewer(ctx);
    rateLimit('verview:' + me._id, 120, 3600000);
    if (params.userId === me._id) fail(403, 'Du kannst deinen eigenen Antrag nicht pruefen.');
    const d = await db.collection('verifications').findOne({ _id: params.userId });
    if (!d || d.status !== 'pending' || !d.idImage || !d.faceImage) fail(404, 'Dieser Antrag ist nicht mehr offen.');
    await db.collection('verifylog').insertOne({ _id: newId(), at: now(), reviewerId: me._id, userId: d.userId, action: 'view' }).catch(() => {});
    return { idImage: d.idImage, faceImage: d.faceImage, code: d.code };
  }, { auth: true });

  r.post('/api/verify/:userId/decide', async (ctx) => {
    const { db, params, body } = ctx;
    const me = reviewer(ctx);
    if (params.userId === me._id) fail(403, 'Du kannst deinen eigenen Antrag nicht pruefen.');
    const decision = oneOf(body.decision, ['approve', 'reject', 'fraud'], null);
    if (!decision) fail(400, 'Bitte eine Entscheidung waehlen.');
    const reason = str(body.reason || '', { max: 300, field: 'Begruendung' });
    if (decision === 'fraud' && !reason) fail(400, 'Bitte eine kurze interne Begruendung angeben.');
    const d = await db.collection('verifications').findOne({ _id: params.userId });
    if (!d || d.status !== 'pending') fail(404, 'Dieser Antrag ist nicht mehr offen.');
    const applicant = await db.collection('users').findOne({ _id: params.userId }, { projection: { name: 1 } });
    const first = String((applicant && applicant.name) || '').split(' ')[0];
    const message = decision === 'approve'
      ? `Hallo ${first}, deine Verifizierung war erfolgreich. Du hast jetzt Zugang zum Frauenbereich. Willkommen bei A.O.!`
      : `Hallo ${first}, leider konnten wir deine Verifizierung nicht bestaetigen.${decision === 'reject' && reason ? ' Grund: ' + reason + '.' : ''} Du kannst jederzeit einen neuen Antrag mit gut lesbaren Fotos stellen.`;
    const status = decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'blocked';
    // Bilder sofort loeschen – es bleibt nur das Ergebnis
    await db.collection('verifications').updateOne({ _id: d._id }, { $set: { status, idImage: null, faceImage: null, reason, message, reviewerId: me._id, reviewedAt: now(), updatedAt: now() } });
    const set = decision === 'approve' ? { womenVerified: true, womenVerifiedAt: now() } : decision === 'fraud' ? { verifyBlocked: true, womenVerified: false } : {};
    if (Object.keys(set).length) await db.collection('users').updateOne({ _id: d.userId }, { $set: set });
    if (decision === 'fraud') await removeFromWomenChats(db, d.userId);
    if (decision === 'approve') { const vu = await db.collection('users').findOne({ _id: d.userId }); await syncMainGroup(db, vu); }
    await db.collection('verifylog').insertOne({ _id: newId(), at: now(), reviewerId: me._id, userId: d.userId, action: decision, reason }).catch(() => {});
    await notify(db, d.userId, 'verify', null, { text: message, link: '#/women' }).catch(() => {});
    return { ok: true };
  }, { auth: true });
}

// Entzug der Verifizierung (durch Betreiber): Mitgliedschaften in Frauen-Gruppen entfernen
export async function removeFromWomenChats(db, userId) {
  const chats = await db.collection('chats').find({ womenOnly: true }).toArray();
  for (const c of chats) await db.collection('memberships').deleteMany({ chatId: c._id, userId }).catch(() => {});
}
