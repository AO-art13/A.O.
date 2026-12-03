// ─────────────────────────────────────────────────────────────
//  Anmeldung (Google + E-Mail), Sitzung wiederherstellen, Abmelden
// ─────────────────────────────────────────────────────────────
import { api, setToken, getToken, setUnauthorizedHandler } from './api.js';
import { GOOGLE_CLIENT_ID } from './config.js';
import { store } from './store.js';
import { t } from './i18n.js';
import { openModal, toast, toastError, esc, confirmDialog } from './util.js';

let gsiReady = false;
let activeModal = null;
let pendingAfterLogin = null;

function finishLogin(data) {
  // Ziel zuerst merken: close() loescht pendingAfterLogin ueber onClose.
  const next = pendingAfterLogin;
  pendingAfterLogin = null;
  setToken(data.token);
  store.setMe(data.user);
  if (activeModal) { activeModal.close(); activeModal = null; }
  toast(t('signedIn', { name: data.user.name }), 'success');
  if (next) next();
}

async function onGoogleCredential(response) {
  try {
    const data = await api.post('/api/auth/google', { idToken: response.credential });
    finishLogin(data);
  } catch (e) { toastError(e); }
}

function initGsi() {
  if (gsiReady || !(window.google && google.accounts && google.accounts.id)) return gsiReady;
  google.accounts.id.initialize({
    client_id: GOOGLE_CLIENT_ID,
    callback: onGoogleCredential,
    ux_mode: 'popup',
    auto_select: false,
    itp_support: true
  });
  gsiReady = true;
  return true;
}

function renderGoogleButton(container) {
  const tryRender = (attempt = 0) => {
    if (!container.isConnected) return;
    if (initGsi()) {
      container.innerHTML = '';
      // Auf schmalen Handys darf der Google-Button nicht überlaufen
      const width = Math.max(200, Math.min(300, Math.round(container.clientWidth || 300)));
      try {
        google.accounts.id.renderButton(container, { theme: 'outline', size: 'large', type: 'standard', shape: 'pill', text: 'continue_with', width });
      } catch { /* dann bleibt der E-Mail-Login darunter */ }
    } else if (attempt < 40) {
      setTimeout(() => tryRender(attempt + 1), 250);
    }
  };
  tryRender();
}

/** Oeffnet den Login-Dialog. afterLogin wird nach erfolgreicher Anmeldung ausgefuehrt. */
export function openLogin(afterLogin, startInRegister = false) {
  if (store.me) { if (afterLogin) afterLogin(); return; }
  pendingAfterLogin = afterLogin || null;
  let register = startInRegister;
  const m = openModal({ title: '', html: '<div class="auth-box"></div>', className: 'auth-modal', onClose: () => { activeModal = null; pendingAfterLogin = null; } });
  activeModal = m;
  const box = m.body.querySelector('.auth-box');

  const render = () => {
    box.innerHTML = `
      <div class="login-header">
        <div class="login-badge">👤</div>
        <h2>${esc(t(register ? 'registerTitle' : 'loginTitle'))}</h2>
        <p>${esc(t(register ? 'registerSub' : 'loginSub'))}</p>
      </div>
      <div class="auth-google" id="authGoogleBtn"></div>
      <div class="auth-divider"><span>${esc(t('or'))}</span></div>
      <form class="auth-form" novalidate>
        ${register ? `<div class="form-group"><label>${esc(t('name'))}</label><input class="form-input" name="name" maxlength="60" autocomplete="name" required></div>` : ''}
        <div class="form-group"><label>${esc(t('email'))}</label><input class="form-input" name="email" type="email" maxlength="120" autocomplete="email" required></div>
        <div class="form-group"><label>${esc(t('password'))}</label><input class="form-input" name="password" type="password" minlength="8" maxlength="200" autocomplete="${register ? 'new-password' : 'current-password'}" placeholder="${esc(t('passwordHint'))}" required></div>
        <button type="submit" class="auth-submit-btn">${esc(t(register ? 'register' : 'login'))}</button>
      </form>
      <div class="auth-toggle-link"><span data-toggle>${esc(t(register ? 'loginNow' : 'registerNow'))}</span></div>`;
    renderGoogleButton(box.querySelector('#authGoogleBtn'));
    box.querySelector('[data-toggle]').addEventListener('click', () => { register = !register; render(); });
    const form = box.querySelector('form');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = Object.fromEntries(new FormData(form));
      const btn = form.querySelector('button[type=submit]');
      btn.disabled = true;
      try {
        finishLogin(await api.post(register ? '/api/auth/register' : '/api/auth/login', fd));
      } catch (err) { toastError(err); }
      finally { btn.disabled = false; }
    });
    setTimeout(() => { const f = form.querySelector('input'); if (f) f.focus(); }, 80);
  };
  render();
}

/** Fuehrt fn nur aus, wenn angemeldet – sonst erst Login, danach fn. */
export function requireLogin(fn) {
  if (store.me) { fn(); return; }
  toast(t('loginRequired'));
  openLogin(fn);
}

export async function logout(askFirst = true) {
  if (askFirst && !(await confirmDialog({ title: t('logout'), message: t('logoutConfirm'), confirmText: t('logout') }))) return;
  try { await api.post('/api/auth/logout'); } catch { /* Sitzung evtl. schon ungueltig */ }
  clearSession();
  toast(t('signedOut'));
}

export function clearSession() {
  setToken('');
  store.setMe(null);
  try { if (window.google && google.accounts && google.accounts.id) google.accounts.id.disableAutoSelect(); } catch { /* ignorieren */ }
}

let sessionPromise = Promise.resolve();
/** Wartet, bis die gespeicherte Sitzung beim Start geprueft wurde */
export function sessionReady() { return sessionPromise; }

export function restoreSession() {
  setUnauthorizedHandler(() => { if (store.me) { clearSession(); toast(t('signedOut')); } });
  if (!getToken()) return sessionPromise;
  sessionPromise = (async () => {
    try {
      const { user } = await api.get('/api/auth/me');
      store.setMe(user);
    } catch (e) {
      if (e.status === 401) clearSession();
      else toastError(e);
    }
  })();
  return sessionPromise;
}

export async function refreshMe() {
  if (!store.me) return;
  try { const { user } = await api.get('/api/auth/me'); store.setMe(user); } catch { /* ignorieren */ }
}
