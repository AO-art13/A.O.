// ─────────────────────────────────────────────────────────────
//  Beitrag erstellen (Upload) · Beitrag bearbeiten · Studio-Uebersicht
// ─────────────────────────────────────────────────────────────
import { api } from './api.js';
import { store } from './store.js';
import { t } from './i18n.js';
import { $, esc, fmtCount, fmtDuration, fullDate, toast, toastError, openModal, confirmDialog, debounce } from './util.js';
import { CATEGORIES } from './config.js';
import { registerView, go } from './nav.js';
import { uploadFile, kindOfFile, readMediaInfo, captureFrame, blobToFile } from './upload.js';
import { requireLogin, sessionReady } from './auth.js';
import { thumbHtml, emptyState } from './cards.js';

const categoryOptions = (selected) => CATEGORIES.map((c) => `<option value="${esc(c)}" ${c === selected ? 'selected' : ''}>${esc(c)}</option>`).join('');
const visibilityOptions = (selected) => [['public', t('public')], ['unlisted', t('unlisted')], ['private', t('privateVideo')]]
  .map(([v, l]) => `<option value="${v}" ${v === selected ? 'selected' : ''}>${esc(l)}</option>`).join('');

function fieldsHtml(v, { isNasheed }) {
  return `
    <label class="ao-label">${esc(t('title'))} *</label>
    <input class="ao-input" name="title" maxlength="120" value="${esc(v.title || '')}" required>
    <label class="ao-label">${esc(t('description'))}</label>
    <textarea class="ao-input" name="description" rows="4" maxlength="5000">${esc(v.description || '')}</textarea>
    <div class="ao-grid2">
      <div><label class="ao-label">${esc(t('category'))}</label><select class="ao-input" name="category">${categoryOptions(v.category || (isNasheed ? 'Nasheed' : 'Community'))}</select></div>
      <div><label class="ao-label">${esc(t('visibility'))}</label><select class="ao-input" name="visibility">${visibilityOptions(v.visibility || 'public')}</select></div>
    </div>
    <label class="ao-label">${esc(t('tags'))}</label>
    <input class="ao-input" name="tags" maxlength="300" value="${esc((v.tags || []).join(', '))}">
    ${isNasheed ? '' : `<label class="ao-label">${esc(t('format'))}</label>
    <div class="ao-seg" data-seg="format">
      <button type="button" data-val="standard" class="${v.format !== 'short' ? 'on' : ''}">📺 ${esc(t('formatStandard'))}</button>
      <button type="button" data-val="short" class="${v.format === 'short' ? 'on' : ''}">📱 ${esc(t('formatShort'))}</button>
    </div>`}
    <label class="ao-check"><input type="checkbox" name="commentsEnabled" ${v.commentsEnabled !== false ? 'checked' : ''}> ${esc(t('allowComments'))}</label>`;
}

function readFields(form) {
  const fd = new FormData(form);
  const seg = form.querySelector('[data-seg="format"] .on');
  return {
    title: String(fd.get('title') || '').trim(),
    description: String(fd.get('description') || '').trim(),
    category: fd.get('category'),
    visibility: fd.get('visibility'),
    tags: String(fd.get('tags') || ''),
    format: seg ? seg.dataset.val : undefined,
    commentsEnabled: !!fd.get('commentsEnabled')
  };
}

function bindSegments(root) {
  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-seg] button');
    if (!b) return;
    b.parentElement.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
    root.dispatchEvent(new CustomEvent('segchange', { detail: { seg: b.parentElement.dataset.seg, val: b.dataset.val } }));
  });
}

// Bild-aus-Video-Auswahl (Schieberegler mit Live-Vorschau)
function thumbPicker(container, videoSrc, duration, onPick) {
  container.innerHTML = `
    <div class="thumb-pick">
      <div class="thumb-pick-preview"><span class="muted">${esc(t('loading'))}</span></div>
      <input type="range" min="0" max="${Math.max(1, Math.floor(duration || 1))}" step="0.5" value="${Math.min(1, duration || 1)}">
      <div class="thumb-pick-row"><span class="muted" data-sec>${esc(t('second'))} 1</span>
        <label class="ao-btn small">🖼️ ${esc(t('thumbUpload'))}<input type="file" accept="image/*" hidden></label></div>
    </div>`;
  const prev = container.querySelector('.thumb-pick-preview');
  const range = container.querySelector('input[type=range]');
  const sec = container.querySelector('[data-sec]');
  let lastUrl = null;
  const show = (blob) => {
    if (lastUrl) URL.revokeObjectURL(lastUrl);
    lastUrl = URL.createObjectURL(blob);
    prev.innerHTML = `<img src="${lastUrl}" alt="">`;
  };
  const grab = debounce(async () => {
    sec.textContent = `${t('second')} ${range.value}`;
    const blob = await captureFrame(videoSrc, parseFloat(range.value));
    if (blob) { show(blob); onPick(blob, 'frame'); } else prev.innerHTML = '<span class="muted">—</span>';
  }, 250);
  range.addEventListener('input', grab);
  container.querySelector('input[type=file]').addEventListener('change', (e) => {
    const f = e.target.files[0];
    if (!f) return;
    show(f);
    onPick(f, 'upload');
  });
  if (videoSrc) grab();
}

// ── Neuer Beitrag ──
export function openComposer({ preset } = {}) {
  requireLogin(() => composer(preset));
}

function composer(preset) {
  let file = null, kind = null, info = null, thumbBlob = null, objectUrl = null, busy = false;
  const accept = preset === 'nasheed' ? 'audio/*,.mp3,.m4a,.wav,.ogg' : 'video/*,image/*,audio/*';
  const m = openModal({
    title: preset === 'nasheed' ? t('uploadNasheed') : t('newPost'),
    wide: true,
    className: 'composer-modal',
    html: `<form class="composer-grid" novalidate>
      <div class="composer-left">
        <label class="drop-zone" data-drop><input type="file" accept="${accept}" hidden><span class="drop-ic">⬆️</span><b>${esc(t('dropHere'))}</b><small class="muted">MP4 · MOV · WEBM · JPG · PNG · MP3 · M4A</small></label>
        <div class="composer-preview" hidden></div>
        <div class="composer-thumb" hidden><h4>${esc(t('thumbnail'))}</h4><div data-thumb></div></div>
      </div>
      <div class="composer-right">
        <div data-fields>${fieldsHtml({}, { isNasheed: preset === 'nasheed' })}</div>
        <div class="upload-progress" hidden><div class="upload-bar"><i></i></div><span></span></div>
        <div class="ao-dialog-actions"><button type="button" class="ao-btn ghost" data-cancel>${esc(t('cancel'))}</button>
          <button type="submit" class="ao-btn primary" data-submit disabled>🚀 ${esc(t('publish'))}</button></div>
      </div></form>`,
    onClose: () => { if (objectUrl) URL.revokeObjectURL(objectUrl); }
  });
  const root = m.body;
  const form = root.querySelector('form');
  const drop = root.querySelector('[data-drop]');
  const fileInput = drop.querySelector('input');
  bindSegments(root);

  const setFile = async (f) => {
    const k = kindOfFile(f);
    if (!k || (preset === 'nasheed' && k !== 'audio')) { toast(t('unsupportedFile'), 'error'); return; }
    file = f; kind = k; thumbBlob = null;
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = URL.createObjectURL(f);
    info = await readMediaInfo(f);
    const prev = root.querySelector('.composer-preview');
    prev.hidden = false;
    drop.classList.add('small');
    prev.innerHTML = k === 'video' ? `<video src="${objectUrl}" controls muted playsinline></video>`
      : k === 'image' ? `<img src="${objectUrl}" alt="">` : `<div class="audio-file">🎵 <b>${esc(f.name)}</b><audio src="${objectUrl}" controls></audio></div>`;
    const titleInput = form.querySelector('[name=title]');
    if (!titleInput.value) titleInput.value = f.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').slice(0, 120);
    // Hochkant-Videos automatisch als Short vorschlagen
    if (k === 'video' && info.height > info.width) {
      root.querySelectorAll('[data-seg="format"] button').forEach((b) => b.classList.toggle('on', b.dataset.val === 'short'));
    }
    const fmt = root.querySelector('[data-seg="format"]');
    if (fmt) { fmt.hidden = k !== 'video'; fmt.previousElementSibling.hidden = k !== 'video'; }
    if (k === 'audio') form.querySelector('[name=category]').value = 'Nasheed';
    const thumbBox = root.querySelector('.composer-thumb');
    if (k === 'video') {
      thumbBox.hidden = false;
      thumbPicker(thumbBox.querySelector('[data-thumb]'), objectUrl, info.duration, (b) => { thumbBlob = b; });
    } else if (k === 'audio') {
      thumbBox.hidden = false;
      thumbBox.querySelector('h4').textContent = t('coverOptional');
      thumbPicker(thumbBox.querySelector('[data-thumb]'), null, 0, (b) => { thumbBlob = b; });
      thumbBox.querySelector('.thumb-pick-preview').innerHTML = '🎵';
      thumbBox.querySelector('input[type=range]').hidden = true;
      thumbBox.querySelector('[data-sec]').hidden = true;
    } else thumbBox.hidden = true;
    root.querySelector('[data-submit]').disabled = false;
  };

  fileInput.addEventListener('change', () => { if (fileInput.files[0]) setFile(fileInput.files[0]); });
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f) setFile(f); });
  root.querySelector('[data-cancel]').addEventListener('click', () => { if (!busy) m.close(); });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy || !file) return;
    const fields = readFields(form);
    if (!fields.title) { toast(t('titleRequired'), 'error'); form.querySelector('[name=title]').focus(); return; }
    busy = true;
    const progress = root.querySelector('.upload-progress');
    const bar = progress.querySelector('i');
    const label = progress.querySelector('span');
    progress.hidden = false;
    root.querySelector('[data-submit]').disabled = true;
    root.querySelector('[data-submit]').textContent = t('publishing');
    try {
      const media = await uploadFile(file, kind, (p) => { bar.style.width = p + '%'; label.textContent = t('uploadProgress', { p }); });
      media.duration = media.duration || info.duration;
      media.width = media.width || info.width;
      media.height = media.height || info.height;
      let thumbnail = null;
      if (thumbBlob) {
        label.textContent = t('thumbnail') + ' …';
        thumbnail = await uploadFile(blobToFile(thumbBlob, 'thumb.jpg'), 'image');
      }
      const body = { ...fields, kind: kind === 'audio' ? 'nasheed' : kind, media, thumbnail };
      if (kind !== 'video') delete body.format;
      const { video } = await api.post('/api/videos', body);
      m.close();
      toast(t('published'), 'success');
      store.emit('video-published', video);
      go('#/video/' + video.id);
    } catch (err) {
      toastError(err);
      busy = false;
      progress.hidden = true;
      root.querySelector('[data-submit]').disabled = false;
      root.querySelector('[data-submit]').textContent = '🚀 ' + t('publish');
    }
  });
}

// ── Bestehenden Beitrag bearbeiten (wie YouTube Studio) ──
export function openVideoEditor(video, onSaved) {
  let thumbBlob = null, thumbReset = false, busy = false;
  const isNasheed = video.kind === 'nasheed';
  const m = openModal({
    title: t('editVideo'),
    wide: true,
    className: 'composer-modal',
    html: `<form class="composer-grid" novalidate>
      <div class="composer-left">
        <div class="composer-preview">${thumbHtml(video)}</div>
        <div class="edit-stats">
          <div><b>${fmtCount(video.views)}</b><span>${esc(t('views'))}</span></div>
          <div><b>${fmtCount(video.likes)}</b><span>👍</span></div>
          <div><b>${fmtCount(video.dislikes)}</b><span>👎</span></div>
          <div><b>${fmtCount(video.comments)}</b><span>💬</span></div>
          <div><b>${fmtCount(video.adViews)}</b><span>📺 ${esc(t('adViewsTotal'))}</span></div>
        </div>
        ${video.mediaType === 'image' ? '' : `<div class="composer-thumb"><h4>${esc(isNasheed ? t('coverOptional') : t('thumbnail'))}</h4><div data-thumb></div>
          <button type="button" class="ao-btn small ghost" data-reset-thumb>↺ ${esc(t('removeImage'))}</button></div>`}
        <p class="muted small">${esc(fullDate(video.createdAt))} · ${video.duration ? fmtDuration(video.duration) : ''}</p>
      </div>
      <div class="composer-right">
        ${fieldsHtml(video, { isNasheed: isNasheed || video.mediaType !== 'video' })}
        <div class="ao-dialog-actions spread">
          <button type="button" class="ao-btn danger ghost" data-delete>🗑 ${esc(t('deleteVideo'))}</button>
          <span><button type="button" class="ao-btn ghost" data-cancel>${esc(t('cancel'))}</button>
          <button type="submit" class="ao-btn primary">${esc(t('save'))}</button></span>
        </div>
      </div></form>`
  });
  const root = m.body;
  bindSegments(root);
  const thumbBox = root.querySelector('[data-thumb]');
  if (thumbBox) {
    thumbPicker(thumbBox, video.mediaType === 'video' ? video.mediaUrl : null, video.duration, (b) => { thumbBlob = b; thumbReset = false; });
    if (video.mediaType !== 'video') { thumbBox.querySelector('input[type=range]').hidden = true; thumbBox.querySelector('[data-sec]').hidden = true; }
    const prev = thumbBox.querySelector('.thumb-pick-preview');
    prev.innerHTML = video.thumbnailUrl ? `<img src="${esc(video.thumbnailUrl)}" alt="">` : '🎵';
    root.querySelector('[data-reset-thumb]').addEventListener('click', () => { thumbBlob = null; thumbReset = true; prev.innerHTML = '<span class="muted">—</span>'; });
  }
  root.querySelector('[data-cancel]').addEventListener('click', () => m.close());
  root.querySelector('[data-delete]').addEventListener('click', async () => {
    if (await deleteVideo(video)) { m.close(); if (onSaved) onSaved(null); }
  });
  root.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    const fields = readFields(e.target);
    if (!fields.title) { toast(t('titleRequired'), 'error'); return; }
    busy = true;
    try {
      if (thumbBlob) fields.thumbnail = await uploadFile(blobToFile(thumbBlob, 'thumb.jpg'), 'image');
      else if (thumbReset) fields.thumbnail = null;
      if (video.mediaType !== 'video') delete fields.format;
      const { video: updated } = await api.patch('/api/videos/' + video.id, fields);
      toast(t('videoUpdated'), 'success');
      m.close();
      store.emit('video-updated', updated);
      if (onSaved) onSaved(updated);
    } catch (err) { toastError(err); busy = false; }
  });
}

export async function deleteVideo(video) {
  const ok = await confirmDialog({ title: t('deleteVideo'), message: t('deleteVideoConfirm', { title: video.title }), confirmText: t('delete'), danger: true });
  if (!ok) return false;
  try {
    await api.del('/api/videos/' + video.id);
    toast(t('videoDeleted'), 'success');
    store.emit('video-deleted', video);
    return true;
  } catch (e) { toastError(e); return false; }
}

// ── Studio-Seite ──
const studioState = { filter: 'all', q: '', list: [] };

function studioRows() {
  const q = studioState.q.toLowerCase();
  const list = studioState.list.filter((v) => {
    if (studioState.filter === 'video' && !(v.kind === 'video' && v.format === 'standard')) return false;
    if (studioState.filter === 'short' && v.format !== 'short') return false;
    if (studioState.filter === 'image' && v.kind !== 'image') return false;
    if (studioState.filter === 'nasheed' && v.kind !== 'nasheed') return false;
    return !q || (v.title + ' ' + v.tags.join(' ') + ' ' + v.category).toLowerCase().includes(q);
  });
  if (!list.length) return emptyState('🎬', studioState.list.length ? t('emptySearch') : t('studioEmpty'), studioState.list.length ? '' : `<button class="ao-btn primary" data-action="create-post">＋ ${esc(t('createPost'))}</button>`);
  return `<div class="studio-table">
    <div class="studio-head"><span>${esc(t('videos'))}</span><span>${esc(t('visibility'))}</span><span>${esc(t('date'))}</span><span>${esc(t('views'))}</span><span>👍</span><span>💬</span><span>📺</span><span></span></div>
    ${list.map((v) => `<div class="studio-row" data-sid="${esc(v.id)}">
      <div class="studio-video"><div class="studio-thumb">${thumbHtml(v)}</div><div><b>${esc(v.title)}</b><small class="muted">${esc(v.description.slice(0, 90) || t('noDescription'))}</small></div></div>
      <span class="vis-pill ${v.visibility}">${esc(v.visibility === 'public' ? t('public') : v.visibility === 'unlisted' ? t('unlisted') : t('privateVideo'))}</span>
      <span class="muted">${esc(fullDate(v.createdAt))}</span>
      <span>${fmtCount(v.views)}</span><span>${fmtCount(v.likes)}</span><span>${fmtCount(v.comments)}</span><span>${fmtCount(v.adViews)}</span>
      <span class="studio-actions">
        <button class="ao-icon-btn" data-s="open" title="${esc(t('open'))}">▶</button>
        <button class="ao-icon-btn" data-s="edit" title="${esc(t('edit'))}">✏️</button>
        <button class="ao-icon-btn danger" data-s="delete" title="${esc(t('delete'))}">🗑</button>
      </span></div>`).join('')}
  </div>`;
}

function renderStudio() {
  const totals = studioState.list.reduce((a, v) => ({ views: a.views + v.views, likes: a.likes + v.likes, comments: a.comments + v.comments, ad: a.ad + v.adViews }), { views: 0, likes: 0, comments: 0, ad: 0 });
  $('#studioView').innerHTML = `
    <div class="page-head"><div><h1>🎬 ${esc(t('studioTitle'))}</h1><p class="muted">${esc(t('studioSub'))}</p></div>
      <button class="ao-btn primary" data-action="create-post">＋ ${esc(t('createPost'))}</button></div>
    <div class="stat-cards">
      <div class="stat-card"><b>${fmtCount(studioState.list.length)}</b><span>${esc(t('videos'))}</span></div>
      <div class="stat-card"><b>${fmtCount(totals.views)}</b><span>${esc(t('totalViews'))}</span></div>
      <div class="stat-card"><b>${fmtCount(totals.likes)}</b><span>👍 ${esc(t('likes'))}</span></div>
      <div class="stat-card"><b>${fmtCount(totals.comments)}</b><span>💬 ${esc(t('comments'))}</span></div>
      <div class="stat-card accent"><b>${fmtCount(totals.ad)}</b><span>📺 ${esc(t('adViewsTotal'))}</span></div>
    </div>
    <div class="lib-toolbar">
      <div class="lib-chips">${[['all', t('filterAll')], ['video', t('videos')], ['short', 'Shorts'], ['image', '🖼️'], ['nasheed', t('nasheeds')]].map(([k, l]) => `<button class="lib-chip ${studioState.filter === k ? 'active' : ''}" data-sf="${k}">${esc(l)}</button>`).join('')}</div>
      <div class="lib-search"><input id="studioSearch" placeholder="🔍 ${esc(t('studioSearch'))}" value="${esc(studioState.q)}"></div>
    </div>
    <div id="studioList">${studioRows()}</div>`;
}

async function showStudio() {
  await sessionReady();
  if (!store.me) {
    $('#studioView').innerHTML = emptyState('🔒', t('loginRequired'), `<button class="ao-btn primary" data-action="login">${esc(t('login'))}</button>`);
    return;
  }
  $('#studioView').innerHTML = `<div class="ao-center"><span class="ao-spinner"></span></div>`;
  try {
    studioState.list = (await api.get('/api/studio/videos')).videos;
    renderStudio();
  } catch (e) { $('#studioView').innerHTML = emptyState('📡', e.message); }
}

export function initStudio() {
  registerView('studio', { show: showStudio });
  const view = $('#studioView');
  view.addEventListener('click', async (e) => {
    const chip = e.target.closest('[data-sf]');
    if (chip) { studioState.filter = chip.dataset.sf; renderStudio(); return; }
    const btn = e.target.closest('[data-s]');
    if (!btn) return;
    const v = studioState.list.find((x) => x.id === btn.closest('[data-sid]').dataset.sid);
    if (!v) return;
    if (btn.dataset.s === 'open') go('#/video/' + v.id);
    if (btn.dataset.s === 'edit') openVideoEditor(v);
    if (btn.dataset.s === 'delete') deleteVideo(v);
  });
  view.addEventListener('input', (e) => {
    if (e.target.id !== 'studioSearch') return;
    studioState.q = e.target.value;
    $('#studioList').innerHTML = studioRows();
  });
  const refresh = () => { if (document.body.dataset.view === 'studio') showStudio(); };
  store.on('video-updated', refresh);
  store.on('video-deleted', refresh);
  store.on('video-published', refresh);
  store.on('me', refresh);
}
