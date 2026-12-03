// ─────────────────────────────────────────────────────────────
//  Pro-Modus: Shorts im Hochformat (wischen, Autoplay, Likes)
// ─────────────────────────────────────────────────────────────
import { api, qs } from './api.js';
import { store } from './store.js';
import { t } from './i18n.js';
import { $, esc, fmtCount, avatarHtml, toastError } from './util.js';
import { registerView, go } from './nav.js';
import { ViewTracker } from './player.js';
import { requireLogin } from './auth.js';
import { openShare } from './watch.js';
import { pauseBgMusic } from './bgmusic.js';
import { emptyState } from './cards.js';

let shorts = [];
let observer = null;
const trackers = new Map();
let muted = true;

function slideHtml(v, i) {
  return `<article class="pv" data-i="${i}">
    <div class="pvisual">${v.mediaType === 'video'
      ? `<video src="${esc(v.mediaUrl)}" ${v.thumbnailUrl ? `poster="${esc(v.thumbnailUrl)}"` : ''} loop playsinline webkit-playsinline muted preload="metadata"></video>`
      : `<img src="${esc(v.mediaUrl)}" alt="">`}</div>
    <div class="pinfo">
      <a class="pv-author" href="#/profile/${esc(v.author.username)}">${avatarHtml(v.author, 40)} <b>${esc(v.author.name)}</b></a>
      <h2>${esc(v.title)}</h2>
      <div class="pv-meta">👁 ${fmtCount(v.views)} · ${esc(v.category)}</div>
    </div>
    <div class="pactions">
      <div class="paction-item"><button data-s="like" class="${v.myReaction === 1 ? 'on' : ''}" title="${esc(t('like'))}">${v.myReaction === 1 ? '♥' : '♡'}</button><span class="paction-count">${fmtCount(v.likes)}</span></div>
      <div class="paction-item"><button data-s="comments" title="${esc(t('comments'))}">💬</button><span class="paction-count">${fmtCount(v.comments)}</span></div>
      <div class="paction-item"><button data-s="share" title="${esc(t('share'))}">↗</button></div>
      <div class="paction-item"><button data-s="mute" title="Ton">${muted ? '🔇' : '🔊'}</button></div>
      <div class="paction-item"><button data-action="create-post" class="btn-pro-add-linear" title="${esc(t('createPost'))}">＋</button></div>
    </div>
  </article>`;
}

function stopAll() {
  if (observer) observer.disconnect();
  trackers.forEach((tr) => tr.stop());
  trackers.clear();
  document.querySelectorAll('#proFeed video').forEach((v) => v.pause());
}

async function show() {
  document.body.classList.add('pro-mode');
  pauseBgMusic();
  const feed = $('#proFeed');
  feed.innerHTML = '<div class="pv"><span class="ao-spinner"></span></div>';
  try {
    shorts = (await api.get('/api/videos' + qs({ format: 'short', limit: 40 }))).videos;
    if (!shorts.length) {
      feed.innerHTML = `<div class="pv pv-empty">${emptyState('📱', t('emptyFeed'), `<button class="ao-btn primary" data-action="create-post">＋ ${esc(t('createPost'))}</button>`)}</div>`;
      return;
    }
    feed.innerHTML = shorts.map(slideHtml).join('');
    stopAll();
    observer = new IntersectionObserver((entries) => {
      entries.forEach((en) => {
        const i = parseInt(en.target.dataset.i, 10);
        const media = en.target.querySelector('video');
        if (en.isIntersecting && en.intersectionRatio > 0.6) {
          if (media) { media.muted = muted; media.play().catch(() => {}); }
          if (!trackers.has(i)) {
            const tr = new ViewTracker(shorts[i].id);
            trackers.set(i, media ? tr.attach(media) : tr.attachImage());
          }
        } else if (media) media.pause();
      });
    }, { threshold: [0, 0.6, 1] });
    feed.querySelectorAll('.pv').forEach((el) => observer.observe(el));
  } catch (e) { feed.innerHTML = `<div class="pv pv-empty">${emptyState('📡', e.message)}</div>`; }
}

function hide() {
  stopAll();
  document.body.classList.remove('pro-mode');
}

export function initShorts() {
  registerView('shorts', { show, hide });
  $('#proFeed').addEventListener('click', (e) => {
    const b = e.target.closest('[data-s]');
    if (!b) return;
    const slide = b.closest('[data-i]');
    const v = shorts[parseInt(slide.dataset.i, 10)];
    switch (b.dataset.s) {
      case 'like': requireLogin(async () => {
        try {
          const r = await api.post(`/api/videos/${v.id}/reaction`, { value: v.myReaction === 1 ? 0 : 1 });
          v.myReaction = r.myReaction; v.likes = r.likes;
          b.classList.toggle('on', r.myReaction === 1);
          b.textContent = r.myReaction === 1 ? '♥' : '♡';
          b.nextElementSibling.textContent = fmtCount(r.likes);
        } catch (err) { toastError(err); }
      }); break;
      case 'comments': go('#/video/' + v.id); break;
      case 'share': openShare(v); break;
      case 'mute':
        muted = !muted;
        document.querySelectorAll('#proFeed video').forEach((m) => { m.muted = muted; });
        document.querySelectorAll('#proFeed [data-s="mute"]').forEach((x) => { x.textContent = muted ? '🔇' : '🔊'; });
        break;
      default: break;
    }
  });
  store.on('video-published', (v) => { if (v.format === 'short' && document.body.dataset.view === 'shorts') show(); });
}
