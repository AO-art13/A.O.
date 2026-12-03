// ─────────────────────────────────────────────────────────────
//  Glocke (Benachrichtigungen) + Abzeichen fuer ungelesene Chats
// ─────────────────────────────────────────────────────────────
import { api } from './api.js';
import { store } from './store.js';
import { t } from './i18n.js';
import { $, esc, avatarHtml, timeAgo, showMenu } from './util.js';
import { go } from './nav.js';
import { POLL_BADGES_MS } from './config.js';

let lastChatUnread = 0;
let lastNotifUnread = 0;
let timer = null;

function setBadge(el, n) {
  if (!el) return;
  el.textContent = n > 99 ? '99+' : String(n);
  el.hidden = !n;
}

function beep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.frequency.value = 880;
    g.gain.setValueAtTime(0.0001, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.08, ctx.currentTime + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.25);
    o.connect(g).connect(ctx.destination);
    o.start();
    o.stop(ctx.currentTime + 0.26);
  } catch { /* kein Ton moeglich */ }
}

function browserNotify(title, body) {
  const s = store.settings.notifications;
  if (!s.browser || !('Notification' in window) || Notification.permission !== 'granted' || !document.hidden) return;
  try { new Notification(title, { body, icon: 'favicon.svg', tag: 'ao-' + title }); } catch { /* ignorieren */ }
}

async function refresh() {
  if (!store.me) return;
  try {
    const [chats, notifs] = await Promise.all([api.get('/api/chats/unread'), api.get('/api/notifications')]);
    setBadge($('#chatBadge'), chats.total);
    setBadge($('#notifBadge'), notifs.unread);
    const s = store.settings.notifications;
    if (chats.total > lastChatUnread && !document.body.classList.contains('chat-open')) {
      if (s.messages || s.groups) { if (s.sound) beep(); browserNotify('A.O. ' + t('chats'), t('newMessages', { n: chats.total })); }
    }
    if (notifs.unread > lastNotifUnread && notifs.notifications[0] && !notifs.notifications[0].read) {
      browserNotify('A.O.', describe(notifs.notifications[0]));
    }
    lastChatUnread = chats.total;
    lastNotifUnread = notifs.unread;
    document.title = (chats.total + notifs.unread ? `(${chats.total + notifs.unread}) ` : '') + document.title.replace(/^\(\d+\)\s*/, '');
  } catch { /* still weiter */ }
}

function describe(n) {
  const who = n.actor ? n.actor.name : 'A.O.';
  const d = n.data || {};
  if (n.type === 'follow') return t('nFollow', { who });
  if (n.type === 'comment') return t('nComment', { who, title: d.title || '', text: d.text || '' });
  if (n.type === 'like') return t('nLike', { who, title: d.title || '' });
  return who;
}

async function openBell(anchor) {
  let data;
  try { data = await api.get('/api/notifications'); } catch { return; }
  const items = data.notifications.length
    ? data.notifications.slice(0, 20).map((n) => ({
      html: `<a class="notif-item ${n.read ? '' : 'unread'}" href="${n.data && n.data.videoId ? '#/video/' + esc(n.data.videoId) : n.actor ? '#/profile/' + esc(n.actor.username) : '#/'}">
        ${avatarHtml(n.actor || { name: 'A.O.' }, 36)}<span><span>${esc(describe(n))}</span><small>${esc(timeAgo(n.createdAt))}</small></span></a>`
    }))
    : [{ html: `<p class="muted notif-empty">${esc(t('noNotifications'))}</p>` }];
  const menu = showMenu(anchor, [{ html: `<div class="notif-head"><b>${esc(t('notifications'))}</b></div>` }, ...items], { className: 'notif-menu' });
  menu.addEventListener('click', (e) => { if (e.target.closest('a')) menu.remove(); });
  if (data.unread) {
    api.post('/api/notifications/read').then(() => { lastNotifUnread = 0; setBadge($('#notifBadge'), 0); }).catch(() => {});
  }
}

export function initNotifications() {
  $('#notifBtn').addEventListener('click', (e) => { e.stopPropagation(); if (store.me) openBell(e.currentTarget); else go('#/settings'); });
  store.on('me', (me) => {
    clearInterval(timer);
    lastChatUnread = 0; lastNotifUnread = 0;
    $('#notifBtn').hidden = !me;
    setBadge($('#chatBadge'), 0);
    setBadge($('#notifBadge'), 0);
    if (me) { refresh(); timer = setInterval(refresh, POLL_BADGES_MS); }
  });
  store.on('unread-changed', () => setTimeout(refresh, 300));
}
