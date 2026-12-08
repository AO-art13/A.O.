// ─────────────────────────────────────────────────────────────
//  Chats wie bei WhatsApp: Gruppen + Privatnachrichten (PN)
//  - dauerhaft gespeichert, an das Konto gebunden
//  - Antworten, Reaktionen, Bearbeiten, Loeschen (fuer mich/alle),
//    Anheften, Umfragen, Lesebestaetigungen, Stummschalten,
//    Archivieren, Als ungelesen markieren, Admins, Entfernen
// ─────────────────────────────────────────────────────────────
import { now, newId, fail, str, bool, intParam, rateLimit, oneOf } from './core.js';
import { userCard, isOnline, mergeSettings, searchRegex } from './model.js';
import { loadUsersMap, isFollowing } from './api-users.js';
import { isMainId } from './maingroups.js';

const MAX_EXTRA_GROUPS = 5;          // neben der Hauptgruppe
const CHAT_VOICE_MAX_SECONDS = 300;
const EDIT_WINDOW_MS = 15 * 60 * 1000;
const ALLOWED_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏', '🔥', '👏'];

export const SYSTEM_GROUPS = [
  { _id: 'main', name: 'Hauptgruppe Männer', icon: '👑', description: 'Die offizielle Hauptgruppe der A.O.-Community für Männer. Jeder Mann ist automatisch dabei.', genderRestriction: 'male' },
  { _id: 'g_natur', name: 'Natur & Achtsamkeit', icon: '🌿', description: 'Naturerlebnisse, frische Luft und kleine Auszeiten im Gruenen.' },
  { _id: 'g_gaming', name: 'Gaming Zone', icon: '🎮', description: 'Multiplayer-Abende, neue Games und Zocker-Talk.' },
  { _id: 'g_tech', name: 'Tech Talk', icon: '💡', description: 'Gadgets, Apps und Neuigkeiten aus der Welt der Technik.' },
  { _id: 'g_nasheed', name: 'Nasheed Treff', icon: '🎧', description: 'Die besten Nasheeds, neue Kuenstler und Gespraeche ueber Sound.' },
  { _id: 'g_kochen', name: 'Kochen & Backen', icon: '🍳', description: 'Rezepte, Kuechentipps und die besten Gerichte.' },
  { _id: 'g_sport', name: 'Sport & Fitness', icon: '💪', description: 'Workouts, Motivation und Trainingsplaene.' },
  { _id: 'g_talk', name: 'Feierabend-Talk', icon: '☕', description: 'Lockere Gespraeche nach Feierabend – ganz ohne Stress.' },
  { _id: 'g_hilfe', name: 'Hilfe & Support', icon: '🛟', description: 'Fragen zur Plattform? Hier wird geholfen.' }
];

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
}

// ── Hilfsfunktionen ──
async function getChat(db, id) {
  const chat = await db.collection('chats').findOne({ _id: id });
  if (!chat) fail(404, 'Dieser Chat existiert nicht.');
  return chat;
}

async function getMembership(db, chatId, userId, required = true) {
  const m = await db.collection('memberships').findOne({ chatId, userId });
  if (!m && required) fail(403, 'Du bist kein Mitglied dieses Chats.');
  return m;
}

// Geschlechter-Beschraenkung einer Gruppe: 'all' | 'female' | 'male' (serverseitig erzwungen)
export const restrictionOf = (chat) => (chat.womenOnly ? 'female' : chat.genderRestriction === 'male' ? 'male' : 'all');
function canEnter(user, chat) {
  const r = restrictionOf(chat);
  if (r === 'female') return !!user.womenVerified;
  if (r === 'male') return user.gender === 'male';
  return true;
}
function assertCanEnter(user, chat) {
  if (canEnter(user, chat)) return;
  if (restrictionOf(chat) === 'female') fail(403, 'Dieser Bereich ist nur fuer verifizierte Frauen.', { code: 'GENDER_RESTRICTED' });
  fail(403, 'Diese Gruppe ist nur für Männer.', { code: 'GENDER_RESTRICTED' });
}

const isAdmin = (m) => !!m && (m.role === 'owner' || m.role === 'admin');

async function memberCount(db, chatId) {
  return db.collection('memberships').countDocuments({ chatId });
}

async function systemMessage(db, chat, text) {
  const msg = { _id: newId(), chatId: chat._id, type: 'system', senderId: null, text, reactions: [], hiddenFor: [], createdAt: now(), updatedAt: now() };
  await db.collection('messages').insertOne(msg);
  await db.collection('chats').updateOne({ _id: chat._id }, { $set: { lastMessage: { text, senderName: '', senderId: null, type: 'system' }, lastMessageAt: msg.createdAt } });
}

function dmKey(a, b) { return [a, b].sort().join(':'); }

// Darf "sender" an "recipient" eine Privatnachricht schicken?
async function assertCanDm(db, sender, recipient) {
  if ((recipient.blockedIds || []).includes(sender._id)) fail(403, 'Diese Person kann keine Nachrichten von dir empfangen.');
  if ((sender.blockedIds || []).includes(recipient._id)) fail(403, 'Du hast diese Person blockiert. Hebe die Blockierung in den Einstellungen auf.');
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

export function registerChatRoutes(r) {
  // Alle Chats des Nutzers (Gruppen + PN)
  r.get('/api/chats', async (ctx) => {
    const { db, user } = ctx;
    const memberships = await db.collection('memberships').find({ userId: user._id, hidden: { $ne: true } }).toArray();
    if (!memberships.length) return { chats: [] };
    const chats = await db.collection('chats').find({ _id: { $in: memberships.map((m) => m.chatId) } }).toArray();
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
    const memberships = await db.collection('memberships').find({ userId: user._id, hidden: { $ne: true }, muted: { $ne: true } }).toArray();
    let total = 0;
    for (const m of memberships) {
      const since = [m.lastReadAt || '', m.clearedAt || ''].sort().pop();
      total += await db.collection('messages').countDocuments({ chatId: m.chatId, senderId: { $ne: user._id }, createdAt: { $gt: since }, hiddenFor: { $ne: user._id }, deletedForAll: { $ne: true } });
      if (m.markedUnread) total += 1;
    }
    return { total };
  }, { auth: true });

  // Oeffentliche Gruppen entdecken
  r.get('/api/chats/directory', async (ctx) => {
    const { db, user, query } = ctx;
    const q = { type: 'group', isPublic: true };
    if (!user.womenVerified) q.womenOnly = { $ne: true };
    if (user.gender !== 'male') q.genderRestriction = { $ne: 'male' };
    const s = String(query.q || '').trim().slice(0, 60);
    if (s) q.$or = [{ name: searchRegex(s) }, { description: searchRegex(s) }];
    const groups = await db.collection('chats').find(q).sort({ lastMessageAt: -1 }).limit(60).toArray();
    const mine = user ? new Set((await db.collection('memberships').find({ userId: user._id }).toArray()).map((m) => m.chatId)) : new Set();
    const out = [];
    for (const g of groups) {
      const members = await db.collection('memberships').find({ chatId: g._id }, { projection: { userId: 1 } }).toArray();
      const usersMap = await loadUsersMap(db, members.map((m) => m.userId).slice(0, 300));
      const online = [...usersMap.values()].filter(isOnline).length;
      out.push({ id: g._id, name: g.name, icon: g.icon, description: g.description, system: !!g.system, members: members.length, online, isMember: mine.has(g._id), womenOnly: !!g.womenOnly, genderRestriction: restrictionOf(g) });
    }
    return { groups: out };
  }, { auth: true });

  // Neue Gruppe erstellen
  r.post('/api/chats/groups', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('mkgroup:' + user._id, 10, 3600000);
    const name = str(body.name, { max: 60, min: 2, field: 'Gruppenname' });
    const description = str(body.description || '', { max: 300, field: 'Beschreibung' });
    const icon = str(body.icon || '💬', { max: 8, field: 'Symbol' }) || '💬';
    await assertGroupLimit(db, user._id);
    const womenOnly = body.genderRestriction === 'female';
    const menOnly = body.genderRestriction === 'male';
    if (womenOnly && !user.womenVerified) fail(403, 'Frauen-Gruppen koennen nur verifizierte Frauen erstellen.');
    if (menOnly && user.gender !== 'male') fail(403, 'Männer-Gruppen können nur Männer erstellen.', { code: 'GENDER_RESTRICTED' });
    const chat = {
      womenOnly,
      genderRestriction: womenOnly ? 'female' : menOnly ? 'male' : 'all',
      _id: newId(), type: 'group', system: false, name, description, icon, ownerId: user._id,
      isPublic: bool(body.isPublic, true), inviteCode: newId().slice(0, 10), pinned: null,
      lastMessage: null, lastMessageAt: now(), createdAt: now()
    };
    await db.collection('chats').insertOne(chat);
    await addMember(db, chat._id, user._id, 'owner');
    await systemMessage(db, chat, `${user.name} hat die Gruppe „${name}“ erstellt.`);
    return { chatId: chat._id };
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

  // Einer Gruppe beitreten (oeffentlich oder per Einladungscode)
  r.post('/api/chats/:id/join', async (ctx) => {
    const { db, user, params, body } = ctx;
    const chat = await getChat(db, params.id);
    if (chat.type !== 'group') fail(400, 'Diesem Chat kann man nicht beitreten.');
    if (await getMembership(db, chat._id, user._id, false)) return { chatId: chat._id, already: true };
    assertCanEnter(user, chat);
    if (!chat.isPublic && body.code !== chat.inviteCode) fail(403, 'Diese Gruppe ist privat. Du brauchst einen gueltigen Einladungslink.');
    if ((chat.bannedIds || []).includes(user._id)) fail(403, 'Du wurdest aus dieser Gruppe entfernt.');
    if (!isMainId(chat._id)) await assertGroupLimit(db, user._id);
    await addMember(db, chat._id, user._id, 'member');
    await systemMessage(db, chat, `${user.name} ist der Gruppe beigetreten.`);
    return { chatId: chat._id };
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
    const memberList = members.filter((m) => usersMap.has(m.userId)).map((m) => {
      const u = usersMap.get(m.userId);
      return { ...userCard(u), role: m.role, online: isOnline(u), lastSeenAt: mergeSettings(u.settings).privacy.showOnline ? u.lastSeenAt : null, isMe: u._id === user._id };
    }).sort((a, b) => (b.isMe - a.isMe) || (roleOrder[a.role] - roleOrder[b.role]) || (b.online - a.online) || a.name.localeCompare(b.name));
    let pinned = chat.pinned;
    if (pinned) {
      const pm = await db.collection('messages').findOne({ _id: pinned.messageId });
      if (!pm || pm.deletedForAll) pinned = null;
    }
    const readState = chat.type === 'dm' ? { otherLastReadAt: await dmReadState(db, chat, user) } : null;
    return {
      chat: {
        ...summary,
        createdAt: chat.createdAt,
        ownerId: chat.ownerId || null,
        memberCount: members.length,
        onlineCount: memberList.filter((m) => m.online).length,
        inviteCode: isAdmin(me) || chat.isPublic ? chat.inviteCode : null,
        pinnedMessage: pinned,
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
    const set = {};
    if (body.name !== undefined) set.name = str(body.name, { max: 60, min: 2, field: 'Gruppenname' });
    if (body.description !== undefined) set.description = str(body.description, { max: 300, field: 'Beschreibung' });
    if (body.icon !== undefined) set.icon = str(body.icon, { max: 8, min: 1, field: 'Symbol' });
    if (body.isPublic !== undefined) set.isPublic = bool(body.isPublic, chat.isPublic);
    if (body.newInvite) set.inviteCode = newId().slice(0, 10);
    await db.collection('chats').updateOne({ _id: chat._id }, { $set: set });
    if (set.name && set.name !== chat.name) await systemMessage(db, chat, `${user.name} hat die Gruppe in „${set.name}“ umbenannt.`);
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
  r.get('/api/chats/:id/messages', async (ctx) => {
    const { db, user, params, query } = ctx;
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
    return { messages, cursor, hasMore: !query.since && list.length === limit, otherLastReadAt: await dmReadState(db, chat, user) };
  }, { auth: true });

  // Nachricht senden (Text, Antwort oder Umfrage)
  r.post('/api/chats/:id/messages', async (ctx) => {
    const { db, user, params, body } = ctx;
    rateLimit('msg:' + user._id, 40, 60000);
    const chat = await getChat(db, params.id);
    const me = await getMembership(db, chat._id, user._id);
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
      msg.text = str(body.text || '', { max: 2000, min: 0, field: 'Nachricht' });
      msg.media = { url: body.media.url, publicId: body.media.publicId, resourceType: kind === 'file' ? 'raw' : (body.media.resourceType || (kind === 'image' ? 'image' : 'video')), kind, name: kind === 'file' ? String(body.media.name || 'Datei').replace(/[\u0000-\u001f<>]/g, '').slice(0, 120) : undefined, size: kind === 'file' && Number(body.media.size) > 0 ? Math.round(Number(body.media.size)) : undefined, duration: Number.isFinite(dur) ? Math.round(dur * 10) / 10 : null };
    } else {
      msg.text = str(body.text, { max: 2000, min: 1, field: 'Nachricht' });
    }
    if (body.replyToId) {
      const orig = await db.collection('messages').findOne({ _id: String(body.replyToId), chatId: chat._id });
      if (orig && !orig.deletedForAll) {
        const sender = orig.senderId ? await db.collection('users').findOne({ _id: orig.senderId }, { projection: { name: 1 } }) : null;
        msg.replyTo = { id: orig._id, text: String(previewOf(orig) || '').slice(0, 200), senderName: sender ? sender.name : 'System' };
      }
    }
    await db.collection('messages').insertOne(msg);
    const preview = previewOf(msg);
    await db.collection('chats').updateOne({ _id: chat._id }, { $set: { lastMessage: { text: preview.slice(0, 120), senderName: user.name, senderId: user._id, type: msg.type }, lastMessageAt: msg.createdAt } });
    await db.collection('memberships').updateOne({ _id: me._id }, { $set: { lastReadAt: msg.createdAt, markedUnread: false, hidden: false } });
    return { message: messageOut(msg, user, new Map([[user._id, user]])) };
  }, { auth: true });

  // Nachricht bearbeiten (eigene, innerhalb von 15 Minuten)
  r.patch('/api/messages/:id', async (ctx) => {
    const { db, user, params, body } = ctx;
    const msg = await db.collection('messages').findOne({ _id: params.id });
    if (!msg || msg.deletedForAll) fail(404, 'Nachricht nicht gefunden.');
    if (msg.senderId !== user._id || msg.type !== 'text') fail(403, 'Du kannst nur deine eigenen Textnachrichten bearbeiten.');
    if (Date.now() - Date.parse(msg.createdAt) > EDIT_WINDOW_MS) fail(400, 'Nachrichten koennen nur innerhalb von 15 Minuten bearbeitet werden.');
    const text = str(body.text, { max: 2000, min: 1, field: 'Nachricht' });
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
    await getMembership(db, msg.chatId, user._id);
    const sender = msg.senderId ? await db.collection('users').findOne({ _id: msg.senderId }, { projection: { name: 1 } }) : null;
    await db.collection('chats').updateOne({ _id: msg.chatId }, { $set: { pinned: { messageId: msg._id, text: String(msg.text).slice(0, 200), senderName: sender ? sender.name : 'System', pinnedBy: user._id, pinnedAt: now() } } });
    return { ok: true };
  }, { auth: true });

  r.delete('/api/chats/:id/pin', async (ctx) => {
    await getMembership(ctx.db, ctx.params.id, ctx.user._id);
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

async function addMember(db, chatId, userId, role, extra = {}) {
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
