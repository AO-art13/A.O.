// ─────────────────────────────────────────────────────────────
//  Einstellungen anwenden & speichern (Design, Sprache, Wiedergabe)
// ─────────────────────────────────────────────────────────────
import { store } from './store.js';
import { api } from './api.js';
import { setLang, t } from './i18n.js';
import { debounce, toastError, $$, $ } from './util.js';

const systemDark = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

export function applyPrefs(s = store.settings) {
  const a = s.appearance;
  const dark = a.mode === 'dark' || (a.mode === 'system' && systemDark && systemDark.matches);
  document.body.classList.toggle('dark-mode', dark);
  document.body.setAttribute('data-theme', a.color);
  document.body.dataset.textSize = a.textSize;
  document.body.classList.toggle('reduced-motion', !!a.reducedMotion);
  document.body.classList.toggle('high-contrast', !!a.highContrast);
  document.body.classList.toggle('compact', !!a.compact);
  $$('.color-dot').forEach((d) => d.classList.toggle('active', d.dataset.color === a.color));
  const themeBtn = $('#themeToggle');
  if (themeBtn) themeBtn.textContent = dark ? '☀️' : '🌙';
  if (document.documentElement.lang !== s.language) setLang(s.language);
  const langSel = $('#langSelect');
  if (langSel) langSel.value = s.language;
}

if (systemDark) systemDark.addEventListener('change', () => { if (store.settings.appearance.mode === 'system') applyPrefs(); });

const pushToServer = debounce(async () => {
  if (!store.me) return;
  try {
    const { settings } = await api.put('/api/users/me/settings', { settings: store.settings });
    store.settings = settings;
    store.me.settings = settings;
  } catch (e) { toastError(e); }
}, 600);

/** Einstellungen aendern: sofort anwenden, lokal merken und (angemeldet) im Konto speichern */
export function updateSettings(patch) {
  const langBefore = store.settings.language;
  store.patchSettings(patch);
  applyPrefs();
  if (store.settings.language !== langBefore) store.emit('language', store.settings.language);
  pushToServer();
}

export function toggleDarkMode() {
  const dark = document.body.classList.contains('dark-mode');
  updateSettings({ appearance: { mode: dark ? 'light' : 'dark' } });
}

export function initPrefs() {
  applyPrefs();
  store.on('settings', () => applyPrefs());
  document.title = 'A.O. — ' + t('home');
}
