// ─────────────────────────────────────────────────────────────
//  Leise Hintergrund-Nasheed (Knopf oben rechts)
// ─────────────────────────────────────────────────────────────
import { $ } from './util.js';
import { store } from './store.js';
import { updateSettings } from './prefs.js';

const VOLUME_FACTOR = 0.17; // bewusst leise
let wasPlaying = false;

const audio = () => $('#bgMusicAudio');

function sync() {
  const a = audio();
  const playing = a && !a.paused && !a.ended;
  $('#bgMusicBtn').classList.toggle('playing', !!playing);
  $('#bgMusicIcon').textContent = playing ? '❚❚' : '▶';
  const vol = store.settings.playback.bgMusicVolume;
  $('#bgVolRange').value = vol;
  $('#bgVolLabel').textContent = vol + '%';
  if (a) a.volume = Math.max(0, Math.min(1, (vol / 100) * VOLUME_FACTOR));
  $('#bgMusicTools').hidden = !store.settings.playback.bgMusic;
  if (!store.settings.playback.bgMusic && playing) a.pause();
}

export function pauseBgMusic() {
  const a = audio();
  if (a && !a.paused) { wasPlaying = true; a.pause(); }
}

export function resumeBgMusic() {
  const a = audio();
  if (a && wasPlaying && store.settings.playback.bgMusic) a.play().catch(() => {});
  wasPlaying = false;
}

export function initBgMusic() {
  const a = audio();
  ['play', 'pause', 'ended'].forEach((ev) => a.addEventListener(ev, sync));
  $('#bgMusicBtn').addEventListener('click', () => { if (a.paused) a.play().catch(() => {}); else a.pause(); });
  $('#bgVolToggle').addEventListener('click', (e) => { e.stopPropagation(); $('#bgVolWin').hidden = !$('#bgVolWin').hidden; });
  $('#bgVolRange').addEventListener('input', (e) => {
    $('#bgVolLabel').textContent = e.target.value + '%';
    a.volume = (e.target.value / 100) * VOLUME_FACTOR;
  });
  $('#bgVolRange').addEventListener('change', (e) => updateSettings({ playback: { bgMusicVolume: parseInt(e.target.value, 10) } }));
  document.addEventListener('mousedown', (e) => { if (!e.target.closest('#bgMusicTools')) $('#bgVolWin').hidden = true; });
  store.on('settings', sync);
  sync();
}
