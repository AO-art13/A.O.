// ─────────────────────────────────────────────────────────────
//  Abo-Stufen: Ocean A.O. (blauer Haken) und Gold A.O. (goldener Haken)
//  - Vor der Freischaltung steht eine Identitaetspruefung (Ausweisfoto + Gesichtsfoto mit Code),
//    damit niemand eine fremde Identitaet nutzen kann. Ablauf wie bei der Frauen-Verifizierung.
//  - Pruefen duerfen der Betreiber und Team-Mitglieder (Pruefer/Moderator) mit gleichem Geschlecht
//    wie die antragstellende Person. Bilder werden nach der Entscheidung sofort geloescht.
//  - Zahlung ist (noch) nicht angebunden: Die Stufe wird mit der Freigabe aktiv bzw. vom Betreiber vergeben.
// ─────────────────────────────────────────────────────────────
import crypto from 'crypto';
import { now, newId, fail, str, oneOf, rateLimit } from './core.js';
import { PLAN_IDS, planLimits, FREE_GROUP_MEMBERS } from './model.js';
import { checkImage } from './api-verify.js';
import { notify } from './api-users.js';

const KEEP_DAYS = 30;
const OWNER_NAME = () => String(process.env.OWNER_USERNAME || 'berhanor').toLowerCase();
const isOwner = (u) => !!u && String(u.usernameLower || u.username || '').toLowerCase() === OWNER_NAME();
/** Darf diese Person den Antrag der anderen Person pruefen? Betreiber immer, Team nur bei gleichem Geschlecht. */
export function canReviewIdentity(reviewer, applicant) {
  if (!reviewer || !applicant) return false;
  if (isOwner(reviewer)) return true;   // der Betreiber darf alles pruefen, auch den eigenen Testantrag
  if (reviewer._id === applicant._id) return false;
  return !!(reviewer.verifier || reviewer.moderator) && !!reviewer.gender && reviewer.gender === applicant.gender;
}
const isTeam = (u) => !!u && (isOwner(u) || u.verifier === true || u.moderator === true);

export const PLAN_INFO = {
  ocean: { id: 'ocean', name: 'Ocean A.O.', badge: 'blue', groupMembers: 50 },
  gold: { id: 'gold', name: 'Gold A.O.', badge: 'gold', groupMembers: 0, minSlowSeconds: 30 }
};

/** Beim Herabstufen: Gruppen des Nutzers duerfen nicht weiter ueber das neue Limit wachsen */
export async function enforceDowngrade(db, userId, newPlan) {
  const lim = planLimits({ plan: newPlan });
  const groups = await db.collection('chats').find({ type: 'group', ownerId: userId }).toArray();
  for (const g of groups) {
    const members = await db.collection('memberships').countDocuments({ chatId: g._id });
    const cur = Number(g.maxMembers);
    const unlimited = cur === 0;
    if (lim.maxMembers > 0 && (unlimited || cur > lim.maxMembers)) {
      await db.collection('chats').updateOne({ _id: g._id }, { $set: { maxMembers: Math.max(lim.maxMembers, members) } });
    }
  }
}

async function notifyReviewers(db, applicant, text) {
  const all = await db.collection('users').find({ $or: [{ verifier: true }, { moderator: true }, { usernameLower: OWNER_NAME() }] }).toArray();
  for (const rv of all) if (canReviewIdentity(rv, applicant)) await notify(db, rv._id, 'verify', applicant, { text, link: '#/plans' }).catch(() => {});
}

async function sweep(db) {
  const limit = new Date(Date.now() - KEEP_DAYS * 86400000).toISOString();
  await db.collection('idverifications').updateMany({ status: { $in: ['draft', 'pending'] }, updatedAt: { $lt: limit } }, { $set: { idImage: null, faceImage: null, status: 'none', updatedAt: now() } }).catch(() => {});
}

function stateOut(user, doc) {
  const blocked = !!user.identityBlocked;
  const status = blocked ? 'blocked' : user.identityVerified && !(doc && ['draft', 'pending'].includes(doc.status)) ? 'approved' : doc ? doc.status : 'none';
  return {
    plan: user.plan || null, planSince: user.planSince || null, planRequest: user.planRequest || null,
    identityVerified: !!user.identityVerified,
    status, code: doc ? doc.code : null, hasId: !!(doc && doc.idImage), hasFace: !!(doc && doc.faceImage),
    reason: doc && status === 'rejected' ? doc.reason || '' : '', message: doc && ['rejected', 'approved', 'blocked'].includes(doc.status) ? doc.message || '' : '',
    gender: user.gender || null, canReview: isTeam(user), plans: Object.values(PLAN_INFO), freeGroupMembers: FREE_GROUP_MEMBERS
  };
}

export function registerPlanRoutes(r) {
  r.get('/api/plans/me', async (ctx) => {
    const { db, user } = ctx;
    await sweep(db);
    const doc = await db.collection('idverifications').findOne({ _id: user._id });
    return stateOut(user, doc);
  }, { auth: true });

  // Stufe waehlen (startet die Identitaetspruefung)
  r.post('/api/plans/request', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('planreq:' + user._id, 20, 3600000);
    const plan = oneOf(body.plan, PLAN_IDS, null);
    if (!plan) fail(400, 'Bitte Ocean A.O. oder Gold A.O. waehlen.');
    if (user.gender !== 'male' && user.gender !== 'female') fail(403, 'Bitte waehle zuerst dein Geschlecht in den Einstellungen.', { code: 'GENDER_RESTRICTED' });
    if (user.identityBlocked) fail(403, 'Fuer dein Konto ist keine Verifizierung moeglich.');
    if (user.plan === plan) fail(400, 'Diese Stufe ist bereits aktiv.');
    if (user.plan === 'gold') fail(400, 'Du hast bereits die hoechste Stufe.');
    await db.collection('users').updateOne({ _id: user._id }, { $set: { planRequest: plan } });
    // Wer schon identitaetsgeprueft ist, muss nicht erneut Fotos senden: Antrag geht direkt an das Team
    const fresh = { ...user, planRequest: plan };
    if (user.identityVerified) {
      await db.collection('idverifications').updateOne({ _id: user._id }, { $set: { status: 'pending', submittedAt: now(), updatedAt: now(), plan, reuse: true } }, { upsert: true });
      await notifyReviewers(db, user, 'Neuer Abo-Antrag (' + PLAN_INFO[plan].name + ') von ' + user.name);
    }
    const doc = await db.collection('idverifications').findOne({ _id: user._id });
    return stateOut(fresh, doc);
  }, { auth: true });

  r.put('/api/plans/image', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('idimg:' + user._id, 20, 3600000);
    if (!user.planRequest) fail(400, 'Bitte waehle zuerst eine Stufe.');
    if (user.identityBlocked) fail(403, 'Fuer dein Konto ist keine Verifizierung moeglich.');
    const which = oneOf(body.which, ['id', 'face'], null);
    if (!which) fail(400, 'Unbekannte Bildart.');
    const image = checkImage(body.image);
    let doc = await db.collection('idverifications').findOne({ _id: user._id });
    if (doc && doc.status === 'pending') fail(400, 'Dein Antrag wird gerade geprueft.');
    const set = { [which === 'id' ? 'idImage' : 'faceImage']: image, status: 'draft', plan: user.planRequest, updatedAt: now() };
    if (!doc) await db.collection('idverifications').insertOne({ _id: user._id, userId: user._id, code: String(crypto.randomInt(10000, 99999)), idImage: null, faceImage: null, createdAt: now(), ...set });
    else {
      if (doc.status === 'rejected' || doc.status === 'approved' || doc.status === 'none') { set.idImage = which === 'id' ? image : null; set.faceImage = which === 'face' ? image : null; set.code = String(crypto.randomInt(10000, 99999)); set.reason = ''; }
      await db.collection('idverifications').updateOne({ _id: user._id }, { $set: set });
    }
    return stateOut(user, await db.collection('idverifications').findOne({ _id: user._id }));
  }, { auth: true });

  r.post('/api/plans/submit', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('idsub:' + user._id, 5, 86400000);
    if (!user.planRequest) fail(400, 'Bitte waehle zuerst eine Stufe.');
    if (user.identityBlocked) fail(403, 'Fuer dein Konto ist keine Verifizierung moeglich.');
    if (body.consent !== true) fail(400, 'Bitte stimme der Verarbeitung deiner Fotos zur Identitaetspruefung zu.');
    const doc = await db.collection('idverifications').findOne({ _id: user._id });
    if (!doc || !doc.idImage || !doc.faceImage) fail(400, 'Bitte lade beide Fotos hoch.');
    if (doc.status === 'pending') return stateOut(user, doc);
    await db.collection('idverifications').updateOne({ _id: user._id }, { $set: { status: 'pending', submittedAt: now(), updatedAt: now(), consentAt: now(), plan: user.planRequest } });
    await notifyReviewers(db, user, 'Neuer Abo-Antrag (' + PLAN_INFO[user.planRequest].name + ') von ' + user.name);
    return stateOut(user, { ...doc, status: 'pending' });
  }, { auth: true });

  // Antrag zurueckziehen: Bilder sofort loeschen
  r.delete('/api/plans/me', async (ctx) => {
    const { db, user } = ctx;
    await db.collection('idverifications').updateOne({ _id: user._id }, { $set: { idImage: null, faceImage: null, status: 'none', updatedAt: now() } });
    await db.collection('users').updateOne({ _id: user._id }, { $set: { planRequest: null } });
    return stateOut({ ...user, planRequest: null }, await db.collection('idverifications').findOne({ _id: user._id }));
  }, { auth: true });

  // ── Pruefbereich ──
  r.get('/api/plans/queue', async (ctx) => {
    const { db, user } = ctx;
    if (!isTeam(user)) fail(403, 'Nur das Team kann Antraege pruefen.');
    await sweep(db);
    const docs = await db.collection('idverifications').find({ status: 'pending' }).sort({ submittedAt: 1 }).limit(100).toArray();
    const items = [];
    for (const d of docs) {
      const u = await db.collection('users').findOne({ _id: d.userId });
      if (!u || !canReviewIdentity(user, u)) continue;
      items.push({ userId: d.userId, name: u.name, username: u.username, plan: d.plan, plans: PLAN_INFO[d.plan] ? PLAN_INFO[d.plan].name : d.plan, submittedAt: d.submittedAt, code: d.code, reuse: !!d.reuse });
    }
    return { items };
  }, { auth: true });

  r.get('/api/plans/:userId/images', async (ctx) => {
    const { db, user, params } = ctx;
    if (!isTeam(user)) fail(403, 'Nur das Team kann Antraege pruefen.');
    rateLimit('idview:' + user._id, 120, 3600000);
    const applicant = await db.collection('users').findOne({ _id: params.userId });
    if (!canReviewIdentity(user, applicant)) fail(403, 'Diesen Antrag darfst du nicht pruefen.');
    const d = await db.collection('idverifications').findOne({ _id: params.userId });
    if (!d || d.status !== 'pending') fail(404, 'Dieser Antrag ist nicht mehr offen.');
    if (d.reuse) return { idImage: null, faceImage: null, code: d.code, reuse: true };
    if (!d.idImage || !d.faceImage) fail(404, 'Dieser Antrag ist nicht mehr offen.');
    await db.collection('verifylog').insertOne({ _id: newId(), at: now(), reviewerId: user._id, userId: d.userId, action: 'plan-view' }).catch(() => {});
    return { idImage: d.idImage, faceImage: d.faceImage, code: d.code };
  }, { auth: true });

  r.post('/api/plans/:userId/decide', async (ctx) => {
    const { db, user, params, body } = ctx;
    if (!isTeam(user)) fail(403, 'Nur das Team kann Antraege pruefen.');
    const applicant = await db.collection('users').findOne({ _id: params.userId });
    if (!canReviewIdentity(user, applicant)) fail(403, 'Diesen Antrag darfst du nicht pruefen.');
    const decision = oneOf(body.decision, ['approve', 'reject', 'fraud'], null);
    if (!decision) fail(400, 'Bitte eine Entscheidung waehlen.');
    const reason = str(body.reason || '', { max: 300, field: 'Begruendung' });
    if (decision === 'fraud' && !reason) fail(400, 'Bitte eine kurze interne Begruendung angeben.');
    const d = await db.collection('idverifications').findOne({ _id: params.userId });
    if (!d || d.status !== 'pending') fail(404, 'Dieser Antrag ist nicht mehr offen.');
    const plan = PLAN_IDS.includes(applicant.planRequest) ? applicant.planRequest : d.plan;
    const first = String(applicant.name || '').split(' ')[0];
    const planName = PLAN_INFO[plan] ? PLAN_INFO[plan].name : 'dein Abo';
    const message = decision === 'approve'
      ? `Hallo ${first}, deine Identitaet wurde bestaetigt. ${planName} ist jetzt aktiv.`
      : `Hallo ${first}, leider konnten wir deine Identitaet nicht bestaetigen.${decision === 'reject' && reason ? ' Grund: ' + reason + '.' : ''} Du kannst jederzeit einen neuen Antrag mit gut lesbaren Fotos stellen.`;
    const status = decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'blocked';
    await db.collection('idverifications').updateOne({ _id: d._id }, { $set: { status, idImage: null, faceImage: null, reason, message, reviewerId: user._id, reviewedAt: now(), updatedAt: now() } });
    if (decision === 'approve') await db.collection('users').updateOne({ _id: d.userId }, { $set: { identityVerified: true, identityVerifiedAt: now(), plan, planSince: now(), planRequest: null } });
    else if (decision === 'fraud') await db.collection('users').updateOne({ _id: d.userId }, { $set: { identityBlocked: true, planRequest: null } });
    else await db.collection('users').updateOne({ _id: d.userId }, { $set: { planRequest: null } });
    await db.collection('verifylog').insertOne({ _id: newId(), at: now(), reviewerId: user._id, userId: d.userId, action: 'plan-' + decision, reason }).catch(() => {});
    await notify(db, d.userId, 'verify', null, { text: message, textEn: decision === 'approve' ? `Your identity was confirmed. ${planName} is now active.` : 'We could not confirm your identity. You can submit a new request with clearer photos.', link: '#/plans' }).catch(() => {});
    return { ok: true };
  }, { auth: true });

  // Betreiber: Stufe direkt vergeben oder entziehen (z. B. nach Zahlung ausserhalb der App)
  r.post('/api/plans/:userId/grant', async (ctx) => {
    const { db, user, params, body } = ctx;
    if (!isOwner(user)) fail(403, 'Nur der Betreiber kann Stufen vergeben.');
    if (params.userId === user._id) fail(403, 'Du kannst dir selbst keine Stufe geben.', { code: 'SELF_GRANT' });
    const target = await db.collection('users').findOne({ _id: params.userId });
    if (!target) fail(404, 'Nutzer nicht gefunden.');
    const plan = body.plan === null || body.plan === '' ? null : oneOf(body.plan, PLAN_IDS, null);
    if (body.plan && !plan) fail(400, 'Ungueltige Stufe.');
    if (plan && !target.identityVerified) fail(400, 'Die Identitaet dieser Person ist noch nicht geprueft.', { code: 'IDENTITY_REQUIRED' });
    await db.collection('users').updateOne({ _id: target._id }, { $set: { plan, planSince: plan ? now() : null, planRequest: null } });
    await enforceDowngrade(db, target._id, plan);
    await db.collection('verifylog').insertOne({ _id: newId(), at: now(), reviewerId: user._id, userId: target._id, action: 'plan-grant:' + (plan || 'none') }).catch(() => {});
    return { ok: true, plan };
  }, { auth: true });
}
