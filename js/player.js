// ─────────────────────────────────────────────────────────────
//  Videoplayer mit eigenen Bedienelementen + verzoegerter Aufrufzaehlung
// ─────────────────────────────────────────────────────────────
import { api } from './api.js';
import { VIEW_RULES } from './config.js';
import { fmtDuration } from './util.js';
import { store } from './store.js';

const ICON = {
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>',
  vol: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>',
  mute: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/></svg>',
  back10: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z"/></svg>',
  fwd10: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M18 13c0 3.31-2.69 6-6 6s-6-2.69-6-6 2.69-6 6-6v4l5-5-5-5v4c-4.42 0-8 3.58-8 8s3.58 8 8 8 8-3.58 8-8h-2z"/></svg>',
  full: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>',
  gear: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58a.49.49 0 00.12-.61l-1.92-3.32a.49.49 0 00-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54A.48.48 0 0013.92 2h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.49.49 0 00-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58a.49.49 0 00-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32a.49.49 0 00-.12-.61l-2.01-1.58zM12 15.6A3.6 3.6 0 1112 8.4a3.6 3.6 0 010 7.2z"/></svg>'
};

// Offenes Tempo-Menue schliessen, sobald woanders geklickt wird
document.addEventListener('click', (e) => {
  if (!e.target.closest('.settings-wrap')) document.querySelectorAll('.video-controls .settings-menu.open').forEach((m) => m.classList.remove('open'));
});

/**
 * Zaehlt einen Aufruf erst nach echter Wiedergabezeit (wie YouTube):
 * min(30 s, 50 % der Laenge). Pausen, Vorspulen und Hintergrund-Tabs zaehlen nicht.
 */
export class ViewTracker {
  constructor(videoId, onCounted) {
    this.videoId = videoId;
    this.onCounted = onCounted;
    this.watched = 0;
    this.lastTick = 0;
    this.sent = false;
    this.timer = null;
  }
  threshold(duration) {
    if (!duration || !isFinite(duration)) return VIEW_RULES.minSeconds;
    return Math.min(VIEW_RULES.minSeconds, Math.max(1, duration * VIEW_RULES.minFraction));
  }
  // Fuer Medien-Elemente (Video/Audio)
  attach(media) {
    this.media = media;
    const tick = () => {
      const now = performance.now();
      if (!media.paused && !media.ended && !document.hidden && this.lastTick) {
        this.watched += Math.min(1.5, (now - this.lastTick) / 1000) * (media.playbackRate || 1);
      }
      this.lastTick = now;
      if (!this.sent && this.watched >= this.threshold(media.duration)) this.send();
    };
    this.timer = setInterval(tick, 500);
    return this;
  }
  // Fuer Bilder: nach X Sekunden sichtbarem Ansehen
  attachImage() {
    let seconds = 0;
    this.timer = setInterval(() => {
      if (!document.hidden) seconds += 0.5;
      if (!this.sent && seconds >= VIEW_RULES.imageSeconds) this.send();
    }, 500);
    return this;
  }
  async send() {
    this.sent = true;
    this.stop();
    try {
      const r = await api.post(`/api/videos/${encodeURIComponent(this.videoId)}/view`);
      if (this.onCounted) this.onCounted(r);
    } catch { /* Aufruf geht verloren – kein Problem */ }
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
}

export function playerControlsHtml() {
  return `<div class="video-controls">
    <button class="control-btn" data-p="play" title="Play / Pause (K)">${ICON.play}</button>
    <div class="skip-group">
      <button class="skip-btn" data-p="back" title="−10 s (J)">${ICON.back10}<span>10</span></button>
      <button class="skip-btn" data-p="fwd" title="+10 s (L)">${ICON.fwd10}<span>10</span></button>
    </div>
    <div class="progress-container" data-p="seek"><div class="progress-buffer"></div><div class="progress-bar"></div><div class="hover-preview"><div class="hover-time">0:00</div></div></div>
    <div class="time-display">0:00 / 0:00</div>
    <div class="volume-control"><button class="control-btn" data-p="mute" title="Ton (M)">${ICON.vol}</button><input type="range" class="volume-range" min="0" max="100" data-p="volume"></div>
    <div class="settings-wrap">
      <button class="control-btn" data-p="settings" title="Wiedergabe">${ICON.gear}</button>
      <div class="settings-menu">
        <h4>Tempo <span class="speed-label" data-p="speed-label">1x</span></h4>
        ${[0.5, 0.75, 1, 1.25, 1.5, 2].map((r) => `<button class="speed-option" data-rate="${r}">${r === 1 ? 'Normal' : r + 'x'}</button>`).join('')}
      </div>
    </div>
    <button class="control-btn" data-p="full" title="Vollbild (F)">${ICON.full}</button>
  </div>`;
}

/** Verbindet die Bedienelemente in box mit dem Video-Element */
export function setupPlayer(box, video) {
  const $p = (n) => box.querySelector(`[data-p="${n}"]`);
  const bar = box.querySelector('.progress-bar');
  const buffer = box.querySelector('.progress-buffer');
  const time = box.querySelector('.time-display');
  const menu = box.querySelector('.settings-menu');
  const hover = box.querySelector('.hover-preview');
  const volume = $p('volume');
  const pb = store.settings.playback;

  video.volume = Math.max(0, Math.min(1, (pb.volume ?? 80) / 100));
  volume.value = Math.round(video.volume * 100);

  const sync = () => {
    $p('play').innerHTML = video.paused ? ICON.play : ICON.pause;
    $p('mute').innerHTML = video.muted || video.volume === 0 ? ICON.mute : ICON.vol;
    $p('speed-label').textContent = (video.playbackRate || 1) + 'x';
    box.querySelectorAll('.speed-option').forEach((o) => o.classList.toggle('active', parseFloat(o.dataset.rate) === video.playbackRate));
  };
  const togglePlay = () => { if (video.paused) video.play().catch(() => {}); else video.pause(); };

  video.addEventListener('timeupdate', () => {
    if (video.duration) bar.style.width = (video.currentTime / video.duration) * 100 + '%';
    time.textContent = `${fmtDuration(video.currentTime)} / ${fmtDuration(video.duration)}`;
  });
  video.addEventListener('progress', () => {
    if (video.duration && video.buffered.length) buffer.style.width = (video.buffered.end(video.buffered.length - 1) / video.duration) * 100 + '%';
  });
  ['play', 'pause', 'volumechange', 'ratechange', 'loadedmetadata'].forEach((ev) => video.addEventListener(ev, sync));
  video.addEventListener('click', togglePlay);
  video.addEventListener('dblclick', () => $p('full').click());

  box.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-p], .speed-option');
    if (!btn) return;
    e.stopPropagation();
    if (btn.classList.contains('speed-option')) { video.playbackRate = parseFloat(btn.dataset.rate); menu.classList.remove('open'); return; }
    switch (btn.dataset.p) {
      case 'play': togglePlay(); break;
      case 'back': video.currentTime = Math.max(0, video.currentTime - 10); break;
      case 'fwd': video.currentTime = Math.min(video.duration || 0, video.currentTime + 10); break;
      case 'mute': video.muted = !video.muted; break;
      case 'settings': menu.classList.toggle('open'); break;
      case 'full': {
        // iPhone/Safari: div-Vollbild gibt es nicht → natives Video-Vollbild
        const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
        if (fsEl) {
          if (document.exitFullscreen) document.exitFullscreen().catch(() => {});
          else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
        } else if (box.requestFullscreen) {
          box.requestFullscreen().catch(() => {
            if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
          });
        } else if (box.webkitRequestFullscreen) {
          box.webkitRequestFullscreen();
        } else if (video.webkitEnterFullscreen) {
          video.webkitEnterFullscreen();
        }
        break;
      }
      case 'seek': {
        const r = btn.getBoundingClientRect();
        if (video.duration) video.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * video.duration;
        break;
      }
      default: break;
    }
  });
  volume.addEventListener('input', () => { video.volume = volume.value / 100; video.muted = video.volume === 0; });
  const seek = $p('seek');
  seek.addEventListener('mousemove', (e) => {
    const r = seek.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    hover.style.left = ratio * 100 + '%';
    hover.classList.add('active');
    hover.querySelector('.hover-time').textContent = fmtDuration(ratio * (video.duration || 0));
  });
  seek.addEventListener('mouseleave', () => hover.classList.remove('active'));

  // Finger-Wischen auf der Fortschrittsleiste (iPhone/Android)
  let scrubbing = false;
  const seekTo = (clientX) => {
    if (!video.duration) return;
    const r = seek.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    video.currentTime = ratio * video.duration;
  };
  seek.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    scrubbing = true;
    try { seek.setPointerCapture(e.pointerId); } catch { /* ignorieren */ }
    seekTo(e.clientX);
    e.preventDefault();
  });
  seek.addEventListener('pointermove', (e) => { if (scrubbing) seekTo(e.clientX); });
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((ev) =>
    seek.addEventListener(ev, () => { scrubbing = false; }));

  const onKey = (e) => {
    if (!box.isConnected) { document.removeEventListener('keydown', onKey); return; }
    if (e.target.closest('input, textarea, select, [contenteditable]')) return;
    const k = e.key.toLowerCase();
    if (k === ' ' || k === 'k') { e.preventDefault(); togglePlay(); }
    else if (k === 'j' || k === 'arrowleft') video.currentTime = Math.max(0, video.currentTime - (k === 'j' ? 10 : 5));
    else if (k === 'l' || k === 'arrowright') video.currentTime = Math.min(video.duration || 0, video.currentTime + (k === 'l' ? 10 : 5));
    else if (k === 'm') video.muted = !video.muted;
    else if (k === 'f') $p('full').click();
  };
  document.addEventListener('keydown', onKey);
  sync();
  return () => document.removeEventListener('keydown', onKey);
}
