// ─────────────────────────────────────────────────────────────
//  Nasheeds: dauerhaft gespeichert, fuer alle sichtbar,
//  Spotify-artiger Player mit verzoegerter Wiedergabe-Zaehlung
// ─────────────────────────────────────────────────────────────
import { api, qs } from './api.js';
import { store } from './store.js';
import { t } from './i18n.js';
import { $, esc, fmtCount, fmtDuration, toastError, debounce, showMenu, copyText } from './util.js';
import { registerView, go } from './nav.js';
import { emptyState } from './cards.js';
import { ViewTracker } from './player.js';
import { requireLogin } from './auth.js';
import { openVideoEditor, deleteVideo } from './studio.js';
import { pauseBgMusic } from './bgmusic.js';

const state = { chip: 'all', q: '', tracks: [], queue: [], index: -1, shuffle: false, repeat: 'off' };
const audio = new Audio();
audio.preload = 'metadata';
let tracker = null;

function currentTrack() { return state.queue[state.index] || null; }

async function loadTracks() {
  const grid = $('#musicGrid');
  grid.innerHTML = '<div class="ao-center"><span class="ao-spinner"></span></div>';
  try {
    let tracks;
    if (state.chip === 'liked') {
      if (!store.me) { grid.innerHTML = emptyState('♡', t('loginRequired'), `<button class="ao-btn primary" data-action="login">${esc(t('login'))}</button>`); return; }
      tracks = (await api.get(`/api/users/${store.me.id}/likes` + qs({ kind: 'nasheed' }))).videos;
    } else {
      tracks = (await api.get('/api/videos' + qs({ kind: 'nasheed', q: state.q, sort: state.chip === 'popular' ? 'popular' : 'new', limit: 60 }))).videos;
    }
    if (state.q && state.chip === 'liked') tracks = tracks.filter((x) => (x.title + x.author.name).toLowerCase().includes(state.q.toLowerCase()));
    state.tracks = tracks;
    renderGrid();
  } catch (e) { grid.innerHTML = emptyState('📡', e.message); }
}

function renderGrid() {
  const grid = $('#musicGrid');
  if (!state.tracks.length) {
    grid.innerHTML = emptyState('🎵', t('musicEmpty'), `<button class="ao-btn primary" data-action="upload-nasheed">＋ ${esc(t('uploadNasheed'))}</button>`);
    return;
  }
  const cur = currentTrack();
  grid.innerHTML = state.tracks.map((tr, i) => `
    <div class="music-card ${cur && cur.id === tr.id ? 'active' : ''}" data-track="${i}">
      <div class="music-cover">${tr.thumbnailUrl ? `<img src="${esc(tr.thumbnailUrl)}" alt="" loading="lazy">` : '<div class="music-cover-ph">♪</div>'}
        <span class="music-cover-badge">${cur && cur.id === tr.id && !audio.paused ? '❚❚' : '▶'}</span></div>
      <div class="music-card-body">
        <strong>${esc(tr.title)}</strong>
        <a href="#/profile/${esc(tr.author.username)}" data-stop>${esc(tr.author.name)}</a>
        <div class="music-meta"><span>${fmtCount(tr.views)} ${esc(t('plays'))}${tr.duration ? ' · ' + fmtDuration(tr.duration) : ''}</span>
          <button type="button" class="music-like-btn ${tr.myReaction === 1 ? 'liked' : ''}" data-m="like" title="${esc(t('like'))}">${tr.myReaction === 1 ? '♥' : '♡'} ${tr.likes || ''}</button>
          <button type="button" class="music-like-btn" data-m="more" title="…">⋯</button></div>
      </div>
    </div>`).join('');
}

function playAt(queue, index) {
  state.queue = queue;
  state.index = index;
  const tr = currentTrack();
  if (!tr) return;
  pauseBgMusic();
  if (tracker) tracker.stop();
  audio.src = tr.mediaUrl;
  audio.volume = Math.max(0, Math.min(1, ($('#npVolume').value || 70) / 100));
  audio.play().catch(() => {});
  tracker = new ViewTracker(tr.id, (r) => { if (r.counted) { tr.views = r.views; renderGrid(); } }).attach(audio);
  updateBar();
  renderGrid();
}

function next(step = 1) {
  if (!state.queue.length) return;
  if (state.shuffle && step > 0) playAt(state.queue, Math.floor(Math.random() * state.queue.length));
  else {
    const i = state.index + step;
    if (i >= state.queue.length) { if (state.repeat === 'all') playAt(state.queue, 0); return; }
    playAt(state.queue, Math.max(0, i));
  }
}

function updateBar() {
  const tr = currentTrack();
  const bar = $('#nowPlayingBar');
  if (!tr) { bar.hidden = true; return; }
  bar.hidden = false;
  $('#npTitle').textContent = tr.title;
  $('#npArtist').textContent = tr.author.name;
  $('#npCover').innerHTML = tr.thumbnailUrl ? `<img src="${esc(tr.thumbnailUrl)}" alt="">` : '♪';
  $('#npPlayIcon').textContent = audio.paused ? '▶' : '❚❚';
  $('#npLikeIcon').textContent = tr.myReaction === 1 ? '♥' : '♡';
  $('#npShuffle').classList.toggle('active', state.shuffle);
  $('#npRepeat').classList.toggle('active', state.repeat !== 'off');
  $('#npRepeat').textContent = state.repeat === 'one' ? '🔂' : '🔁';
}

async function like(tr) {
  requireLogin(async () => {
    try {
      const r = await api.post(`/api/videos/${tr.id}/reaction`, { value: tr.myReaction === 1 ? 0 : 1 });
      tr.myReaction = r.myReaction; tr.likes = r.likes;
      renderGrid(); updateBar();
    } catch (e) { toastError(e); }
  });
}

function trackMenu(anchor, tr) {
  const items = [
    { icon: '▶', label: t('open'), action: () => go('#/video/' + tr.id) },
    { icon: '🔗', label: t('share'), action: () => copyText(location.origin + location.pathname + '#/video/' + tr.id) }
  ];
  if (store.me && store.me.id === tr.author.id) {
    items.push({ sep: true }, { icon: '✏️', label: t('edit'), action: () => openVideoEditor(tr, () => loadTracks()) },
      { icon: '🗑', label: t('delete'), danger: true, action: async () => { if (await deleteVideo(tr)) loadTracks(); } });
  }
  showMenu(anchor, items);
}

export function stopMusic() { audio.pause(); }

function show() {
  const view = $('#musicView');
  if (!view.dataset.ready) {
    view.dataset.ready = '1';
    view.innerHTML = `
      <div class="music-hero"><div><h2>♪ ${esc(t('nasheedTitle'))}</h2><p>${esc(t('nasheedSub'))}</p></div>
        <button type="button" class="music-upload-btn hover-glow" data-action="upload-nasheed">＋ ${esc(t('uploadNasheed'))}</button></div>
      <div class="music-toolbar"><input type="search" id="musicSearch" class="music-search" placeholder="${esc(t('musicSearch'))}">
        <div class="music-chips">${[['all', 'musicAll'], ['latest', 'musicLatest'], ['popular', 'musicPopular'], ['liked', 'musicLiked']].map(([k, l]) => `<button type="button" class="music-chip ${state.chip === k ? 'active' : ''}" data-chip="${k}">${esc(t(l))}</button>`).join('')}</div></div>
      <div id="musicGrid" class="music-gridlist"></div>`;
    view.querySelector('#musicSearch').addEventListener('input', debounce((e) => { state.q = e.target.value.trim(); loadTracks(); }, 300));
  }
  loadTracks();
}

export function initMusic() {
  registerView('music', { show });
  const view = $('#musicView');
  view.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-chip]');
    if (chip) {
      state.chip = chip.dataset.chip;
      view.querySelectorAll('[data-chip]').forEach((c) => c.classList.toggle('active', c === chip));
      loadTracks();
      return;
    }
    if (e.target.closest('[data-stop]')) return;
    const card = e.target.closest('[data-track]');
    if (!card) return;
    const tr = state.tracks[parseInt(card.dataset.track, 10)];
    const m = e.target.closest('[data-m]');
    if (m && m.dataset.m === 'like') { like(tr); return; }
    if (m && m.dataset.m === 'more') { trackMenu(m, tr); return; }
    const cur = currentTrack();
    if (cur && cur.id === tr.id) { if (audio.paused) audio.play(); else audio.pause(); }
    else playAt(state.tracks.slice(), parseInt(card.dataset.track, 10));
  });

  // Now-Playing-Leiste
  $('#nowPlayingBar').addEventListener('click', (e) => {
    const b = e.target.closest('[data-np]');
    if (!b) return;
    const tr = currentTrack();
    switch (b.dataset.np) {
      case 'play': if (audio.paused) audio.play().catch(() => {}); else audio.pause(); break;
      case 'prev': if (audio.currentTime > 3) audio.currentTime = 0; else next(-1); break;
      case 'next': next(1); break;
      case 'shuffle': state.shuffle = !state.shuffle; updateBar(); break;
      case 'repeat': state.repeat = state.repeat === 'off' ? 'all' : state.repeat === 'all' ? 'one' : 'off'; updateBar(); break;
      case 'like': if (tr) like(tr); break;
      case 'open': if (tr) go('#/video/' + tr.id); break;
      case 'close': audio.pause(); state.index = -1; updateBar(); renderGrid(); break;
      default: break;
    }
  });
  $('#npSeek').addEventListener('input', (e) => { if (audio.duration) audio.currentTime = (e.target.value / 1000) * audio.duration; });
  $('#npVolume').addEventListener('input', (e) => { audio.volume = e.target.value / 100; });
  audio.addEventListener('timeupdate', () => {
    $('#npCur').textContent = fmtDuration(audio.currentTime);
    $('#npDur').textContent = fmtDuration(audio.duration);
    if (audio.duration) $('#npSeek').value = Math.round((audio.currentTime / audio.duration) * 1000);
  });
  ['play', 'pause'].forEach((ev) => audio.addEventListener(ev, () => { updateBar(); if (document.body.dataset.view === 'music') renderGrid(); }));
  audio.addEventListener('ended', () => { if (state.repeat === 'one') { audio.currentTime = 0; audio.play(); } else next(1); });
  store.on('video-published', (v) => { if (v.kind === 'nasheed' && document.body.dataset.view === 'music') loadTracks(); });
  store.on('me', () => { if (document.body.dataset.view === 'music') loadTracks(); });
}

