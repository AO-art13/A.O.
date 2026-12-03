// ─────────────────────────────────────────────────────────────
//  Uploads direkt zum Datei-Speicher (Cloudinary) mit Fortschritt
//  + Hilfen fuer Metadaten und Vorschaubilder
// ─────────────────────────────────────────────────────────────
import { api } from './api.js';
import { t } from './i18n.js';
import { getToken } from './api.js';

export function kindOfFile(file) {
  if (!file) return null;
  if (file.type.startsWith('video/')) return 'video';
  if (file.type.startsWith('image/')) return 'image';
  if (file.type.startsWith('audio/') || /\.(mp3|m4a|wav|ogg|aac|flac)$/i.test(file.name)) return 'audio';
  return null;
}

function xhrUpload(url, method, body, headers, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    Object.entries(headers || {}).forEach(([k, v]) => xhr.setRequestHeader(k, v));
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100)); };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* ignorieren */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new Error((data.error && data.error.message) || data.message || t('errorGeneric')));
    };
    xhr.onerror = () => reject(new Error(t('offline')));
    xhr.send(body);
  });
}

/**
 * Laedt eine Datei hoch und liefert { url, publicId, resourceType, mediaType, duration, width, height, bytes }.
 * kind: 'video' | 'image' | 'audio'
 */
export async function uploadFile(file, kind, onProgress) {
  const sign = await api.post('/api/uploads/sign', { kind });
  if (file.size > sign.maxBytes) throw new Error(t('fileTooBig', { mb: Math.round(sign.maxBytes / 1048576) }));
  let result;
  if (sign.provider === 'cloudinary') {
    const form = new FormData();
    Object.entries(sign.fields).forEach(([k, v]) => form.append(k, v));
    form.append('file', file);
    const r = await xhrUpload(sign.uploadUrl, 'POST', form, {}, onProgress);
    result = { url: r.secure_url, publicId: r.public_id, resourceType: r.resource_type, duration: r.duration || 0, width: r.width || 0, height: r.height || 0, bytes: r.bytes || file.size };
  } else {
    const r = await xhrUpload(sign.uploadUrl, 'PUT', file, { Authorization: 'Bearer ' + getToken(), 'X-File-Name': file.name }, onProgress);
    result = { ...r };
  }
  result.mediaType = kind;
  return result;
}

// Dauer/Abmessungen einer lokalen Mediendatei auslesen
export function readMediaInfo(file) {
  const kind = kindOfFile(file);
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const done = (info) => { URL.revokeObjectURL(url); resolve(info); };
    if (kind === 'image') {
      const img = new Image();
      img.onload = () => done({ width: img.naturalWidth, height: img.naturalHeight, duration: 0 });
      img.onerror = () => done({ width: 0, height: 0, duration: 0 });
      img.src = url;
      return;
    }
    const el = document.createElement(kind === 'audio' ? 'audio' : 'video');
    el.preload = 'metadata';
    el.onloadedmetadata = () => done({ width: el.videoWidth || 0, height: el.videoHeight || 0, duration: isFinite(el.duration) ? el.duration : 0 });
    el.onerror = () => done({ width: 0, height: 0, duration: 0 });
    el.src = url;
  });
}

// Ein Standbild aus einem Video erzeugen (als JPEG-Blob)
export function captureFrame(src, second) {
  return new Promise((resolve) => {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.crossOrigin = 'anonymous';
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    video.addEventListener('loadeddata', () => {
      const dur = isFinite(video.duration) ? video.duration : 0;
      video.currentTime = Math.max(0, Math.min(second == null ? Math.min(1, dur / 2) : second, Math.max(0, dur - 0.05)));
    });
    video.addEventListener('seeked', () => {
      const w = video.videoWidth || 640, h = video.videoHeight || 360;
      const scale = Math.min(1, 1280 / w);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(w * scale);
      canvas.height = Math.round(h * scale);
      const ctx = canvas.getContext('2d');
      if (!ctx) { finish(null); return; }
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      try { canvas.toBlob((b) => finish(b), 'image/jpeg', 0.86); } catch { finish(null); }
    });
    video.addEventListener('error', () => finish(null));
    setTimeout(() => finish(null), 12000);
    video.src = src;
  });
}

export function blobToFile(blob, name) {
  return new File([blob], name, { type: blob.type || 'image/jpeg' });
}
