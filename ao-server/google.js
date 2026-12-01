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
