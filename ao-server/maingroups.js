// ─────────────────────────────────────────────────────────────
//  Getrennte Hauptgruppen: Maenner ('main', bestehende Gruppe) und Frauen ('main_f').
//  Frauen kommen erst nach der Verifizierung in ihre Hauptgruppe.
// ─────────────────────────────────────────────────────────────
import { now, newId } from './core.js';

export const MAIN_MEN = 'main';
export const MAIN_WOMEN = 'main_f';
export const isMainId = (id) => id === MAIN_MEN || id === MAIN_WOMEN;

/** In welche Hauptgruppe gehoert der Nutzer? (null = noch in keine, z. B. Geschlecht nicht gewaehlt oder Frau noch nicht verifiziert) */
export function mainGroupFor(user) {
  if (!user) return null;
  if (user.gender === 'male') return MAIN_MEN;
  if (user.gender === 'female' && user.womenVerified) return MAIN_WOMEN;
  return null;
}

/** Stellt sicher, dass der Nutzer genau in seiner Hauptgruppe ist (und nicht in der anderen). */
export async function syncMainGroup(db, user) {
  if (!user) return;
  const target = mainGroupFor(user);
  const other = target === MAIN_MEN ? [MAIN_WOMEN] : target === MAIN_WOMEN ? [MAIN_MEN] : [MAIN_MEN, MAIN_WOMEN];
  await db.collection('memberships').deleteMany({ userId: user._id, chatId: { $in: other } });
  if (!target) return;
  const exists = await db.collection('memberships').findOne({ chatId: target, userId: user._id });
  if (!exists) {
    await db.collection('memberships').insertOne({
      _id: newId(), chatId: target, userId: user._id, role: 'member', joinedAt: now(), lastReadAt: now(),
      muted: false, archived: false, pinned: false, markedUnread: false, clearedAt: null
    });
  }
}

/** Beim Serverstart (idempotent): Frauen-Hauptgruppe anlegen, alte Gruppe zur Maenner-Gruppe machen, Mitglieder umsortieren. */
export async function migrateMainGroups(db) {
  const chats = db.collection('chats');
  await chats.updateOne({ _id: MAIN_MEN, name: 'Hauptgruppe' }, { $set: { name: 'Hauptgruppe Männer', description: 'Die offizielle Hauptgruppe der A.O.-Community für Männer. Jeder Mann ist automatisch dabei.' } });
  await chats.updateOne({ _id: MAIN_MEN }, { $set: { genderRestriction: 'male' } });
  if (!(await chats.findOne({ _id: MAIN_WOMEN }, { projection: { _id: 1 } }))) {
    await chats.insertOne({
      _id: MAIN_WOMEN, type: 'group', system: true, name: 'Hauptgruppe Frauen', icon: '👑',
      description: 'Die offizielle Hauptgruppe der A.O.-Community für Frauen. Jede verifizierte Frau ist automatisch dabei.',
      ownerId: null, isPublic: true, inviteCode: newId().slice(0, 10), pinned: null, womenOnly: true, genderRestriction: 'female',
      lastMessage: null, lastMessageAt: now(), createdAt: now()
    });
  }
  const users = await db.collection('users').find({}).toArray();
  for (const u of users) await syncMainGroup(db, u);
}
