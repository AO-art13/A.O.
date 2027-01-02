// ─────────────────────────────────────────────────────────────
//  Chats wie bei WhatsApp: Gruppen + Privatnachrichten (PN)
//  - dauerhaft gespeichert, an das Konto gebunden
//  - Antworten, Reaktionen, Bearbeiten, Loeschen (fuer mich/alle),
//    Anheften, Umfragen, Lesebestaetigungen, Stummschalten,
//    Archivieren, Als ungelesen markieren, Admins, Entfernen
// ─────────────────────────────────────────────────────────────
import { isOwner } from './api-admin.js';
import { activeMeeting, meetingOut } from './api-meetings.js';
import { friendIds } from './api-friends.js';
import { now, newId, fail, str, bool, intParam, rateLimit, oneOf } from './core.js';
import { userCard, isOnline, mergeSettings, searchRegex, planLimits } from './model.js';
import { loadUsersMap, isFollowing, notify } from './api-users.js';
import { isMainId } from './maingroups.js';
import { pushToUser } from './api-push.js';

/** Gesichter-Emojis sind im Chat gesperrt und werden entfernt. */
import { stripFaces } from './facefilter.js';
const MAX_EXTRA_GROUPS = 5;          // neben der Hauptgruppe
const CHAT_VOICE_MAX_SECONDS = 300;
const EDIT_WINDOW_MS = 15 * 60 * 1000;
const ALLOWED_REACTIONS = ['👍', '❤️', '🤲', '💯', '🙏', '🔥', '👏', '🎉'];

// ── Gruppen-Konfiguration ──
const typingBy = new Map();   // chatId -> Map(userId -> {name, at})

// Push aufs Handy bei neuer Nachricht (private Chats und kleine Gruppen; grosse Gruppen nur bei einer Antwort an mich)
export async function pushNewMessage(db, chat, msg, sender, preview) {
  const BIG = 50;
  const ms = await db.collection('memberships').find({ chatId: chat._id, userId: { $ne: sender._id }, muted: { $ne: true } }).limit(BIG + 1).toArray();
  if (!ms.length) return;
  const isDm = chat.type === 'dm';
  let targets = ms;
  if (!isDm && ms.length > BIG) {
    let replyUid = null;
    if (msg.replyTo && msg.replyTo.id) { const o = await db.collection('messages').findOne({ _id: msg.replyTo.id }); replyUid = o ? o.senderId : null; }
    targets = replyUid ? ms.filter((m) => m.userId === replyUid) : [];
  }
  if (!targets.length) return;
  const map = await loadUsersMap(db, targets.map((m) => m.userId));
  const text = String(preview || '').slice(0, 140);
  const payload = {
    type: 'msg', chatId: chat._id, at: Date.now(), url: '/#/chat/' + chat._id,
    title: isDm ? (sender.name || sender.username || 'A.O.') : (chat.name || 'A.O.'),
    body: isDm ? text : `${sender.name || sender.username || ''}: ${text}`
  };
  for (const m of targets) {
    const u = map.get(m.userId);
    if (!u || (u.blockedIds || []).includes(sender._id)) continue;
    pushToUser(db, m.userId, payload, { ttl: 3600, urgency: 'normal' });
  }
}

export const GROUP_CATEGORIES = ['talk', 'glaube', 'wissen', 'gaming', 'tech', 'sport', 'kochen', 'natur', 'musik', 'kreativ', 'business', 'familie', 'hilfe', 'sonstiges'];
export const GROUP_THEMES = ['dusk', 'oasis', 'saffron', 'night', 'rose', 'sea', 'emerald', 'sand'];
const SLOW_MODES = [0, 5, 10, 30, 60, 300, 900, 3600];
export const GROUP_MAX_MEMBERS = 30;   // harte Obergrenze fuer Nutzer-Gruppen
const GROUP_LANGUAGES = ['any', 'de', 'en', 'ar', 'tr', 'fr'];
const SYSTEM_CATEGORY = { main: 'glaube', g_natur: 'natur', g_gaming: 'gaming', g_tech: 'tech', g_nasheed: 'musik', g_kochen: 'kochen', g_sport: 'sport', g_talk: 'talk', g_hilfe: 'hilfe' };
const SYSTEM_THEME = { main: 'saffron', g_natur: 'emerald', g_gaming: 'night', g_tech: 'sea', g_nasheed: 'dusk', g_kochen: 'rose', g_sport: 'oasis', g_talk: 'sand', g_hilfe: 'sea' };

const sysKey = (id) => (String(id).startsWith('f_') ? 'g_' + String(id).slice(2) : id === 'main_f' ? 'main' : id);
const categoryOf = (c) => (GROUP_CATEGORIES.includes(c.category) ? c.category : SYSTEM_CATEGORY[sysKey(c._id)] || 'sonstiges');
const themeOf = (c) => (GROUP_THEMES.includes(c.theme) ? c.theme : SYSTEM_THEME[sysKey(c._id)] || GROUP_THEMES[Math.abs([...String(c._id)].reduce((a, ch) => a + ch.charCodeAt(0), 0)) % GROUP_THEMES.length]);

// Alle konfigurierbaren Eigenschaften einer Gruppe in einheitlicher Form
export function groupConfig(c) {
  return {
    category: categoryOf(c),
    tags: Array.isArray(c.tags) ? c.tags : [],
    rules: c.rules || '',
    welcome: c.welcome || '',
    theme: themeOf(c),
    bannerUrl: (c.banner && c.banner.url) || '',
    iconUrl: (c.iconImage && c.iconImage.url) || '',
    joinMode: c.joinMode === 'approval' ? 'approval' : 'open',
    maxMembers: c.challenge ? 50 : c.system ? 0 : (c.maxMembers === 0 ? 0 : Math.min(Math.max(Number(c.maxMembers) || GROUP_MAX_MEMBERS, 2), 1000000)),
    wallpaperUrl: (c.wallpaper && c.wallpaper.url) || '',
    wallpaperDim: Number.isFinite(Number(c.wallpaperDim)) ? Math.min(80, Math.max(0, Number(c.wallpaperDim))) : 30,
    language: GROUP_LANGUAGES.includes(c.language) ? c.language : 'any',
    allowLinks: c.allowLinks !== false,
    allowReactions: c.allowReactions !== false,
    joinQuestion: c.joinQuestion || '',
    announcement: c.announcement || '',
    whoCanPost: c.whoCanPost === 'admins' ? 'admins' : 'all',
    allowMedia: c.allowMedia !== false,
    allowPolls: c.allowPolls !== false,
    slowMode: Number.isInteger(Number(c.slowMode)) && Number(c.slowMode) > 0 && Number(c.slowMode) <= 86400 ? Number(c.slowMode) : 0,
    membersCanInvite: c.membersCanInvite !== false,
    showMembers: c.showMembers !== false
  };
}

// Eingaben der Gruppen-Konfiguration pruefen und als $set-Objekt liefern
function readGroupConfig(body, storage, limits = planLimits(null)) {
  const set = {};
  if (body.category !== undefined) set.category = oneOf(body.category, GROUP_CATEGORIES, 'sonstiges');
  if (body.tags !== undefined) {
    const raw = Array.isArray(body.tags) ? body.tags : String(body.tags || '').split(/[,#\n]/);
    const seen = new Set();
    set.tags = raw.map((t) => String(t || '').trim().toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, '')).filter((t) => t.length >= 2 && t.length <= 20 && !seen.has(t) && seen.add(t)).slice(0, 6);
  }
  if (body.rules !== undefined) set.rules = str(body.rules, { max: 1200, field: 'Regeln' });
  if (body.welcome !== undefined) set.welcome = str(body.welcome, { max: 300, field: 'Willkommensnachricht' });
  if (body.theme !== undefined) set.theme = oneOf(body.theme, GROUP_THEMES, 'dusk');
  if (body.banner !== undefined) { if (body.banner) { storage.assertOwnMedia(body.banner); set.banner = { url: body.banner.url, publicId: body.banner.publicId, resourceType: 'image' }; } else set.banner = null; }
  if (body.iconImage !== undefined) { if (body.iconImage) { storage.assertOwnMedia(body.iconImage); set.iconImage = { url: body.iconImage.url, publicId: body.iconImage.publicId, resourceType: 'image' }; } else set.iconImage = null; }
  if (body.joinMode !== undefined) set.joinMode = oneOf(body.joinMode, ['open', 'approval'], 'open');
  if (body.maxMembers !== undefined) {
    const want = Number(body.maxMembers);
    if (want === 0) {
      if (limits.maxMembers !== 0 && limits.keep !== 0) fail(403, 'Gruppen ohne Mitgliederlimit gibt es nur mit Gold A.O.', { code: 'PLAN_REQUIRED', need: 'gold' });
      set.maxMembers = 0;
    } else {
      const n = intParam(body.maxMembers, { min: 2, max: 1000000, fallback: GROUP_MAX_MEMBERS });
      if (limits.maxMembers !== 0 && n > limits.maxMembers && !(limits.keep > 0 && n <= limits.keep)) fail(403, limits.plan ? `Mit deinem Abo sind Gruppen bis ${limits.maxMembers} Personen moeglich. Fuer mehr brauchst du Gold A.O.` : `Gruppen mit mehr als ${limits.maxMembers} Personen gibt es mit Ocean A.O. (bis 50) und Gold A.O. (unbegrenzt).`, { code: 'PLAN_REQUIRED', need: n > 50 ? 'gold' : 'ocean', limit: limits.maxMembers });
      set.maxMembers = n;
    }
  }
  if (body.wallpaper !== undefined) { if (body.wallpaper) { storage.assertOwnMedia(body.wallpaper); set.wallpaper = { url: body.wallpaper.url, publicId: body.wallpaper.publicId, resourceType: 'image' }; } else set.wallpaper = null; }
  if (body.wallpaperDim !== undefined) set.wallpaperDim = intParam(body.wallpaperDim, { min: 0, max: 80, fallback: 30 });
  if (body.language !== undefined) set.language = oneOf(body.language, GROUP_LANGUAGES, 'any');
  if (body.allowLinks !== undefined) set.allowLinks = bool(body.allowLinks, true);
  if (body.allowReactions !== undefined) set.allowReactions = bool(body.allowReactions, true);
  if (body.joinQuestion !== undefined) set.joinQuestion = str(body.joinQuestion, { max: 140, field: 'Beitrittsfrage' });
  if (body.announcement !== undefined) set.announcement = str(body.announcement, { max: 300, field: 'Ankündigung' });
  if (body.whoCanPost !== undefined) set.whoCanPost = oneOf(body.whoCanPost, ['all', 'admins'], 'all');
  if (body.allowMedia !== undefined) set.allowMedia = bool(body.allowMedia, true);
  if (body.allowPolls !== undefined) set.allowPolls = bool(body.allowPolls, true);
  if (body.slowMode !== undefined) {
    const n = Math.round(Number(body.slowMode) || 0);
    if (n < 0 || n > 86400) fail(400, 'Die Verzoegerung darf hoechstens 24 Stunden betragen.');
    if (limits.customSlow) {
      if (n > 0 && n < limits.minSlow) fail(400, `Die Verzoegerung muss mindestens ${limits.minSlow} Sekunden betragen (oder aus sein).`, { code: 'SLOW_MIN', min: limits.minSlow });
      set.slowMode = n;
    } else {
      if (n > 0 && !SLOW_MODES.includes(n) && n !== limits.keepSlow) fail(403, 'Eigene Verzoegerungszeiten gibt es nur mit Gold A.O.', { code: 'PLAN_REQUIRED', need: 'gold' });
      set.slowMode = n;
    }
  }
  if (body.membersCanInvite !== undefined) set.membersCanInvite = bool(body.membersCanInvite, true);
  if (body.showMembers !== undefined) set.showMembers = bool(body.showMembers, true);
  return set;
}

export const SYSTEM_GROUPS = [
  { _id: 'main', name: 'Hauptgruppe Männer', icon: '👑', description: 'Die offizielle Hauptgruppe der A.O.-Community für Männer. Jeder Mann ist automatisch dabei.', genderRestriction: 'male' },
  { _id: 'g_natur', name: 'Natur & Achtsamkeit', icon: '🌿', description: 'Naturerlebnisse, frische Luft und kleine Auszeiten im Gruenen.' },
  { _id: 'g_gaming', name: 'Gaming Zone', icon: '🎮', description: 'Multiplayer-Abende, neue Games und Zocker-Talk.' },
  { _id: 'g_tech', name: 'Tech Talk', icon: '💡', description: 'Gadgets, Apps und Neuigkeiten aus der Welt der Technik.' },
  { _id: 'g_nasheed', name: 'Poem und Quran Treff', icon: '🎧', description: 'Die schoensten Poems und Quran-Rezitationen und Gespraeche darueber.' },
  { _id: 'g_kochen', name: 'Kochen & Backen', icon: '🍳', description: 'Rezepte, Kuechentipps und die besten Gerichte.' },
  { _id: 'g_sport', name: 'Sport & Fitness', icon: '💪', description: 'Workouts, Motivation und Trainingsplaene.' },
  { _id: 'g_talk', name: 'Feierabend-Talk', icon: '☕', description: 'Lockere Gespraeche nach Feierabend – ganz ohne Stress.' },
  { _id: 'g_hilfe', name: 'Hilfe & Support', icon: '🛟', description: 'Fragen zur Plattform? Hier wird geholfen.' }
];

// Frauen-Zwillinge der Standard-Gruppen (strikte Trennung: jede Gruppe gehoert genau einem Geschlecht)
const FEMALE_TWINS = SYSTEM_GROUPS.filter((g) => g._id !== 'main').map((g) => ({ ...g, _id: 'f_' + g._id.slice(2), genderRestriction: 'female' }));

export async function ensureSystemGroups(db) {
  for (const g of SYSTEM_GROUPS) {
    const exists = await db.collection('chats').findOne({ _id: g._id }, { projection: { _id: 1 } });
    if (!exists) {
      await db.collection('chats').insertOne({
        _id: g._id, type: 'group', system: true, name: g.name, icon: g.icon, description: g.description,
        ownerId: null, isPublic: true, inviteCode: newId().slice(0, 10), pinned: null, genderRestriction: g.genderRestriction || 'all',
        lastMessage: null, lastMessageAt: now(), createdAt: now()
      });
    }
  }
  // Standard-Gruppen werden Maenner-Gruppen, dazu gibt es Frauen-Zwillinge
  await db.collection('chats').updateMany({ system: true, _id: { $in: SYSTEM_GROUPS.map((g) => g._id) }, genderRestriction: { $nin: ['male', 'female'] } }, { $set: { genderRestriction: 'male' } });
  for (const g of FEMALE_TWINS) {
    const exists = await db.collection('chats').findOne({ _id: g._id }, { projection: { _id: 1 } });
    if (!exists) {
      await db.collection('chats').insertOne({
        _id: g._id, type: 'group', system: true, name: g.name, icon: g.icon, description: g.description,
        ownerId: null, isPublic: true, inviteCode: newId().slice(0, 10), pinned: null, womenOnly: true, genderRestriction: 'female',
        lastMessage: null, lastMessageAt: now(), createdAt: now()
      });
    }
  }
  // Alte Nutzer-Gruppen ohne Geschlecht: dem Geschlecht des Erstellers zuordnen
  const legacy = await db.collection('chats').find({ type: 'group', system: { $ne: true }, genderRestriction: { $nin: ['male', 'female'] }, womenOnly: { $ne: true } }).toArray();
  for (const c of legacy) {
    const owner = c.ownerId ? await db.collection('users').findOne({ _id: c.ownerId }, { projection: { gender: 1 } }) : null;
    const female = owner && owner.gender === 'female';
    await db.collection('chats').updateOne({ _id: c._id }, { $set: { genderRestriction: female ? 'female' : 'male', womenOnly: !!female } });
  }
  await enforceGenderSeparation(db);
}

// Bereinigung: Mitglieder mit dem falschen Geschlecht fliegen aus Gruppen (auch aus alten, gemischten Gruppen).
// Strikt: auch Nutzer ohne gesetztes Geschlecht fliegen aus geschlechtsgebundenen Gruppen.
export async function enforceGenderSeparation(db) {
  let removed = 0;
  const groups = await db.collection('chats').find({ type: 'group' }).toArray();
  for (const c of groups) {
    const r = restrictionOf(c);
    if (r === 'all') continue;
    const want = r === 'female' ? 'female' : 'male';
    const mems = await db.collection('memberships').find({ chatId: c._id }).toArray();
    if (!mems.length) continue;
    const users = await db.collection('users').find({ _id: { $in: mems.map((m) => m.userId) } }, { projection: { gender: 1, username: 1, usernameLower: 1 } }).toArray();
    const g = new Map(users.map((u) => [u._id, isOwner(u) ? want : u.gender]));
    for (const m of mems) {
      const ug = g.get(m.userId);
      if (ug !== want && !m.ownerAdded) {
        await db.collection('memberships').deleteOne({ _id: m._id });
        await db.collection('joinRequests').deleteMany({ chatId: c._id, userId: m.userId });
        removed++;
      }
    }
  }
  if (removed) console.log(`[Gruppen] Geschlechtertrennung: ${removed} falsche Mitgliedschaft(en) entfernt.`);
  return removed;
}

// ── Hilfsfunktionen ──
export async function getChat(db, id) {
  const chat = await db.collection('chats').findOne({ _id: id });
  if (!chat) fail(404, 'Dieser Chat existiert nicht.');
  return chat;
}

// Absolute Sperre: Wer nicht zum Geschlecht der Gruppe passt, gilt dort nie als Mitglied (auch bei Altlasten).
// Ausnahme: Nur der Betreiber darf in Maenner- UND Frauen-Gruppen sein und beide Arten eroeffnen.
const genderMatches = (u, chat) => { const r = restrictionOf(chat); return r === 'all' || !!u && (isOwner(u) || u.gender === r); };
export async function getMembership(db, chatId, userId, required = true) {
  let m = await db.collection('memberships').findOne({ chatId, userId });
  if (m) {
    const chat = await db.collection('chats').findOne({ _id: chatId }, { projection: { type: 1, womenOnly: 1, genderRestriction: 1 } });
    if (chat && chat.type === 'group' && restrictionOf(chat) !== 'all') {
      const u = await db.collection('users').findOne({ _id: userId }, { projection: { gender: 1, username: 1, usernameLower: 1 } });
      if (!m.ownerAdded && (!u || !genderMatches(u, chat))) { await db.collection('memberships').deleteOne({ _id: m._id }); m = null; }
    }
  }
  if (!m && required) fail(403, 'Du bist kein Mitglied dieses Chats.');
  return m;
}

// Geschlechter-Beschraenkung einer Gruppe: 'all' | 'female' | 'male' (serverseitig erzwungen)
export const restrictionOf = (chat) => (chat.womenOnly ? 'female' : chat.genderRestriction === 'male' ? 'male' : 'all');
function canEnter(user, chat) {
  if (isOwner(user)) return true;
  const r = restrictionOf(chat);
  if (r === 'female') return user.gender === 'female' && !!user.womenVerified;
  if (r === 'male') return user.gender === 'male';
  return false;   // Gruppen sind strikt nach Geschlecht getrennt
}
function assertCanEnter(user, chat) {
  if (canEnter(user, chat)) return;
  if (restrictionOf(chat) === 'female') fail(403, 'Dieser Bereich ist nur fuer verifizierte Frauen.', { code: 'GENDER_RESTRICTED' });
  fail(403, 'Diese Gruppe ist nur für Männer.', { code: 'GENDER_RESTRICTED' });
}

const isAdmin = (m) => !!m && (m.role === 'owner' || m.role === 'admin');
// In Gruppen duerfen nur Admins Nachrichten anheften/loesen; in Privatchats beide Personen
async function assertCanPin(db, chatId, me) {
  const c = await db.collection('chats').findOne({ _id: chatId }, { projection: { type: 1 } });
  if (c && c.type === 'group' && !isAdmin(me)) fail(403, 'Nur Admins koennen in Gruppen Nachrichten anheften.');
}

export async function memberCount(db, chatId) {
  return db.collection('memberships').countDocuments({ chatId });
}

export async function systemMessage(db, chat, text, extra) {
  const msg = { _id: newId(), chatId: chat._id, type: 'system', senderId: null, text, reactions: [], hiddenFor: [], createdAt: now(), updatedAt: now(), ...(extra || {}) };
  await db.collection('messages').insertOne(msg);
  await db.collection('chats').updateOne({ _id: chat._id }, { $set: { lastMessage: { text, senderName: '', senderId: null, type: 'system' }, lastMessageAt: msg.createdAt } });
}

function dmKey(a, b) { return [a, b].sort().join(':'); }

// Privatchat zweier Nutzer holen oder anlegen; beide Seiten sichtbar machen (fuer Anruf-Eintraege)
export async function dmChatFor(db, userA, userB) {
  const key = dmKey(userA._id, userB._id);
  let chat = await db.collection('chats').findOne({ dmKey: key });
  if (!chat) {
    chat = { _id: newId(), type: 'dm', dmKey: key, memberIds: [userA._id, userB._id], pinned: null, lastMessage: null, lastMessageAt: now(), createdAt: now() };
    await db.collection('chats').insertOne(chat);
    await addMember(db, chat._id, userA._id, 'member');
    await addMember(db, chat._id, userB._id, 'member');
  }
  await db.collection('memberships').updateMany({ chatId: chat._id }, { $set: { hidden: false } });
  return chat;
}

// Darf "sender" an "recipient" eine Privatnachricht schicken?
export async function assertCanDm(db, sender, recipient) {
  if (sender.gender === 'neutral' || recipient.gender === 'neutral') fail(403, 'Neutrale Konten sind für Unternehmen und Beiträge gedacht und haben keine privaten Nachrichten.', { code: 'NEUTRAL_RESTRICTED' });
  if ((recipient.blockedIds || []).includes(sender._id)) fail(403, 'Diese Person kann keine Nachrichten von dir empfangen.');
  if ((sender.blockedIds || []).includes(recipient._id)) fail(403, 'Du hast diese Person blockiert. Hebe die Blockierung in den Einstellungen auf.');
  // Frauen schreiben Maennern nicht einfach privat: der Mann muss sie zuerst in seine Familie aufgenommen (angenommen) haben
  if (sender.gender === 'female' && recipient.gender === 'male') {
    const link = await db.collection('family_links').findOne({ womanId: sender._id, manId: recipient._id, status: 'accepted' });
    if (!link) fail(403, `${recipient.name} muss dich zuerst in seine Familie aufnehmen, bevor du ihm privat schreiben kannst. Schicke ihm unter „Familie“ eine Anfrage. Bewusstes Ausnutzen dieser Einstellung kann zu einem Bann fuehren.`, { code: 'FAMILY_REQUIRED' });
  }
  const perm = mergeSettings(recipient.settings).privacy.messagePermission;
  if (perm === 'none') fail(403, `${recipient.name} empfaengt keine Privatnachrichten.`);
  if (perm === 'followers' && !(await isFollowing(db, sender._id, recipient._id))) {
    fail(403, `${recipient.name} empfaengt nur Nachrichten von Followern. Folge zuerst.`);
  }
}

function messageOut(m, viewer, usersMap) {
  const sender = m.senderId ? usersMap.get(m.senderId) : null;
  const reactions = {};
  (m.reactions || []).forEach((r) => {
    if (!reactions[r.emoji]) reactions[r.emoji] = { emoji: r.emoji, count: 0, mine: false };
    reactions[r.emoji].count++;
    if (r.userId === viewer._id) reactions[r.emoji].mine = true;
  });
  const out = {
    id: m._id,
    chatId: m.chatId,
    type: m.type,
    text: m.deletedForAll ? '' : m.text,
    deleted: !!m.deletedForAll,
    hidden: (m.hiddenFor || []).includes(viewer._id),
    mine: m.senderId === viewer._id,
    sender: m.senderId ? userCard(sender) : null,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
    editedAt: m.editedAt || null,
    replyTo: m.replyTo && !m.deletedForAll ? m.replyTo : null,
    reactions: Object.values(reactions)
  };
  if (m.call) out.call = m.call;
  if (m.media && !m.deletedForAll) out.media = { kind: m.media.kind, url: m.media.url, duration: m.media.duration, name: m.media.name, size: m.media.size };
  if (m.poll && !m.deletedForAll) {
    const total = m.poll.options.reduce((s, o) => s + o.votes.length, 0);
    out.poll = { question: m.poll.question, total, options: m.poll.options.map((o) => ({ text: o.text, votes: o.votes.length, mine: o.votes.includes(viewer._id) })) };
  }
  return out;
}

async function chatSummary(db, chat, membership, viewer, usersMap) {
  const out = {
    id: chat._id,
    type: chat.type,
    name: chat.name,
    icon: chat.icon || '',
    iconUrl: (chat.iconImage && chat.iconImage.url) || '',
    theme: chat.type === 'group' ? themeOf(chat) : undefined,
    description: chat.description || '',
    system: !!chat.system,
    isPublic: !!chat.isPublic,
    genderRestriction: restrictionOf(chat),
    role: membership.role,
    muted: !!membership.muted,
    archived: !!membership.archived,
    pinned: !!membership.pinned,
    markedUnread: !!membership.markedUnread,
    lastMessageAt: chat.lastMessageAt,
    lastMessage: null,
    unread: 0
  };
  const cleared = membership.clearedAt;
  if (chat.lastMessage && (!cleared || chat.lastMessageAt > cleared)) out.lastMessage = chat.lastMessage;
  const q = { chatId: chat._id, senderId: { $ne: viewer._id }, createdAt: { $gt: membership.lastReadAt || '' }, hiddenFor: { $ne: viewer._id }, deletedForAll: { $ne: true } };
  if (cleared && cleared > (membership.lastReadAt || '')) q.createdAt = { $gt: cleared };
  out.unread = await db.collection('messages').countDocuments(q);
  if (chat.type === 'dm') {
    const otherId = chat.memberIds.find((id) => id !== viewer._id);
    const other = usersMap.get(otherId);
    out.other = { ...userCard(other), online: other ? isOnline(other) : false };
    out.name = other ? other.name : 'Geloeschter Nutzer';
  }
  return out;
}

// Personen direkt in eine Gruppe aufnehmen (Admin-Recht bzw. beim Gruenden). Jede Person wird einzeln geprueft;
// wer nicht darf (Geschlechtertrennung, gesperrt, voll, Gruppenlimit ...), wird uebersprungen und mit Grund gemeldet.
async function addPeopleToGroup(db, chat, actor, ids) {
  const added = [], skipped = [];
  const cfg = groupConfig(chat);
  for (const id of [...new Set((ids || []).map(String))].slice(0, 29)) {
    const t = await db.collection('users').findOne({ _id: id });
    const nm = t ? t.name : '?';
    try {
      if (!t || t._id === actor._id) continue;
      if ((t.blockedIds || []).includes(actor._id) || (chat.bannedIds || []).includes(t._id)) throw new Error('kann nicht hinzugefügt werden');
      const viaOwner = isOwner(actor) && !canEnter(t, chat);   // nur der Betreiber darf auch ueber die Geschlechtergrenze hinweg aufnehmen
      if (!viaOwner && !canEnter(t, chat)) throw new Error('darf nicht in diese Gruppe');
      if (await getMembership(db, chat._id, t._id, false)) throw new Error('ist schon Mitglied');
      if (cfg.maxMembers > 0 && (await memberCount(db, chat._id)) >= cfg.maxMembers) throw new Error('Gruppe ist voll');
      try { await assertGroupLimit(db, t._id); } catch { throw new Error('ist schon in zu vielen Gruppen'); }
      await addMember(db, chat._id, t._id, 'member', viaOwner ? { ownerAdded: true } : {});
      await notify(db, t._id, 'group-invite', actor, {
        link: `#/chat/${chat._id}`, chatId: chat._id,
        text: `${actor.name} hat dich zur Gruppe „${chat.name}“ hinzugefügt.`, textEn: `${actor.name} added you to the group “${chat.name}”.`
      });
      added.push({ id: t._id, name: nm });
    } catch (e) { skipped.push({ id, name: nm, reason: e.message }); }
  }
  if (added.length) await systemMessage(db, chat, `${actor.name} hat ${added.slice(0, 5).map((a) => a.name).join(', ')}${added.length > 5 ? ` und ${added.length - 5} weitere` : ''} hinzugefügt.`).catch(() => {});
  return { added, skipped };
}

export function registerChatRoutes(r) {
  // Alle Chats des Nutzers (Gruppen + PN)
  r.get('/api/chats', async (ctx) => {
    const { db, user } = ctx;
    markDelivered(db, user._id);
    const memberships = await db.collection('memberships').find({ userId: user._id, hidden: { $ne: true } }).toArray();
    if (!memberships.length) return { chats: [] };
    const chats = (await db.collection('chats').find({ _id: { $in: memberships.map((m) => m.chatId) } }).toArray()).filter((c) => c.type !== 'group' || genderMatches(user, c) || memberships.some((mm) => mm.chatId === c._id && mm.ownerAdded));
    const otherIds = chats.filter((c) => c.type === 'dm').flatMap((c) => c.memberIds);
    const usersMap = await loadUsersMap(db, otherIds);
    const byId = new Map(memberships.map((m) => [m.chatId, m]));
    const list = [];
    for (const chat of chats) list.push(await chatSummary(db, chat, byId.get(chat._id), user, usersMap));
    list.sort((a, b) => (b.pinned - a.pinned) || String(b.lastMessageAt).localeCompare(String(a.lastMessageAt)));
    return { chats: list };
  }, { auth: true });

  // Ungelesene Nachrichten gesamt (fuer das Abzeichen in der Navigation)
  r.get('/api/chats/unread', async (ctx) => {
    const { db, user } = ctx;
    markDelivered(db, user._id);
    const memberships = await db.collection('memberships').find({ userId: user._id, hidden: { $ne: true }, muted: { $ne: true } }).toArray();
    let total = 0;
    for (const m of memberships) {
      const since = [m.lastReadAt || '', m.clearedAt || ''].sort().pop();
      total += await db.collection('messages').countDocuments({ chatId: m.chatId, senderId: { $ne: user._id }, createdAt: { $gt: since }, hiddenFor: { $ne: user._id }, deletedForAll: { $ne: true } });
      if (m.markedUnread) total += 1;
    }
    return { total };
  }, { auth: true });

  // Gruppen-Browser: oeffentliche Gruppen entdecken (Suche, Kategorie, Sortierung)
  r.get('/api/chats/directory', async (ctx) => {
    const { db, user, query } = ctx;
    const q = { type: 'group', isPublic: true };
    // Strikte Trennung: Maenner sehen nur Maenner-Gruppen, verifizierte Frauen nur Frauen-Gruppen
    if (isOwner(user)) { /* Betreiber sieht beide Bereiche */ }
    else if (user.gender === 'male') q.genderRestriction = 'male';
    else if (user.gender === 'female' && user.womenVerified) q.genderRestriction = 'female';
    else return { groups: [], categories: {}, total: 0, side: user.gender === 'female' ? 'female-unverified' : 'none' };
    const s = String(query.q || '').trim().slice(0, 60);
    if (s) q.$or = [{ name: searchRegex(s) }, { description: searchRegex(s) }, { tags: s.toLowerCase().replace(/^#/, '') }];
    const cat = oneOf(query.category, GROUP_CATEGORIES, null);
    const sort = oneOf(query.sort, ['popular', 'active', 'new'], 'popular');
    const all = await db.collection('chats').find(q).limit(400).toArray();
    const groups = cat ? all.filter((g) => categoryOf(g) === cat) : all;
    const mine = new Set((await db.collection('memberships').find({ userId: user._id }).toArray()).map((m) => m.chatId));
    const pending = new Set((await db.collection('joinRequests').find({ userId: user._id, status: 'pending' }).toArray()).map((x) => x.chatId));
    const dayAgo = new Date(Date.now() - 86400000).toISOString();
    const out = [];
    for (const g of groups) {
      const members = await db.collection('memberships').find({ chatId: g._id }, { projection: { userId: 1 } }).toArray();
      const usersMap = await loadUsersMap(db, members.map((m) => m.userId).slice(0, 120));
      const online = [...usersMap.values()].filter(isOnline).length;
      const active24 = await db.collection('messages').countDocuments({ chatId: g._id, createdAt: { $gt: dayAgo }, type: { $ne: 'system' } });
      out.push({
        id: g._id, name: g.name, icon: g.icon, description: g.description, system: !!g.system,
        ...groupConfig(g), members: members.length, online, active24,
        isMember: mine.has(g._id), pending: pending.has(g._id), womenOnly: !!g.womenOnly, genderRestriction: restrictionOf(g),
        createdAt: g.createdAt, lastMessageAt: g.lastMessageAt
      });
    }
    const counts = {};
    all.forEach((g) => { const c = categoryOf(g); counts[c] = (counts[c] || 0) + 1; });
    const cmp = sort === 'new' ? (a, b) => String(b.createdAt).localeCompare(String(a.createdAt))
      : sort === 'active' ? (a, b) => (b.active24 - a.active24) || (b.online - a.online) || (b.members - a.members)
        : (a, b) => (b.members - a.members) || (b.online - a.online);
    out.sort(cmp);
    return { groups: out.slice(0, 120), categories: counts, total: all.length, side: user.gender };
  }, { auth: true });

  // Gruppenprofil ansehen (auch ohne Mitgliedschaft, solange die Gruppe oeffentlich ist oder ein Einladungscode vorliegt)
  r.get('/api/chats/:id/preview', async (ctx) => {
    const { db, user, params, query } = ctx;
    const chat = await getChat(db, params.id);
    if (chat.type !== 'group') fail(404, 'Dieser Chat existiert nicht.');
    const mem = await getMembership(db, chat._id, user._id, false);
    if (!mem && !canEnter(user, chat)) fail(404, 'Diese Gruppe gibt es nicht.');
    if (!mem && !chat.isPublic && query.code !== chat.inviteCode) fail(403, 'Diese Gruppe ist privat.');
    const members = await db.collection('memberships').find({ chatId: chat._id }).sort({ joinedAt: 1 }).toArray();
    const usersMap = await loadUsersMap(db, members.map((m) => m.userId).slice(0, 150));
    const online = [...usersMap.values()].filter(isOnline).length;
    const cfg = groupConfig(chat);
    const owner = chat.ownerId ? (await loadUsersMap(db, [chat.ownerId])).get(chat.ownerId) : null;
    const dayAgo = new Date(Date.now() - 86400000).toISOString();
    const req = mem ? null : await db.collection('joinRequests').findOne({ chatId: chat._id, userId: user._id, status: 'pending' });
    return {
      group: {
        id: chat._id, name: chat.name, icon: chat.icon, description: chat.description, system: !!chat.system, isPublic: !!chat.isPublic,
        ...cfg, genderRestriction: restrictionOf(chat), members: members.length, online, createdAt: chat.createdAt,
        active24: await db.collection('messages').countDocuments({ chatId: chat._id, createdAt: { $gt: dayAgo }, type: { $ne: 'system' } }),
        isMember: !!mem, pending: !!req, canEnter: canEnter(user, chat), banned: (chat.bannedIds || []).includes(user._id),
        full: cfg.maxMembers > 0 && members.length >= cfg.maxMembers,
        owner: owner ? userCard(owner) : null,
        sample: cfg.showMembers ? members.slice(0, 10).map((m) => usersMap.get(m.userId)).filter(Boolean).map(userCard) : []
      }
    };
  }, { auth: true });

  // Neue Gruppe erstellen
  r.post('/api/chats/groups', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('mkgroup:' + user._id, 10, 3600000);
    const name = str(body.name, { max: 60, min: 2, field: 'Gruppenname' });
    const description = str(body.description || '', { max: 300, field: 'Beschreibung' });
    const icon = str(body.icon || '💬', { max: 8, field: 'Symbol' }) || '💬';
    await assertGroupLimit(db, user._id);
    // Das Geschlecht der Gruppe ergibt sich immer aus dem Ersteller (strikte Trennung, auch fuer den Betreiber)
    const womenOnly = user.gender === 'female';
    if (womenOnly && !user.womenVerified) fail(403, 'Frauen-Gruppen koennen nur verifizierte Frauen erstellen.');
    if (!womenOnly && user.gender !== 'male') fail(403, 'Bitte waehle zuerst dein Geschlecht.', { code: 'GENDER_RESTRICTED' });
    const cfgSet = readGroupConfig(body, ctx.storage, planLimits(user));
    if (cfgSet.maxMembers === undefined) cfgSet.maxMembers = GROUP_MAX_MEMBERS;
    const chat = {
      ...cfgSet,
      womenOnly,
      genderRestriction: womenOnly ? 'female' : 'male',
      _id: newId(), type: 'group', system: false, name, description, icon, ownerId: user._id,
      isPublic: bool(body.isPublic, true), inviteCode: newId().slice(0, 10), pinned: null,
      lastMessage: null, lastMessageAt: now(), createdAt: now()
    };
    await db.collection('chats').insertOne(chat);
    await addMember(db, chat._id, user._id, 'owner');
    await systemMessage(db, chat, `${user.name} hat die Gruppe „${name}“ erstellt.`);
    const people = Array.isArray(body.memberIds) && body.memberIds.length ? await addPeopleToGroup(db, chat, user, body.memberIds) : { added: [], skipped: [] };
    return { chatId: chat._id, added: people.added.length, skipped: people.skipped };
  }, { auth: true });

  // Zufaellige offene Gruppe finden ("Shuffle")
  r.post('/api/chats/shuffle', async (ctx) => {
    const { db, user } = ctx;
    await assertGroupLimit(db, user._id);
    const mine = new Set((await db.collection('memberships').find({ userId: user._id }).toArray()).map((m) => m.chatId));
    const candidates = (await db.collection('chats').find({ type: 'group', isPublic: true }).toArray()).filter((c) => !mine.has(c._id) && canEnter(user, c));
    if (!candidates.length) fail(404, 'Du bist bereits in allen offenen Gruppen. Erstelle doch eine eigene!');
    const chat = candidates[Math.floor(Math.random() * candidates.length)];
    await addMember(db, chat._id, user._id, 'member');
    await systemMessage(db, chat, `${user.name} ist der Gruppe beigetreten.`);
    return { chatId: chat._id };
  }, { auth: true });

  // Admins (Ersteller/Admin) nehmen Personen direkt in die Gruppe auf – ohne Einladung und Zustimmung
  r.post('/api/chats/:id/members', async (ctx) => {
    const { db, user, params, body } = ctx;
    rateLimit('grpadd:' + user._id, 20, 3600000);
    const chat = await getChat(db, params.id);
    if (chat.type !== 'group' || chat.system) fail(400, 'Hier kann man niemanden direkt hinzufügen.');
    const asAdmin = isOwner(user) || isAdmin(await getMembership(db, chat._id, user._id));
    let ids = Array.isArray(body.userIds) ? body.userIds : (body.userId ? [body.userId] : []);
    if (!ids.length) fail(400, 'Bitte wähle mindestens eine Person.');
    const skippedPre = [];
    if (!asAdmin) {
      // Normale Mitglieder duerfen nur eigene Freunde direkt aufnehmen – und nicht in Gruppen mit Beitritt nach Genehmigung
      if (groupConfig(chat).joinMode === 'approval') fail(403, 'In dieser Gruppe entscheiden die Admins, wer aufgenommen wird.');
      const mine = new Set(await friendIds(db, user._id));
      ids = ids.filter((id) => { if (mine.has(String(id))) return true; skippedPre.push({ id: String(id), name: '?', reason: 'ist nicht dein Freund' }); return false; });
      if (!ids.length) fail(403, 'Ohne Rückfrage kannst du nur deine Freunde hinzufügen.');
    }
    const res = await addPeopleToGroup(db, chat, user, ids);
    res.skipped.push(...skippedPre);
    return { added: res.added, skipped: res.skipped };
  }, { auth: true });

  // Eine Person direkt in die Gruppe einladen (jedes Mitglied darf das): sie bekommt eine Benachrichtigung mit Beitrittslink
  r.post('/api/chats/:id/invite', async (ctx) => {
    const { db, user, params, body } = ctx;
    rateLimit('grpinvite:' + user._id, 60, 3600000);
    const chat = await getChat(db, params.id);
    if (chat.type !== 'group') fail(400, 'Nur in Gruppen kann man einladen.');
    await getMembership(db, chat._id, user._id);
    const target = await db.collection('users').findOne({ _id: String(body.userId || '') });
    const cannot = () => fail(403, 'Diese Person kann nicht in diese Gruppe eingeladen werden.');
    if (!target || target._id === user._id || (target.blockedIds || []).includes(user._id) || (chat.bannedIds || []).includes(target._id)) cannot();
    if (!canEnter(target, chat)) cannot();
    if (await getMembership(db, chat._id, target._id, false)) fail(409, 'Diese Person ist schon in der Gruppe.');
    const key = `${chat._id}:${target._id}`;
    const ex = await db.collection('groupinvites').findOne({ key });
    if (ex && Date.now() - Date.parse(ex.at) < 86400000) fail(409, 'Diese Person wurde schon eingeladen.');
    if (ex) await db.collection('groupinvites').updateOne({ _id: ex._id }, { $set: { at: now(), by: user._id } });
    else await db.collection('groupinvites').insertOne({ _id: newId(), key, chatId: chat._id, userId: target._id, by: user._id, at: now() });
    await notify(db, target._id, 'group-invite', user, {
      link: `#/chat/join/${chat._id}/${chat.inviteCode}`, chatId: chat._id,
      text: `${user.name} hat dich in die Gruppe „${chat.name}“ eingeladen.`, textEn: `${user.name} invited you to the group “${chat.name}”.`
    });
    return { ok: true };
  }, { auth: true });

  // Einer Gruppe beitreten (oeffentlich oder per Einladungscode); bei „Beitritt mit Genehmigung“ wird eine Anfrage gestellt
  r.post('/api/chats/:id/join', async (ctx) => {
    const { db, user, params, body } = ctx;
    const chat = await getChat(db, params.id);
    if (chat.type !== 'group') fail(400, 'Diesem Chat kann man nicht beitreten.');
    if (chat.challenge) fail(403, 'Challenge-Gruppen kann man nur ueber den Community-Tab betreten.');
    if (await getMembership(db, chat._id, user._id, false)) return { chatId: chat._id, already: true };
    assertCanEnter(user, chat);
    const viaInvite = !!body.code && body.code === chat.inviteCode;
    if (!chat.isPublic && !viaInvite) fail(403, 'Diese Gruppe ist privat. Du brauchst einen gueltigen Einladungslink.');
    if ((chat.bannedIds || []).includes(user._id)) fail(403, 'Du wurdest aus dieser Gruppe entfernt.');
    const cfg = groupConfig(chat);
    if (cfg.maxMembers > 0 && (await memberCount(db, chat._id)) >= cfg.maxMembers) fail(409, 'Diese Gruppe ist voll.', { code: 'GROUP_FULL' });
    if (!isMainId(chat._id)) await assertGroupLimit(db, user._id);
    if (cfg.joinMode === 'approval') {   // auch mit Einladung: Gruppen mit Genehmigung pruefen jede Anfrage
      const ex = await db.collection('joinRequests').findOne({ chatId: chat._id, userId: user._id, status: 'pending' });
      if (!ex) {
        if (cfg.joinQuestion && !String(body.message || '').trim()) fail(400, 'Bitte beantworte die Frage des Gruppen-Teams.', { code: 'ANSWER_REQUIRED' });
        rateLimit('joinreq:' + user._id, 20, 3600000);
        await db.collection('joinRequests').insertOne({ _id: newId(), chatId: chat._id, userId: user._id, status: 'pending', message: str(body.message || '', { max: 300, field: 'Nachricht' }), createdAt: now() });
      }
      return { pending: true, chatId: chat._id };
    }
    await addMember(db, chat._id, user._id, 'member');
    await systemMessage(db, chat, `${user.name} ist der Gruppe beigetreten.`);
    return { chatId: chat._id, welcome: cfg.welcome, rules: cfg.rules };
  }, { auth: true });

  // Beitrittsanfrage zurueckziehen
  r.delete('/api/chats/:id/request', async (ctx) => {
    await ctx.db.collection('joinRequests').deleteMany({ chatId: ctx.params.id, userId: ctx.user._id, status: 'pending' });
    return { ok: true };
  }, { auth: true });

  // Offene Anfragen (Admins)
  r.get('/api/chats/:id/requests', async (ctx) => {
    const { db, user, params } = ctx;
    const chat = await getChat(db, params.id);
    const me = await getMembership(db, chat._id, user._id);
    if (chat.type !== 'group' || !isAdmin(me)) fail(403, 'Nur Admins sehen Beitrittsanfragen.');
    const reqs = await db.collection('joinRequests').find({ chatId: chat._id, status: 'pending' }).sort({ createdAt: 1 }).limit(200).toArray();
    const usersMap = await loadUsersMap(db, reqs.map((x) => x.userId));
    return { requests: reqs.filter((x) => usersMap.has(x.userId)).map((x) => ({ user: userCard(usersMap.get(x.userId)), message: x.message || '', createdAt: x.createdAt })) };
  }, { auth: true });

  // Anfrage annehmen / ablehnen (Admins)
  r.post('/api/chats/:id/requests/:userId', async (ctx) => {
    const { db, user, params, body } = ctx;
    const chat = await getChat(db, params.id);
    const me = await getMembership(db, chat._id, user._id);
    if (chat.type !== 'group' || !isAdmin(me)) fail(403, 'Nur Admins koennen Anfragen bearbeiten.');
    const reqDoc = await db.collection('joinRequests').findOne({ chatId: chat._id, userId: params.userId, status: 'pending' });
    if (!reqDoc) fail(404, 'Diese Anfrage gibt es nicht mehr.');
    if (body.approve === true) {
      const cfg = groupConfig(chat);
      if (cfg.maxMembers > 0 && (await memberCount(db, chat._id)) >= cfg.maxMembers) fail(409, 'Die Gruppe ist voll.', { code: 'GROUP_FULL' });
      const target = await db.collection('users').findOne({ _id: params.userId });
      if (!target) { await db.collection('joinRequests').deleteOne({ _id: reqDoc._id }); fail(404, 'Dieses Konto existiert nicht mehr.'); }
      if (!isMainId(chat._id)) { try { await assertGroupLimit(db, target._id); } catch (e) { fail(409, `${target.name} ist schon in zu vielen Gruppen.`); } }
      if (!canEnter(target, chat)) { await db.collection('joinRequests').deleteOne({ _id: reqDoc._id }); fail(403, `${target.name} darf dieser Gruppe nicht beitreten (Geschlechtertrennung).`); }
      if (!(await getMembership(db, chat._id, target._id, false))) {
        await addMember(db, chat._id, target._id, 'member');
        await systemMessage(db, chat, `${target.name} ist der Gruppe beigetreten.`);
      }
    }
    await db.collection('joinRequests').deleteOne({ _id: reqDoc._id });
    return { ok: true };
  }, { auth: true });

  // Gesperrte Mitglieder (Admins) und Entsperren
  r.get('/api/chats/:id/bans', async (ctx) => {
    const { db, user, params } = ctx;
    const chat = await getChat(db, params.id);
    const me = await getMembership(db, chat._id, user._id);
    if (chat.type !== 'group' || !isAdmin(me)) fail(403, 'Nur Admins sehen die Sperrliste.');
    const usersMap = await loadUsersMap(db, chat.bannedIds || []);
    return { banned: (chat.bannedIds || []).filter((id) => usersMap.has(id)).map((id) => userCard(usersMap.get(id))) };
  }, { auth: true });

  r.delete('/api/chats/:id/bans/:userId', async (ctx) => {
    const { db, user, params } = ctx;
    const chat = await getChat(db, params.id);
    const me = await getMembership(db, chat._id, user._id);
    if (chat.type !== 'group' || !isAdmin(me)) fail(403, 'Nur Admins koennen entsperren.');
    await db.collection('chats').updateOne({ _id: chat._id }, { $pull: { bannedIds: params.userId } });
    return { ok: true };
  }, { auth: true });

  // Gruppe loeschen (nur Ersteller)
  r.delete('/api/chats/:id', async (ctx) => {
    const { db, user, params } = ctx;
    const chat = await getChat(db, params.id);
    const me = await getMembership(db, chat._id, user._id);
    if (chat.type !== 'group' || chat.system || me.role !== 'owner') fail(403, 'Nur der Ersteller kann die Gruppe loeschen.');
    await db.collection('chats').deleteOne({ _id: chat._id });
    await db.collection('memberships').deleteMany({ chatId: chat._id });
    await db.collection('messages').deleteMany({ chatId: chat._id });
    await db.collection('joinRequests').deleteMany({ chatId: chat._id });
    return { ok: true };
  }, { auth: true });

  r.post('/api/chats/:id/leave', async (ctx) => {
    const { db, user, params } = ctx;
    const chat = await getChat(db, params.id);
    if (isMainId(chat._id)) fail(400, 'Die Hauptgruppe kann man nicht verlassen.');
    if (chat.type !== 'group') fail(400, 'Privatchats kannst du loeschen, aber nicht verlassen.');
    const m = await getMembership(db, chat._id, user._id);
    await db.collection('memberships').deleteOne({ _id: m._id });
    const rest = await db.collection('memberships').find({ chatId: chat._id }).sort({ joinedAt: 1 }).toArray();
    if (!rest.length && !chat.system) {
      await db.collection('chats').deleteOne({ _id: chat._id });
      await db.collection('messages').deleteMany({ chatId: chat._id });
      return { ok: true, deleted: true };
    }
    if (chat.ownerId === user._id) {
      const heir = rest.find((x) => x.role === 'admin') || rest[0];
      if (heir) {
        await db.collection('memberships').updateOne({ _id: heir._id }, { $set: { role: 'owner' } });
        await db.collection('chats').updateOne({ _id: chat._id }, { $set: { ownerId: heir.userId } });
      }
    }
    await systemMessage(db, chat, `${user.name} hat die Gruppe verlassen.`);
    return { ok: true };
  }, { auth: true });

  // Privatchat oeffnen (oder anlegen)
  r.post('/api/chats/dm/:userId', async (ctx) => {
    const { db, user, params } = ctx;
    if (params.userId === user._id) fail(400, 'Du kannst dir nicht selbst schreiben.');
    const other = await db.collection('users').findOne({ _id: params.userId });
    if (!other) fail(404, 'Nutzer nicht gefunden.');
    const key = dmKey(user._id, other._id);
    let chat = await db.collection('chats').findOne({ dmKey: key });
    if (!chat) {
      await assertCanDm(db, user, other);
      chat = { _id: newId(), type: 'dm', dmKey: key, memberIds: [user._id, other._id], pinned: null, lastMessage: null, lastMessageAt: now(), createdAt: now() };
      await db.collection('chats').insertOne(chat);
      await addMember(db, chat._id, user._id, 'member');
      await addMember(db, chat._id, other._id, 'member', { hidden: true });
    } else {
      await db.collection('memberships').updateOne({ chatId: chat._id, userId: user._id }, { $set: { hidden: false } });
    }
    return { chatId: chat._id };
  }, { auth: true });

  // Details: Gruppeninfo, Mitglieder, Rechte
  r.get('/api/chats/:id', async (ctx) => {
    const { db, user, params } = ctx;
    const chat = await getChat(db, params.id);
    const me = await getMembership(db, chat._id, user._id);
    const members = await db.collection('memberships').find({ chatId: chat._id }).sort({ joinedAt: 1 }).limit(500).toArray();
    const usersMap = await loadUsersMap(db, members.map((m) => m.userId));
    const summary = await chatSummary(db, chat, me, user, usersMap);
    const roleOrder = { owner: 0, admin: 1, member: 2 };
    const memberList = members.filter((m) => usersMap.has(m.userId) && (m.ownerAdded || genderMatches(usersMap.get(m.userId), chat))).map((m) => {
      const u = usersMap.get(m.userId);
      return { ...userCard(u), role: m.role, silenced: !!(m.mutedUntil && m.mutedUntil > now()), online: isOnline(u), lastSeenAt: mergeSettings(u.settings).privacy.showOnline ? u.lastSeenAt : null, isMe: u._id === user._id };
    }).sort((a, b) => (b.isMe - a.isMe) || (roleOrder[a.role] - roleOrder[b.role]) || (b.online - a.online) || a.name.localeCompare(b.name));
    let pinned = chat.pinned;
    if (pinned) {
      const pm = await db.collection('messages').findOne({ _id: pinned.messageId });
      if (!pm || pm.deletedForAll) pinned = null;
    }
    const readState = chat.type === 'dm' ? { otherLastReadAt: await dmReadState(db, chat, user), otherDeliveredAt: await dmDelivered(db, chat, user) } : null;
    return {
      chat: {
        ...summary,
        createdAt: chat.createdAt,
        ownerId: chat.ownerId || null,
        memberCount: members.length,
        onlineCount: memberList.filter((m) => m.online).length,
        ...(chat.type === 'group' ? groupConfig(chat) : {}),
        isPublic: !!chat.isPublic,
        pendingRequests: chat.type === 'group' && isAdmin(me) ? await db.collection('joinRequests').countDocuments({ chatId: chat._id, status: 'pending' }) : 0,
        myMutedUntil: me.mutedUntil || null,
        inviteCode: chat.type === 'group' ? chat.inviteCode : null,   // jedes Mitglied darf einladen
        pinnedMessage: pinned,
        meeting: chat.type === 'group' ? await meetingOut(db, await activeMeeting(db, chat._id), user._id) : null,
        canEdit: chat.type === 'group' && !chat.system && isAdmin(me),
        canModerate: chat.type === 'group' && isAdmin(me),
        readState
      },
      members: memberList
    };
  }, { auth: true });

  // Gruppe bearbeiten (Admins)
  r.patch('/api/chats/:id', async (ctx) => {
    const { db, user, params, body } = ctx;
    const chat = await getChat(db, params.id);
    const me = await getMembership(db, chat._id, user._id);
    if (chat.type !== 'group' || chat.system || !isAdmin(me)) fail(403, 'Nur Admins koennen die Gruppe bearbeiten.');
    const ownerUser = chat.ownerId === user._id ? user : await db.collection('users').findOne({ _id: chat.ownerId });
    const set = readGroupConfig(body, ctx.storage, { ...planLimits(ownerUser), keep: chat.maxMembers, keepSlow: chat.slowMode });
    if (body.name !== undefined) set.name = str(body.name, { max: 60, min: 2, field: 'Gruppenname' });
    if (body.description !== undefined) set.description = str(body.description, { max: 300, field: 'Beschreibung' });
    if (body.icon !== undefined) set.icon = str(body.icon, { max: 8, min: 1, field: 'Symbol' });
    if (body.isPublic !== undefined) set.isPublic = bool(body.isPublic, chat.isPublic);
    if (body.newInvite) set.inviteCode = newId().slice(0, 10);
    if (set.maxMembers && set.maxMembers < (await memberCount(db, chat._id))) fail(400, 'Das Limit ist kleiner als die aktuelle Mitgliederzahl.');
    await db.collection('chats').updateOne({ _id: chat._id }, { $set: set });
    // Alte Bilder aufraeumen, wenn sie ersetzt oder entfernt wurden
    for (const k of ['banner', 'iconImage', 'wallpaper']) {
      if (set[k] !== undefined && chat[k] && chat[k].publicId && (!set[k] || set[k].publicId !== chat[k].publicId)) ctx.storage.destroy(chat[k].publicId, 'image');
    }
    if (set.name && set.name !== chat.name) await systemMessage(db, chat, `${user.name} hat die Gruppe in „${set.name}“ umbenannt.`);
    if (set.joinMode === 'open' && chat.joinMode === 'approval') {
      const pend = await db.collection('joinRequests').find({ chatId: chat._id, status: 'pending' }).toArray();
      for (const rq of pend) {
        try { const tu = await db.collection('users').findOne({ _id: rq.userId }); if (tu && canEnter(tu, chat) && !(await getMembership(db, chat._id, rq.userId, false))) await addMember(db, chat._id, rq.userId, 'member'); } catch { /* ignore */ }
        await db.collection('joinRequests').deleteOne({ _id: rq._id });
      }
    }
    return { ok: true };
  }, { auth: true });

  // Mitglied stummschalten (darf dann nicht schreiben), minutes: 0 = aufheben, -1 = unbegrenzt
  r.post('/api/chats/:id/members/:userId/silence', async (ctx) => {
    const { db, user, params, body } = ctx;
    const chat = await getChat(db, params.id);
    const me = await getMembership(db, chat._id, user._id);
    if (chat.type !== 'group' || !isAdmin(me)) fail(403, 'Nur Admins koennen Mitglieder stummschalten.');
    const target = await getMembership(db, chat._id, params.userId);
    if (target.role === 'owner' || (target.role === 'admin' && me.role !== 'owner')) fail(403, 'Dieses Mitglied kannst du nicht stummschalten.');
    const minutes = intParam(body.minutes, { min: -1, max: 60 * 24 * 30, fallback: 0 });
    const until = minutes === 0 ? null : minutes < 0 ? '9999-12-31T00:00:00.000Z' : new Date(Date.now() + minutes * 60000).toISOString();
    await db.collection('memberships').updateOne({ _id: target._id }, { $set: { mutedUntil: until } });
    return { ok: true };
  }, { auth: true });

  // Persoenlicher Chat-Status: stumm, archiviert, angeheftet, (un)gelesen
  r.patch('/api/chats/:id/state', async (ctx) => {
    const { db, user, params, body } = ctx;
    const m = await getMembership(db, params.id, user._id);
    const set = {};
    ['muted', 'archived', 'pinned', 'markedUnread'].forEach((k) => { if (typeof body[k] === 'boolean') set[k] = body[k]; });
    if (body.read === true) { set.lastReadAt = now(); set.markedUnread = false; }
    if (set.pinned) {
      const pinnedCount = await db.collection('memberships').countDocuments({ userId: user._id, pinned: true, chatId: { $ne: m.chatId } });
      if (pinnedCount >= 3) fail(400, 'Du kannst maximal 3 Chats anheften.');
    }
    await db.collection('memberships').updateOne({ _id: m._id }, { $set: set });
    return { ok: true };
  }, { auth: true });

  // Chat fuer mich leeren / Privatchat fuer mich loeschen
  r.post('/api/chats/:id/clear', async (ctx) => {
    const { db, user, params, body } = ctx;
    const chat = await getChat(db, params.id);
    const m = await getMembership(db, chat._id, user._id);
    const set = { clearedAt: now(), lastReadAt: now(), markedUnread: false };
    if (body.hide && chat.type === 'dm') set.hidden = true;
    await db.collection('memberships').updateOne({ _id: m._id }, { $set: set });
    return { ok: true };
  }, { auth: true });

  // Nachrichten laden (since = fuer Live-Aktualisierung, before = aeltere)
  // "schreibt ..." (fluechtig, nur im Speicher)
  r.post('/api/chats/:id/typing', async (ctx) => {
    const { db, user, params } = ctx;
    const chat = await getChat(db, params.id);
    await getMembership(db, chat._id, user._id);
    let m = typingBy.get(chat._id); if (!m) { m = new Map(); typingBy.set(chat._id, m); }
    m.set(user._id, { name: user.name || user.username || '', at: Date.now() });
    return { ok: true };
  }, { auth: true });

  r.get('/api/chats/:id/messages', async (ctx) => {
    const { db, user, params, query } = ctx;
    markDelivered(db, user._id);
    const chat = await getChat(db, params.id);
    const m = await getMembership(db, chat._id, user._id);
    const limit = intParam(query.limit, { min: 1, max: 100, fallback: 50 });
    const q = { chatId: chat._id };
    if (m.clearedAt) q.createdAt = { $gt: m.clearedAt };
    let list;
    if (query.since) {
      q.updatedAt = { $gt: String(query.since) };
      list = await db.collection('messages').find(q).sort({ updatedAt: 1 }).limit(200).toArray();
    } else {
      if (query.before) q.createdAt = { ...(q.createdAt || {}), $lt: String(query.before) };
      list = (await db.collection('messages').find(q).sort({ createdAt: -1 }).limit(limit).toArray()).reverse();
    }
    const blocked = new Set(user.blockedIds || []);
    const usersMap = await loadUsersMap(db, list.map((x) => x.senderId));
    const messages = list
      .filter((x) => !blocked.has(x.senderId))
      .map((x) => messageOut(x, user, usersMap));
    const cursor = list.reduce((max, x) => (x.updatedAt > max ? x.updatedAt : max), String(query.since || ''));
    const tm = typingBy.get(chat._id); const typing = [];
    if (tm) for (const [uid, v] of tm) { if (Date.now() - v.at > 5000) tm.delete(uid); else if (uid !== user._id && !blocked.has(uid)) typing.push(v.name); }
    return { messages, cursor, hasMore: !query.since && list.length === limit, otherLastReadAt: await dmReadState(db, chat, user), otherDeliveredAt: await dmDelivered(db, chat, user), typing };
  }, { auth: true });

  // Nachricht senden (Text, Antwort oder Umfrage)
  r.post('/api/chats/:id/messages', async (ctx) => {
    const { db, user, params, body } = ctx;
    rateLimit('msg:' + user._id, 40, 60000);
    const chat = await getChat(db, params.id);
    const me = await getMembership(db, chat._id, user._id);
    if (chat.type === 'group' && !chat.system) {
      const cfg = groupConfig(chat);
      if (me.mutedUntil && me.mutedUntil > now()) fail(403, 'Ein Admin hat dich in dieser Gruppe stummgeschaltet.', { code: 'SILENCED' });
      if (!isAdmin(me)) {
        if (cfg.whoCanPost === 'admins') fail(403, 'In dieser Gruppe duerfen nur Admins schreiben.', { code: 'ADMINS_ONLY' });
        if (!cfg.allowLinks && /(https?:\/\/|www\.)\S+/i.test(String(body.text || '') + ' ' + String((body.poll && body.poll.question) || ''))) fail(403, 'In dieser Gruppe sind Links nicht erlaubt.', { code: 'LINKS_OFF' });
        if (body.media && !cfg.allowMedia) fail(403, 'In dieser Gruppe sind Fotos, Videos, Dateien und Sprachnachrichten ausgeschaltet.', { code: 'MEDIA_OFF' });
        if (body.poll && !cfg.allowPolls) fail(403, 'In dieser Gruppe sind Umfragen ausgeschaltet.', { code: 'POLLS_OFF' });
        if (cfg.slowMode > 0) {
          const last = await db.collection('messages').find({ chatId: chat._id, senderId: user._id }).sort({ createdAt: -1 }).limit(1).toArray();
          const wait = last.length ? Math.ceil((new Date(last[0].createdAt).getTime() + cfg.slowMode * 1000 - Date.now()) / 1000) : 0;
          if (wait > 0) fail(429, `Langsamer Modus: Du kannst in ${wait} s wieder schreiben.`, { code: 'SLOW_MODE', wait });
        }
      }
    }
    if (chat.type === 'dm') {
      const otherId = chat.memberIds.find((id) => id !== user._id);
      const other = await db.collection('users').findOne({ _id: otherId });
      if (!other) fail(410, 'Dieses Konto existiert nicht mehr.');
      await assertCanDm(db, user, other);
      await db.collection('memberships').updateOne({ chatId: chat._id, userId: otherId }, { $set: { hidden: false } });
    }
    const msg = { _id: newId(), chatId: chat._id, type: 'text', senderId: user._id, text: '', reactions: [], hiddenFor: [], createdAt: now(), updatedAt: now() };
    if (body.poll) {
      const question = str(body.poll.question, { max: 200, min: 1, field: 'Frage' });
      const options = (Array.isArray(body.poll.options) ? body.poll.options : [])
        .map((o) => String(o || '').trim().slice(0, 80)).filter(Boolean).slice(0, 10);
      if (options.length < 2) fail(400, 'Eine Umfrage braucht mindestens 2 Antworten.');
      msg.type = 'poll';
      msg.text = question;
      msg.poll = { question, options: options.map((t) => ({ text: t, votes: [] })) };
    } else if (body.media) {
      // Anhang: Foto, Video oder Sprachnachricht (optional mit Text darunter)
      const kind = oneOf(body.media.kind, ['image', 'video', 'audio', 'file'], null);
      if (!kind) fail(400, 'Unbekannter Anhang.');
      ctx.storage.assertOwnMedia(body.media);
      const dur = Number(body.media.duration);
      if (kind === 'audio' && !(dur > 0 && dur <= CHAT_VOICE_MAX_SECONDS + 1)) fail(400, 'Sprachnachrichten dauern hoechstens 5 Minuten.');
      msg.type = kind;
      msg.text = str(stripFaces(body.text || ''), { max: 2000, min: 0, field: 'Nachricht' });
      msg.media = { url: body.media.url, publicId: body.media.publicId, resourceType: kind === 'file' ? 'raw' : (body.media.resourceType || (kind === 'image' ? 'image' : 'video')), kind, name: kind === 'file' ? String(body.media.name || 'Datei').replace(/[\u0000-\u001f<>]/g, '').slice(0, 120) : undefined, size: kind === 'file' && Number(body.media.size) > 0 ? Math.round(Number(body.media.size)) : undefined, duration: Number.isFinite(dur) ? Math.round(dur * 10) / 10 : null };
    } else {
      msg.text = str(stripFaces(body.text).trim(), { max: 2000, min: 1, field: 'Nachricht' });
    }
    if (body.replyToId) {
      const orig = await db.collection('messages').findOne({ _id: String(body.replyToId), chatId: chat._id });
      if (orig && !orig.deletedForAll) {
        const sender = orig.senderId ? await db.collection('users').findOne({ _id: orig.senderId }, { projection: { name: 1 } }) : null;
        msg.replyTo = { id: orig._id, text: String(previewOf(orig) || '').slice(0, 200), senderName: sender ? sender.name : 'System' };
      }
    }
    await db.collection('messages').insertOne(msg);
    { const tm = typingBy.get(chat._id); if (tm) tm.delete(user._id); }
    const preview = previewOf(msg);
    await db.collection('chats').updateOne({ _id: chat._id }, { $set: { lastMessage: { text: preview.slice(0, 120), senderName: user.name, senderId: user._id, type: msg.type }, lastMessageAt: msg.createdAt } });
    await db.collection('memberships').updateOne({ _id: me._id }, { $set: { lastReadAt: msg.createdAt, markedUnread: false, hidden: false } });
    pushNewMessage(db, chat, msg, user, preview).catch(() => {});
    return { message: messageOut(msg, user, new Map([[user._id, user]])) };
  }, { auth: true });

  // Nachricht bearbeiten (eigene, innerhalb von 15 Minuten)
  r.patch('/api/messages/:id', async (ctx) => {
    const { db, user, params, body } = ctx;
    const msg = await db.collection('messages').findOne({ _id: params.id });
    if (!msg || msg.deletedForAll) fail(404, 'Nachricht nicht gefunden.');
    if (msg.senderId !== user._id || msg.type !== 'text') fail(403, 'Du kannst nur deine eigenen Textnachrichten bearbeiten.');
    if (Date.now() - Date.parse(msg.createdAt) > EDIT_WINDOW_MS) fail(400, 'Nachrichten koennen nur innerhalb von 15 Minuten bearbeitet werden.');
    const text = str(stripFaces(body.text).trim(), { max: 2000, min: 1, field: 'Nachricht' });
    await db.collection('messages').updateOne({ _id: msg._id }, { $set: { text, editedAt: now(), updatedAt: now() } });
    await refreshLastMessage(db, msg.chatId);
    return { ok: true };
  }, { auth: true });

  // Nachricht loeschen: ?for=me (nur fuer mich) oder ?for=all (fuer alle)
  r.delete('/api/messages/:id', async (ctx) => {
    const { db, user, params, query } = ctx;
    const msg = await db.collection('messages').findOne({ _id: params.id });
    if (!msg) fail(404, 'Nachricht nicht gefunden.');
    const me = await getMembership(db, msg.chatId, user._id);
    if (query.for === 'all') {
      if (msg.senderId !== user._id && !isAdmin(me)) fail(403, 'Nur eigene Nachrichten koennen fuer alle geloescht werden.');
      await db.collection('messages').updateOne({ _id: msg._id }, { $set: { deletedForAll: true, text: '', poll: null, media: null, reactions: [], updatedAt: now() } });
      const chat = await db.collection('chats').findOne({ _id: msg.chatId });
      if (chat && chat.pinned && chat.pinned.messageId === msg._id) await db.collection('chats').updateOne({ _id: chat._id }, { $set: { pinned: null } });
      await refreshLastMessage(db, msg.chatId);
    } else {
      await db.collection('messages').updateOne({ _id: msg._id }, { $addToSet: { hiddenFor: user._id }, $set: { updatedAt: now() } });
    }
    return { ok: true };
  }, { auth: true });

  // Reagieren (eine Reaktion pro Person, erneut tippen entfernt sie)
  r.post('/api/messages/:id/react', async (ctx) => {
    const { db, user, params, body } = ctx;
    if (!ALLOWED_REACTIONS.includes(body.emoji)) fail(400, 'Diese Reaktion gibt es nicht.');
    const msg = await db.collection('messages').findOne({ _id: params.id });
    if (!msg || msg.deletedForAll) fail(404, 'Nachricht nicht gefunden.');
    await getMembership(db, msg.chatId, user._id);
    const rc = await db.collection('chats').findOne({ _id: msg.chatId }, { projection: { type: 1, system: 1, allowReactions: 1 } });
    if (rc && rc.type === 'group' && !rc.system && rc.allowReactions === false) fail(403, 'In dieser Gruppe sind Reaktionen ausgeschaltet.', { code: 'REACTIONS_OFF' });
    const had = (msg.reactions || []).find((x) => x.userId === user._id);
    const reactions = (msg.reactions || []).filter((x) => x.userId !== user._id);
    if (!had || had.emoji !== body.emoji) reactions.push({ userId: user._id, emoji: body.emoji });
    await db.collection('messages').updateOne({ _id: msg._id }, { $set: { reactions, updatedAt: now() } });
    return { ok: true };
  }, { auth: true });

  // Umfrage: abstimmen (eine Stimme, erneut tippen nimmt sie zurueck)
  r.post('/api/messages/:id/vote', async (ctx) => {
    const { db, user, params, body } = ctx;
    const msg = await db.collection('messages').findOne({ _id: params.id });
    if (!msg || !msg.poll || msg.deletedForAll) fail(404, 'Umfrage nicht gefunden.');
    await getMembership(db, msg.chatId, user._id);
    const idx = intParam(body.option, { min: 0, max: msg.poll.options.length - 1, fallback: -1 });
    if (idx < 0) fail(400, 'Ungueltige Antwort.');
    const already = msg.poll.options[idx].votes.includes(user._id);
    const options = msg.poll.options.map((o, i) => ({ text: o.text, votes: o.votes.filter((v) => v !== user._id).concat(i === idx && !already ? [user._id] : []) }));
    await db.collection('messages').updateOne({ _id: msg._id }, { $set: { 'poll.options': options, updatedAt: now() } });
    return { ok: true };
  }, { auth: true });

  // Nachricht anheften / loesen
  r.post('/api/messages/:id/pin', async (ctx) => {
    const { db, user, params } = ctx;
    const msg = await db.collection('messages').findOne({ _id: params.id });
    if (!msg || msg.deletedForAll) fail(404, 'Nachricht nicht gefunden.');
    const pinMe = await getMembership(db, msg.chatId, user._id);
    await assertCanPin(db, msg.chatId, pinMe);
    const sender = msg.senderId ? await db.collection('users').findOne({ _id: msg.senderId }, { projection: { name: 1 } }) : null;
    await db.collection('chats').updateOne({ _id: msg.chatId }, { $set: { pinned: { messageId: msg._id, text: String(msg.text).slice(0, 200), senderName: sender ? sender.name : 'System', pinnedBy: user._id, pinnedAt: now() } } });
    return { ok: true };
  }, { auth: true });

  r.delete('/api/chats/:id/pin', async (ctx) => {
    const unpinMe = await getMembership(ctx.db, ctx.params.id, ctx.user._id);
    await assertCanPin(ctx.db, ctx.params.id, unpinMe);
    await ctx.db.collection('chats').updateOne({ _id: ctx.params.id }, { $set: { pinned: null } });
    return { ok: true };
  }, { auth: true });

  // Mitglieder verwalten (Admin ernennen / entfernen)
  r.post('/api/chats/:id/members/:userId/role', async (ctx) => {
    const { db, user, params, body } = ctx;
    const chat = await getChat(db, params.id);
    const me = await getMembership(db, chat._id, user._id);
    if (chat.type !== 'group' || me.role !== 'owner') fail(403, 'Nur der Gruppenersteller kann Admins ernennen.');
    const target = await getMembership(db, chat._id, params.userId);
    if (target.role === 'owner') fail(400, 'Der Ersteller bleibt Ersteller.');
    const role = body.role === 'admin' ? 'admin' : 'member';
    await db.collection('memberships').updateOne({ _id: target._id }, { $set: { role } });
    return { ok: true };
  }, { auth: true });

  r.delete('/api/chats/:id/members/:userId', async (ctx) => {
    const { db, user, params } = ctx;
    const chat = await getChat(db, params.id);
    const me = await getMembership(db, chat._id, user._id);
    if (chat.type !== 'group' || !isAdmin(me)) fail(403, 'Nur Admins koennen Mitglieder entfernen.');
    const target = await getMembership(db, chat._id, params.userId);
    if (target.role === 'owner' || (target.role === 'admin' && me.role !== 'owner')) fail(403, 'Dieses Mitglied kannst du nicht entfernen.');
    await db.collection('memberships').deleteOne({ _id: target._id });
    await db.collection('chats').updateOne({ _id: chat._id }, { $addToSet: { bannedIds: params.userId } });
    const removed = await db.collection('users').findOne({ _id: params.userId }, { projection: { name: 1 } });
    await systemMessage(db, chat, `${user.name} hat ${removed ? removed.name : 'ein Mitglied'} aus der Gruppe entfernt.`);
    return { ok: true };
  }, { auth: true });
}

// Zugestellt: sobald die App des Empfaengers Chats abruft, gilt alles bis dahin als zugestellt (graue Doppelhaken)
const deliveredAt = new Map();
export async function markDelivered(db, userId) {
  const last = deliveredAt.get(userId) || 0;
  if (Date.now() - last < 2000) return;
  deliveredAt.set(userId, Date.now());
  if (deliveredAt.size > 5000) deliveredAt.clear();
  await db.collection('memberships').updateMany({ userId }, { $set: { deliveredAt: now() } }).catch(() => {});
}
async function dmDelivered(db, chat, viewer) {
  if (chat.type !== 'dm') return null;
  const otherId = chat.memberIds.find((id) => id !== viewer._id);
  const m = await db.collection('memberships').findOne({ chatId: chat._id, userId: otherId });
  return m ? (m.deliveredAt || m.lastReadAt || null) : null;
}

// Lesebestaetigung im Privatchat – nur wenn beide sie eingeschaltet haben
async function dmReadState(db, chat, viewer) {
  if (chat.type !== 'dm') return null;
  const otherId = chat.memberIds.find((id) => id !== viewer._id);
  const [otherM, other] = await Promise.all([
    db.collection('memberships').findOne({ chatId: chat._id, userId: otherId }),
    db.collection('users').findOne({ _id: otherId }, { projection: { settings: 1 } })
  ]);
  if (!otherM || !other) return null;
  const bothShare = mergeSettings(viewer.settings).privacy.readReceipts && mergeSettings(other.settings).privacy.readReceipts;
  return bothShare ? otherM.lastReadAt : null;
}

export async function addMember(db, chatId, userId, role, extra = {}) {
  await db.collection('memberships').insertOne({
    _id: newId(), chatId, userId, role, joinedAt: now(), lastReadAt: now(),
    muted: false, archived: false, pinned: false, markedUnread: false, clearedAt: null, hidden: false, ...extra
  });
}

async function assertGroupLimit(db, userId) {
  const memberships = await db.collection('memberships').find({ userId, chatId: { $nin: ['main', 'main_f'] } }).toArray();
  if (!memberships.length) return;
  const chats = await db.collection('chats').find({ _id: { $in: memberships.map((m) => m.chatId) }, type: 'group' }, { projection: { _id: 1 } }).toArray();
  if (chats.length >= MAX_EXTRA_GROUPS) fail(409, `Du kannst maximal ${MAX_EXTRA_GROUPS} Gruppen (plus Hauptgruppe) angehoeren. Verlasse zuerst eine Gruppe.`, { code: 'GROUP_LIMIT' });
}

function previewOf(m) {
  if (m.type === 'poll') return ('📊 ' + m.text).slice(0, 120);
  if (m.type === 'image') return ('📷 ' + (m.text || 'Foto')).slice(0, 120);
  if (m.type === 'video') return ('🎬 ' + (m.text || 'Video')).slice(0, 120);
  if (m.type === 'audio') return '🎤 Sprachnachricht';
  if (m.type === 'file') return ('📎 ' + ((m.media && m.media.name) || m.text || 'Datei')).slice(0, 120);
  return String(m.text || '').slice(0, 120);
}

async function refreshLastMessage(db, chatId) {
  const last = await db.collection('messages').find({ chatId, deletedForAll: { $ne: true } }).sort({ createdAt: -1 }).limit(1).toArray();
  if (!last.length) { await db.collection('chats').updateOne({ _id: chatId }, { $set: { lastMessage: null } }); return; }
  const m = last[0];
  const sender = m.senderId ? await db.collection('users').findOne({ _id: m.senderId }, { projection: { name: 1 } }) : null;
  await db.collection('chats').updateOne({ _id: chatId }, { $set: { lastMessage: { text: previewOf(m), senderName: sender ? sender.name : '', senderId: m.senderId, type: m.type } } });
}
