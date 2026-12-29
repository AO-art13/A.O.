// ─────────────────────────────────────────────────────────────
//  Jobboerse: automatische Vorpruefung von Stellenanzeigen und Firmenprofilen
//
//  Ergebnis je Pruefung:
//   block   – eindeutiger Verstoss (z. B. Vorkasse). Die Anzeige wird nicht gespeichert.
//   review  – Verdacht. Die Anzeige wird gespeichert, ist aber erst nach Pruefung durch
//             das Moderations-Team oeffentlich.
//   ok      – keine Auffaelligkeit.
//  Vertrauenswuerdige Arbeitgeber (bestaetigt oder mehrfach sauber) kommen bei
//  leichten Auffaelligkeiten ohne Wartezeit durch. Harte Verstoesse gelten fuer alle.
// ─────────────────────────────────────────────────────────────

// Gruende fuer Entfernen/Melden (gemeinsam fuer Server und Oberflaeche)
export const MOD_REASONS = ['scam', 'fee', 'discrimination', 'misleading', 'illegal', 'duplicate', 'spam', 'contact', 'other'];

const norm = (s) => String(s || '').toLowerCase()
  .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
  .replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ');

// Regeln: [Kennung, Gewicht, Muster, Beschreibung, hart?]
// Muster arbeiten auf dem normalisierten Text (ae/oe/ue/ss, Kleinbuchstaben).
const RULES = [
  // ── Geld vom Bewerber verlangen (hart) ──
  ['fee_upfront', 100, /\b(vorkasse|vorauszahlung|vorschuss(?! gehalt)|bearbeitungsgebuehr|startgebuehr|anmeldegebuehr|schulungsgebuehr|kaution|einstiegsgebuehr|bewerbungsgebuehr|aktivierungsgebuehr|registrierungsgebuehr)\b/, 'fee', true],
  ['fee_pay', 100, /\b(muss(t|en)?|bitte|sie|du) .{0,30}(bezahlen|zahlen|ueberweisen|einzahlen|vorstrecken).{0,40}(gebuehr|kosten|betrag|startpaket|ausruestung|material|training)/, 'fee', true],
  ['fee_en', 100, /\b(advance fee|upfront (fee|payment)|registration fee|processing fee|training fee|security deposit|pay (a|the|your) .{0,20}fee)\b/, 'fee', true],
  ['pay_channel', 100, /\b(western union|moneygram|paysafe ?card|gift ?card|geschenkkarte|itunes[- ]karte|amazon[- ]gutschein|bitcoin|usdt|krypto(waehrung)? .{0,20}(senden|zahlen|wallet))\b/, 'fee', true],
  // ── Sensible Daten vor dem Gespraech (hart) ──
  ['id_copy', 100, /\b(personalausweis|reisepass|ausweiskopie|passkopie|ausweis ?kopie|kopie .{0,20}(ausweis|reisepass)|(ausweis|reisepass|pass)\w* .{0,20}(foto|scan|kopie))/, 'scam', true],
  ['bank_data', 100, /\bkreditkartennummer\b|\b(kontodaten|iban|kreditkarte|kreditkartennummer|sozialversicherungsnummer|steuer-?id|pin|tan)\b.{0,50}(send|schick|mitteil|uebermittel|gib|angeb|vorab|mit der bewerbung|per (mail|whatsapp|telegram))\w*|(send|schick|mitteil|uebermittel|gib|angeb)\w* .{0,40}\b(kontodaten|iban|kreditkarte|sozialversicherungsnummer)\b/, 'scam', true],
  // ── Unrealistisches Geld, Schneeball (Verdacht) ──
  ['too_good', 45, /\b(\d{3,5}) ?(euro|eur|€|\$) ?(pro|am|je|\/) ?(tag|woche|stunde)\b.{0,40}(ohne|von zuhause|nebenbei|garantiert)|\b(garantiert|sicher)\w* (verdienst|einkommen|gewinn)|\bschnell(es)? geld\b|\breich werden\b|\bpassives einkommen\b|\bfinanzielle freiheit\b|\bohne (erfahrung|kenntnisse|vorkenntnisse) .{0,25}(1000|2000|3000|4000|5000|hohe?s?) ?(euro|eur|€|verdienst|gehalt)/, 'scam', false],
  ['mlm', 45, /\b(network ?marketing|multi ?level|mlm|schneeballsystem|struktur ?vertrieb|downline|upline|vertriebspartner werden|eigenes team aufbauen|partnerprogramm beitreten)\b/, 'scam', false],
  ['likes_jobs', 40, /\b(likes?|follower|bewertungen|kommentare) .{0,25}(verdienen|geld|bezahl)|\bgeld verdienen mit\b|\bproduktbewertungen? schreiben\b.{0,40}(bezahl|verdien)/, 'scam', false],
  ['parcel_forward', 60, /\b(paket(e)? (weiterleiten|annehmen|umpacken|reversand)|warenagent|zahlungsagent|finanzagent|geld(er)? (weiterleiten|transferieren|empfangen und))\b/, 'scam', false],
  ['cash_black', 55, /\b(schwarz ?arbeit|ohne anmeldung|ohne vertrag|cash auf die hand|bar auf die hand|keine steuern|steuerfrei bar|ohne sozialversicherung)\b/, 'illegal', false],
  ['illegal', 80, /\b(escort|begleitservice|erotik ?(modell|massage)|drogen(verkauf|kurier)|waffenhandel|cannabis verkaufen|dealer|hehlerei|identitaet verkaufen|konten? (verkaufen|vermieten))\b/, 'illegal', false],
  // ── Diskriminierung (AGG) ──
  ['disc_gender', 40, /\b(nur|ausschliesslich) (maenner|frauen|herren|damen|maennliche|weibliche)\b|\b(maennlich|weiblich)\w* (bewerber|person|mitarbeiter)\w* (gesucht|erwuenscht|bevorzugt)\b/, 'discrimination', false],
  ['disc_age', 35, /\b(bis|unter|max\.?|hoechstens) ?(2\d|3\d|4\d) ?(jahre|j\.)\b|\b(jung(e|er|es)? )?(bewerber|mitarbeiter|dynamisch\w*) .{0,20}(unter|bis) \d\d\b|\bnicht aelter als\b|\bnur (junge|juengere)\b/, 'discrimination', false],
  ['disc_origin', 70, /\b(nur|ausschliesslich) (deutsche|einheimische|christen|muslime|juden|weisse|europaeer)\b|\bkeine (auslaender|migranten|muslime|fluechtlinge|schwarzen|kopftuch\w*|juden|christen)\b|\bohne kopftuch\b|\bdeutscher pass (zwingend|erforderlich|vorausgesetzt)\b|\bdeutsche staatsangehoerigkeit (zwingend|erforderlich)\b/, 'discrimination', false],
  ['disc_body', 30, /\b(attraktiv\w* (aussehen|erscheinung|erscheinungsbild|bewerber\w*|frau\w*|maenner\w*|damen|herren|person\w*)|gutaussehend\w*|huebsche\w* (frau\w*|damen|maedchen)|schlank\w* (bewerber\w*|frau\w*|figur)|schlanke figur|jugendliches aussehen|koerpergroesse|konfektionsgroesse|sexy)\b/, 'discrimination', false],
  ['disc_family', 35, /\b(keine kinder|ohne kinder|nicht schwanger|unverheiratet|ledig(e|er)? bewerber)\b/, 'discrimination', false],
  // ── Kontakt ausserhalb der Plattform (Verdacht) ──
  ['contact_only_msgr', 35, /\b(nur|ausschliesslich|bitte nur|melde dich nur|bewirb dich nur) .{0,30}(whatsapp|telegram|signal|threema|instagram|snapchat|tiktok)\b|\b(whatsapp|telegram) (nummer|kontakt|gruppe|chat)\b.{0,40}\b(bewerb|melden|schreib)/, 'contact', false],
  ['short_link', 30, /\b(bit\.ly|tinyurl\.com|t\.me|wa\.me|rb\.gy|cutt\.ly|shorturl\.at|is\.gd|goo\.gl|t\.co|linktr\.ee)\//, 'spam', false],
  // ── Schreibstil (Spam) ──
  ['hype', 20, /(!{3,}|\${2,}|€{2,}|\bjetzt (sofort )?(bewerben|starten|anmelden)!{2,}|\bdringend!{2,})/, 'spam', false]
];

const FREE_MAIL = /@(gmail|googlemail|yahoo|hotmail|outlook|live|gmx|web|t-online|icloud|proton|protonmail|mail|aol)\./i;

/** Hilfstext aus allen sichtbaren Textfeldern einer Anzeige */
export function jobText(j) {
  return [j.title, j.summary, j.description, j.aboutRole, (j.tasks || []).join(' '), (j.requirements || []).join(' '),
    (j.niceToHave || []).join(' '), (j.benefits || []).join(' '), (j.skills || []).join(' '), j.howToApply, (j.questions || []).join(' ')].join(' \n ');
}

const URL_RE = /\b(https?:\/\/|www\.)[^\s]+/gi;
const PHONE_IN_TEXT = /(\+?\d[\d ()/.-]{8,}\d)/;
const MAIL_IN_TEXT = /[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}/i;

/**
 * Prueft eine (bereits formal gepruefte) Anzeige.
 * ctx: { employer, user, trust: { approved, removed, ageDays }, dupOfOther }
 * liefert { decision, score, flags: [{id, reason, weight}], hard: [...] }
 */
export function screenJob(j, ctx = {}) {
  const raw = jobText(j);
  const t = norm(raw);
  const flags = [];
  let score = 0;
  for (const [id, weight, re, reason, hard] of RULES) {
    if (re.test(t)) { flags.push({ id, reason, weight, hard: !!hard }); score += weight; }
  }
  // Gehalt: unrealistische Werte
  const top = Math.max(Number(j.salaryMax) || 0, Number(j.salaryMin) || 0);
  if (top) {
    const yearly = j.salaryPeriod === 'hour' ? top * 1800 : j.salaryPeriod === 'month' ? top * 12 : top;
    if (yearly > 600000 || (j.salaryPeriod === 'hour' && top > 250)) { flags.push({ id: 'salary_extreme', reason: 'misleading', weight: 40, hard: false }); score += 40; }
    else if (yearly > 250000 && ['entry', 'junior', ''].includes(j.level || '')) { flags.push({ id: 'salary_high_entry', reason: 'misleading', weight: 25, hard: false }); score += 25; }
  }
  // Viele Links / Kontaktdaten im Fliesstext
  const urls = raw.match(URL_RE) || [];
  if (urls.length >= 4) { flags.push({ id: 'many_links', reason: 'spam', weight: 25, hard: false }); score += 25; }
  const how = String(j.howToApply || '');
  if (MAIL_IN_TEXT.test(how) && FREE_MAIL.test(how) && ctx.employer && !ctx.employer.verified) { flags.push({ id: 'free_mail_apply', reason: 'contact', weight: 15, hard: false }); score += 15; }
  if (PHONE_IN_TEXT.test(String(j.description || '')) && /whatsapp|telegram/i.test(raw)) { flags.push({ id: 'phone_msgr', reason: 'contact', weight: 15, hard: false }); score += 15; }
  // Grossbuchstaben-Schrei im Titel
  const title = String(j.title || '');
  const letters = title.replace(/[^A-Za-zÄÖÜäöüß]/g, '');
  if (letters.length >= 8 && letters === letters.toUpperCase()) { flags.push({ id: 'title_caps', reason: 'spam', weight: 15, hard: false }); score += 15; }
  // Gleicher Text bei anderem Arbeitgeber
  if (ctx.dupOfOther) { flags.push({ id: 'dup_other', reason: 'duplicate', weight: 50, hard: false }); score += 50; }
  // Vertrauen
  const tr = ctx.trust || {};
  const emp = ctx.employer || {};
  let threshold = 40;
  if (emp.verified) threshold = 80;
  else if ((tr.approved || 0) >= 3 && !(tr.removed || 0)) threshold = 60;
  if ((tr.removed || 0) >= 1) threshold = 25;
  if ((tr.ageDays != null && tr.ageDays < 3) && !emp.verified) threshold = Math.min(threshold, 30);
  const hard = flags.filter((f) => f.hard);
  let decision = 'ok';
  if (hard.length) decision = 'block';
  else if (score >= threshold) decision = 'review';
  return { decision, score, threshold, flags, hard };
}

/** Pruefung des Firmenprofils (nur eindeutige Verstoesse) */
export function screenEmployer(e) {
  const t = norm([e.companyName, e.tagline, e.description].join(' \n '));
  const flags = [];
  for (const [id, weight, re, reason, hard] of RULES) if (hard && re.test(t)) flags.push({ id, reason, weight, hard: true });
  return { decision: flags.length ? 'block' : 'ok', flags };
}

const REASON_TEXT = {
  fee: 'Anzeigen duerfen von Bewerbern kein Geld verlangen (Gebuehren, Vorkasse, Kaution, Kaufzwang).',
  scam: 'Die Anzeige enthaelt Merkmale eines Betrugs- oder Schneeballsystems.',
  illegal: 'Die Anzeige beschreibt eine unzulaessige oder illegale Taetigkeit.',
  discrimination: 'Die Anzeige benachteiligt Personengruppen (Geschlecht, Alter, Herkunft, Religion, Aussehen oder Familienstand).',
  misleading: 'Die Gehaltsangabe oder Beschreibung wirkt irrefuehrend.',
  contact: 'Bewerbungen sollen ueber die Plattform laufen, nicht nur ueber Messenger oder private Adressen.',
  spam: 'Die Anzeige wirkt wie Werbung oder Spam.',
  duplicate: 'Der Text stimmt weitgehend mit einer Anzeige eines anderen Arbeitgebers ueberein.',
  other: 'Die Anzeige entspricht nicht unseren Regeln.'
};
export const reasonText = (r) => REASON_TEXT[r] || REASON_TEXT.other;

/** Kurze, sachliche Begruendung fuer den Arbeitgeber (ohne die genauen Muster zu verraten) */
export function explain(flags) {
  const reasons = [...new Set(flags.map((f) => f.reason))];
  return reasons.map(reasonText);
}

/** Abdruck des Textes zur Erkennung von Kopien: wenige stabile Hashwerte (leer bei kurzen Texten) */
export function fingerprint(j) {
  const words = norm(jobText(j)).replace(/[^a-z0-9 ]/g, ' ').split(' ').filter((w) => w.length > 3);
  if (words.length < 30) return [];
  const h = (str) => { let x = 5381; for (let i = 0; i < str.length; i++) x = ((x << 5) + x + str.charCodeAt(i)) >>> 0; return x; };
  const picked = new Set();
  for (let i = 0; i + 5 <= words.length; i++) { const v = h(words.slice(i, i + 5).join(' ')); if (v % 5 === 0) picked.add(v); }
  return [...picked].sort((a, b) => a - b).slice(0, 12).map((n) => n.toString(36));
}
