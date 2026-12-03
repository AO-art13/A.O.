// ─────────────────────────────────────────────────────────────
//  Verbindung zum Backend (Render)
// ─────────────────────────────────────────────────────────────
import { API_BASE } from './config.js';
import { viewerKey } from './util.js';
import { t } from './i18n.js';

const TOKEN_KEY = 'ao_token';

export function getToken() {
  try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
}

export function setToken(token) {
  try { if (token) localStorage.setItem(TOKEN_KEY, token); else localStorage.removeItem(TOKEN_KEY); } catch { /* privater Modus */ }
}

export class ApiError extends Error {
  constructor(status, message, data) { super(message); this.status = status; this.data = data || {}; this.code = this.data.code; }
}

let onUnauthorized = null;
export function setUnauthorizedHandler(fn) { onUnauthorized = fn; }

export async function request(method, path, body, { timeoutMs = 25000 } = {}) {
  const headers = { 'X-Viewer-Key': viewerKey() };
  const token = getToken();
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(API_BASE + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, signal: ctrl.signal });
  } catch (e) {
    throw new ApiError(0, t('offline'));
  } finally {
    clearTimeout(timer);
  }
  let data = {};
  try { data = await res.json(); } catch { /* leere Antwort */ }
  if (!res.ok) {
    if (res.status === 401 && token && data.code === 'AUTH_REQUIRED' && onUnauthorized) onUnauthorized();
    throw new ApiError(res.status, data.message || t('errorGeneric'), data);
  }
  return data;
}

export const api = {
  get: (p) => request('GET', p),
  post: (p, b = {}) => request('POST', p, b),
  put: (p, b = {}) => request('PUT', p, b),
  patch: (p, b = {}) => request('PATCH', p, b),
  del: (p, b) => request('DELETE', p, b)
};

export function qs(params) {
  const s = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== '') s.set(k, v); });
  const str = s.toString();
  return str ? '?' + str : '';
}
