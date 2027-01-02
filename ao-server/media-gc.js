// ─────────────────────────────────────────────────────────────
//  Verzoegertes Loeschen von Mediendateien.
//  Problem: Ein Nutzer koennte in einem eigenen Beitrag die oeffentliche Datei eines anderen angeben und den Beitrag
//  danach loeschen – dann wuerde die Datei des anderen mitgeloescht. Darum wird "loeschen" nur vorgemerkt; erst nach einer
//  Wartezeit wird geprueft, ob irgendein Datensatz die Datei noch verwendet. Nur unbenutzte Dateien werden wirklich geloescht.
// ─────────────────────────────────────────────────────────────

// [Sammlung, Felder, in denen oeffentliche Datei-IDs stehen koennen]
export const MEDIA_REFS = [
  ['videos', ['mediaPublicId', 'thumbnailPublicId']],
  ['pictures', ['images.publicId']],
  ['users', ['avatarPublicId', 'bannerPublicId']],
  ['stories', ['media.publicId', 'texts.img.publicId']],
  ['messages', ['media.publicId']],
  ['chats', ['banner.publicId', 'iconImage.publicId', 'wallpaper.publicId']],
  ['products', ['images.publicId', 'video.publicId']],
  ['jobs', ['image.publicId']],
  ['employers', ['logo.publicId']],
  ['seekers', ['cv.publicId', 'documents.publicId']],
  ['applications', ['files.publicId', 'profile.cv.publicId']]
];

export const MEDIA_INDEXES = MEDIA_REFS.flatMap(([col, fields]) => fields.map((f) => [col, { [f]: 1 }]));

export async function mediaReferenced(db, publicId) {
  for (const [col, fields] of MEDIA_REFS) {
    const hit = await db.collection(col).findOne({ $or: fields.map((f) => ({ [f]: publicId })) }, { projection: { _id: 1 } });
    if (hit) return true;
  }
  return false;
}

const WAIT_MS = 90 * 1000;

export function startMediaGc(db, storage) {
  storage.attachGc(db);
  const sweep = async () => {
    try {
      const cutoff = new Date(Date.now() - WAIT_MS).toISOString();
      const due = await db.collection('media_gc').find({ at: { $lt: cutoff } }).limit(50).toArray();
      for (const item of due) {
        try {
          if (!(await mediaReferenced(db, item._id))) await storage.destroyNow(item._id, item.resourceType);
        } finally { await db.collection('media_gc').deleteOne({ _id: item._id }); }
      }
    } catch (e) { console.warn('Medien-Aufraeumen:', e.message); }
  };
  const t = setInterval(sweep, 30000); t.unref?.();
  return sweep;
}
