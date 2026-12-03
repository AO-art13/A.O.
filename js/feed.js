// ─────────────────────────────────────────────────────────────
//  Startseite, Trending, Abos, Community, Suche
// ─────────────────────────────────────────────────────────────
import { api, qs } from './api.js';
import { store } from './store.js';
import { t } from './i18n.js';
import { $, esc, debounce, fmtCount, avatarHtml } from './util.js';
import { CATEGORIES } from './config.js';
import { registerView, go } from './nav.js';
import { videoCard, thumbHtml, viewsLabel, emptyState, skeletonGrid } from './cards.js';

const PAGE = 24;
const state = { category: 'Alle', query: '', mode: 'home' };
let loadToken = 0;

function heading(text) { $('#feedHeading').textContent = text; }

async function loadFeed(append = false) {
  const grid = $('#feedGrid');
  const more = $('#feedMore');
  const token = ++loadToken;
  if (!append) { grid.innerHTML = skeletonGrid(); more.hidden = true; }
  const skip = append ? grid.querySelectorAll('[data-open-video]').length : 0;
  const params = { kind: 'media', limit: PAGE, skip };
  if (state.query) params.q = state.query;
  if (state.mode === 'home' && state.category !== 'Alle') params.category = state.category;
  if (state.mode === 'subs') params.following = '1';
  if (state.mode === 'community') params.sort = 'new';
  try {
    let videos;
    if (state.mode === 'history') {
      const { videoIds } = await api.get('/api/me/history');
      const page = videoIds.slice(skip, skip + PAGE);
      const found = page.length ? (await api.get('/api/videos' + qs({ ids: page.join(','), limit: PAGE }))).videos : [];
      videos = page.map((id) => found.find((v) => v.id === id)).filter(Boolean);
    } else {
      ({ videos } = await api.get('/api/videos' + qs(params)));
    }
    if (token !== loadToken) return;
    const html = videos.map((v, i) => videoCard(v, { feature: !append && i === 0 && state.mode === 'home' && !state.query })).join('');
    if (append) grid.insertAdjacentHTML('beforeend', html);
    else grid.innerHTML = html || emptyState(state.query ? '🔍' : state.mode === 'subs' ? '📺' : state.mode === 'history' ? '🕘' : '🎬',
      state.query ? t('emptySearch') : state.mode === 'subs' ? t('emptySubs') : state.mode === 'history' ? t('emptyHistory') : t('emptyFeed'),
      !state.query && state.mode === 'home' ? `<button class="ao-btn primary" data-action="create-post">＋ ${esc(t('createPost'))}</button>` : '');
    more.hidden = videos.length < PAGE;
  } catch (e) {
    if (token !== loadToken) return;
    grid.innerHTML = emptyState('📡', e.message, '<button class="ao-btn" data-action="retry-feed">↻</button>');
  }
}

async function loadPeopleStrip() {
  const strip = $('#peopleStrip');
  if (!state.query) { strip.hidden = true; return; }
  try {
    const { users } = await api.get('/api/search/users' + qs({ q: state.query }));
    strip.hidden = !users.length;
    strip.innerHTML = `<h3>${esc(t('channels'))}</h3><div class="people-row">${users.map((u) => `
      <a class="person-chip" href="#/profile/${esc(u.username)}">${avatarHtml(u, 44)}<span><b>${esc(u.name)}</b><small>@${esc(u.username)} · ${fmtCount(u.followersCount)} ${esc(t('followers'))}</small></span></a>`).join('')}</div>`;
  } catch { strip.hidden = true; }
}

async function loadSubsChannels() {
  const strip = $('#peopleStrip');
  if (!store.me) { strip.hidden = true; return; }
  try {
    const { users } = await api.get(`/api/users/${store.me.id}/following`);
    strip.hidden = !users.length;
    strip.innerHTML = `<h3>${esc(t('channels'))}</h3><div class="people-row">${users.map((u) => `
      <a class="person-chip" href="#/profile/${esc(u.username)}">${avatarHtml(u, 44)}<span><b>${esc(u.name)}</b><small>@${esc(u.username)}${u.online ? ' · 🟢' : ''}</small></span></a>`).join('')}</div>`;
  } catch { strip.hidden = true; }
}

function renderChips() {
  const el = $('#categoryChips');
  el.hidden = state.mode !== 'home' || !!state.query;
  el.innerHTML = ['Alle', ...CATEGORIES].map((c) => `<button class="chip hover-glow ${state.category === c ? 'on' : ''}" data-cat="${esc(c)}">${esc(c === 'Alle' ? t('catAll') : c)}</button>`).join('');
}

function showFeed(mode) {
  state.mode = mode;
  const titles = { home: state.query ? `🔍 „${state.query}“` : t('recommended'), subs: t('subsTitle'), community: t('communityTitle'), history: t('historyTitle') };
  heading(titles[mode]);
  renderChips();
  if (mode === 'subs' || mode === 'history') {
    if (!store.me) {
      $('#feedGrid').innerHTML = emptyState('📺', t('emptySubs'), `<button class="ao-btn primary" data-action="login">${esc(t('login'))}</button>`);
      $('#feedMore').hidden = true;
      $('#peopleStrip').hidden = true;
      return;
    }
    if (mode === 'subs') loadSubsChannels(); else $('#peopleStrip').hidden = true;
  } else loadPeopleStrip();
  loadFeed(false);
}

// ── Trending-Ranking ──
async function showTrending() {
  const box = $('#trendingList');
  box.innerHTML = skeletonGrid(4);
  try {
    let { videos } = await api.get('/api/videos' + qs({ kind: 'media', sort: 'trending', limit: 30 }));
    if (!videos.length) ({ videos } = await api.get('/api/videos' + qs({ kind: 'media', sort: 'popular', limit: 30 })));
    if (!videos.length) { box.innerHTML = emptyState('🔥', t('emptyFeed')); return; }
    const max = Math.max(1, ...videos.map((v) => v.views));
    box.innerHTML = `<div class="trend-hero"><span class="trend-flames">🔥</span><div><h2>${esc(t('trendingTitle'))}</h2><p>${esc(t('views'))}</p></div><span class="trend-live"><i></i>LIVE</span></div>` +
      videos.map((v, rank) => {
        const strength = Math.max(4, Math.round((v.views / max) * 100));
        const cls = rank === 0 ? ' top t1' : rank === 1 ? ' top t2' : rank === 2 ? ' top t3' : '';
        return `<div class="trend-row${cls}" data-open-video="${esc(v.id)}" tabindex="0">
          <div class="trend-rank">${rank + 1}</div>
          <div class="trend-thumb">${thumbHtml(v, { showDuration: false })}</div>
          <div class="trend-main"><div class="trend-title">${esc(v.title)}</div><div class="trend-ch">${rank === 0 ? '👑 ' : ''}${esc(v.author.name)} · ${esc(v.category)}</div></div>
          <div class="trend-cat"><span>${esc(v.category)}</span></div>
          <div class="trend-strength"><div class="trend-shead"><span>TREND</span><span>${strength >= 70 ? '🔥🔥🔥' : strength >= 35 ? '🔥🔥' : '🔥'} ${strength}%</span></div><div class="trend-meter"><div class="trend-meter-fill" style="width:${strength}%"></div></div></div>
          <div class="trend-views"><b>${esc(viewsLabel(v.views))}</b></div>
        </div>`;
      }).join('');
  } catch (e) { box.innerHTML = emptyState('📡', e.message); }
}

export function initFeed() {
  registerView('home', { viewId: 'feed', show: () => showFeed('home') });
  registerView('subs', { viewId: 'feed', show: () => showFeed('subs') });
  registerView('community', { viewId: 'feed', show: () => showFeed('community') });
  registerView('history', { viewId: 'feed', show: () => showFeed('history') });
  registerView('trending', { show: showTrending });

  $('#categoryChips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-cat]');
    if (!chip) return;
    state.category = chip.dataset.cat;
    renderChips();
    loadFeed(false);
  });
  $('#feedMore').addEventListener('click', () => loadFeed(true));

  const search = $('#search');
  const runSearch = debounce(() => {
    state.query = search.value.trim();
    if (document.body.dataset.view !== 'home') go('#/');
    else showFeed('home');
  }, 350);
  search.addEventListener('input', runSearch);
  search.addEventListener('keydown', (e) => { if (e.key === 'Escape') { search.value = ''; runSearch(); } });

  // Klick auf eine Karte → Video oeffnen (Links in der Karte bleiben Links)
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-stop]')) return;
    const card = e.target.closest('[data-open-video]');
    if (card) go('#/video/' + encodeURIComponent(card.dataset.openVideo));
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const card = e.target.closest && e.target.closest('[data-open-video]');
    if (card) go('#/video/' + encodeURIComponent(card.dataset.openVideo));
  });

  store.on('me', () => { if (['home', 'subs', 'community', 'history'].includes(document.body.dataset.view)) showFeed(state.mode); });
}

export function reloadFeed() {
  if (['home', 'subs', 'community', 'history'].includes(document.body.dataset.view)) showFeed(state.mode);
  if (document.body.dataset.view === 'trending') showTrending();
}
