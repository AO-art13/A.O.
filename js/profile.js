// ─────────────────────────────────────────────────────────────
//  Profile: eigenes Profil & fremde Kanaele, Folgen, Nachricht,
//  Blockieren, Profil bearbeiten (Bild, Banner, Bio …)
// ─────────────────────────────────────────────────────────────
import { api, qs } from './api.js';
import { store } from './store.js';
import { t } from './i18n.js';
import { $, esc, fmtCount, fullDate, timeAgo, avatarHtml, toast, toastError, openModal, confirmDialog, showMenu, copyText } from './util.js';
import { registerView, go } from './nav.js';
import { videoCard, emptyState, skeletonGrid } from './cards.js';
import { requireLogin, sessionReady } from './auth.js';
import { uploadFile } from './upload.js';
import { openDm } from './chat.js';

let state = null; // { profile, relation, tab }

function headerHtml() {
  const { profile: p, relation: r } = state;
  const banner = p.bannerUrl ? `style="background-image:url('${esc(p.bannerUrl)}')"` : '';
  const status = p.online ? `<span class="online-pill">● ${esc(t('online'))}</span>` : p.lastSeenAt ? `<span class="muted">${esc(t('lastSeen', { t: timeAgo(p.lastSeenAt) }))}</span>` : '';
  const stats = p.stats;
  const actions = r.isSelf
    ? `<button class="ao-btn primary" data-p="edit">✏️ ${esc(t('editProfile'))}</button>
       <a class="ao-btn" href="#/studio">🎬 ${esc(t('studio'))}</a>
       <button class="ao-btn ghost icon" data-p="more" title="…">⋯</button>`
    : r.blocked
      ? `<button class="ao-btn" data-p="unblock">${esc(t('unblock'))}</button>`
      : `<button class="ao-btn ${r.following ? '' : 'primary'}" data-p="follow">${esc(t(r.following ? 'following' : 'follow'))}</button>
         <button class="ao-btn" data-p="message">💬 ${esc(t('message'))}</button>
         <button class="ao-btn ghost icon" data-p="more" title="…">⋯</button>`;
  return `
    <div class="channel-banner" ${banner}></div>
    <div class="channel-head">
      ${avatarHtml(p, 112, 'channel-avatar')}
      <div class="channel-info">
        <h1>${esc(p.name)}${p.verified ? ' <span class="verified">✓</span>' : ''}</h1>
        <div class="channel-sub">@${esc(p.username)} ${status}</div>
        <div class="channel-counts">
          <button data-p="followers"><b>${fmtCount(p.followersCount)}</b> ${esc(t('followers'))}</button>
          <button data-p="following"><b>${fmtCount(p.followingCount)}</b> ${esc(t('followingList'))}</button>
          ${stats ? `<span><b>${fmtCount(stats.videos)}</b> ${esc(t('videos'))}</span><span><b>${fmtCount(stats.nasheeds)}</b> ${esc(t('nasheeds'))}</span>
          <span><b>${fmtCount(stats.views)}</b> ${esc(t('views'))}</span><span class="ad-stat" title="${esc(t('adViewsTotal'))}">📺 <b>${fmtCount(stats.adViews)}</b> ${esc(t('adViewsTotal'))}</span>` : ''}
        </div>
        ${p.bio ? `<p class="channel-bio">${esc(p.bio)}</p>` : ''}
      </div>
      <div class="channel-actions">${actions}</div>
    </div>
    <nav class="channel-tabs">
      ${[['videos', t('videos')], ['shorts', 'Shorts'], ['nasheeds', t('nasheeds')], ['likes', t('likes')], ['about', t('about')]]
        .map(([k, l]) => `<button data-tab="${k}" class="${state.tab === k ? 'active' : ''}">${esc(l)}</button>`).join('')}
    </nav>
    <div id="channelTab" class="channel-tab"></div>`;
}

async function renderTab() {
  const box = $('#channelTab');
  const { profile: p, relation: r, tab } = state;
  if (r.blocked) { box.innerHTML = emptyState('🚫', t('blockedProfile')); return; }
  if (!r.canView && tab !== 'about') {
    box.innerHTML = emptyState('🔒', p.visibility === 'followers' ? t('followersOnlyProfile') : t('privateProfile'));
    return;
  }
  if (tab === 'about') {
    box.innerHTML = `<div class="about-card">
      ${p.bio ? `<h3>${esc(t('bio'))}</h3><p>${esc(p.bio).replace(/\n/g, '<br>')}</p>` : ''}
      <ul class="about-list">
        ${p.website ? `<li>🔗 <a href="${esc(p.website)}" target="_blank" rel="noopener nofollow">${esc(p.website.replace(/^https?:\/\//, ''))}</a></li>` : ''}
        ${p.location ? `<li>📍 ${esc(p.location)}</li>` : ''}
        <li>📅 ${esc(t('joined', { date: fullDate(p.createdAt) }))}</li>
        ${p.stats ? `<li>👁 ${fmtCount(p.stats.views)} ${esc(t('totalViews'))}</li><li>📺 ${fmtCount(p.stats.adViews)} ${esc(t('adViewsTotal'))}</li>` : ''}
      </ul></div>`;
    return;
  }
  box.innerHTML = `<div class="ygrid">${skeletonGrid(6)}</div>`;
  try {
    let videos;
    if (tab === 'likes') {
      const res = await api.get(`/api/users/${p.id}/likes`);
      if (res.hidden) { box.innerHTML = emptyState('🔒', t('likesHidden')); return; }
      videos = res.videos;
    } else {
      const params = { author: p.id, limit: 60, includeAll: r.isSelf ? '1' : undefined };
      if (tab === 'videos') { params.kind = 'media'; params.format = 'standard'; }
      if (tab === 'shorts') { params.kind = 'video'; params.format = 'short'; }
      if (tab === 'nasheeds') params.kind = 'nasheed';
      videos = (await api.get('/api/videos' + qs(params))).videos;
    }
    if (!videos.length) {
      box.innerHTML = emptyState('🎬', t('noVideosYet'), r.isSelf && tab !== 'likes' ? `<button class="ao-btn primary" data-action="${tab === 'nasheeds' ? 'upload-nasheed' : 'create-post'}">＋ ${esc(t('createPost'))}</button>` : '');
      return;
    }
    box.innerHTML = `<div class="ygrid">${videos.map((v) => videoCard(v)).join('')}</div>`;
  } catch (e) { box.innerHTML = emptyState('📡', e.message); }
}

async function showProfile(args) {
  const view = $('#profileView');
  let key = (args[0] || 'me').replace(/^@/, '');
  if (key === 'me') {
    await sessionReady();
    if (!store.me) { view.innerHTML = emptyState('👤', t('loginRequired'), `<button class="ao-btn primary" data-action="login">${esc(t('login'))}</button>`); return; }
    key = store.me.username;
  }
  const tab = ['videos', 'shorts', 'nasheeds', 'likes', 'about'].includes(args[1]) ? args[1] : 'videos';
  if (!state || state.key !== key) view.innerHTML = '<div class="ao-center"><span class="ao-spinner"></span></div>';
  try {
    const data = await api.get('/api/users/' + encodeURIComponent(key));
    state = { ...data, key, tab };
    view.innerHTML = headerHtml();
    document.title = `${data.profile.name} – A.O.`;
    renderTab();
  } catch (e) {
    state = null;
    view.innerHTML = emptyState('🔍', e.message);
  }
}

async function followToggle() {
  requireLogin(async () => {
    const { profile: p, relation: r } = state;
    try {
      const res = r.following ? await api.del(`/api/users/${p.id}/follow`) : await api.post(`/api/users/${p.id}/follow`);
      r.following = res.following;
      p.followersCount = res.followersCount;
      const tab = state.tab;
      $('#profileView').innerHTML = headerHtml();
      state.tab = tab;
      renderTab();
    } catch (e) { toastError(e); }
  });
}

async function blockToggle(block) {
  const { profile: p } = state;
  if (block && !(await confirmDialog({ title: t('block'), message: `${p.name} (@${p.username})`, confirmText: t('block'), danger: true }))) return;
  try {
    if (block) await api.post(`/api/users/${p.id}/block`); else await api.del(`/api/users/${p.id}/block`);
    const ids = new Set(store.me.blockedIds || []);
    if (block) ids.add(p.id); else ids.delete(p.id);
    store.updateMe({ blockedIds: [...ids] });
    showProfile([p.username, state.tab]);
  } catch (e) { toastError(e); }
}

async function showFollowList(which) {
  const { profile: p } = state;
  const m = openModal({ title: which === 'followers' ? t('followers') : t('followingList'), html: '<div class="ao-center"><span class="ao-spinner"></span></div>' });
  try {
    const { users } = await api.get(`/api/users/${p.id}/${which}`);
    m.body.innerHTML = users.length ? `<div class="people-list">${users.map((u) => `
      <a class="people-item" href="#/profile/${esc(u.username)}">${avatarHtml(u, 40)}<span><b>${esc(u.name)}</b><small>@${esc(u.username)}${u.online ? ' · 🟢' : ''}</small></span></a>`).join('')}</div>`
      : `<p class="muted">${esc(t('noPeople'))}</p>`;
    m.body.addEventListener('click', (e) => { if (e.target.closest('a')) m.close(); });
  } catch (e) { m.body.innerHTML = `<p class="muted">${esc(e.message)}</p>`; }
}

// ── Profil bearbeiten ──
export function openProfileEditor() {
  requireLogin(() => {
    const me = store.me;
    const pending = { avatar: undefined, banner: undefined };
    const m = openModal({
      title: t('editProfile'),
      wide: true,
      html: `<form class="profile-edit" novalidate>
        <div class="pe-banner" data-banner style="${me.bannerUrl ? `background-image:url('${esc(me.bannerUrl)}')` : ''}">
          <label class="ao-btn small">🖼️ ${esc(t('changeBanner'))}<input type="file" accept="image/*" hidden data-file="banner"></label>
          ${me.bannerUrl ? `<button type="button" class="ao-btn small ghost" data-remove="banner">✕</button>` : ''}
        </div>
        <div class="pe-avatar-row">
          <div data-avatar>${avatarHtml(me, 96)}</div>
          <div class="pe-avatar-actions">
            <label class="ao-btn small">📷 ${esc(t('changeAvatar'))}<input type="file" accept="image/*" hidden data-file="avatar"></label>
            ${me.avatarUrl ? `<button type="button" class="ao-btn small ghost" data-remove="avatar">${esc(t('removeImage'))}</button>` : ''}
          </div>
        </div>
        <div class="ao-grid2">
          <div><label class="ao-label">${esc(t('name'))}</label><input class="ao-input" name="name" maxlength="60" value="${esc(me.name)}"></div>
          <div><label class="ao-label">${esc(t('username'))}</label><div class="ao-input-prefix"><span>@</span><input class="ao-input" name="username" maxlength="24" value="${esc(me.username)}"></div></div>
        </div>
        <label class="ao-label">${esc(t('bio'))}</label>
        <textarea class="ao-input" name="bio" rows="4" maxlength="500">${esc(me.bio || '')}</textarea>
        <div class="ao-grid2">
          <div><label class="ao-label">${esc(t('website'))}</label><input class="ao-input" name="website" maxlength="200" placeholder="https://" value="${esc(me.website || '')}"></div>
          <div><label class="ao-label">${esc(t('location'))}</label><input class="ao-input" name="location" maxlength="80" value="${esc(me.location || '')}"></div>
        </div>
        <div class="upload-progress" hidden><div class="upload-bar"><i></i></div><span></span></div>
        <div class="ao-dialog-actions"><button type="button" class="ao-btn ghost" data-cancel>${esc(t('cancel'))}</button><button type="submit" class="ao-btn primary">${esc(t('save'))}</button></div>
      </form>`
    });
    const root = m.body;
    root.querySelectorAll('[data-file]').forEach((inp) => inp.addEventListener('change', () => {
      const f = inp.files[0];
      if (!f) return;
      if (!f.type.startsWith('image/')) { toast(t('unsupportedFile'), 'error'); return; }
      pending[inp.dataset.file] = f;
      const url = URL.createObjectURL(f);
      if (inp.dataset.file === 'banner') root.querySelector('[data-banner]').style.backgroundImage = `url('${url}')`;
      else root.querySelector('[data-avatar]').innerHTML = avatarHtml({ ...me, avatarUrl: url }, 96);
    }));
    root.querySelectorAll('[data-remove]').forEach((b) => b.addEventListener('click', () => {
      pending[b.dataset.remove] = null;
      if (b.dataset.remove === 'banner') root.querySelector('[data-banner]').style.backgroundImage = '';
      else root.querySelector('[data-avatar]').innerHTML = avatarHtml({ ...me, avatarUrl: '' }, 96);
      b.remove();
    }));
    root.querySelector('[data-cancel]').addEventListener('click', () => m.close());
    root.querySelector('form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const body = Object.fromEntries(new FormData(e.target));
      const btn = e.target.querySelector('[type=submit]');
      btn.disabled = true;
      const prog = root.querySelector('.upload-progress');
      try {
        for (const field of ['avatar', 'banner']) {
          if (pending[field] === null) body[field] = null;
          else if (pending[field]) {
            prog.hidden = false;
            body[field] = await uploadFile(pending[field], 'image', (p) => {
              prog.querySelector('i').style.width = p + '%';
              prog.querySelector('span').textContent = t('uploadProgress', { p });
            });
          }
        }
        const { user } = await api.patch('/api/users/me', body);
        store.setMe(user);
        m.close();
        toast(t('saved'), 'success');
        if (document.body.dataset.view === 'profile') go('#/profile/' + user.username);
      } catch (err) { toastError(err); btn.disabled = false; prog.hidden = true; }
    });
  });
}

export function initProfile() {
  registerView('profile', { show: showProfile });
  $('#profileView').addEventListener('click', (e) => {
    const tab = e.target.closest('[data-tab]');
    if (tab && state) { go(`#/profile/${state.profile.username}/${tab.dataset.tab}`); return; }
    const btn = e.target.closest('[data-p]');
    if (!btn || !state) return;
    const { profile: p, relation: r } = state;
    switch (btn.dataset.p) {
      case 'edit': openProfileEditor(); break;
      case 'follow': followToggle(); break;
      case 'unblock': blockToggle(false); break;
      case 'message': requireLogin(() => openDm(p.id)); break;
      case 'followers': case 'following': showFollowList(btn.dataset.p); break;
      case 'more': {
        const link = location.origin + location.pathname + '#/profile/' + p.username;
        const items = [{ icon: '🔗', label: t('share'), action: () => copyText(link) }];
        if (r.isSelf) items.push({ icon: '⚙️', label: t('settings'), action: () => go('#/settings') });
        else {
          items.push({ sep: true }, { icon: '🚫', label: t('block'), danger: true, action: () => requireLogin(() => blockToggle(true)) },
            { icon: '🚩', label: t('report'), action: () => toast(t('reportThanks'), 'success') });
        }
        showMenu(btn, items);
        break;
      }
      default: break;
    }
  });
  const refresh = () => { if (document.body.dataset.view === 'profile' && state) showProfile([state.profile.username, state.tab]); };
  store.on('video-updated', refresh);
  store.on('video-deleted', refresh);
  store.on('me', () => { if (document.body.dataset.view === 'profile') showProfile([state ? state.key : 'me', state ? state.tab : 'videos']); });
}

