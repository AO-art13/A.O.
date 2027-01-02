import { phoneRequired, maskPhone, smsMode } from './sms.js';
// ─────────────────────────────────────────────────────────────
//  Datenmodell: Standard-Einstellungen, Ausgabeformate, Hilfen
// ─────────────────────────────────────────────────────────────
import { escapeRegex, oneOf, bool, intParam } from './core.js';
import { mailEnabled } from './mailer.js';

export const CATEGORIES = ['Islam', 'Christentum', 'Judentum', 'Sport', 'Entertainment', 'Gaming', 'Kochen', 'Natur',
  'Nasheed', 'Technik', 'Reisen', 'Tiere', 'Fitness', 'News', 'Kunst', 'Community',
  'Podcast'];

export const ONLINE_WINDOW_MS = 2 * 60 * 1000;

export function defaultSettings() {
  return {
    privacy: {
      profileVisibility: 'public',   // public | followers | private
      messagePermission: 'everyone', // everyone | followers | none
      showOnline: true,
      readReceipts: true,
      showInSearch: true,
      showLikes: true,
      saveHistory: true
    },
    notifications: {
      browser: false,
      sound: true,
      followers: true,
      comments: true,
      mentions: true,
      likes: true,
      jobsEmail: true,
      messages: true,
      groups: true
    },
    playback: {
      autoplay: true,
      volume: 80,
      bgMusic: true,
      bgMusicVolume: 40,
      captions: false,
      ccLang: '',
      quality: 0
    },
    appearance: {
      mode: 'dark',      // dark | light | system
      color: 'purple',   // purple | green | blue | red
      textSize: 'normal',// small | normal | large | xlarge
      reducedMotion: false,
      highContrast: false,
      compact: false
    },
    language: 'de'
  };
}

// Uebernimmt nur bekannte Felder mit gueltigen Werten
export function sanitizeSettings(input, current) {
  const base = current || defaultSettings();
  const s = JSON.parse(JSON.stringify(base));
  const p = (input && input.privacy) || {};
  const n = (input && input.notifications) || {};
  const pb = (input && input.playback) || {};
  const a = (input && input.appearance) || {};

  s.privacy.profileVisibility = oneOf(p.profileVisibility, ['public', 'followers', 'private'], s.privacy.profileVisibility);
  s.privacy.messagePermission = oneOf(p.messagePermission, ['everyone', 'followers', 'none'], s.privacy.messagePermission);
  ['showOnline', 'readReceipts', 'showInSearch', 'showLikes', 'saveHistory'].forEach((k) => { s.privacy[k] = bool(p[k], s.privacy[k]); });

  ['browser', 'sound', 'followers', 'comments', 'mentions', 'likes', 'messages', 'groups', 'jobsEmail'].forEach((k) => { s.notifications[k] = bool(n[k], s.notifications[k]); });

  s.playback.autoplay = bool(pb.autoplay, s.playback.autoplay);
  if (pb.volume !== undefined) s.playback.volume = intParam(pb.volume, { min: 0, max: 100, fallback: s.playback.volume });
  s.playback.bgMusic = bool(pb.bgMusic, s.playback.bgMusic);
  s.playback.captions = bool(pb.captions, s.playback.captions);
  if (typeof pb.ccLang === 'string') s.playback.ccLang = pb.ccLang.replace(/[^a-zA-Z-]/g, '').slice(0, 12);
  if (pb.quality !== undefined) s.playback.quality = [0, 144, 240, 360, 480, 720, 1080, 1440, 2160].includes(Number(pb.quality)) ? Number(pb.quality) : 0;
  if (pb.bgMusicVolume !== undefined) s.playback.bgMusicVolume = intParam(pb.bgMusicVolume, { min: 0, max: 100, fallback: s.playback.bgMusicVolume });

  s.appearance.mode = oneOf(a.mode, ['dark', 'light', 'system'], s.appearance.mode);
  s.appearance.color = oneOf(a.color, ['purple', 'green', 'blue', 'red', 'black', 'pink', 'gold'], s.appearance.color);
  s.appearance.textSize = oneOf(a.textSize, ['small', 'normal', 'large', 'xlarge'], s.appearance.textSize);
  ['reducedMotion', 'highContrast', 'compact'].forEach((k) => { s.appearance[k] = bool(a[k], s.appearance[k]); });

  s.language = oneOf(input && input.language, ['de', 'en'], s.language);
  return s;
}

export function mergeSettings(stored) {
  return sanitizeSettings(stored || {}, defaultSettings());
}

export function isOnline(user) {
  const s = mergeSettings(user.settings);
  if (!s.privacy.showOnline) return false;
  return !!user.lastSeenAt && Date.now() - Date.parse(user.lastSeenAt) < ONLINE_WINDOW_MS;
}

// Kurzform eines Nutzers fuer Listen, Kommentare, Chats
export function userCard(user) {
  if (!user) return { id: null, name: 'Geloeschter Nutzer', username: '', avatarUrl: '', deleted: true };
  return {
    id: user._id,
    name: user.name,
    username: user.username,
    avatarUrl: user.avatarUrl || '',
    verified: !!user.verified,
    badge: badgeOf(user)
  };
}

// ── Abo-Stufen: Ocean A.O. (blauer Haken) und Gold A.O. (goldener Haken) ──
export const PLAN_IDS = ['ocean', 'gold'];
export const FREE_GROUP_MEMBERS = 30;
export const badgeOf = (u) => (u && u.plan === 'gold' ? 'gold' : u && u.plan === 'ocean' ? 'blue' : null);
/** Was darf dieses Konto bei Gruppen? maxMembers 0 = unbegrenzt; minSlow: kleinste erlaubte Verzoegerung (0 = Standard-Stufen) */
export function planLimits(u) {
  if (u && u.plan === 'gold') return { plan: 'gold', maxMembers: 0, customSlow: true, minSlow: 30 };
  if (u && u.plan === 'ocean') return { plan: 'ocean', maxMembers: 50, customSlow: false, minSlow: 0 };
  return { plan: null, maxMembers: FREE_GROUP_MEMBERS, customSlow: false, minSlow: 0 };
}

// Pruefende fuer die Frauen-Verifizierung: Frauen mit Pruef-Rolle.
// TESTPHASE: Der Betreiber (@berhanor) darf zusaetzlich selbst pruefen, solange VERIFY_OWNER_REVIEW nicht auf "0" steht.
const OWNER_NAME = String(process.env.OWNER_USERNAME || 'berhanor').toLowerCase();
export function isReviewer(u) {
  if (!u) return false;
  if ((u.verifier || u.moderator) && u.gender === 'female') return true;
  return process.env.VERIFY_OWNER_REVIEW !== '0' && String(u.usernameLower || u.username || '').toLowerCase() === OWNER_NAME;
}

// Eigene, vollstaendige Kontodaten (nur fuer den Nutzer selbst)
export function privateUser(user) {
  return {
    ...userCard(user),
    email: user.email || '',
    bio: user.bio || '',
    website: user.website || '',
    location: user.location || '',
    bannerUrl: user.bannerUrl || '',
    gender: user.gender || null,
    genderVersion: user.genderVersion || null,
    rulesVersion: user.rulesVersion || null,
    rulesAcceptedAt: user.rulesAcceptedAt || null,
    womenVerified: !!user.womenVerified,
    plan: user.plan || null,
    planSince: user.planSince || null,
    planRequest: user.planRequest || null,
    identityVerified: !!user.identityVerified,
    verifier: isReviewer(user),
    moderator: user.moderator === true,
    phoneVerified: !!user.phoneVerifiedAt,
    phoneMasked: user.phoneVerifiedAt ? maskPhone(user.phone) : '',
    phoneRequired: phoneRequired() && !user.phoneVerifiedAt,
    phoneMode: smsMode(),
    emailVerified: user.emailVerified !== false,
    emailPending: user.emailVerified === false && mailEnabled(),
    birthDate: user.birthDate || null,
    hasPassword: !!user.passwordHash,
    googleLinked: !!user.googleSub,
    createdAt: user.createdAt,
    settings: mergeSettings(user.settings),
    blockedIds: user.blockedIds || []
  };
}

export function slugifyUsername(name) {
  const base = String(name || 'nutzer')
    .toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9_.]+/g, '')
    .slice(0, 18);
  return base.length >= 3 ? base : (base + 'user').slice(0, 18);
}

// Reservierte Benutzernamen (Verwechslungsgefahr mit dem Team) und der Name des Betreibers, sobald dessen Konto feststeht
const RESERVED_NAMES = new Set(['admin', 'administrator', 'support', 'moderator', 'moderation', 'staff', 'team', 'official', 'system', 'root', 'owner', 'ao', 'a.o', 'a.o.', 'ao_team', 'ao_support', 'ao_admin', 'ao.team', 'ao.support', 'security', 'help', 'service', 'info', 'noreply', 'postmaster', 'webmaster']);
export const ownerGuard = { name: String(process.env.OWNER_USERNAME || 'berhanor').toLowerCase(), id: process.env.OWNER_ID || null };
export function usernameReserved(name, userId = null) {
  const n = String(name || '').toLowerCase().replace(/^@/, '');
  if (RESERVED_NAMES.has(n)) return true;
  return n === ownerGuard.name && !!ownerGuard.id && userId !== ownerGuard.id;
}

export async function uniqueUsername(db, name) {
  const base = slugifyUsername(name);
  let candidate = base;
  for (let i = 0; i < 50; i++) {
    const taken = await db.collection('users').findOne({ usernameLower: candidate.toLowerCase() }, { projection: { _id: 1 } });
    if (!taken && !usernameReserved(candidate)) return candidate;
    candidate = base + Math.floor(100 + Math.random() * 9900);
  }
  return base + Date.now().toString(36);
}

// ── Mindestalter ──
export const MIN_AGE = Math.max(13, parseInt(process.env.MIN_AGE || '13', 10) || 13);
// Unter PARENT_AGE (DSGVO Art. 8: 16 in Deutschland) ist die Zustimmung der Eltern noetig; Shop-Kaeufe erst ab ADULT_AGE
export const PARENT_AGE = 16;
export const ADULT_AGE = 18;
export function ageOf(user) { const r = user && user.birthDate ? parseBirthDate(user.birthDate) : null; return r && !r.error ? r.age : null; }

/** Prueft ein Geburtsdatum (YYYY-MM-DD). Gibt { iso, age } zurueck oder wirft einen Fehler mit Text. */
export function parseBirthDate(value) {
  const v = String(value || '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return { error: 'Bitte ein gültiges Geburtsdatum angeben.' };
  const y = +m[1], mo = +m[2], d = +m[3];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return { error: 'Bitte ein gültiges Geburtsdatum angeben.' };
  const t = new Date();
  let age = t.getUTCFullYear() - y;
  if (t.getUTCMonth() + 1 < mo || (t.getUTCMonth() + 1 === mo && t.getUTCDate() < d)) age--;
  if (age < 0 || y < 1900) return { error: 'Bitte ein gültiges Geburtsdatum angeben.' };
  return { iso: v, age };
}

export const USERNAME_RE = /^[a-zA-Z0-9_.]{3,24}$/;

export function searchRegex(q) {
  return { $regex: escapeRegex(q), $options: 'i' };
}
