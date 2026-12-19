// ─────────────────────────────────────────────────────────────
//  Google-Login: ID-Token pruefen (RS256 gegen Googles Schluessel)
// ─────────────────────────────────────────────────────────────
import crypto from 'crypto';
import { HttpError } from './core.js';

const CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
let certCache = { keys: [], expires: 0 };

async function getGoogleKeys() {
  if (certCache.expires > Date.now() && certCache.keys.length) return certCache.keys;
  const res = await fetch(CERTS_URL);
  if (!res.ok) throw new HttpError(502, 'Google-Schluessel konnten nicht geladen werden.');
  const json = await res.json();
  const maxAge = /max-age=(\d+)/.exec(res.headers.get('cache-control') || '');
  certCache = { keys: json.keys || [], expires: Date.now() + (maxAge ? parseInt(maxAge[1], 10) * 1000 : 3600000) };
  return certCache.keys;
}

const fromB64url = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

export async function verifyGoogleIdToken(idToken, clientId) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw new HttpError(401, 'Ungueltiges Google-Token.');
  let header, payload;
  try {
    header = JSON.parse(fromB64url(parts[0]).toString('utf8'));
    payload = JSON.parse(fromB64url(parts[1]).toString('utf8'));
  } catch {
    throw new HttpError(401, 'Ungueltiges Google-Token.');
  }
  if (header.alg !== 'RS256') throw new HttpError(401, 'Ungueltiges Google-Token.');

  const keys = await getGoogleKeys();
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new HttpError(401, 'Google-Token-Schluessel unbekannt.');

  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const ok = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), key, fromB64url(parts[2]));
  if (!ok) throw new HttpError(401, 'Google-Token-Signatur ungueltig.');

  const nowSec = Math.floor(Date.now() / 1000);
  if (payload.aud !== clientId) throw new HttpError(401, 'Google-Token ist fuer eine andere App ausgestellt.');
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(payload.iss)) throw new HttpError(401, 'Google-Token-Aussteller ungueltig.');
  if (!payload.exp || payload.exp < nowSec - 60) throw new HttpError(401, 'Google-Token ist abgelaufen.');
  if (!payload.sub) throw new HttpError(401, 'Google-Token unvollstaendig.');

  return {
    sub: String(payload.sub),
    email: payload.email ? String(payload.email).toLowerCase() : '',
    emailVerified: payload.email_verified === true || payload.email_verified === 'true',
    name: payload.name ? String(payload.name) : '',
    picture: payload.picture ? String(payload.picture) : ''
  };
}

// ── Firebase-Telefon-Login: ID-Token pruefen (Schluessel: securetoken@system.gserviceaccount.com) ──
const FB_CERTS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
let fbCache = { keys: [], expires: 0 };
async function getFirebaseKeys() {
  if (fbCache.expires > Date.now() && fbCache.keys.length) return fbCache.keys;
  const res = await fetch(FB_CERTS_URL);
  if (!res.ok) throw new HttpError(502, 'Firebase-Schluessel konnten nicht geladen werden.');
  const json = await res.json();
  const maxAge = /max-age=(\d+)/.exec(res.headers.get('cache-control') || '');
  fbCache = { keys: json.keys || [], expires: Date.now() + (maxAge ? parseInt(maxAge[1], 10) * 1000 : 3600000) };
  return fbCache.keys;
}

/** Prueft ein Firebase-ID-Token und gibt die bestaetigte Telefonnummer zurueck. */
export async function verifyFirebasePhoneToken(idToken, projectId) {
  const bad = () => new HttpError(401, 'Die Bestätigung ist ungültig oder abgelaufen. Bitte versuche es erneut.');
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw bad();
  let header, payload;
  try { header = JSON.parse(fromB64url(parts[0]).toString('utf8')); payload = JSON.parse(fromB64url(parts[1]).toString('utf8')); } catch { throw bad(); }
  if (header.alg !== 'RS256') throw bad();
  const jwk = (await getFirebaseKeys()).find((k) => k.kid === header.kid);
  if (!jwk) throw bad();
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  if (!crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), key, fromB64url(parts[2]))) throw bad();
  const nowSec = Math.floor(Date.now() / 1000);
  if (payload.aud !== projectId || payload.iss !== 'https://securetoken.google.com/' + projectId) throw bad();
  if (!payload.exp || payload.exp < nowSec - 30 || (payload.auth_time && payload.auth_time > nowSec + 60)) throw bad();
  if (!payload.firebase || payload.firebase.sign_in_provider !== 'phone' || !payload.phone_number) throw bad();
  if (payload.auth_time && nowSec - payload.auth_time > 600) throw bad();   // nur frische Bestaetigungen
  return String(payload.phone_number);
}
