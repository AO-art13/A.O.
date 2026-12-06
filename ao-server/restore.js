// Stellt eine Sicherung aus backup.js wieder her.
//   MONGO_URI="..." node restore.js sicherung.ndjson.gz          (nur in LEERE Sammlungen)
//   MONGO_URI="..." node restore.js sicherung.ndjson.gz --force  (vorhandene Sammlungen vorher leeren)
//   node restore.js sicherung.ndjson.gz --pruefen                (nur Datei pruefen, ohne Datenbank)
import fs from 'fs';
import zlib from 'zlib';
import readline from 'readline';
import { BACKUP_COLLECTIONS } from './backup.js';

const file = process.argv[2];
const force = process.argv.includes('--force');
const dry = process.argv.includes('--pruefen');
const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
if (!file || (!uri && !dry)) { console.error('Aufruf: MONGO_URI="..." node restore.js datei.ndjson.gz [--force]   oder   node restore.js datei.ndjson.gz --pruefen'); process.exit(1); }
let client = null; let db = null;
if (!dry) {
  const { MongoClient } = await import('mongodb');
  client = new MongoClient(uri);
  await client.connect();
  db = client.db(process.env.MONGO_DB || 'ao');
  for (const c of BACKUP_COLLECTIONS) {
    const n = await db.collection(c).countDocuments({});
    if (n && !force) { console.error(`Abbruch: Sammlung "${c}" ist nicht leer (${n}). Mit --force vorher leeren.`); await client.close(); process.exit(2); }
  }
  if (force) for (const c of BACKUP_COLLECTIONS) await db.collection(c).deleteMany({});
}

const rl = readline.createInterface({ input: fs.createReadStream(file).pipe(zlib.createGunzip()), crlfDelay: Infinity });
const buf = {}; let total = 0; let ended = false; let header = false;
const flush = async (c) => { if (buf[c] && buf[c].length) { if (!dry) await db.collection(c).insertMany(buf[c], { ordered: false }); total += buf[c].length; buf[c] = []; } };
for await (const line of rl) {
  if (!line.trim()) continue;
  const o = JSON.parse(line);
  if (o.backup) { header = o.backup === 'ao'; continue; }
  if (o.end) { ended = true; continue; }
  if (!header || !BACKUP_COLLECTIONS.includes(o.c)) continue;
  (buf[o.c] = buf[o.c] || []).push(o.d);
  if (buf[o.c].length >= 500) await flush(o.c);
}
for (const c of Object.keys(buf)) await flush(c);
if (client) await client.close();
console.log(ended ? `${dry ? 'Datei ist in Ordnung' : 'Fertig'}: ${total} Datensaetze ${dry ? 'gefunden' : 'wiederhergestellt'}.` : `ACHTUNG: Datei war unvollstaendig (Ende fehlt). ${total} Datensaetze eingelesen.`);
