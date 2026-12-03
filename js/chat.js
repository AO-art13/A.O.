// ─────────────────────────────────────────────────────────────
//  Chats wie bei WhatsApp: Gruppen & Privatnachrichten
//  - Pfeil beim Hovern (Chatliste + Nachrichten) mit Optionen
//  - Rechtsklick auf Mitglieder/Absender → PN, Profil, Admin …
//  - alles dauerhaft auf dem Server im Konto gespeichert
// ─────────────────────────────────────────────────────────────
import { api, qs } from './api.js';
import { store } from './store.js';
import { t } from './i18n.js';
import { $, esc, avatarHtml, clockTime, dayLabel, timeAgo, toast, toastError, openModal, confirmDialog, showMenu, copyText, debounce } from './util.js';
import { registerOverlay, closeOverlay, go } from './nav.js';
import { requireLogin, openLogin, sessionReady } from './auth.js';
import { POLL_CHAT_MS } from './config.js';

const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏', '🔥', '👏'];
const EMOJIS = ['😀', '😂', '🥹', '😊', '😍', '🤩', '😎', '🤔', '😅', '😢', '😡', '👍', '👏', '🙏', '💪', '🔥', '❤️', '💜', '✨', '🎉', '🌙', '☕', '📿', '🕌', '🌿', '⚽', '🎮', '🎧', '📚', '✅'];
const CHEVRON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';
const NAME_COLORS = ['#e17076', '#7bc862', '#65aadd', '#a695e7', '#ee7aae', '#6ec9cb', '#faa774', '#c0a35a'];

const S = {
  open: false,
  chats: [],
  filter: 'all',
  search: '',
  activeId: null,
  active: null,       // Details { chat, members }
  messages: new Map(),
  order: [],
  cursor: '',
  hasMore: false,
  replyTo: null,
  editId: null,
  infoOpen: false,
  timers: [],
  lastReadSent: 0
};

const root = () => $('#chatModal');

// ── Laden ──
async function loadChats() {
  try {
    S.chats = (await api.get('/api/chats')).chats;
    renderList();
  } catch (e) { if (S.open) $('#waList').innerHTML = `<p class="wa-empty">${esc(e.message)}</p>`; }
}

async function openChat(chatId) {
  if (S.activeId !== chatId) {
    S.activeId = chatId;
    S.messages = new Map();
    S.order = [];
    S.cursor = '';
    S.replyTo = null;
    S.editId = null;
  }
  root().classList.add('has-active');
  renderList();
  $('#waMain').innerHTML = '<div class="wa-placeholder"><span class="ao-spinner"></span></div>';
  try {
    const [details, msgs] = await Promise.all([api.get('/api/chats/' + chatId), api.get(`/api/chats/${chatId}/messages`)]);
    if (S.activeId !== chatId) return;
    S.active = details;
    msgs.messages.forEach((m) => { S.messages.set(m.id, m); S.order.push(m.id); });
    S.cursor = msgs.cursor;
    S.hasMore = msgs.hasMore;
    renderMain();
    markRead(true);
  } catch (e) {
    S.activeId = null;
    $('#waMain').innerHTML = `<div class="wa-placeholder">${esc(e.message)}</div>`;
  }
}

async function poll() {
  if (!S.open || !store.me) return;
  if (S.activeId && S.cursor !== undefined) {
    try {
      const res = await api.get(`/api/chats/${S.activeId}/messages` + qs({ since: S.cursor }));
      const rs = S.active && S.active.chat.readState;
      if (rs && res.otherLastReadAt && res.otherLastReadAt !== rs.otherLastReadAt) {
        rs.otherLastReadAt = res.otherLastReadAt;
        if (!res.messages.length) renderMessages({ keepScroll: true });
      }
      if (res.messages.length) {
        let newFromOthers = false;
        res.messages.forEach((m) => {
          if (!S.messages.has(m.id)) { S.order.push(m.id); if (!m.mine) newFromOthers = true; }
          S.messages.set(m.id, m);
        });
        S.cursor = res.cursor;
        S.order.sort((a, b) => S.messages.get(a).createdAt.localeCompare(S.messages.get(b).createdAt));
        renderMessages({ keepScroll: true });
        if (newFromOthers) markRead();
      }
    } catch { /* naechster Versuch */ }
  }
}

async function refreshActiveDetails() {
  if (!S.activeId) return;
  try {
    S.active = await api.get('/api/chats/' + S.activeId);
    renderHeader();
    renderPinned();
    if (S.infoOpen) renderInfo();
  } catch { /* ignorieren */ }
}

function markRead(force = false) {
  if (!S.activeId || document.hidden) return;
  const now = Date.now();
  if (!force && now - S.lastReadSent < 2000) return;
  S.lastReadSent = now;
  api.patch(`/api/chats/${S.activeId}/state`, { read: true }).then(() => {
    const c = S.chats.find((x) => x.id === S.activeId);
    if (c) { c.unread = 0; c.markedUnread = false; renderList(); }
    store.emit('unread-changed');
  }).catch(() => {});
}

// ── Chatliste ──
function chatAvatar(c, size = 48) {
  if (c.type === 'dm') return `<span class="wa-av-wrap">${avatarHtml(c.other, size)}${c.other && c.other.online ? '<i class="wa-online"></i>' : ''}</span>`;
  return `<span class="ao-avatar group-av" style="--size:${size}px">${esc(c.icon || '💬')}</span>`;
}

function previewText(c) {
  const lm = c.lastMessage;
  if (!lm) return c.type === 'group' ? esc(c.description || '') : '';
  if (lm.type === 'system') return `<i>${esc(lm.text)}</i>`;
  const who = lm.senderId === (store.me && store.me.id) ? t('you') : (c.type === 'group' ? lm.senderName : '');
  return (who ? `<b>${esc(who)}:</b> ` : '') + esc(lm.text);
}

function filteredChats() {
  const q = S.search.toLowerCase();
  return S.chats.filter((c) => {
    if (S.filter === 'archived') { if (!c.archived) return false; }
    else if (c.archived) return false;
    if (S.filter === 'unread' && !(c.unread || c.markedUnread)) return false;
    if (S.filter === 'groups' && c.type !== 'group') return false;
    if (S.filter === 'private' && c.type !== 'dm') return false;
    return !q || c.name.toLowerCase().includes(q);
  });
}

function renderList() {
  if (!S.open) return;
  const list = filteredChats();
  const archivedCount = S.chats.filter((c) => c.archived).length;
  $('#waFilters').innerHTML = [['all', t('catAll')], ['unread', t('filterUnread')], ['groups', t('filterGroups')], ['private', t('filterPrivate')], ['archived', `${t('filterArchived')}${archivedCount ? ' · ' + archivedCount : ''}`]]
    .map(([k, l]) => `<button class="${S.filter === k ? 'on' : ''}" data-filter="${k}">${esc(l)}</button>`).join('');
  $('#waList').innerHTML = list.length ? list.map((c) => `
    <div class="wa-row ${c.id === S.activeId ? 'active' : ''} ${c.unread || c.markedUnread ? 'unread' : ''}" data-chat="${esc(c.id)}" tabindex="0">
      ${chatAvatar(c)}
      <div class="wa-row-main">
        <div class="wa-row-top"><b class="wa-row-name">${esc(c.name)}</b><span class="wa-row-time">${c.lastMessage ? esc(shortTime(c.lastMessageAt)) : ''}</span></div>
        <div class="wa-row-bottom"><span class="wa-row-preview">${previewText(c)}</span>
          <span class="wa-row-icons">${c.muted ? '<span title="' + esc(t('chatMuted')) + '">🔕</span>' : ''}${c.pinned ? '<span title="' + esc(t('pinned')) + '">📌</span>' : ''}
          ${c.unread ? `<span class="wa-badge">${c.unread > 99 ? '99+' : c.unread}</span>` : c.markedUnread ? '<span class="wa-badge dot"></span>' : ''}</span></div>
      </div>
      <button class="wa-chevron" data-row-menu title="${esc(t('settings'))}" aria-label="Optionen">${CHEVRON}</button>
    </div>`).join('') : `<p class="wa-empty">${esc(t('noChats'))}</p>`;
}

function shortTime(iso) {
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return clockTime(iso);
  if (now - d < 6 * 86400000) return d.toLocaleDateString(undefined, { weekday: 'short' });
  return d.toLocaleDateString(undefined, { day: '2-digit', month: '2-digit', year: '2-digit' });
}

function chatMenuItems(c) {
  const items = [
    { icon: c.archived ? '📤' : '🗃️', label: t(c.archived ? 'unarchiveChat' : 'archiveChat'), action: () => setState(c, { archived: !c.archived }) },
    { icon: c.muted ? '🔔' : '🔕', label: t(c.muted ? 'unmuteChat' : 'muteChat'), action: () => setState(c, { muted: !c.muted }) },
    { icon: '📌', label: t(c.pinned ? 'unpinChat' : 'pinChat'), action: () => setState(c, { pinned: !c.pinned }) },
    (c.unread || c.markedUnread)
      ? { icon: '✔️', label: t('markRead'), action: () => setState(c, { read: true }) }
      : { icon: '●', label: t('markUnread'), action: () => setState(c, { markedUnread: true }) },
    { sep: true },
    { icon: c.type === 'group' ? 'ℹ️' : '👤', label: t(c.type === 'group' ? 'groupInfo' : 'contactInfo'), action: () => { S.infoOpen = true; if (S.activeId === c.id) renderInfo(); else openChatRoute(c.id); } },
    { icon: '🧹', label: t('clearChat'), action: () => clearChat(c) }
  ];
  if (c.type === 'dm') items.push({ icon: '🗑', label: t('deleteChat'), danger: true, action: () => deleteChat(c) });
  else if (c.id !== 'main') items.push({ icon: '🚪', label: t('leaveGroup'), danger: true, action: () => leaveGroup(c) });
  return items;
}

async function setState(c, patch) {
  try {
    await api.patch(`/api/chats/${c.id}/state`, patch);
    if (patch.read) { c.unread = 0; c.markedUnread = false; } else Object.assign(c, patch);
    if (patch.markedUnread && S.activeId === c.id) { S.activeId = null; root().classList.remove('has-active'); renderEmptyMain(); }
    S.chats.sort((a, b) => (b.pinned - a.pinned) || String(b.lastMessageAt).localeCompare(String(a.lastMessageAt)));
    renderList();
    store.emit('unread-changed');
  } catch (e) { toastError(e); }
}

async function clearChat(c) {
  if (!(await confirmDialog({ title: t('clearChat'), message: t('clearConfirm'), confirmText: t('clearChat'), danger: true }))) return;
  try {
    await api.post(`/api/chats/${c.id}/clear`, {});
    if (S.activeId === c.id) { S.messages.clear(); S.order = []; renderMessages(); }
    loadChats();
  } catch (e) { toastError(e); }
}

async function deleteChat(c) {
  if (!(await confirmDialog({ title: t('deleteChat'), message: t('deleteChatConfirm'), confirmText: t('delete'), danger: true }))) return;
  try {
    await api.post(`/api/chats/${c.id}/clear`, { hide: true });
    if (S.activeId === c.id) closeActive();
    loadChats();
  } catch (e) { toastError(e); }
}

async function leaveGroup(c) {
  if (!(await confirmDialog({ title: t('leaveGroup'), message: t('leaveConfirm', { name: c.name }), confirmText: t('leaveGroup'), danger: true }))) return;
  try {
    await api.post(`/api/chats/${c.id}/leave`, {});
    toast(t('you_left'));
    if (S.activeId === c.id) closeActive();
    loadChats();
  } catch (e) { toastError(e); }
}

function closeActive() {
  S.activeId = null;
  S.active = null;
  root().classList.remove('has-active');
  if (location.hash.startsWith('#/chat/')) history.replaceState(null, '', '#/chat');
  renderEmptyMain();
  renderList();
}

// ── Hauptbereich ──
function renderEmptyMain() {
  $('#waMain').innerHTML = `<div class="wa-placeholder"><div class="wa-placeholder-ic">💬</div><h3>A.O. ${esc(t('chats'))}</h3><p>${esc(t('selectChat'))}</p>
    <div class="wa-placeholder-actions"><button class="ao-btn primary" data-c="new-chat">✉️ ${esc(t('newChat'))}</button><button class="ao-btn" data-c="discover">🧭 ${esc(t('discoverGroups'))}</button></div></div>`;
  $('#waInfo').hidden = true;
}

function headerSubtitle() {
  const c = S.active.chat;
  if (c.type === 'dm') {
    if (c.other && c.other.online) return `<span class="wa-on">${esc(t('online'))}</span>`;
    const member = S.active.members.find((m) => !m.isMe);
    return member && member.lastSeenAt ? esc(t('lastSeen', { t: timeAgo(member.lastSeenAt) })) : '@' + esc(c.other ? c.other.username : '');
  }
  return esc(t('membersCount', { n: c.memberCount })) + ' · ' + esc(t('onlineCount', { n: c.onlineCount }));
}

function renderHeader() {
  const head = $('#waHead');
  if (!head || !S.active) return;
  const c = S.active.chat;
  head.innerHTML = `
    <button class="wa-icon wa-back" data-c="back-list" aria-label="${esc(t('back'))}">‹</button>
    <button class="wa-head-who" data-c="info">${chatAvatar(c, 40)}<span><b>${esc(c.name)}</b><small>${headerSubtitle()}</small></span></button>
    <div class="wa-head-actions">
      ${c.type === 'group' ? `<button class="wa-icon" data-c="poll" title="${esc(t('newPoll'))}">📊</button>` : ''}
      <button class="wa-icon" data-c="info" title="${esc(t(c.type === 'group' ? 'groupInfo' : 'contactInfo'))}">ℹ️</button>
      <button class="wa-icon" data-c="chat-menu" title="…">⋮</button>
    </div>`;
}

function renderPinned() {
  const bar = $('#waPinned');
  if (!bar || !S.active) return;
  const p = S.active.chat.pinnedMessage;
  bar.hidden = !p;
  if (p) bar.innerHTML = `<span class="wa-pin-ic">📌</span><div class="wa-pin-body" data-c="goto-pinned"><b>${esc(t('pinned'))} · ${esc(p.senderName)}</b><span>${esc(p.text)}</span></div><button class="wa-icon small" data-c="unpin" title="${esc(t('unpin'))}">✕</button>`;
}

function renderMain() {
  const c = S.active.chat;
  $('#waMain').innerHTML = `
    <header class="wa-head" id="waHead"></header>
    <div class="wa-pinned" id="waPinned" hidden></div>
    <div class="wa-msgs" id="waMsgs"></div>
    <div class="wa-reply" id="waReply" hidden></div>
    <form class="wa-compose" id="waCompose" autocomplete="off">
      <button type="button" class="wa-icon" data-c="emoji" title="Emoji">😊</button>
      <textarea id="waInput" rows="1" maxlength="2000" placeholder="${esc(t('typeMessage'))}"></textarea>
      <button type="submit" class="wa-send" aria-label="${esc(t('send'))}">➤</button>
    </form>`;
  renderHeader();
  renderPinned();
  renderMessages();
  renderReply();
  if (S.infoOpen) renderInfo();
  const input = $('#waInput');
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#waCompose').requestSubmit(); } if (e.key === 'Escape') { S.replyTo = null; S.editId = null; renderReply(); } });
  input.addEventListener('input', () => { input.style.height = 'auto'; input.style.height = Math.min(140, input.scrollHeight) + 'px'; });
  if (window.innerWidth > 860) input.focus();
  if (c.type === 'dm') $('#waMsgs').classList.add('dm');
}

function senderColor(id) {
  let h = 0;
  for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) | 0;
  return NAME_COLORS[Math.abs(h) % NAME_COLORS.length];
}

function linkify(text) {
  return esc(text).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener nofollow">$1</a>').replace(/\n/g, '<br>');
}

function ticks(m) {
  if (!m.mine || S.active.chat.type !== 'dm') return '';
  const rs = S.active.chat.readState;
  const read = rs && rs.otherLastReadAt && rs.otherLastReadAt >= m.createdAt;
  return `<span class="wa-ticks ${read ? 'read' : ''}" title="${read ? esc(t('readBy')) : ''}">✓✓</span>`;
}

function messageHtml(m) {
  if (m.hidden) return '';
  if (m.type === 'system') return `<div class="wa-system"><span>${esc(m.text)}</span></div>`;
  const isGroup = S.active.chat.type === 'group';
  const showName = isGroup && !m.mine && m.sender;
  let body;
  if (m.deleted) body = `<span class="wa-deleted">🚫 ${esc(t('messageDeleted'))}</span>`;
  else if (m.poll) {
    body = `<div class="wa-poll"><b>📊 ${esc(m.poll.question)}</b>${m.poll.options.map((o, i) => {
      const pct = m.poll.total ? Math.round((o.votes / m.poll.total) * 100) : 0;
      return `<button class="wa-poll-opt ${o.mine ? 'mine' : ''}" data-vote="${i}"><span class="wa-poll-bar" style="width:${pct}%"></span><span class="wa-poll-txt">${o.mine ? '✓ ' : ''}${esc(o.text)}</span><span class="wa-poll-n">${o.votes}</span></button>`;
    }).join('')}<small class="muted">${m.poll.total} ${esc(t('votes'))}</small></div>`;
  } else body = `<div class="wa-text">${linkify(m.text)}</div>`;
  const reply = m.replyTo ? `<div class="wa-quote" data-goto="${esc(m.replyTo.id)}"><b>${esc(m.replyTo.senderName)}</b><span>${esc(m.replyTo.text)}</span></div>` : '';
  const reactions = m.reactions.length ? `<div class="wa-reactions">${m.reactions.map((r) => `<button class="${r.mine ? 'mine' : ''}" data-react="${esc(r.emoji)}">${r.emoji}${r.count > 1 ? ' ' + r.count : ''}</button>`).join('')}</div>` : '';
  return `<div class="wa-msg ${m.mine ? 'mine' : ''} ${S.active.chat.pinnedMessage && S.active.chat.pinnedMessage.messageId === m.id ? 'pinned' : ''}" data-msg="${esc(m.id)}">
    ${isGroup && !m.mine ? `<button class="wa-msg-av" data-member="${esc(m.sender ? m.sender.id : '')}">${avatarHtml(m.sender, 30)}</button>` : ''}
    <div class="wa-col"><div class="wa-bubble">
      ${m.deleted ? '' : `<button class="wa-chevron in-bubble" data-msg-menu aria-label="Optionen">${CHEVRON}</button>`}
      ${showName ? `<button class="wa-sender" data-member="${esc(m.sender.id)}" style="color:${senderColor(m.sender.id)}">${esc(m.sender.name)}</button>` : ''}
      ${reply}${body}
      <span class="wa-meta">${m.editedAt && !m.deleted ? esc(t('edited')) + ' · ' : ''}${esc(clockTime(m.createdAt))}${ticks(m)}</span>
    </div>
    ${reactions}</div>
  </div>`;
}

function renderMessages({ keepScroll = false } = {}) {
  const box = $('#waMsgs');
  if (!box) return;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  let html = S.hasMore ? `<div class="wa-more"><button class="ao-btn small" data-c="older">${esc(t('loadMore'))}</button></div>` : '';
  let lastDay = '';
  S.order.forEach((id) => {
    const m = S.messages.get(id);
    const day = new Date(m.createdAt).toDateString();
    if (day !== lastDay) { html += `<div class="wa-day"><span>${esc(dayLabel(m.createdAt))}</span></div>`; lastDay = day; }
    html += messageHtml(m);
  });
  box.innerHTML = html || `<div class="wa-system"><span>🔒 ${esc(S.active.chat.type === 'dm' ? t('selectChat') : S.active.chat.description || '')}</span></div>`;
  if (!keepScroll || nearBottom) box.scrollTop = box.scrollHeight;
}

function renderReply() {
  const bar = $('#waReply');
  if (!bar) return;
  const target = S.editId ? S.messages.get(S.editId) : S.replyTo;
  bar.hidden = !target;
  if (!target) return;
  bar.innerHTML = `<div class="wa-quote"><b>${esc(S.editId ? '✏️ ' + t('msgEditPrompt') : (target.mine ? t('you') : target.sender ? target.sender.name : ''))}</b><span>${esc(target.text)}</span></div>
    <button class="wa-icon small" data-c="cancel-reply" aria-label="${esc(t('cancel'))}">✕</button>`;
}

async function loadOlder() {
  const first = S.messages.get(S.order[0]);
  if (!first) return;
  try {
    const res = await api.get(`/api/chats/${S.activeId}/messages` + qs({ before: first.createdAt }));
    const box = $('#waMsgs');
    const prevHeight = box.scrollHeight;
    res.messages.forEach((m) => { if (!S.messages.has(m.id)) S.messages.set(m.id, m); });
    S.order = [...res.messages.map((m) => m.id).filter((id) => !S.order.includes(id)), ...S.order];
    S.hasMore = res.hasMore;
    renderMessages({ keepScroll: true });
    box.scrollTop = box.scrollHeight - prevHeight;
  } catch (e) { toastError(e); }
}

async function send(e) {
  e.preventDefault();
  const input = $('#waInput');
  const text = input.value.trim();
  if (!text) return;
  try {
    if (S.editId) {
      await api.patch('/api/messages/' + S.editId, { text });
      S.editId = null;
    } else {
      const { message } = await api.post(`/api/chats/${S.activeId}/messages`, { text, replyToId: S.replyTo ? S.replyTo.id : undefined });
      S.messages.set(message.id, message);
      S.order.push(message.id);
      S.replyTo = null;
      const c = S.chats.find((x) => x.id === S.activeId);
      if (c) { c.lastMessage = { text, senderId: store.me.id, senderName: store.me.name, type: 'text' }; c.lastMessageAt = message.createdAt; }
      S.chats.sort((a, b) => (b.pinned - a.pinned) || String(b.lastMessageAt).localeCompare(String(a.lastMessageAt)));
      renderList();
    }
    input.value = '';
    input.style.height = 'auto';
    renderReply();
    renderMessages();
    poll();
  } catch (err) { toastError(err); }
}

// ── Nachrichten-Menue (Pfeil / Rechtsklick) ──
function messageMenu(anchor, m) {
  const isAdmin = S.active.chat.role === 'owner' || S.active.chat.role === 'admin';
  const canEdit = m.mine && m.type === 'text' && Date.now() - Date.parse(m.createdAt) < 15 * 60000;
  const items = [
    { html: `<div class="wa-react-row">${REACTIONS.map((r) => `<button data-react-pick="${r}">${r}</button>`).join('')}</div>` },
    { icon: '↩️', label: t('reply'), action: () => { S.replyTo = m; S.editId = null; renderReply(); $('#waInput').focus(); } },
    { icon: '📋', label: t('copy'), action: () => copyText(m.text) },
    { icon: '📌', label: t('pin'), action: () => pinMessage(m) }
  ];
  if (canEdit) items.push({ icon: '✏️', label: t('edit'), action: () => { S.editId = m.id; S.replyTo = null; const inp = $('#waInput'); inp.value = m.text; renderReply(); inp.focus(); } });
  if (m.sender && !m.mine) items.push({ icon: '💬', label: t('sendPm'), action: () => openDm(m.sender.id) });
  items.push({ sep: true }, { icon: '🗑', label: t('deleteForMe'), danger: true, action: () => deleteMessage(m, 'me') });
  if (m.mine || isAdmin) items.push({ icon: '🗑', label: t('deleteForAll'), danger: true, action: () => deleteMessage(m, 'all') });
  const menu = showMenu(anchor, items, { className: 'wa-menu', align: m.mine ? 'right' : 'left' });
  menu.querySelectorAll('[data-react-pick]').forEach((b) => b.addEventListener('click', () => { menu.remove(); react(m, b.dataset.reactPick); }));
}

async function react(m, emoji) {
  try { await api.post(`/api/messages/${m.id}/react`, { emoji }); poll(); } catch (e) { toastError(e); }
}

async function pinMessage(m) {
  try { await api.post(`/api/messages/${m.id}/pin`, {}); refreshActiveDetails(); renderMessages({ keepScroll: true }); } catch (e) { toastError(e); }
}

async function deleteMessage(m, mode) {
  const ok = await confirmDialog({ title: t(mode === 'all' ? 'deleteForAll' : 'deleteForMe'), message: m.text ? `„${m.text.slice(0, 120)}“` : '', confirmText: t('delete'), danger: true });
  if (!ok) return;
  try {
    await api.del(`/api/messages/${m.id}` + qs({ for: mode }));
    if (mode === 'me') { m.hidden = true; renderMessages({ keepScroll: true }); }
    else { poll(); refreshActiveDetails(); }
  } catch (e) { toastError(e); }
}

// ── Mitglieder-Menue (Rechtsklick / Klick auf Name) ──
function memberMenu(anchor, userId) {
  if (!userId || !S.active) return;
  const member = S.active.members.find((m) => m.id === userId);
  const me = S.active.chat;
  const items = [];
  if (!member || !member.isMe) items.push({ icon: '💬', label: t('sendPm'), action: () => openDm(userId) });
  items.push({ icon: '👤', label: t('viewProfile'), action: () => { closeChatOverlay(); go('#/profile/' + (member ? member.username : userId)); } });
  if (member && !member.isMe && me.type === 'group') {
    if (me.role === 'owner' && member.role !== 'owner') {
      items.push({ sep: true }, { icon: '⭐', label: t(member.role === 'admin' ? 'removeAdmin' : 'makeAdmin'), action: () => setRole(member, member.role === 'admin' ? 'member' : 'admin') });
    }
    if ((me.role === 'owner' && member.role !== 'owner') || (me.role === 'admin' && member.role === 'member')) {
      items.push({ icon: '🚫', label: t('removeMember'), danger: true, action: () => removeMember(member) });
    }
  }
  showMenu(anchor, items, { className: 'wa-menu', align: 'left' });
}

async function setRole(member, role) {
  try { await api.post(`/api/chats/${S.activeId}/members/${member.id}/role`, { role }); await refreshActiveDetails(); } catch (e) { toastError(e); }
}

async function removeMember(member) {
  if (!(await confirmDialog({ title: t('removeMember'), message: t('removeConfirm', { name: member.name }), confirmText: t('removeMember'), danger: true }))) return;
  try { await api.del(`/api/chats/${S.activeId}/members/${member.id}`); await refreshActiveDetails(); poll(); } catch (e) { toastError(e); }
}

// ── Info-Seitenleiste ──
function renderInfo() {
  const panel = $('#waInfo');
  if (!S.active) { panel.hidden = true; return; }
  panel.hidden = false;
  const c = S.active.chat;
  const invite = c.inviteCode ? location.origin + location.pathname + `#/chat/join/${c.id}/${c.inviteCode}` : '';
  panel.innerHTML = `
    <div class="wa-info-head"><button class="wa-icon" data-c="close-info" aria-label="${esc(t('close'))}">✕</button><b>${esc(t(c.type === 'group' ? 'groupInfo' : 'contactInfo'))}</b></div>
    <div class="wa-info-hero">${chatAvatar(c, 96)}<h3>${esc(c.name)}</h3>
      <p class="muted">${c.type === 'dm' ? '@' + esc(c.other ? c.other.username : '') : (c.system ? esc(t('systemGroup')) + ' · ' : '') + esc(t('membersCount', { n: c.memberCount }))}</p></div>
    ${c.description ? `<div class="wa-info-block"><p>${esc(c.description)}</p></div>` : ''}
    <div class="wa-info-block wa-info-actions">
      ${c.type === 'dm' ? `<button class="ao-btn" data-c="profile">👤 ${esc(t('viewProfile'))}</button>` : ''}
      ${c.canEdit ? `<button class="ao-btn" data-c="edit-group">✏️ ${esc(t('renameGroup'))}</button>` : ''}
      ${invite ? `<button class="ao-btn" data-c="invite" data-link="${esc(invite)}">🔗 ${esc(t('invite'))}</button>` : ''}
      <button class="ao-btn" data-c="toggle-mute">${c.muted ? '🔔 ' + esc(t('unmuteChat')) : '🔕 ' + esc(t('muteChat'))}</button>
    </div>
    ${c.type === 'group' ? `<div class="wa-info-block"><div class="wa-info-sub">${esc(t('members'))} · ${c.memberCount}</div>
      <div class="wa-members">${S.active.members.map((m) => `
        <div class="wa-member" data-member="${esc(m.id)}" tabindex="0">
          <span class="wa-av-wrap">${avatarHtml(m, 38)}${m.online ? '<i class="wa-online"></i>' : ''}</span>
          <span class="wa-member-main"><b>${esc(m.isMe ? t('you') : m.name)}</b><small>${m.online ? esc(t('online')) : m.lastSeenAt ? esc(t('lastSeen', { t: timeAgo(m.lastSeenAt) })) : '@' + esc(m.username)}</small></span>
          ${m.role !== 'member' ? `<span class="wa-role">${esc(t(m.role === 'owner' ? 'owner' : 'admin'))}</span>` : ''}
          ${m.isMe ? '' : `<button class="wa-chevron" data-member-menu="${esc(m.id)}" aria-label="Optionen">${CHEVRON}</button>`}
        </div>`).join('')}</div></div>` : ''}
    <div class="wa-info-block danger">
      <button class="wa-danger-btn" data-c="clear">🧹 ${esc(t('clearChat'))}</button>
      ${c.type === 'dm' ? `<button class="wa-danger-btn" data-c="block">🚫 ${esc(t('block'))}</button><button class="wa-danger-btn" data-c="delete-chat">🗑 ${esc(t('deleteChat'))}</button>`
        : c.id !== 'main' ? `<button class="wa-danger-btn" data-c="leave">🚪 ${esc(t('leaveGroup'))}</button>` : ''}
    </div>`;
}

// ── Dialoge: neuer Chat, neue Gruppe, Gruppen entdecken, Umfrage ──
function newChatDialog() {
  const m = openModal({
    title: t('newChat'),
    html: `<input class="ao-input" placeholder="${esc(t('searchPeople'))}" data-q><div class="people-list" data-res><p class="muted">${esc(t('searchPeople'))}</p></div>
      <div class="ao-dialog-actions spread"><button class="ao-btn" data-g>👥 ${esc(t('newGroup'))}</button><button class="ao-btn" data-d>🧭 ${esc(t('discoverGroups'))}</button></div>`
  });
  const res = m.body.querySelector('[data-res]');
  m.body.querySelector('[data-q]').addEventListener('input', debounce(async (e) => {
    const q = e.target.value.trim();
    if (!q) { res.innerHTML = ''; return; }
    try {
      const { users } = await api.get('/api/search/users' + qs({ q }));
      const list = users.filter((u) => u.id !== store.me.id);
      res.innerHTML = list.length ? list.map((u) => `<button class="people-item" data-u="${esc(u.id)}">${avatarHtml(u, 40)}<span><b>${esc(u.name)}</b><small>@${esc(u.username)}${u.online ? ' · 🟢' : ''}</small></span></button>`).join('')
        : `<p class="muted">${esc(t('noPeople'))}</p>`;
    } catch (err) { res.innerHTML = `<p class="muted">${esc(err.message)}</p>`; }
  }, 300));
  res.addEventListener('click', (e) => { const b = e.target.closest('[data-u]'); if (b) { m.close(); openDm(b.dataset.u); } });
  m.body.querySelector('[data-g]').addEventListener('click', () => { m.close(); newGroupDialog(); });
  m.body.querySelector('[data-d]').addEventListener('click', () => { m.close(); discoverDialog(); });
}

function groupForm(values = {}) {
  return `<form class="ao-form">
    <div class="ao-grid2 icon-name"><div><label class="ao-label">${esc(t('groupIcon'))}</label><input class="ao-input center" name="icon" maxlength="4" value="${esc(values.icon || '💬')}"></div>
    <div><label class="ao-label">${esc(t('groupName'))} *</label><input class="ao-input" name="name" maxlength="60" value="${esc(values.name || '')}" required></div></div>
    <label class="ao-label">${esc(t('groupDesc'))}</label><textarea class="ao-input" name="description" rows="3" maxlength="300">${esc(values.description || '')}</textarea>
    <label class="ao-check"><input type="checkbox" name="isPublic" ${values.isPublic !== false ? 'checked' : ''}> ${esc(t('publicGroup'))}</label>
    <div class="ao-dialog-actions"><button type="button" class="ao-btn ghost" data-close-form>${esc(t('cancel'))}</button><button class="ao-btn primary" type="submit">${esc(values.name ? t('save') : t('create'))}</button></div></form>`;
}

function newGroupDialog() {
  const m = openModal({ title: t('newGroup'), html: groupForm() });
  m.body.querySelector('[data-close-form]').addEventListener('click', () => m.close());
  m.body.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      const { chatId } = await api.post('/api/chats/groups', { name: fd.get('name'), icon: fd.get('icon'), description: fd.get('description'), isPublic: !!fd.get('isPublic') });
      m.close();
      await loadChats();
      openChatRoute(chatId);
    } catch (err) { handleGroupError(err); }
  });
}

function editGroupDialog() {
  const c = S.active.chat;
  const m = openModal({ title: t('renameGroup'), html: groupForm(c) });
  m.body.querySelector('[data-close-form]').addEventListener('click', () => m.close());
  m.body.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api.patch('/api/chats/' + c.id, { name: fd.get('name'), icon: fd.get('icon'), description: fd.get('description'), isPublic: !!fd.get('isPublic') });
      m.close();
      await refreshActiveDetails();
      loadChats();
    } catch (err) { toastError(err); }
  });
}

async function discoverDialog() {
  const m = openModal({ title: t('discoverGroups'), wide: true, html: `<input class="ao-input" placeholder="🔍 ${esc(t('chatSearch'))}" data-q><div class="gb-grid" data-res><span class="ao-spinner"></span></div>` });
  const res = m.body.querySelector('[data-res]');
  const load = async (q = '') => {
    try {
      const { groups } = await api.get('/api/chats/directory' + qs({ q }));
      res.innerHTML = groups.map((g) => `<div class="gb-card"><div class="gb-icon">${esc(g.icon)}</div><div class="gb-info"><div class="gb-title">${esc(g.name)}${g.system ? ' <span class="gb-badge">✓</span>' : ''}</div>
        <div class="gb-desc">${esc(g.description)}</div><div class="gb-chips"><span class="gb-chip">${esc(t('membersCount', { n: g.members }))}</span><span class="gb-chip online"><span class="dot"></span>${esc(t('onlineCount', { n: g.online }))}</span></div></div>
        <div class="gb-actions"><button class="gb-btn ${g.isMember ? 'open' : 'join'}" data-join="${esc(g.id)}" data-member="${g.isMember ? 1 : ''}">${esc(g.isMember ? t('open') : t('join'))}</button></div></div>`).join('') || `<p class="muted">${esc(t('emptySearch'))}</p>`;
    } catch (err) { res.innerHTML = `<p class="muted">${esc(err.message)}</p>`; }
  };
  m.body.querySelector('[data-q]').addEventListener('input', debounce((e) => load(e.target.value.trim()), 300));
  res.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-join]');
    if (!b) return;
    try {
      if (!b.dataset.member) await api.post(`/api/chats/${b.dataset.join}/join`, {});
      m.close();
      await loadChats();
      openChatRoute(b.dataset.join);
    } catch (err) { handleGroupError(err); }
  });
  load();
}

async function randomGroup() {
  try {
    const { chatId } = await api.post('/api/chats/shuffle', {});
    await loadChats();
    openChatRoute(chatId);
  } catch (err) { handleGroupError(err); }
}

function handleGroupError(err) {
  if (err.code === 'GROUP_LIMIT') {
    openModal({ title: t('groupLimitTitle'), html: `<div class="glm-dots">${'<span class="glm-dot full">👥</span>'.repeat(5)}<span class="glm-dot plus">＋</span></div><p class="ao-dialog-text">${esc(err.message)}</p>` });
  } else toastError(err);
}

async function pollDialog() {
  const m = openModal({
    title: t('newPoll'),
    html: `<form class="ao-form"><label class="ao-label">${esc(t('pollQuestion'))}</label><input class="ao-input" name="q" maxlength="200" required>
      <label class="ao-label">${esc(t('pollOptions'))}</label><textarea class="ao-input" name="o" rows="5" placeholder="Ja&#10;Nein&#10;Vielleicht"></textarea>
      <div class="ao-dialog-actions"><button class="ao-btn primary" type="submit">${esc(t('send'))}</button></div></form>`
  });
  m.body.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api.post(`/api/chats/${S.activeId}/messages`, { poll: { question: fd.get('q'), options: String(fd.get('o')).split('\n') } });
      m.close();
      poll();
    } catch (err) { toastError(err); }
  });
}

function emojiPicker(anchor) {
  const menu = showMenu(anchor, [{ html: `<div class="wa-emoji-grid">${EMOJIS.map((e) => `<button data-emoji="${e}">${e}</button>`).join('')}</div>` }], { className: 'wa-menu', align: 'left' });
  menu.addEventListener('click', (e) => {
    const b = e.target.closest('[data-emoji]');
    if (!b) return;
    const input = $('#waInput');
    const pos = input.selectionStart || input.value.length;
    input.value = input.value.slice(0, pos) + b.dataset.emoji + input.value.slice(pos);
    input.focus();
  });
}

// ── Oeffentliche Funktionen ──
export async function openDm(userId) {
  requireLogin(async () => {
    try {
      const { chatId } = await api.post('/api/chats/dm/' + userId, {});
      openChatRoute(chatId);
      loadChats();
    } catch (e) { toastError(e); }
  });
}

function openChatRoute(chatId) {
  go('#/chat/' + encodeURIComponent(chatId));
}

function closeChatOverlay() { closeOverlay(); }

async function openOverlay(args) {
  await sessionReady();
  if (!store.me) {
    const target = '#/chat/' + args.map(encodeURIComponent).join('/');
    closeOverlay();
    toast(t('loginRequired'));
    openLogin(() => go(target));
    return;
  }
  const el = root();
  if (!S.open) {
    S.open = true;
    el.classList.add('open');
    document.body.classList.add('chat-open');
    renderEmptyMain();
    loadChats();
    S.timers.push(setInterval(poll, POLL_CHAT_MS));
    S.timers.push(setInterval(() => { loadChats(); refreshActiveDetails(); }, 12000));
  }
  if (args[0] === 'join' && args[1]) {
    try {
      await api.post(`/api/chats/${args[1]}/join`, { code: args[2] });
      await loadChats();
      history.replaceState(null, '', '#/chat/' + args[1]);
      openChat(args[1]);
    } catch (e) { handleGroupError(e); }
    return;
  }
  if (args[0]) openChat(args[0]);
  else if (S.activeId) closeActive();
}

function closeChatPanel() {
  S.open = false;
  S.timers.forEach(clearInterval);
  S.timers = [];
  root().classList.remove('open', 'has-active');
  document.body.classList.remove('chat-open');
  S.activeId = null;
  S.active = null;
  S.infoOpen = false;
}

export function initChat() {
  registerOverlay('chat', { open: openOverlay, close: closeChatPanel });
  const el = root();

  el.addEventListener('click', (e) => {
    const f = e.target.closest('[data-filter]');
    if (f) { S.filter = f.dataset.filter; renderList(); return; }
    const rowMenu = e.target.closest('[data-row-menu]');
    if (rowMenu) { e.stopPropagation(); const c = S.chats.find((x) => x.id === rowMenu.closest('[data-chat]').dataset.chat); if (c) showMenu(rowMenu, chatMenuItems(c), { className: 'wa-menu' }); return; }
    const row = e.target.closest('[data-chat]');
    if (row) { openChatRoute(row.dataset.chat); return; }
    const msgMenu = e.target.closest('[data-msg-menu]');
    if (msgMenu) { const m = S.messages.get(msgMenu.closest('[data-msg]').dataset.msg); if (m) messageMenu(msgMenu, m); return; }
    const memberMenuBtn = e.target.closest('[data-member-menu]');
    if (memberMenuBtn) { memberMenu(memberMenuBtn, memberMenuBtn.dataset.memberMenu); return; }
    const member = e.target.closest('[data-member]');
    if (member && member.dataset.member) { memberMenu(member, member.dataset.member); return; }
    const vote = e.target.closest('[data-vote]');
    if (vote) { api.post(`/api/messages/${vote.closest('[data-msg]').dataset.msg}/vote`, { option: parseInt(vote.dataset.vote, 10) }).then(poll).catch(toastError); return; }
    const rx = e.target.closest('[data-react]');
    if (rx) { const m = S.messages.get(rx.closest('[data-msg]').dataset.msg); if (m) react(m, rx.dataset.react); return; }
    const quote = e.target.closest('[data-goto]');
    if (quote) { const target = el.querySelector(`[data-msg="${CSS.escape(quote.dataset.goto)}"]`); if (target) { target.scrollIntoView({ behavior: 'smooth', block: 'center' }); target.classList.add('flash'); setTimeout(() => target.classList.remove('flash'), 1200); } return; }

    const c = e.target.closest('[data-c]');
    if (!c) return;
    const active = S.chats.find((x) => x.id === S.activeId);
    switch (c.dataset.c) {
      case 'close': closeOverlay(); break;
      case 'new-menu': showMenu(c, [
        { icon: '✉️', label: t('newChat'), action: newChatDialog },
        { icon: '👥', label: t('newGroup'), action: newGroupDialog },
        { icon: '🧭', label: t('discoverGroups'), action: discoverDialog },
        { icon: '🎲', label: t('randomGroup'), action: randomGroup }
      ], { className: 'wa-menu' }); break;
      case 'new-chat': newChatDialog(); break;
      case 'discover': discoverDialog(); break;
      case 'back-list': closeActive(); break;
      case 'info': S.infoOpen = !S.infoOpen; if (S.infoOpen) renderInfo(); else $('#waInfo').hidden = true; break;
      case 'close-info': S.infoOpen = false; $('#waInfo').hidden = true; break;
      case 'chat-menu': if (active) showMenu(c, chatMenuItems(active), { className: 'wa-menu' }); break;
      case 'poll': pollDialog(); break;
      case 'emoji': emojiPicker(c); break;
      case 'older': loadOlder(); break;
      case 'cancel-reply': S.replyTo = null; S.editId = null; $('#waInput').value = ''; renderReply(); break;
      case 'unpin': api.del(`/api/chats/${S.activeId}/pin`).then(refreshActiveDetails).catch(toastError); break;
      case 'goto-pinned': { const p = S.active.chat.pinnedMessage; const target = p && el.querySelector(`[data-msg="${CSS.escape(p.messageId)}"]`); if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' }); break; }
      case 'profile': closeOverlay(); setTimeout(() => go('#/profile/' + S.active.chat.other.username), 50); break;
      case 'edit-group': editGroupDialog(); break;
      case 'invite': copyText(c.dataset.link); break;
      case 'toggle-mute': if (active) setState(active, { muted: !active.muted }).then(refreshActiveDetails); break;
      case 'clear': if (active) clearChat(active); break;
      case 'leave': if (active) leaveGroup(active); break;
      case 'delete-chat': if (active) deleteChat(active); break;
      case 'block': (async () => {
        const other = S.active.chat.other;
        if (!(await confirmDialog({ title: t('block'), message: other.name, confirmText: t('block'), danger: true }))) return;
        try { await api.post(`/api/users/${other.id}/block`); store.updateMe({ blockedIds: [...(store.me.blockedIds || []), other.id] }); toast(t('saved'), 'success'); } catch (err) { toastError(err); }
      })(); break;
      default: break;
    }
  });

  // Rechtsklick: Chatliste, Nachrichten, Mitglieder
  el.addEventListener('contextmenu', (e) => {
    const member = e.target.closest('[data-member]');
    if (member && member.dataset.member) { e.preventDefault(); memberMenu({ x: e.clientX, y: e.clientY }, member.dataset.member); return; }
    const msg = e.target.closest('[data-msg]');
    if (msg) { const m = S.messages.get(msg.dataset.msg); if (m && !m.deleted && m.type !== 'system') { e.preventDefault(); messageMenu({ x: e.clientX, y: e.clientY }, m); } return; }
    const row = e.target.closest('[data-chat]');
    if (row) { const c = S.chats.find((x) => x.id === row.dataset.chat); if (c) { e.preventDefault(); showMenu({ x: e.clientX, y: e.clientY }, chatMenuItems(c), { className: 'wa-menu' }); } }
  });

  el.addEventListener('submit', (e) => { if (e.target.id === 'waCompose') send(e); });
  $('#waSearch').addEventListener('input', (e) => { S.search = e.target.value.trim(); renderList(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && S.open) { poll(); markRead(); } });
  store.on('me', (me) => { if (!me && S.open) closeOverlay(); });
  store.on('language', () => { if (S.open) { renderList(); if (S.active) renderMain(); } });
}

