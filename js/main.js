// ─────────────────────────────────────────────────────────────
//  A.O. – Start der Anwendung
// ─────────────────────────────────────────────────────────────
import { onAction, toast, $ } from './util.js';
import { t } from './i18n.js';
import { initPrefs } from './prefs.js';
import { restoreSession, openLogin } from './auth.js';
import { initNav, registerView, refreshCurrentView } from './nav.js';
import { initHeader } from './header.js';
import { initFeed, reloadFeed } from './feed.js';
import { initWatch } from './watch.js';
import { initShorts } from './shorts.js';
import { initStudio, openComposer } from './studio.js';
import { initProfile } from './profile.js';
import { initSettings } from './settings.js';
import { initMusic } from './music.js';
import { initChat } from './chat.js';
import { initNotifications } from './notifications.js';
import { initBgMusic } from './bgmusic.js';
import { initMobile } from './mobile.js';
import { store } from './store.js';

// Globale Aktionen (data-action="…")
onAction('login', () => openLogin());
onAction('create-post', () => openComposer());
onAction('upload-nasheed', () => openComposer({ preset: 'nasheed' }));
onAction('retry-feed', () => reloadFeed());
onAction('donate-direct', () => {
  const amount = parseFloat(($('#donationAmount') || {}).value);
  if (!amount || amount <= 0) { toast(t('donateInvalid'), 'error'); return; }
  toast(t('donateDirectSoon'), 'success', 6000);
});

function initDonate() {
  registerView('donate', { show: () => {} });
}

function start() {
  initMobile();
  initPrefs();
  initHeader();
  initFeed();
  initWatch();
  initShorts();
  initStudio();
  initProfile();
  initSettings();
  initMusic();
  initChat();
  initNotifications();
  initBgMusic();
  initDonate();
  store.on('language', () => refreshCurrentView());
  // Sitzung im Hintergrund wiederherstellen (Render braucht beim Kaltstart etwas)
  restoreSession();
  initNav();
  document.body.classList.add('ready');
}

start();
