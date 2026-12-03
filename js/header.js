// ─────────────────────────────────────────────────────────────
//  Kopfzeile: Konto-Menue, Design, Sprache, Standard/Pro
// ─────────────────────────────────────────────────────────────
import { store } from './store.js';
import { t } from './i18n.js';
import { $, $$, esc, avatarHtml, showMenu } from './util.js';
import { go } from './nav.js';
import { openLogin, logout } from './auth.js';
import { updateSettings, toggleDarkMode } from './prefs.js';

function renderUserArea() {
  const area = $('#userArea');
  const me = store.me;
  if (!me) {
    area.innerHTML = `<button class="user-avatar hover-glow" data-h="login">👤 <span>${esc(t('login'))}</span></button>`;
    return;
  }
  area.innerHTML = `<button class="user-chip hover-glow" data-h="menu" title="${esc(me.name)}">${avatarHtml(me, 32)}<span class="user-chip-name">${esc(me.name)}</span></button>`;
}

function accountMenu(anchor) {
  const me = store.me;
  showMenu(anchor, [
    { html: `<div class="profile-menu-head">${avatarHtml(me, 44)}<div><b>${esc(me.name)}</b><small>@${esc(me.username)}</small></div></div>` },
    { icon: '👤', label: t('myProfile'), action: () => go('#/profile/' + me.username) },
    { icon: '🎬', label: t('studio'), action: () => go('#/studio') },
    { icon: '💬', label: t('chats'), action: () => go('#/chat') },
    { icon: '⚙️', label: t('settings'), action: () => go('#/settings') },
    { sep: true },
    { icon: '🚪', label: t('logout'), danger: true, action: () => logout() }
  ], { className: 'account-menu' });
}

export function initHeader() {
  $('#userArea').addEventListener('click', (e) => {
    const b = e.target.closest('[data-h]');
    if (!b) return;
    if (b.dataset.h === 'login') openLogin();
    else accountMenu(b);
  });
  $('#themeToggle').addEventListener('click', toggleDarkMode);
  $$('.color-dot').forEach((d) => d.addEventListener('click', () => updateSettings({ appearance: { color: d.dataset.color } })));
  $('#langSelect').addEventListener('change', (e) => updateSettings({ language: e.target.value }));
  store.on('me', renderUserArea);
  store.on('language', renderUserArea);
  renderUserArea();
}
