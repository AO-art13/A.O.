// ─────────────────────────────────────────────────────────────
//  Datensicherung: schreibt alle wichtigen Sammlungen als gepackte Textdatei (NDJSON + gzip).
//  Nicht enthalten: Sitzungen, E-Mail-Links, Ausweis-/Gesichtsfotos der Verifizierung, geheimer Schluessel.
//  Aufruf auf deinem Rechner:  MONGO_URI="..." node backup.js sicherung.ndjson.gz
//  Wiederherstellen:           MONGO_URI="..." node restore.js sicherung.ndjson.gz
// ─────────────────────────────────────────────────────────────
import fs from 'fs';
import zlib from 'zlib';
import { fileURLToPath } from 'url';

export const BACKUP_COLLECTIONS = ['users', 'videos', 'comments', 'reactions', 'views', 'adviews', 'follows', 'blocks', 'chats',
  'memberships', 'messages', 'notifications', 'reports', 'products', 'orders', 'carts', 'wishlists', 'adminlog'];

const write = (out, line) => new Promise((resolve, reject) => {
  const ok = out.write(line + '\n', (err) => (err ? reject(err) : undefined));
  if (ok) resolve(); else out.once('drain', resolve);
});

/** Schreibt die Sicherung in einen beschreibbaren Stream (z. B. gzip) und gibt die Zahl der Zeilen zurueck. */
export async function streamBackup(db, out) {
  let rows = 0;
  await write(out, JSON.stringify({ backup: 'ao', version: 1, at: new Date().toISOString() }));
  for (const c of BACKUP_COLLECTIONS) {
    let last = null;
    for (;;) {
      const q = last === null ? {} : { _id: { $gt: last } };
      const batch = await db.collection(c).find(q).sort({ _id: 1 }).limit(500).toArray();
      if (!batch.length) break;
      for (const d of batch) { await write(out, JSON.stringify({ c, d })); rows++; }
      last = batch[batch.length - 1]._id;
      if (batch.length < 500) break;
    }
  }
  await write(out, JSON.stringify({ end: true, rows }));
  return rows;
}

// Direkter Aufruf von der Kommandozeile
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2] || `ao-backup-${new Date().toISOString().slice(0, 10)}.ndjson.gz`;
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!uri) { console.error('Bitte MONGO_URI setzen.'); process.exit(1); }
  const { MongoClient } = await import('mongodb');
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(process.env.MONGO_DB || 'ao');
  const gz = zlib.createGzip();
  const fileStream = fs.createWriteStream(file, { mode: 0o600 });
  gz.pipe(fileStream);
  const rows = await streamBackup(db, gz);
  gz.end();
  await new Promise((r) => fileStream.on('close', r));
  await client.close();
  console.log(`Fertig: ${rows} Datensaetze in ${file}`);
}
