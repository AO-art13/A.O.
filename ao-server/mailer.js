// ─────────────────────────────────────────────────────────────
//  E-Mail-Versand (Resend oder Brevo, jeweils per HTTPS-API – keine Zusatzpakete)
//  Umgebungsvariablen auf Render:
//    RESEND_API_KEY   (oder BREVO_API_KEY)   Schluessel des E-Mail-Dienstes
//    MAIL_FROM        Absender, z. B.  A.O. <noreply@deine-domain.de>
//    SITE_URL         Adresse der Webseite, z. B. https://ao-website.netlify.app
//  Ohne diese Angaben ist der Versand aus; die Seite laeuft trotzdem normal.
// ─────────────────────────────────────────────────────────────

const env = process.env;

export function siteUrl() { return String(env.SITE_URL || '').replace(/\/+$/, ''); }
export function mailProvider() {
  if (env.RESEND_API_KEY) return 'resend';
  if (env.BREVO_API_KEY) return 'brevo';
  return '';
}
/** Versand ist nutzbar, wenn Dienst, Absender und Seiten-Adresse gesetzt sind */
export function mailEnabled() { return !!(mailProvider() && env.MAIL_FROM && siteUrl()); }

// Nur fuer lokale Tests: gesendete Mails im Speicher halten (MAIL_DEBUG=1)
export const debugOutbox = [];

function parseFrom(from) {
  const m = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(String(from || ''));
  return m ? { name: m[1].replace(/^"|"$/g, ''), email: m[2] } : { name: '', email: String(from || '').trim() };
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function layout(title, bodyHtml, buttonText, link, foot) {
  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#1b1530">
<h2 style="margin:0 0 12px;color:#6d3df0">A.O.</h2><h3 style="margin:0 0 12px">${esc(title)}</h3>
<p style="line-height:1.5">${bodyHtml}</p>
<p style="margin:24px 0"><a href="${esc(link)}" style="background:#7c48e8;color:#fff;text-decoration:none;padding:12px 22px;border-radius:999px;font-weight:bold;display:inline-block">${esc(buttonText)}</a></p>
<p style="font-size:12px;color:#6b6480;line-height:1.5">${foot}<br>Link: ${esc(link)}</p></div>`;
}

/** Sendet eine Mail. Gibt true zurueck, wenn sie angenommen wurde. */
export async function sendMail({ to, subject, html, text }) {
  if (env.MAIL_DEBUG === '1') { debugOutbox.push({ to, subject, html, text, at: Date.now() }); if (debugOutbox.length > 50) debugOutbox.shift(); return true; }
  if (!mailEnabled()) { console.warn('E-Mail nicht gesendet (Versand nicht eingerichtet):', subject); return false; }
  const from = parseFrom(env.MAIL_FROM);
  try {
    let res;
    if (mailProvider() === 'resend') {
      res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: env.MAIL_FROM, to: [to], subject, html, text })
      });
    } else {
      res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': env.BREVO_API_KEY, 'Content-Type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sender: { name: from.name || 'A.O.', email: from.email }, to: [{ email: to }], subject, htmlContent: html, textContent: text })
      });
    }
    if (!res.ok) { console.error('E-Mail-Dienst antwortet mit', res.status, (await res.text()).slice(0, 200)); return false; }
    return true;
  } catch (e) {
    console.error('E-Mail-Versand fehlgeschlagen:', e.message);
    return false;
  }
}

export function verifyMail(user, token, lang = 'de') {
  const link = `${siteUrl()}/?verify=${token}`;
  const en = lang === 'en';
  return {
    subject: en ? 'Confirm your email address – A.O.' : 'Bestätige deine E-Mail-Adresse – A.O.',
    html: layout(en ? 'Confirm your email' : 'E-Mail-Adresse bestätigen',
      en ? `Hi ${esc(user.name)}, please confirm your email address to unlock all features. The link is valid for 48 hours.`
        : `Hallo ${esc(user.name)}, bitte bestätige deine E-Mail-Adresse, damit alle Funktionen freigeschaltet werden. Der Link ist 48 Stunden gültig.`,
      en ? 'Confirm email' : 'E-Mail bestätigen', link,
      en ? 'If you did not create an account, you can ignore this email.' : 'Wenn du kein Konto erstellt hast, kannst du diese E-Mail ignorieren.'),
    text: (en ? 'Confirm your email: ' : 'E-Mail bestätigen: ') + link
  };
}

export function parentMail(child, token, lang = 'de') {
  const link = `${siteUrl()}/?parent=${token}`;
  const en = lang === 'en';
  return {
    subject: en ? 'Parental consent needed – A.O.' : 'Zustimmung der Eltern erforderlich – A.O.',
    html: layout(en ? 'Parental consent' : 'Zustimmung der Eltern',
      en ? `Someone signed up for the social network A.O. with your email address as parent contact: ${esc(child.name)}. Because they are under 16, they may only use A.O. with your consent. Please review and decide. The link is valid for 7 days.`
        : `Jemand hat sich beim sozialen Netzwerk A.O. angemeldet und deine E-Mail-Adresse als Kontakt der Eltern angegeben: ${esc(child.name)}. Weil die Person unter 16 Jahre alt ist, darf sie A.O. nur mit deiner Zustimmung nutzen. Bitte prüfe das und entscheide. Der Link ist 7 Tage gültig.`,
      en ? 'Review request' : 'Anfrage ansehen', link,
      en ? 'If you do not know this person, choose "Decline" or ignore this email – the account will then not be activated.' : 'Wenn du die Person nicht kennst, wähle „Ablehnen“ oder ignoriere diese E-Mail – das Konto wird dann nicht freigeschaltet.'),
    text: (en ? 'Parental consent: ' : 'Zustimmung der Eltern: ') + link
  };
}

export function resetMail(user, token, lang = 'de') {
  const link = `${siteUrl()}/?reset=${token}`;
  const en = lang === 'en';
  return {
    subject: en ? 'Reset your password – A.O.' : 'Passwort zurücksetzen – A.O.',
    html: layout(en ? 'Reset your password' : 'Passwort zurücksetzen',
      en ? `Hi ${esc(user.name)}, you asked to reset your password. The link is valid for 1 hour and works once.`
        : `Hallo ${esc(user.name)}, du hast das Zurücksetzen deines Passworts angefordert. Der Link ist 1 Stunde gültig und funktioniert nur einmal.`,
      en ? 'Choose new password' : 'Neues Passwort festlegen', link,
      en ? 'If you did not request this, ignore this email – your password stays unchanged.' : 'Wenn du das nicht warst, ignoriere diese E-Mail – dein Passwort bleibt unverändert.'),
    text: (en ? 'Reset your password: ' : 'Passwort zurücksetzen: ') + link
  };
}

export function jobMailHtml(name, message, link, en) {
  return layout(en ? 'Job board' : 'Jobbörse',
    (en ? `Hi ${esc(name)}, ` : `Hallo ${esc(name)}, `) + esc(message),
    en ? 'Open' : 'Ansehen', link,
    en ? 'You can turn these emails off in Settings, Notifications.' : 'Diese E-Mails kannst du unter Einstellungen, Benachrichtigungen ausschalten.');
}
