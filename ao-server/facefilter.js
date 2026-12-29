// Gesichter-Emojis sind auf der ganzen Plattform gesperrt und werden aus allen Texten entfernt.
export const FACE_RE = /(?:[\u{1F600}-\u{1F644}\u{1F910}-\u{1F917}\u{1F920}-\u{1F925}\u{1F927}-\u{1F92F}\u{1F970}-\u{1F97A}\u{1F9D0}\u{1FAE0}-\u{1FAE8}\u{263A}\u{2639}\u{1F47F}\u{1F608}](?:\uFE0F|\p{Emoji_Modifier})*(?:\u200D[\u{1F300}-\u{1FAFF}\u{2640}\u{2642}]\uFE0F?)*)/gu;
export const stripFaces = (t) => String(t || '').replace(FACE_RE, '');

/** Entfernt Gesichter-Emojis rekursiv aus allen Textfeldern (ausser Passwoerter, Tokens, Codes). */
export function cleanFaces(v, key = '') {
  if (typeof v === 'string') return /pass|token|secret|code|hash|sig/i.test(key) ? v : stripFaces(v);
  if (Array.isArray(v)) return v.map((x) => cleanFaces(x, key));
  if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v)) o[k] = cleanFaces(v[k], k); return o; }
  return v;
}
