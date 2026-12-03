// ─────────────────────────────────────────────────────────────
//  Allgemeine Hilfen: DOM, Formatierung, Toasts, Dialoge, Menues
// ─────────────────────────────────────────────────────────────
import { t, lang } from './i18n.js';

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

export function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function debounce(fn, ms) {
  let timer;
  return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Formatierung ──
export function fmtCount(n) {
  n = Number(n) || 0;
  const de = lang() === 'de';
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace('.', de ? ',' : '.') + (de ? ' Mio.' : 'M');
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace('.', de ? ',' : '.') + (de ? ' Tsd.' : 'K');
  return String(n);
}

export function fmtDuration(sec) {
  sec = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const pad = (x) => String(x).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function timeAgo(iso) {
  if (!iso) return '';
  const diff = (Date.now() - Date.parse(iso)) / 1000;
  const de = lang() === 'de';
  const units = [[31536000, de ? 'Jahr' : 'year', de ? 'Jahren' : 'years'], [2592000, de ? 'Monat' : 'month', de ? 'Monaten' : 'months'],
    [604800, de ? 'Woche' : 'week', de ? 'Wochen' : 'weeks'], [86400, de ? 'Tag' : 'day', de ? 'Tagen' : 'days'],
    [3600, de ? 'Stunde' : 'hour', de ? 'Stunden' : 'hours'], [60, de ? 'Minute' : 'minute', de ? 'Minuten' : 'minutes']];
  for (const [s, one, many] of units) {
    const n = Math.floor(diff / s);
    if (n >= 1) return de ? `vor ${n} ${n === 1 ? one : many}` : `${n} ${n === 1 ? one : many} ago`;
  }
  return de ? 'gerade eben' : 'just now';
}

export function clockTime(iso) {
  const d = new Date(iso);
  return d.toLocaleTimeString(lang() === 'de' ? 'de-DE' : 'en-GB', { hour: '2-digit', minute: '2-digit' });
}

export function dayLabel(iso) {
  const d = new Date(iso);
  const today = new Date();
  const y = new Date(); y.setDate(y.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return t('today');
  if (d.toDateString() === y.toDateString()) return t('yesterday');
  return d.toLocaleDateString(lang() === 'de' ? 'de-DE' : 'en-GB', { day: '2-digit', month: 'long', year: 'numeric' });
}

export function fullDate(iso) {
  return new Date(iso).toLocaleDateString(lang() === 'de' ? 'de-DE' : 'en-GB', { day: '2-digit', month: 'long', year: 'numeric' });
}

export function initials(name) {
  const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
  return ((parts[0] || '?')[0] + (parts[1] ? parts[1][0] : '')).toUpperCase();
}

const AVATAR_COLORS = ['#7C48E8', '#2563EB', '#16A34A', '#DB2777', '#EA580C', '#0891B2', '#9333EA', '#C62828'];
export function avatarHtml(user, size = 36, extraClass = '') {
  const u = user || {};
  const color = AVATAR_COLORS[Math.abs(hashCode(u.id || u.name || '')) % AVATAR_COLORS.length];
  const inner = u.avatarUrl
    ? `<img src="${esc(u.avatarUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
    : `<span>${esc(initials(u.name))}</span>`;
  return `<span class="ao-avatar ${extraClass}" style="--size:${size}px;--avc:${color}">${inner}</span>`;
}

function hashCode(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return h;
}

// ── Anonymer Zuschauer-Schluessel (fuer Aufrufe ohne Anmeldung) ──
export function viewerKey() {
  try {
    let k = localStorage.getItem('ao_viewer_key');
    if (!k) { k = crypto.getRandomValues(new Uint32Array(4)).join('-'); localStorage.setItem('ao_viewer_key', k); }
    return k;
  } catch { return 'nostorage'; }
}

// ── Toast-Meldungen ──
export function toast(message, type = 'info', ms = 3800) {
  let host = $('#toastHost');
  if (!host) { host = document.createElement('div'); host.id = 'toastHost'; host.className = 'toast-host'; document.body.appendChild(host); }
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.setAttribute('role', type === 'error' ? 'alert' : 'status');
  el.innerHTML = `<span class="toast-ic">${type === 'error' ? '⚠️' : type === 'success' ? '✅' : 'ℹ️'}</span><span>${esc(message)}</span>`;
  host.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  setTimeout(() => { el.classList.remove('show'); setTimeout(() => el.remove(), 300); }, ms);
}

export function toastError(err) {
  toast((err && err.message) || t('errorGeneric'), 'error', 5200);
}

// ── Modale Dialoge (ersetzen alert/confirm/prompt) ──
let modalStack = [];

export function openModal({ title = '', html = '', wide = false, onClose, className = '' } = {}) {
  const wrap = document.createElement('div');
  wrap.className = 'ao-modal-backdrop';
  wrap.innerHTML = `
    <div class="ao-modal ${wide ? 'wide' : ''} ${className}" role="dialog" aria-modal="true">
      <div class="ao-modal-head"><h3>${esc(title)}</h3><button type="button" class="ao-icon-btn" data-close aria-label="${esc(t('close'))}">✕</button></div>
      <div class="ao-modal-body">${html}</div>
    </div>`;
  document.body.appendChild(wrap);
  const entry = { wrap, onClose };
  modalStack.push(entry);
  const close = () => {
    if (!wrap.isConnected) return;
    wrap.classList.remove('show');
    setTimeout(() => wrap.remove(), 180);
    modalStack = modalStack.filter((x) => x !== entry);
    if (onClose) onClose();
  };
  wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) close(); });
  wrap.querySelector('[data-close]').addEventListener('click', close);
  requestAnimationFrame(() => wrap.classList.add('show'));
  const firstInput = wrap.querySelector('input:not([type=hidden]),textarea,select');
  if (firstInput) setTimeout(() => firstInput.focus(), 60);
  return { el: wrap.querySelector('.ao-modal'), body: wrap.querySelector('.ao-modal-body'), close };
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && modalStack.length) {
    const top = modalStack[modalStack.length - 1];
    top.wrap.querySelector('[data-close]').click();
  }
});

export function confirmDialog({ title, message, confirmText, danger = false, cancelText } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const m = openModal({
      title: title || t('confirmTitle'),
      html: `<p class="ao-dialog-text">${esc(message || '')}</p>
        <div class="ao-dialog-actions">
          <button type="button" class="ao-btn ghost" data-no>${esc(cancelText || t('cancel'))}</button>
          <button type="button" class="ao-btn ${danger ? 'danger' : 'primary'}" data-yes>${esc(confirmText || t('ok'))}</button>
        </div>`,
      onClose: () => { if (!done) resolve(false); }
    });
    m.body.querySelector('[data-yes]').addEventListener('click', () => { done = true; m.close(); resolve(true); });
    m.body.querySelector('[data-no]').addEventListener('click', () => { done = true; m.close(); resolve(false); });
    setTimeout(() => m.body.querySelector('[data-yes]').focus(), 60);
  });
}

export function promptDialog({ title, label, value = '', placeholder = '', confirmText, maxLength = 200, multiline = false, required = true } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const field = multiline
      ? `<textarea class="ao-input" rows="4" maxlength="${maxLength}" placeholder="${esc(placeholder)}">${esc(value)}</textarea>`
      : `<input class="ao-input" maxlength="${maxLength}" placeholder="${esc(placeholder)}" value="${esc(value)}">`;
    const m = openModal({
      title: title || '',
      html: `<form class="ao-form">${label ? `<label class="ao-label">${esc(label)}</label>` : ''}${field}
        <div class="ao-dialog-actions"><button type="button" class="ao-btn ghost" data-no>${esc(t('cancel'))}</button>
        <button type="submit" class="ao-btn primary">${esc(confirmText || t('save'))}</button></div></form>`,
      onClose: () => { if (!done) resolve(null); }
    });
    const input = m.body.querySelector('.ao-input');
    m.body.querySelector('form').addEventListener('submit', (e) => {
      e.preventDefault();
      const v = input.value.trim();
      if (required && !v) { input.focus(); input.classList.add('invalid'); return; }
      done = true; m.close(); resolve(v);
    });
    m.body.querySelector('[data-no]').addEventListener('click', () => { done = true; m.close(); resolve(null); });
  });
}

// ── Popover-Menues (Pfeil-Menue, Rechtsklick-Menue) ──
let openMenu = null;

export function closeMenu() {
  if (openMenu) { openMenu.remove(); openMenu = null; }
}

/**
 * items: [{ icon, label, action: () => {}, danger, disabled, sep, checked }]
 * anchor: Element (Menue klappt darunter auf) oder {x, y} (Mausposition)
 */
export function showMenu(anchor, items, { align = 'right', className = '' } = {}) {
  closeMenu();
  const menu = document.createElement('div');
  menu.className = 'ao-menu ' + className;
  menu.setAttribute('role', 'menu');
  menu.innerHTML = items.map((it, i) => it.sep
    ? '<div class="ao-menu-sep"></div>'
    : it.html
      ? `<div class="ao-menu-html">${it.html}</div>`
      : `<button type="button" role="menuitem" class="ao-menu-item ${it.danger ? 'danger' : ''}" data-i="${i}" ${it.disabled ? 'disabled' : ''}>
          <span class="ao-menu-ic">${it.icon || ''}</span><span class="ao-menu-label">${esc(it.label)}</span>${it.checked ? '<span class="ao-menu-check">✓</span>' : ''}
        </button>`).join('');
  document.body.appendChild(menu);
  const rect = anchor instanceof Element ? anchor.getBoundingClientRect() : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y };
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  let left = align === 'right' ? rect.right - mw : rect.left;
  let top = rect.bottom + 6;
  if (!(anchor instanceof Element)) left = rect.left;
  if (left + mw > window.innerWidth - 8) left = window.innerWidth - mw - 8;
  if (left < 8) left = 8;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, rect.top - mh - 6);
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
  requestAnimationFrame(() => menu.classList.add('show'));
  menu.addEventListener('click', (e) => {
    const btn = e.target.closest('.ao-menu-item');
    if (!btn || btn.disabled) return;
    const item = items[parseInt(btn.dataset.i, 10)];
    closeMenu();
    if (item && item.action) item.action();
  });
  openMenu = menu;
  return menu;
}

document.addEventListener('mousedown', (e) => { if (openMenu && !openMenu.contains(e.target)) closeMenu(); }, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
window.addEventListener('resize', closeMenu);
document.addEventListener('scroll', (e) => { if (openMenu && !openMenu.contains(e.target)) closeMenu(); }, true);

// ── Zwischenablage ──
export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
  }
  toast(t('copied'), 'success', 2200);
}

// ── Ereignis-Delegation ueber data-action ──
const actionHandlers = new Map();
export function onAction(name, fn) { actionHandlers.set(name, fn); }

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el || el.disabled) return;
  const fn = actionHandlers.get(el.dataset.action);
  if (fn) { e.preventDefault(); fn(el, e); }
});

export function downloadJson(filename, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
