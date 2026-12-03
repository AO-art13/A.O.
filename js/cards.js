// ─────────────────────────────────────────────────────────────
//  Darstellung von Beitraegen (Karten, Listen, Zeilen)
// ─────────────────────────────────────────────────────────────
import { esc, fmtCount, fmtDuration, timeAgo, avatarHtml } from './util.js';
import { t } from './i18n.js';

const GRADIENTS = [['#1d4ed8', '#2563eb'], ['#4338ca', '#6366f1'], ['#6d28d9', '#9b6bff'], ['#0e7490', '#38bdf8'], ['#7c48e8', '#b79cff'], ['#15803d', '#22c55e']];
const grad = (id) => GRADIENTS[Math.abs([...String(id)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 0)) % GRADIENTS.length];

export function viewsLabel(n) {
  return `${fmtCount(n)} ${n === 1 ? t('viewsOne') : t('views')}`;
}

export function thumbHtml(v, { showDuration = true } = {}) {
  const [a, b] = grad(v.id);
  let inner;
  if (v.thumbnailUrl) inner = `<img src="${esc(v.thumbnailUrl)}" alt="" loading="lazy">`;
  else if (v.mediaType === 'audio') inner = '<span class="thumb-ic">🎵</span>';
  else inner = '<span class="thumb-ic">▶</span>';
  const badge = v.visibility !== 'public' ? `<span class="thumb-badge">${esc(v.visibility === 'private' ? '🔒 ' + t('privateVideo') : '🔗 ' + t('unlisted'))}</span>` : '';
  const dur = showDuration && v.duration ? `<span class="duration">${fmtDuration(v.duration)}</span>` : '';
  const play = v.mediaType === 'video' ? '<span class="thumb-play">▶</span>' : '';
  const kind = v.format === 'short' ? '<span class="thumb-kind">Short</span>' : v.kind === 'nasheed' ? '<span class="thumb-kind">Nasheed</span>' : '';
  return `<div class="thumb" style="--a:${a};--b:${b}">${inner}${play}${dur}${badge}${kind}</div>`;
}

export function videoCard(v, { feature = false } = {}) {
  return `<article class="yv hover-glow ${feature ? 'feature' : ''}" data-open-video="${esc(v.id)}" tabindex="0">
    ${thumbHtml(v)}
    <div class="vtext vtext-row">
      <a class="card-avatar" href="#/profile/${esc(v.author.username || v.author.id)}" data-stop>${avatarHtml(v.author, 36)}</a>
      <div class="vtext-main">
        <div class="title">${esc(v.title)}</div>
        <div class="meta"><a href="#/profile/${esc(v.author.username || v.author.id)}" data-stop class="meta-author">${esc(v.author.name)}</a></div>
        <div class="meta">${viewsLabel(v.views)} · ${esc(timeAgo(v.createdAt))}</div>
      </div>
    </div>
  </article>`;
}

export function compactRow(v) {
  return `<div class="suggested-item hover-glow" data-open-video="${esc(v.id)}" tabindex="0">
    <div class="suggested-thumb">${thumbHtml(v)}</div>
    <div class="suggested-info">
      <div class="sugg-title">${esc(v.title)}</div>
      <div class="muted sugg-meta">${esc(v.author.name)}</div>
      <div class="muted sugg-meta">${viewsLabel(v.views)} · ${esc(timeAgo(v.createdAt))}</div>
    </div>
  </div>`;
}

export function emptyState(icon, text, actionHtml = '') {
  return `<div class="ao-empty"><div class="ao-empty-ic">${icon}</div><p>${esc(text)}</p>${actionHtml}</div>`;
}

export function skeletonGrid(n = 6) {
  return Array.from({ length: n }, () => '<div class="yv skeleton"><div class="thumb"></div><div class="vtext"><div class="sk-line"></div><div class="sk-line short"></div></div></div>').join('');
}
