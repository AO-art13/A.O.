// ───────────────────────────────────────────────────────────
//  Telefonnummer-Bestaetigung per SMS (Twilio Verify)
//  Firebase (empfohlen, erste 10 SMS pro Tag gratis): FIREBASE_PROJECT_ID (oeffentlicher Wert, kein Geheimnis)
//  Twilio: auf Render einzutragen: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_VERIFY_SID
//  Ohne diese Werte ist die Pflicht aus (Produktion) bzw. Entwicklungsmodus (SMS_DEV=1, Code im Log).
// ───────────────────────────────────────────────────────────
import crypto from 'crypto';

const env = process.env;
const twilioReady = () => !!(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_VERIFY_SID);
/** 'firebase' = Google Firebase Phone Auth (Code-Versand und Pruefung im Browser, Server prueft nur das Token), 'twilio' = echte SMS, 'dev' = Code nur im Server-Log (SMS_DEV=1, nur zum Testen), 'off' = keine Pflicht */
export function smsMode() {
  if (env.FIREBASE_PROJECT_ID) return 'firebase';
  if (twilioReady()) return 'twilio';
  if (env.SMS_DEV === '1') return 'dev';
  return 'off';
}
export const phoneRequired = () => smsMode() !== 'off';

/** "+49 151 234-567" -> "+49151234567"; ohne Laendervorwahl ungueltig */
export function normalizePhone(raw) {
  let p = String(raw || '').trim().replace(/[\s().-]/g, '');
  if (p.startsWith('00')) p = '+' + p.slice(2);
  return /^\+[1-9]\d{7,14}$/.test(p) ? p : '';
}
export const maskPhone = (p) => (p ? p.slice(0, 3) + ' ••• ' + p.slice(-2) : '');

const hash = (code, phone) => crypto.createHash('sha256').update(code + '|' + phone).digest('hex');
const twilio = async (path, form) => {
  const res = await fetch(`https://verify.twilio.com/v2/Services/${env.TWILIO_VERIFY_SID}/${path}`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(env.TWILIO_ACCOUNT_SID + ':' + env.TWILIO_AUTH_TOKEN).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form)
  });
  return { ok: res.ok, status: res.status, json: await res.json().catch(() => ({})) };
};

/** Code versenden. Gibt im Entwicklungsmodus nichts preis ausser im Server-Log. */
export async function sendCode(db, userId, phone) {
  const mode = smsMode();
  if (mode === 'twilio') {
    const r = await twilio('Verifications', { To: phone, Channel: 'sms' });
    if (!r.ok) throw Object.assign(new Error('sms'), { twilioStatus: r.status, twilioCode: r.json && r.json.code });
    await db.collection('phone_codes').deleteOne({ _id: userId });
    await db.collection('phone_codes').insertOne({ _id: userId, phone, sentAt: new Date().toISOString(), attempts: 0 });
    return;
  }
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  await db.collection('phone_codes').deleteOne({ _id: userId });
  await db.collection('phone_codes').insertOne({ _id: userId, phone, codeHash: hash(code, phone), sentAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 10 * 60000).toISOString(), attempts: 0 });
  console.log(`[SMS-DEV] Code fuer ${phone}: ${code}`);
}

/** true, wenn der Code stimmt */
export async function checkCode(db, userId, phone, code) {
  const row = await db.collection('phone_codes').findOne({ _id: userId });
  if (!row || row.phone !== phone) return false;
  if ((row.attempts || 0) >= 6) return false;
  await db.collection('phone_codes').updateOne({ _id: userId }, { $set: { attempts: (row.attempts || 0) + 1 } });
  let ok = false;
  if (smsMode() === 'twilio') { const r = await twilio('VerificationCheck', { To: phone, Code: String(code) }); ok = r.ok && r.json.status === 'approved'; }
  else ok = !!row.codeHash && row.expiresAt > new Date().toISOString() && row.codeHash === hash(String(code), phone);
  if (ok) await db.collection('phone_codes').deleteOne({ _id: userId });
  return ok;
}
