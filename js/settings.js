// ─────────────────────────────────────────────────────────────
//  Einstellungen (alles funktionsfaehig, im Konto gespeichert)
// ─────────────────────────────────────────────────────────────
import { api } from './api.js';
import { store } from './store.js';
import { t } from './i18n.js';
import { $, esc, avatarHtml, toast, toastError, promptDialog, timeAgo, fullDate, downloadJson } from './util.js';
import { registerView, go } from './nav.js';
import { updateSettings } from './prefs.js';
import { clearSession, logout } from './auth.js';
import { openProfileEditor } from './profile.js';

const SECTIONS = [
  ['account', '👤', 'setAccount'], ['privacy', '🔒', 'setPrivacy'], ['notifications', '🔔', 'setNotifications'],
  ['playback', '▶️', 'setPlayback'], ['appearance', '🎨', 'setAppearance'], ['language', '🌐', 'setLanguage'],
  ['security', '🛡️', 'setSecurity'], ['blocked', '🚫', 'setBlocked'], ['data', '💾', 'setData']
];
const NEEDS_LOGIN = new Set(['account', 'privacy', 'notifications', 'security', 'blocked', 'data']);
let section = 'account';

const toggle = (path, label, desc) => {
  const [group, key] = path.split('.');
  const on = !!store.settings[group][key];
  return `<div class="set-row"><div><div class="set-label">${esc(t(label))}</div>${desc ? `<div class="set-desc">${esc(t(desc))}</div>` : ''}</div>
    <button type="button" class="toggle-switch ${on ? 'on' : ''}" role="switch" aria-checked="${on}" data-toggle="${path}"></button></div>`;
};

const select = (path, label, options, desc) => {
  const [group, key] = path.split('.');
  const val = key ? store.settings[group][key] : store.settings[group];
  return `<div class="set-row"><div><div class="set-label">${esc(t(label))}</div>${desc ? `<div class="set-desc">${esc(t(desc))}</div>` : ''}</div>
    <select class="ao-input set-select" data-select="${path}">${options.map(([v, l]) => `<option value="${v}" ${String(v) === String(val) ? 'selected' : ''}>${esc(l.startsWith('#') ? l.slice(1) : t(l))}</option>`).join('')}</select></div>`;
};

const range = (path, label) => {
  const [group, key] = path.split('.');
  const val = store.settings[group][key];
  return `<div class="set-row"><div class="set-label">${esc(t(label))}</div><div class="set-range"><input type="range" min="0" max="100" value="${val}" data-range="${path}"><b>${val}%</b></div></div>`;
};

function sectionHtml() {
  const me = store.me;
  if (NEEDS_LOGIN.has(section) && !me) {
    return `<div class="set-card"><p>${esc(t('settingsLoginHint'))}</p><button class="ao-btn primary" data-action="login">${esc(t('login'))}</button></div>`;
  }
  switch (section) {
    case 'account':
      return `<div class="set-card">
        <div class="set-account">${avatarHtml(me, 72)}<div><b>${esc(me.name)}</b><span class="muted">@${esc(me.username)}</span><span class="muted">${esc(me.email || '')}</span>
          ${me.googleLinked ? `<span class="badge-google">G ${esc(t('googleLinked'))}</span>` : ''}</div></div>
        <p class="set-desc">${esc(t('emailLocked'))} · ${esc(t('joined', { date: fullDate(me.createdAt) }))}</p>
        <div class="set-actions"><button class="ao-btn primary" data-s="edit-profile">✏️ ${esc(t('editProfile'))}</button>
          <a class="ao-btn" href="#/profile/${esc(me.username)}">👤 ${esc(t('myProfile'))}</a>
          <button class="ao-btn ghost" data-s="logout">🚪 ${esc(t('logout'))}</button></div></div>`;
    case 'privacy':
      return `<div class="set-card">
        ${select('privacy.profileVisibility', 'profileVisibility', [['public', 'visPublic'], ['followers', 'visFollowers'], ['private', 'visPrivate']])}
        ${select('privacy.messagePermission', 'messagePermission', [['everyone', 'msgEveryone'], ['followers', 'msgFollowers'], ['none', 'msgNone']])}
        ${toggle('privacy.showOnline', 'showOnline', 'showOnlineDesc')}
        ${toggle('privacy.readReceipts', 'readReceipts', 'readReceiptsDesc')}
        ${toggle('privacy.showInSearch', 'showInSearch', 'showInSearchDesc')}
        ${toggle('privacy.showLikes', 'showLikes', 'showLikesDesc')}
        ${toggle('privacy.saveHistory', 'saveHistory', 'saveHistoryDesc')}</div>`;
    case 'notifications':
      return `<div class="set-card">
        ${toggle('notifications.browser', 'notifBrowser', 'notifBrowserDesc')}
        ${toggle('notifications.sound', 'notifSound')}
        ${toggle('notifications.messages', 'notifMessages')}
        ${toggle('notifications.groups', 'notifGroups')}
        ${toggle('notifications.followers', 'notifFollowers')}
        ${toggle('notifications.comments', 'notifComments')}
        ${toggle('notifications.likes', 'notifLikes')}</div>`;
    case 'playback':
      return `<div class="set-card">
        ${toggle('playback.autoplay', 'autoplay', 'autoplayDesc')}
        ${range('playback.volume', 'defaultVolume')}
        ${toggle('playback.bgMusic', 'bgMusic', 'bgMusicDesc')}
        ${range('playback.bgMusicVolume', 'bgMusicVolume')}</div>`;
    case 'appearance':
      return `<div class="set-card">
        <div class="set-label">${esc(t('mode'))}</div>
        <div class="ao-seg wide">${[['dark', '🌙', 'modeDark'], ['light', '☀️', 'modeLight'], ['system', '💻', 'modeSystem']].map(([v, ic, l]) => `<button type="button" data-mode="${v}" class="${store.settings.appearance.mode === v ? 'on' : ''}">${ic} ${esc(t(l))}</button>`).join('')}</div>
        <div class="set-label" style="margin-top:18px">${esc(t('color'))}</div>
        <div class="theme-picker">${[['purple', '#9B6BFF,#7C48E8', 'colorPurple'], ['green', '#16A34A,#15803D', 'colorGreen'], ['blue', '#2563EB,#1D4ED8', 'colorBlue'], ['red', '#C62828,#9E1B1B', 'colorRed']].map(([v, g, l]) => `
          <button type="button" class="theme-card ${store.settings.appearance.color === v ? 'active' : ''}" data-color="${v}"><div class="theme-swatch" style="background:linear-gradient(135deg,${g})"></div><div class="theme-card-label">${esc(t(l))}</div></button>`).join('')}</div>
        ${select('appearance.textSize', 'textSize', [['small', 'sizeSmall'], ['normal', 'sizeNormal'], ['large', 'sizeLarge'], ['xlarge', 'sizeXL']])}
        ${toggle('appearance.reducedMotion', 'reducedMotion')}
        ${toggle('appearance.highContrast', 'highContrast')}
        ${toggle('appearance.compact', 'compact')}</div>`;
    case 'language':
      return `<div class="set-card">${select('language', 'language', [['de', '#🇩🇪 Deutsch'], ['en', '#🇬🇧 English']])}</div>`;
    case 'security':
      return `<div class="set-card">
        <h3>${esc(me.hasPassword ? t('changePassword') : t('setPassword'))}</h3>
        ${me.hasPassword ? '' : `<p class="set-desc">${esc(t('setPasswordDesc'))}</p>`}
        <form class="ao-form" data-s="password-form">
          ${me.hasPassword ? `<label class="ao-label">${esc(t('currentPassword'))}</label><input class="ao-input" type="password" name="current" autocomplete="current-password">` : ''}
          <div class="ao-grid2"><div><label class="ao-label">${esc(t('newPassword'))}</label><input class="ao-input" type="password" name="next" minlength="8" autocomplete="new-password" placeholder="${esc(t('passwordHint'))}"></div>
          <div><label class="ao-label">${esc(t('repeatPassword'))}</label><input class="ao-input" type="password" name="repeat" autocomplete="new-password"></div></div>
          <button class="ao-btn primary" type="submit">${esc(t('save'))}</button>
        </form></div>
        <div class="set-card"><div class="set-card-head"><h3>${esc(t('sessions'))}</h3><button class="ao-btn small ghost" data-s="logout-others">${esc(t('logoutOthers'))}</button></div><div id="sessionList"><span class="ao-spinner"></span></div></div>`;
    case 'blocked':
      return `<div class="set-card"><div id="blockedList"><span class="ao-spinner"></span></div></div>`;
    case 'data':
      return `<div class="set-card">
        <div class="set-row"><div><div class="set-label">${esc(t('exportData'))}</div><div class="set-desc">${esc(t('exportDesc'))}</div></div><button class="ao-btn" data-s="export">⬇️ JSON</button></div>
        <div class="set-row"><div><div class="set-label">${esc(t('clearHistory'))}</div></div><button class="ao-btn" data-s="clear-history">🧹</button></div></div>
        <div class="set-card danger-zone"><div class="set-row"><div><div class="set-label">${esc(t('deleteAccount'))}</div><div class="set-desc">${esc(t('deleteAccountDesc'))}</div></div>
          <button class="ao-btn danger" data-s="delete-account">${esc(t('delete'))}</button></div></div>`;
    default: return '';
  }
}

function render() {
  const view = $('#settingsView');
  view.innerHTML = `
    <div class="page-head"><div><h1>⚙️ ${esc(t('settings'))}</h1></div><span class="save-indicator" id="saveIndicator">✓ ${esc(t('saved'))}</span></div>
    <div class="settings-layout">
      <nav class="settings-nav">${SECTIONS.map(([id, ic, label]) => `<a href="#/settings/${id}" class="${id === section ? 'active' : ''}"><span>${ic}</span>${esc(t(label))}</a>`).join('')}</nav>
      <section class="settings-content"><h2>${esc(t(SECTIONS.find((s) => s[0] === section)[2]))}</h2>${sectionHtml()}</section>
    </div>`;
  if (section === 'security' && store.me) loadSessions();
  if (section === 'blocked' && store.me) loadBlocked();
}

function flashSaved() {
  const el = $('#saveIndicator');
  if (!el) return;
  el.classList.add('show');
  clearTimeout(flashSaved.timer);
  flashSaved.timer = setTimeout(() => el.classList.remove('show'), 1600);
}

function patchFromPath(path, value) {
  const [group, key] = path.split('.');
  return key ? { [group]: { [key]: value } } : { [group]: value };
}

async function loadSessions() {
  const box = $('#sessionList');
  try {
    const { sessions } = await api.get('/api/auth/sessions');
    box.innerHTML = sessions.map((s) => `<div class="session-item"><div class="session-info"><div class="session-icon">${s.mobile ? '📱' : '💻'}</div><div>
      <div class="session-details">${esc(s.device)} ${s.current ? `<span class="badge-current">${esc(t('thisDevice'))}</span>` : ''}</div>
      <div class="session-time">${esc(t('lastActive', { t: timeAgo(s.lastSeenAt) }))}</div></div></div>
      ${s.current ? '' : `<button class="btn-terminate" data-end-session="${esc(s.id)}">${esc(t('endSession'))}</button>`}</div>`).join('');
  } catch (e) { box.innerHTML = `<p class="muted">${esc(e.message)}</p>`; }
}

async function loadBlocked() {
  const box = $('#blockedList');
  try {
    const { users } = await api.get('/api/me/blocked');
    box.innerHTML = users.length ? users.map((u) => `<div class="blocked-account-item"><div class="blocked-account-info">${avatarHtml(u, 40)}<div>
      <div class="blocked-account-name">${esc(u.name)} <span class="muted">@${esc(u.username || '')}</span></div><div class="blocked-account-date">${esc(fullDate(u.blockedAt))}</div></div></div>
      <button class="btn-unblock" data-unblock="${esc(u.id)}">${esc(t('unblock'))}</button></div>`).join('') : `<p class="muted">${esc(t('noBlocked'))}</p>`;
  } catch (e) { box.innerHTML = `<p class="muted">${esc(e.message)}</p>`; }
}

async function requestBrowserNotifications() {
  if (!('Notification' in window)) return false;
  if (Notification.permission === 'granted') return true;
  const p = await Notification.requestPermission();
  if (p !== 'granted') toast(t('notifPermissionDenied'), 'error');
  return p === 'granted';
}

export function initSettings() {
  registerView('settings', {
    show: (args) => { section = SECTIONS.some((s) => s[0] === args[0]) ? args[0] : 'account'; render(); },
    keepScroll: false
  });
  const view = $('#settingsView');

  view.addEventListener('click', async (e) => {
    const tg = e.target.closest('[data-toggle]');
    if (tg) {
      const path = tg.dataset.toggle;
      let next = !tg.classList.contains('on');
      if (path === 'notifications.browser' && next) next = await requestBrowserNotifications();
      tg.classList.toggle('on', next);
      tg.setAttribute('aria-checked', next);
      updateSettings(patchFromPath(path, next));
      flashSaved();
      return;
    }
    const mode = e.target.closest('[data-mode]');
    if (mode) { updateSettings({ appearance: { mode: mode.dataset.mode } }); render(); flashSaved(); return; }
    const color = e.target.closest('[data-color]');
    if (color && view.contains(color)) { updateSettings({ appearance: { color: color.dataset.color } }); render(); flashSaved(); return; }
    const end = e.target.closest('[data-end-session]');
    if (end) { try { await api.del('/api/auth/sessions/' + end.dataset.endSession); loadSessions(); } catch (err) { toastError(err); } return; }
    const unb = e.target.closest('[data-unblock]');
    if (unb) {
      try {
        await api.del(`/api/users/${unb.dataset.unblock}/block`);
        store.updateMe({ blockedIds: (store.me.blockedIds || []).filter((id) => id !== unb.dataset.unblock) });
        loadBlocked();
      } catch (err) { toastError(err); }
      return;
    }
    const act = e.target.closest('[data-s]');
    if (!act || act.tagName === 'FORM') return;
    switch (act.dataset.s) {
      case 'edit-profile': openProfileEditor(); break;
      case 'logout': logout(); break;
      case 'logout-others':
        try { await api.post('/api/auth/logout-all'); loadSessions(); toast(t('saved'), 'success'); } catch (err) { toastError(err); }
        break;
      case 'export':
        try { downloadJson(`ao-daten-${store.me.username}.json`, await api.get('/api/me/export')); } catch (err) { toastError(err); }
        break;
      case 'clear-history':
        try { await api.del('/api/me/history'); toast(t('historyCleared'), 'success'); } catch (err) { toastError(err); }
        break;
      case 'delete-account': {
        const confirmName = await promptDialog({ title: t('deleteAccount'), label: t('deleteAccountConfirm', { u: store.me.username }), confirmText: t('delete') });
        if (!confirmName) return;
        try {
          await api.del('/api/users/me', { confirm: confirmName });
          clearSession();
          toast(t('accountDeleted'), 'success');
          go('#/');
        } catch (err) { toastError(err); }
        break;
      }
      default: break;
    }
  });

  view.addEventListener('change', (e) => {
    const sel = e.target.closest('[data-select]');
    if (!sel) return;
    updateSettings(patchFromPath(sel.dataset.select, sel.value));
    flashSaved();
    if (sel.dataset.select === 'language') render();
  });

  view.addEventListener('input', (e) => {
    const r = e.target.closest('[data-range]');
    if (!r) return;
    r.nextElementSibling.textContent = r.value + '%';
    updateSettings(patchFromPath(r.dataset.range, parseInt(r.value, 10)));
    flashSaved();
  });

  view.addEventListener('submit', async (e) => {
    const form = e.target.closest('[data-s="password-form"]');
    if (!form) return;
    e.preventDefault();
    const fd = Object.fromEntries(new FormData(form));
    if (fd.next !== fd.repeat) { toast(t('passwordsDiffer'), 'error'); return; }
    try {
      await api.post('/api/auth/password', { current: fd.current, next: fd.next });
      store.updateMe({ hasPassword: true });
      toast(t('passwordChanged'), 'success');
      render();
    } catch (err) { toastError(err); }
  });

  store.on('me', () => { if (document.body.dataset.view === 'settings') render(); });
}

