// ─────────────────────────────────────────────────────────────
//  Zentraler Zustand: angemeldeter Nutzer + Einstellungen
//  Angemeldet  → Einstellungen kommen vom Server (Konto)
//  Abgemeldet  → Design & Sprache nur lokal im Browser
// ─────────────────────────────────────────────────────────────
const listeners = new Map();
const LOCAL_SETTINGS_KEY = 'ao_local_settings';

export const DEFAULT_SETTINGS = {
  privacy: { profileVisibility: 'public', messagePermission: 'everyone', showOnline: true, readReceipts: true, showInSearch: true, showLikes: true, saveHistory: true },
  notifications: { browser: false, sound: true, followers: true, comments: true, likes: true, messages: true, groups: true },
  playback: { autoplay: true, volume: 80, bgMusic: true, bgMusicVolume: 40 },
  appearance: { mode: 'dark', color: 'purple', textSize: 'normal', reducedMotion: false, highContrast: false, compact: false },
  language: 'de'
};

const clone = (o) => JSON.parse(JSON.stringify(o));

function deepMerge(base, patch) {
  const out = clone(base);
  Object.entries(patch || {}).forEach(([k, v]) => {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object') out[k] = deepMerge(out[k], v);
    else if (v !== undefined) out[k] = v;
  });
  return out;
}

function loadLocalSettings() {
  try { return deepMerge(DEFAULT_SETTINGS, JSON.parse(localStorage.getItem(LOCAL_SETTINGS_KEY) || '{}')); }
  catch { return clone(DEFAULT_SETTINGS); }
}

export const store = {
  me: null,
  settings: loadLocalSettings(),

  on(event, fn) {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(fn);
    return () => listeners.get(event).delete(fn);
  },
  emit(event, data) {
    (listeners.get(event) || []).forEach((fn) => { try { fn(data); } catch (e) { console.error(e); } });
  },

  setMe(user) {
    this.me = user || null;
    if (user && user.settings) this.settings = deepMerge(DEFAULT_SETTINGS, user.settings);
    this.saveLocal();
    this.emit('me', this.me);
    this.emit('settings', this.settings);
  },

  updateMe(patch) {
    if (!this.me) return;
    this.me = { ...this.me, ...patch };
    this.emit('me', this.me);
  },

  // Aendert Einstellungen lokal sofort; Speichern auf dem Server uebernimmt settings.js
  patchSettings(patch) {
    this.settings = deepMerge(this.settings, patch);
    if (this.me) this.me.settings = this.settings;
    this.saveLocal();
    this.emit('settings', this.settings);
  },

  saveLocal() {
    try {
      localStorage.setItem(LOCAL_SETTINGS_KEY, JSON.stringify({ appearance: this.settings.appearance, language: this.settings.language, playback: this.settings.playback }));
    } catch { /* ignorieren */ }
  },

  isBlocked(userId) {
    return !!this.me && (this.me.blockedIds || []).includes(userId);
  }
};
