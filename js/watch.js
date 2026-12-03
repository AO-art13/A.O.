// ─────────────────────────────────────────────────────────────
//  Video ansehen: Player, Aufrufe, Likes, Kommentare, Teilen,
//  Werbevideo-Knopf fuer Creator, Vorschlaege
// ─────────────────────────────────────────────────────────────
import { api, qs } from './api.js';
import { store } from './store.js';
import { t } from './i18n.js';
import { $, esc, fmtCount, timeAgo, fullDate, avatarHtml, toast, toastError, openModal, copyText, confirmDialog, showMenu } from './util.js';
import { registerOverlay, closeOverlay } from './nav.js';
import { compactRow, viewsLabel, emptyState } from './cards.js';
import { playerControlsHtml, setupPlayer, ViewTracker } from './player.js';
import { requireLogin } from './auth.js';
import { AD_PLACEHOLDER_SECONDS } from './config.js';
import { openVideoEditor } from './studio.js';
import { pauseBgMusic, resumeBgMusic } from './bgmusic.js';
import { openDm } from './chat.js';
import { stopMusic } from './music.js';

let current = null;       // { video, profile, relation }
let tracker = null;
let cleanupPlayer = null;

const overlay = () => $('#watchOverlay');

function stopMedia() {
  if (tracker) { tracker.stop(); tracker = null; }
  if (cleanupPlayer) { cleanupPlayer(); cleanupPlayer = null; }
  overlay().querySelectorAll('video, audio').forEach((m) => { m.pause(); m.removeAttribute('src'); m.load(); });
}

function playerHtml(v) {
  if (v.mediaType === 'video') {
    return `<div class="player-box" id="playerBox"><video src="${esc(v.mediaUrl)}" ${v.thumbnailUrl ? `poster="${esc(v.thumbnailUrl)}"` : ''} playsinline webkit-playsinline preload="metadata"></video>${playerControlsHtml()}</div>`;
  }
  if (v.mediaType === 'image') {
    return `<div class="player-box image-box"><img src="${esc(v.mediaUrl)}" alt="${esc(v.title)}"></div>`;
  }
  return `<div class="player-box audio-box" style="${v.thumbnailUrl ? `--cover:url('${esc(v.thumbnailUrl)}')` : ''}">
    <div class="audio-cover">${v.thumbnailUrl ? `<img src="${esc(v.thumbnailUrl)}" alt="">` : '🎵'}</div>
    <audio src="${esc(v.mediaUrl)}" controls preload="metadata"></audio></div>`;
}

function reactionButtons(v) {
  return `<div class="ao-pill-group">
    <button class="watch-action-btn ${v.myReaction === 1 ? 'liked' : ''}" data-w="like" title="${esc(t('like'))}">👍 <span>${fmtCount(v.likes)}</span></button>
    <button class="watch-action-btn ${v.myReaction === -1 ? 'disliked' : ''}" data-w="dislike" title="${esc(t('dislike'))}">👎 <span>${fmtCount(v.dislikes)}</span></button>
  </div>`;
}

function creatorBox() {
  const { video: v, profile, relation } = current;
  const followBtn = relation.isSelf
    ? `<button class="ao-btn" data-w="edit">✏️ ${esc(t('editVideo'))}</button>`
    : `<button class="ao-btn ${relation.following ? '' : 'primary'}" data-w="follow">${esc(t(relation.following ? 'following' : 'follow'))}</button>
       <button class="ao-btn ghost" data-w="message">💬 ${esc(t('message'))}</button>`;
  return `<div class="creator-box">
    <a href="#/profile/${esc(v.author.username)}" class="creator-link">${avatarHtml(v.author, 46)}
      <span><b>${esc(v.author.name)}${v.author.verified ? ' <span class="verified">✓</span>' : ''}</b><small>${fmtCount(profile ? profile.followersCount : 0)} ${esc(t('followers'))}</small></span></a>
    <div class="creator-actions">${followBtn}</div>
  </div>`;
}

function adBox() {
  const { video: v, profile } = current;
  const total = profile && profile.stats ? profile.stats.adViews : null;
  return `<div class="ad-support">
    <div class="ad-support-text">
      <b>📺 ${esc(t('adWatch'))}</b>
      <span>${esc(t('adWatchSub', { name: v.author.name }))}</span>
      <span class="ad-counts">${total != null ? esc(t('adViewsFor', { n: '§', name: v.author.name })).replace('§', `<b>${fmtCount(total)}</b>`) + ' · ' : ''}
        <em>${esc(t('adViewsVideo', { n: fmtCount(v.adViews) }))}</em></span>
    </div>
    <button class="ad-watch-btn" data-w="ad"><span class="ad-watch-ic">▶</span><span>${esc(t('adWatch'))}</span></button>
  </div>`;
}

function renderDetails() {
  const v = current.video;
  const tags = v.tags.length ? `<div class="lib-tags">${v.tags.map((x) => `<a class="lib-tag" href="#/" data-tag="${esc(x)}">#${esc(x)}</a>`).join('')}</div>` : '';
  const badge = v.visibility !== 'public' ? `<span class="vis-badge">${esc(v.visibility === 'private' ? '🔒 ' + t('privateVideo') : '🔗 ' + t('unlisted'))}</span>` : '';
  $('#watchDetails').innerHTML = `
    <h1 class="watch-title">${esc(v.title)} ${badge}</h1>
    <div class="watch-meta muted"><span data-w="views">${esc(viewsLabel(v.views))}</span> · ${esc(timeAgo(v.createdAt))} · ${esc(v.category)}</div>
    <div class="watch-bar">${creatorBox()}<div class="watch-actions">${reactionButtons(v)}
      <button class="watch-action-btn" data-w="share">↗ ${esc(t('share'))}</button>
      <button class="watch-action-btn icon-only" data-w="more" title="…">⋯</button></div></div>
    ${adBox()}
    <div class="watch-desc"><div class="watch-desc-head">${esc(fullDate(v.createdAt))}</div>
      <p>${v.description ? esc(v.description).replace(/\n/g, '<br>') : `<span class="muted">${esc(t('noDescription'))}</span>`}</p>${tags}</div>
    <section class="video-comments-section">
      <div class="video-comments-header"><h3>${esc(t('comments'))}</h3><span class="muted" id="commentCount">${fmtCount(v.comments)}</span></div>
      <div id="commentComposer"></div>
      <div id="videoCommentsList"></div>
    </section>`;
}

async function loadComments() {
  const v = current.video;
  const list = $('#videoCommentsList');
  const composer = $('#commentComposer');
  try {
    const { comments, commentsEnabled } = await api.get(`/api/videos/${v.id}/comments`);
    if (!commentsEnabled) { composer.innerHTML = `<p class="muted">${esc(t('commentsOff'))}</p>`; list.innerHTML = ''; return; }
    composer.innerHTML = `<form class="video-comment-input" data-w="comment-form">
        ${avatarHtml(store.me || { name: '?' }, 36)}
        <input name="text" maxlength="1000" placeholder="${esc(t('addComment'))}" autocomplete="off">
        <button type="submit">${esc(t('send'))}</button></form>`;
    $('#commentCount').textContent = fmtCount(comments.length);
    list.innerHTML = comments.length ? comments.map(commentHtml).join('') : `<p class="muted comments-empty">${esc(t('noComments'))}</p>`;
  } catch (e) { list.innerHTML = `<p class="muted">${esc(e.message)}</p>`; }
}

function commentHtml(c) {
  return `<div class="video-comment" data-comment="${esc(c.id)}">
    <a href="#/profile/${esc(c.author.username)}">${avatarHtml(c.author, 38)}</a>
    <div class="video-comment-content">
      <div class="video-comment-author"><a href="#/profile/${esc(c.author.username)}">${esc(c.author.name)}</a>${c.isCreator ? ` <span class="creator-tag">${esc(t('creator'))}</span>` : ''} <span class="video-comment-time">${esc(timeAgo(c.createdAt))}</span></div>
      <div class="video-comment-text">${esc(c.text)}</div>
      <div class="video-comment-actions">
        <button class="video-comment-action ${c.liked ? 'on' : ''}" data-w="comment-like">👍 <span>${c.likes || ''}</span></button>
        ${c.canDelete ? `<button class="video-comment-action" data-w="comment-del">🗑 ${esc(t('delete'))}</button>` : ''}
      </div>
    </div></div>`;
}

async function loadSuggestions() {
  const v = current.video;
  const box = $('#suggestedList');
  try {
    const [same, recent] = await Promise.all([
      api.get('/api/videos' + qs({ kind: v.kind === 'nasheed' ? 'nasheed' : 'media', category: v.category, limit: 12 })),
      api.get('/api/videos' + qs({ kind: v.kind === 'nasheed' ? 'nasheed' : 'media', sort: 'popular', limit: 12 }))
    ]);
    const seen = new Set([v.id]);
    const list = [...same.videos, ...recent.videos].filter((x) => !seen.has(x.id) && seen.add(x.id)).slice(0, 16);
    box.innerHTML = list.length ? list.map(compactRow).join('') : emptyState('🎬', t('emptyFeed'));
  } catch { box.innerHTML = ''; }
}

async function open(args) {
  const id = args[0] || '';
  stopMedia();
  pauseBgMusic();
  stopMusic();
  document.querySelectorAll('#proFeed video').forEach((v) => v.pause());
  const el = overlay();
  el.classList.add('active');
  document.body.classList.add('watching');
  el.scrollTop = 0;
  $('#watchPlayer').innerHTML = '<div class="player-box loading-box"><span class="ao-spinner"></span></div>';
  $('#watchDetails').innerHTML = '';
  $('#suggestedList').innerHTML = '';
  try {
    const { video } = await api.get('/api/videos/' + encodeURIComponent(id));
    let profile = null, relation = { isSelf: store.me && store.me.id === video.author.id, following: false };
    try { ({ profile, relation } = await api.get('/api/users/' + encodeURIComponent(video.author.id))); } catch { /* Profil evtl. privat */ }
    current = { video, profile, relation };
    document.title = video.title + ' – A.O.';
    $('#watchPlayer').innerHTML = playerHtml(video);
    renderDetails();
    startPlayback();
    loadComments();
    loadSuggestions();
  } catch (e) {
    $('#watchPlayer').innerHTML = `<div class="player-box loading-box">${emptyState('🚫', e.message)}</div>`;
  }
}

function startPlayback() {
  const v = current.video;
  const onCounted = (r) => {
    if (r && r.counted && current && current.video.id === v.id) {
      current.video.views = r.views;
      const el = $('#watchDetails [data-w="views"]');
      if (el) el.textContent = viewsLabel(r.views);
    }
  };
  tracker = new ViewTracker(v.id, onCounted);
  if (v.mediaType === 'image') { tracker.attachImage(); return; }
  const media = $('#watchPlayer video, #watchPlayer audio');
  if (!media) return;
  if (v.mediaType === 'video') cleanupPlayer = setupPlayer($('#playerBox'), media);
  tracker.attach(media);
  if (store.settings.playback.autoplay) media.play().catch(() => {});
}

function close() {
  stopMedia();
  overlay().classList.remove('active');
  document.body.classList.remove('watching');
  current = null;
  document.title = 'A.O.';
  resumeBgMusic();
}

// ── Aktionen ──
async function react(value) {
  requireLogin(async () => {
    const v = current.video;
    const next = v.myReaction === value ? 0 : value;
    try {
      const r = await api.post(`/api/videos/${v.id}/reaction`, { value: next });
      Object.assign(v, { myReaction: r.myReaction, likes: r.likes, dislikes: r.dislikes });
      $('#watchDetails .ao-pill-group').outerHTML = reactionButtons(v);
    } catch (e) { toastError(e); }
  });
}

async function toggleFollow() {
  requireLogin(async () => {
    const { video: v, relation, profile } = current;
    if (relation.isSelf) return;
    try {
      const r = relation.following ? await api.del(`/api/users/${v.author.id}/follow`) : await api.post(`/api/users/${v.author.id}/follow`);
      relation.following = r.following;
      if (profile) profile.followersCount = r.followersCount;
      $('#watchDetails .creator-box').outerHTML = creatorBox();
    } catch (e) { toastError(e); }
  });
}

export function openShare(video) {
  const url = location.origin + location.pathname + '#/video/' + encodeURIComponent(video.id);
  const text = encodeURIComponent(video.title + ' – ' + video.author.name);
  const enc = encodeURIComponent(url);
  const apps = [
    ['🟢', 'WhatsApp', `https://wa.me/?text=${text}%20${enc}`], ['🔵', 'Telegram', `https://t.me/share/url?url=${enc}&text=${text}`],
    ['🐦', 'X', `https://twitter.com/intent/tweet?url=${enc}&text=${text}`], ['🔷', 'Facebook', `https://www.facebook.com/sharer/sharer.php?u=${enc}`],
    ['💼', 'LinkedIn', `https://www.linkedin.com/sharing/share-offsite/?url=${enc}`], ['✉️', 'E-Mail', `mailto:?subject=${text}&body=${enc}`]
  ];
  const m = openModal({
    title: t('share'),
    html: `<div class="share-link-field"><input readonly value="${esc(url)}"><button class="share-copy-btn" data-copy>📋 ${esc(t('copy'))}</button></div>
      <div class="share-apps">${apps.map(([ic, name, href]) => `<a class="share-app-btn" href="${esc(href)}" target="_blank" rel="noopener"><span class="share-app-icon">${ic}</span>${esc(name)}</a>`).join('')}</div>
      ${navigator.share ? `<button class="share-native-btn" data-native>📱 ${esc(t('share'))} …</button>` : ''}`
  });
  m.body.querySelector('[data-copy]').addEventListener('click', () => copyText(url));
  const nat = m.body.querySelector('[data-native]');
  if (nat) nat.addEventListener('click', () => navigator.share({ title: video.title, url }).catch(() => {}));
  m.body.querySelector('input').addEventListener('focus', (e) => e.target.select());
}

// Werbevideo (Platzhalter): zaehlt fuer den Creator erst, wenn es komplett lief
function openAd() {
  const v = current.video;
  const media = $('#watchPlayer video, #watchPlayer audio');
  const wasPlaying = media && !media.paused;
  if (media) media.pause();
  let left = AD_PLACEHOLDER_SECONDS;
  let finished = false;
  const m = openModal({
    title: t('adTitle'),
    className: 'ad-modal',
    html: `<div class="ad-stage">
        <div class="ad-label">${esc(t('adTitle'))} · A.O.</div>
        <div class="ad-ring"><svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="52" class="ad-ring-bg"/><circle cx="60" cy="60" r="52" class="ad-ring-fg"/></svg><span class="ad-sec">${left}</span></div>
        <h4>${esc(t('adPlaceholder'))}</h4><p>${esc(t('adPlaceholderSub'))}</p>
        <div class="ad-for">${avatarHtml(v.author, 28)} ${esc(t('adWatchSub', { name: v.author.name }))}</div>
      </div>
      <div class="ao-dialog-actions"><button class="ao-btn ghost" data-skip>${esc(t('adSkip'))}</button></div>`,
    onClose: () => { clearInterval(timer); if (wasPlaying && media && !finished) media.play().catch(() => {}); }
  });
  const ring = m.body.querySelector('.ad-ring-fg');
  const total = 2 * Math.PI * 52;
  ring.style.strokeDasharray = total;
  const timer = setInterval(async () => {
    left--;
    m.body.querySelector('.ad-sec').textContent = Math.max(0, left);
    ring.style.strokeDashoffset = total * (left / AD_PLACEHOLDER_SECONDS);
    if (left > 0) return;
    clearInterval(timer);
    finished = true;
    try {
      const r = await api.post(`/api/videos/${v.id}/ad-view`);
      v.adViews = r.adViews;
      if (current && current.profile && current.profile.stats) current.profile.stats.adViews = r.creatorAdViews;
      const box = $('#watchDetails .ad-support');
      if (box) box.outerHTML = adBox();
      toast(r.counted ? t('adDone', { name: v.author.name }) : t('adAlready', { n: Math.ceil(r.nextAllowedInSeconds / 60) }), r.counted ? 'success' : 'info');
    } catch (e) { toastError(e); }
    m.close();
    if (wasPlaying && media) media.play().catch(() => {});
  }, 1000);
  m.body.querySelector('[data-skip]').addEventListener('click', () => m.close());
}

function moreMenu(anchor) {
  const { video: v, relation } = current;
  const items = [{ icon: '↗', label: t('share'), action: () => openShare(v) }, { icon: '🔗', label: t('copy') + ' Link', action: () => copyText(location.href) }];
  if (relation.isSelf) {
    items.push({ sep: true }, { icon: '✏️', label: t('editVideo'), action: () => openVideoEditor(v, (updated) => { Object.assign(current.video, updated); renderDetails(); loadComments(); }) });
  } else {
    items.push({ sep: true }, { icon: '🚩', label: t('report'), action: () => toast(t('reportThanks'), 'success') });
  }
  showMenu(anchor, items);
}

export function initWatch() {
  registerOverlay('video', { open, close });
  const el = overlay();
  el.querySelector('[data-w="back"]').addEventListener('click', closeOverlay);
  el.addEventListener('click', async (e) => {
    const tag = e.target.closest('[data-tag]');
    if (tag) { e.preventDefault(); const s = $('#search'); s.value = tag.dataset.tag; s.dispatchEvent(new Event('input')); return; }
    const btn = e.target.closest('[data-w]');
    if (!btn || !current) return;
    const action = btn.dataset.w;
    if (action === 'like') react(1);
    else if (action === 'dislike') react(-1);
    else if (action === 'share') openShare(current.video);
    else if (action === 'follow') toggleFollow();
    else if (action === 'message') requireLogin(() => openDm(current.video.author.id));
    else if (action === 'edit') openVideoEditor(current.video, (updated) => { Object.assign(current.video, updated); renderDetails(); loadComments(); });
    else if (action === 'ad') openAd();
    else if (action === 'more') moreMenu(btn);
    else if (action === 'comment-like') requireLogin(async () => {
      const id = btn.closest('[data-comment]').dataset.comment;
      try { const r = await api.post(`/api/comments/${id}/like`); btn.classList.toggle('on', r.liked); btn.querySelector('span').textContent = r.likes || ''; } catch (err) { toastError(err); }
    });
    else if (action === 'comment-del') {
      const row = btn.closest('[data-comment]');
      if (!(await confirmDialog({ message: t('deleteComment'), confirmText: t('delete'), danger: true }))) return;
      try { await api.del(`/api/comments/${row.dataset.comment}`); row.remove(); current.video.comments = Math.max(0, current.video.comments - 1); $('#commentCount').textContent = fmtCount(current.video.comments); } catch (err) { toastError(err); }
    }
  });
  el.addEventListener('submit', (e) => {
    const form = e.target.closest('[data-w="comment-form"]');
    if (!form) return;
    e.preventDefault();
    requireLogin(async () => {
      const input = form.querySelector('input');
      const text = input.value.trim();
      if (!text) return;
      try {
        const { comment } = await api.post(`/api/videos/${current.video.id}/comments`, { text });
        input.value = '';
        const list = $('#videoCommentsList');
        const empty = list.querySelector('.comments-empty');
        if (empty) empty.remove();
        list.insertAdjacentHTML('afterbegin', commentHtml(comment));
        current.video.comments++;
        $('#commentCount').textContent = fmtCount(current.video.comments);
      } catch (err) { toastError(err); }
    });
  });
  store.on('me', () => { if (current) loadComments(); });
}
