// ─────────────────────────────────────────────────────────────
//  Datei-Speicher: Cloudinary (Produktion) oder lokal (nur Tests)
//  Uploads gehen direkt vom Browser zu Cloudinary – der Server
//  signiert nur die Anfrage. So muss der Render-Server keine
//  grossen Videodateien durchreichen.
// ─────────────────────────────────────────────────────────────
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { HttpError, newId } from './core.js';

const LIMITS = {
  video: 100 * 1024 * 1024, // Cloudinary Free: max. 100 MB pro Video
  audio: 100 * 1024 * 1024,
  image: 10 * 1024 * 1024,
  file: 10 * 1024 * 1024 // Dokumente (PDF, Word, ZIP …): Cloudinary Free erlaubt max. 10 MB
};

function parseCloudinaryUrl(url) {
  const m = /^cloudinary:\/\/([^:]+):([^@]+)@(.+)$/.exec(String(url || '').trim());
  if (!m) return null;
  return { apiKey: m[1], apiSecret: m[2], cloudName: m[3] };
}

function cloudinarySignature(params, secret) {
  const toSign = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&');
  return crypto.createHash('sha1').update(toSign + secret).digest('hex');
}

// Cloudinary behandelt Audio als Ressourcentyp "video"
const resourceTypeFor = (kind) => (kind === 'image' ? 'image' : kind === 'file' ? 'raw' : 'video');

export function createStorage({ cloudinaryUrl, localDir, publicBaseUrl }) {
  let gcDb = null;   // gesetzt von media-gc.js: dann wird "loeschen" nur vorgemerkt
  const cloud = parseCloudinaryUrl(cloudinaryUrl);
  const useLocal = !cloud && !!localDir;
  if (useLocal) fs.mkdirSync(localDir, { recursive: true });

  return {
    provider: cloud ? 'cloudinary' : useLocal ? 'local' : 'none',
    limits: LIMITS,

    // Liefert dem Browser alles, was er fuer den direkten Upload braucht
    signUpload(kind) {
      if (!LIMITS[kind]) throw new HttpError(400, 'Unbekannter Dateityp.');
      if (cloud) {
        const timestamp = Math.floor(Date.now() / 1000);
        const folder = `ao/${kind}`;
        const params = { folder, timestamp };
        return {
          provider: 'cloudinary',
          uploadUrl: `https://api.cloudinary.com/v1_1/${cloud.cloudName}/${resourceTypeFor(kind)}/upload`,
          fields: { api_key: cloud.apiKey, timestamp, folder, signature: cloudinarySignature(params, cloud.apiSecret) },
          maxBytes: LIMITS[kind]
        };
      }
      if (useLocal) {
        return { provider: 'local', uploadUrl: `${publicBaseUrl}/api/uploads/local?kind=${kind}`, maxBytes: LIMITS[kind] };
      }
      throw new HttpError(503, 'Der Datei-Speicher ist noch nicht eingerichtet (CLOUDINARY_URL fehlt auf dem Server).');
    },

    // Prueft, ob eine gemeldete Datei wirklich aus unserem Speicher stammt
    assertOwnMedia(media) {
      if (!media || typeof media.url !== 'string' || typeof media.publicId !== 'string') {
        throw new HttpError(400, 'Mediendatei fehlt.');
      }
      if (cloud) {
        if (!media.url.startsWith(`https://res.cloudinary.com/${cloud.cloudName}/`) || !media.publicId.startsWith('ao/')) {
          throw new HttpError(400, 'Mediendatei stammt nicht aus dem Speicher der Plattform.');
        }
        return;
      }
      if (useLocal) {
        if (!media.publicId.startsWith('local/') || !media.url.startsWith(publicBaseUrl + '/api/media/')) {
          throw new HttpError(400, 'Mediendatei stammt nicht aus dem Speicher der Plattform.');
        }
        return;
      }
      throw new HttpError(503, 'Der Datei-Speicher ist noch nicht eingerichtet.');
    },

    attachGc(db) { gcDb = db; },

    // Datei zum Loeschen vormerken; wirklich geloescht wird sie spaeter, wenn sie nirgends mehr verwendet wird (media-gc.js)
    async destroy(publicId, resourceType) {
      if (!publicId) return;
      if (gcDb) {
        try { await gcDb.collection('media_gc').updateOne({ _id: String(publicId) }, { $set: { resourceType: resourceType || null, at: new Date().toISOString() } }, { upsert: true }); return; } catch { /* dann direkt loeschen */ }
      }
      return this.destroyNow(publicId, resourceType);
    },

    // Datei endgueltig loeschen (Fehler werden nur protokolliert)
    async destroyNow(publicId, resourceType) {
      if (!publicId) return;
      try {
        if (cloud && publicId.startsWith('ao/')) {
          const timestamp = Math.floor(Date.now() / 1000);
          const params = { invalidate: 'true', public_id: publicId, timestamp };
          const body = new URLSearchParams({ ...params, api_key: cloud.apiKey, signature: cloudinarySignature(params, cloud.apiSecret) });
          const type = resourceType === 'image' ? 'image' : resourceType === 'raw' ? 'raw' : 'video';
          await fetch(`https://api.cloudinary.com/v1_1/${cloud.cloudName}/${type}/destroy`, { method: 'POST', body });
        } else if (useLocal && publicId.startsWith('local/')) {
          const file = path.join(localDir, path.basename(publicId));
          fs.promises.unlink(file).catch(() => {});
        }
      } catch (e) {
        console.warn('Datei konnte nicht geloescht werden:', publicId, e.message);
      }
    },

    // Vorschaubild fuer Videos ohne eigenes Thumbnail (Cloudinary rendert es selbst)
    autoThumbnail(media) {
      if (!cloud || !media || media.resourceType !== 'video' || media.mediaType !== 'video') return null;
      return media.url.replace('/video/upload/', '/video/upload/so_1,w_640,c_limit/').replace(/\.[a-z0-9]+$/i, '.jpg');
    },

    // ── Nur lokaler Modus ──
    async saveLocal(kind, ext, buffer) {
      if (!useLocal) throw new HttpError(404, 'Nicht verfuegbar.');
      if (buffer.length > LIMITS[kind]) throw new HttpError(413, 'Datei zu gross.');
      const safeExt = String(ext || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5) || 'bin';
      const name = `${kind}_${newId()}.${safeExt}`;
      await fs.promises.writeFile(path.join(localDir, name), buffer);
      return {
        url: `${publicBaseUrl}/api/media/${name}`,
        publicId: `local/${name}`,
        resourceType: resourceTypeFor(kind),
        bytes: buffer.length
      };
    },

    localFilePath(name) {
      if (!useLocal) return null;
      const safe = path.basename(String(name));
      const file = path.join(localDir, safe);
      return fs.existsSync(file) ? file : null;
    }
  };
}
