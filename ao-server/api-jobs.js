// ─────────────────────────────────────────────────────────────
//  Jobboerse: Arbeitgeber veroeffentlichen Stellen, Arbeitnehmer
//  legen ein Bewerberprofil an (inkl. Lebenslauf und Unterlagen)
//  und bewerben sich ueber die Plattform.
//
//  Grundsaetze
//   • Stellenanzeigen sind oeffentlich lesbar (auch ohne Konto)
//   • Bewerben geht nur mit Konto + vollstaendigem Bewerberprofil
//   • Nur Arbeitgeber (eigenes Firmenprofil) duerfen Stellen anlegen
//   • Bewerbungsdaten sehen nur die Bewerberin/der Bewerber selbst
//     und der Arbeitgeber der jeweiligen Stelle
//   • Dateien liegen im Plattform-Speicher (assertOwnMedia), nie fremde URLs
//   • Alle Eingaben werden serverseitig geprueft und begrenzt
// ─────────────────────────────────────────────────────────────
import { now, newId, fail, str, oneOf, bool, intParam, rateLimit } from './core.js';
import { ageOf, ADULT_AGE, userCard } from './model.js';
import { isOwner, isMod } from './api-admin.js';
import { notify } from './api-users.js';
import { screenJob, screenEmployer, explain, fingerprint, MOD_REASONS } from './jobs-guard.js';

export const JOB_CATEGORIES = ['customer', 'it', 'sales', 'retail', 'hospitality', 'health', 'nursing', 'childcare', 'education', 'office', 'hr', 'accounting', 'finance', 'insurance', 'marketing', 'media', 'design', 'arts', 'data', 'engineering', 'production', 'warehouse', 'logistics', 'driver', 'trades', 'facility', 'cleaning', 'automotive', 'energy', 'agriculture', 'realestate', 'travel', 'events', 'beauty', 'sports', 'purchasing', 'pm', 'consulting', 'legal', 'science', 'pharma', 'telecom', 'translation', 'publicsector', 'security', 'social', 'religion', 'other'];
export const JOB_TYPES = ['fulltime', 'parttime', 'minijob', 'internship', 'apprenticeship', 'working_student', 'freelance', 'temporary'];
export const JOB_MODES = ['onsite', 'hybrid', 'remote'];
export const JOB_LEVELS = ['entry', 'junior', 'mid', 'senior', 'lead'];
const EDUCATIONS = ['none', 'school', 'vocational', 'bachelor', 'master'];
const PERIODS = ['hour', 'month', 'year'];
const SIZES = ['1', '2-10', '11-50', '51-200', '201-1000', '1000+'];
const COUNTRIES = ['DE', 'AT', 'CH', 'NL', 'BE', 'LU', 'FR', 'IT', 'ES', 'PL', 'DK', 'SE', 'TR', 'GB', 'OTHER'];
const LANG_LEVELS = ['basic', 'good', 'fluent', 'native'];
const WORK_AUTH = ['eu', 'permit', 'needs'];
const AVAILABILITY = ['asap', '1m', '3m', '6m', 'date'];
const APP_STATUSES = ['new', 'viewed', 'shortlisted', 'interview', 'offer', 'hired', 'rejected', 'withdrawn'];
const EMPLOYER_SETTABLE = ['viewed', 'shortlisted', 'interview', 'offer', 'hired', 'rejected'];
const NOTIFY_STATUSES = ['shortlisted', 'interview', 'offer', 'hired', 'rejected'];
const JOB_LIFETIME_MS = 60 * 24 * 3600 * 1000;
const MAX_ACTIVE_JOBS = 50;
const PAGE_SIZE = 12;
const REPORT_HIDE_AT = 3;

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/;
const PHONE_RE = /^\+?[0-9 ()/.\-]{6,24}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const CTRL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g;

// ── Eingabe-Hilfen ──
const clean = (v) => String(v == null ? '' : v).replace(CTRL, '');
const text = (v, opts) => str(clean(v), opts);
function list(v, { maxItems, maxLen, field }) {
  if (v == null) return [];
  if (!Array.isArray(v)) fail(400, `${field} ist ungueltig.`);
  if (v.length > maxItems) fail(400, `${field}: hoechstens ${maxItems} Eintraege.`);
  const seen = new Set();
  const out = [];
  for (const x of v) {
    const s = text(typeof x === 'string' ? x : '', { max: maxLen, field });
    if (!s || seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase());
    out.push(s);
  }
  return out;
}
function url(v, field, required = false) {
  const s = text(v, { max: 200, field });
  if (!s) { if (required) fail(400, `${field} fehlt.`); return ''; }
  let u;
  try { u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s); } catch { fail(400, `${field} ist keine gueltige Adresse.`); }
  if (!['http:', 'https:'].includes(u.protocol) || !u.hostname.includes('.')) fail(400, `${field} ist keine gueltige Adresse.`);
  return u.toString();
}
function email(v, field = 'E-Mail') {
  const s = text(v, { max: 120, field }).toLowerCase();
  if (!EMAIL_RE.test(s)) fail(400, `${field} ist ungueltig.`);
  return s;
}
function phone(v, required) {
  const s = text(v, { max: 30, field: 'Telefon' });
  if (!s) { if (required) fail(400, 'Telefonnummer fehlt.'); return ''; }
  if (!PHONE_RE.test(s)) fail(400, 'Telefonnummer ist ungueltig.');
  return s;
}
function day(v, field) {
  const s = text(v, { max: 10, field });
  if (!s) return '';
  if (!DAY_RE.test(s) || isNaN(Date.parse(s + 'T00:00:00Z'))) fail(400, `${field} ist ungueltig.`);
  return s;
}
function month(v, field) {
  const s = text(v, { max: 7, field });
  if (!s) return '';
  if (!MONTH_RE.test(s)) fail(400, `${field} ist ungueltig (Format JJJJ-MM).`);
  return s;
}
const todayStr = () => new Date().toISOString().slice(0, 10);
/** Zahl mit Tausenderpunkt/Dezimalkomma oder umgekehrt verstehen (1.500,50 / 1,500.50 / 1500.5 / 50k) */
export function parseMoneyText(v) {
  if (typeof v === 'number') return v;
  let t = String(v).trim().toLowerCase().replace(/[\s'\u2019]/g, '').replace(/€|eur(o)?/g, '');
  if (!t) return null;
  let mult = 1;
  if (t.endsWith('k')) { mult = 1000; t = t.slice(0, -1); }
  if (!/^[\d.,]+$/.test(t)) return NaN;
  const d = t.lastIndexOf('.'), c = t.lastIndexOf(',');
  if (d >= 0 && c >= 0) { const dec = t[Math.max(d, c)]; t = t.split(dec === '.' ? ',' : '.').join('').replace(dec, '.'); }
  else if (d >= 0 || c >= 0) {
    const ch = d >= 0 ? '.' : ','; const parts = t.split(ch);
    if (parts.length > 2 || (parts[1].length === 3 && parts[0] !== '0' && parts[0] !== '')) t = parts.join(''); else t = parts.join('.');
  }
  const n = Number(t) * mult; return Number.isFinite(n) ? n : NaN;
}
function money(v, field) {
  if (v == null || v === '') return null;
  const n = parseMoneyText(v);
  if (!Number.isFinite(n) || n < 0 || n > 10000000) fail(400, `${field} ist ungueltig.`);
  return Math.round(n * 100) / 100;
}
function cleanFile(storage, m, { label } = {}) {
  if (!m || typeof m !== 'object') fail(400, 'Datei fehlt.');
  storage.assertOwnMedia(m);
  const name = clean(m.name || 'Datei').replace(/[<>"\\/]/g, '').slice(0, 120) || 'Datei';
  const out = { url: m.url, publicId: m.publicId, resourceType: m.resourceType === 'image' ? 'image' : 'raw', name, size: Number(m.size) > 0 ? Math.round(Number(m.size)) : 0 };
  if (label) out.label = text(label, { max: 60, field: 'Bezeichnung' });
  return out;
}
const fileOut = (f, own = false) => (f ? { url: f.url, name: f.name || 'Datei', size: f.size || 0, label: f.label || '', image: f.resourceType === 'image', ...(own ? { publicId: f.publicId, resourceType: f.resourceType } : {}) } : null);

function ensureAdult(user) {
  const a = ageOf(user);
  if (a != null && a < ADULT_AGE) fail(403, 'Arbeitgeber-Profile sind erst ab 18 Jahren moeglich.');
}
function ensureSeekerAge(user) {
  const a = ageOf(user);
  if (a != null && a < 16) fail(403, 'Bewerbungen sind erst ab 16 Jahren moeglich.');
}
const canModerate = (u) => isOwner(u) || isMod(u);

// ── Ausgabe ──
const employerOut = (e, { full = false, own = false } = {}) => (e ? {
  id: e._id, companyName: e.companyName, tagline: e.tagline || '', industry: e.industry || 'other', size: e.size || '',
  city: e.city || '', country: e.country || 'DE', street: e.street || '', geo: e.geo || null, logoUrl: e.logo ? e.logo.url : '', verified: !!e.verified,
  ...(full ? { website: e.website || '', description: e.description || '', founded: e.founded || null, email: e.email || '', phone: e.phone || '', createdAt: e.createdAt } : {}),
  ...(own ? { logo: e.logo || null, suspended: !!e.suspended, suspendReason: e.suspendReason || '' } : {})
} : { id: null, companyName: 'Unbekannter Arbeitgeber', verified: false, logoUrl: '' });

function salaryOut(j) {
  if (!j.showSalary || (j.salaryMin == null && j.salaryMax == null)) return null;
  return { min: j.salaryMin, max: j.salaryMax, period: j.salaryPeriod || 'year' };
}
const isLive = (j, today = todayStr()) => j.status === 'active' && !j.underReview && j.expiresAt > now() && (!j.deadline || j.deadline >= today);

// Zahlen (Aufrufe, Bewerber, Eingestellte) sind oeffentlich nur sichtbar, wenn der Arbeitgeber es erlaubt hat. Aeltere Anzeigen ohne Einstellung zeigen sie weiter.
const statsOf = (j) => { const s = j.showStats; return s ? { views: !!s.views, applicants: !!s.applicants, hired: !!s.hired } : { views: true, applicants: true, hired: true }; };
function jobListOut(j, employer, flags = {}) {
  const st = flags.mine || flags.mod ? { views: true, applicants: true, hired: true } : statsOf(j);
  return {
    id: j._id, title: j.title, category: j.category, type: j.type, mode: j.mode, level: j.level || '', city: j.city, country: j.country,
    summary: j.summary, salary: salaryOut(j), skills: (j.skills || []).slice(0, 5), deadline: j.deadline || '', startDate: j.startDate || '',
    createdAt: j.createdAt, status: j.status, employer: employerOut(employer),
    views: st.views ? (j.views || 0) : null, applicants: st.applicants ? (j.applicantsCount || 0) : null, positions: j.positions || 1, hiredCount: st.hired ? (j.hiredCount || 0) : null, showStats: statsOf(j), imageUrl: j.image ? j.image.url : '',
    saved: !!flags.saved, applied: flags.applied || null
  };
}
function jobDetailOut(j, employer, flags = {}) {
  return {
    ...jobListOut(j, employer, flags),
    zip: j.zip || '', hours: j.hours || '', education: j.education || '', description: j.description || '', aboutRole: j.aboutRole || '',
    tasks: j.tasks || [], requirements: j.requirements || [], niceToHave: j.niceToHave || [], benefits: j.benefits || [], skills: j.skills || [],
    languages: j.languages || [], howToApply: j.howToApply || '', questions: j.questions || [], expiresAt: j.expiresAt, updatedAt: j.updatedAt, underReview: !!j.underReview,
    ...(flags.mine || flags.mod ? { modState: j.modState || 'auto', modReason: j.modReason || '', modNote: j.modNote || '' } : {}),
    employer: employerOut(employer, { full: true }), employerUserId: j.employerId,
    ...(flags.mine ? { salaryRaw: { min: j.salaryMin == null ? null : j.salaryMin, max: j.salaryMax == null ? null : j.salaryMax, period: j.salaryPeriod || 'year', show: !!j.showSalary } } : {})
  };
}

// ── Pruefung Stellenanzeige ──
function parseJob(body) {
  const title = text(body.title, { min: 5, max: 100, field: 'Titel' });
  const category = oneOf(body.category, JOB_CATEGORIES, null); if (!category) fail(400, 'Bitte einen Bereich waehlen.');
  const type = oneOf(body.type, JOB_TYPES, null); if (!type) fail(400, 'Bitte die Anstellungsart waehlen.');
  const mode = oneOf(body.mode, JOB_MODES, null); if (!mode) fail(400, 'Bitte den Arbeitsort-Typ waehlen.');
  const level = oneOf(body.level, JOB_LEVELS, '');
  const education = oneOf(body.education, EDUCATIONS, '');
  const city = text(body.city, { min: 2, max: 80, field: 'Ort' });
  const country = oneOf(body.country, COUNTRIES, 'DE');
  const zip = text(body.zip, { max: 12, field: 'PLZ' });
  const summary = text(body.summary, { min: 20, max: 300, field: 'Kurzbeschreibung' });
  const description = text(body.description, { min: 100, max: 8000, field: 'Stellenbeschreibung', trim: true });
  const aboutRole = text(body.aboutRole, { max: 2000, field: 'Ueber die Stelle' });
  const tasks = list(body.tasks, { maxItems: 15, maxLen: 220, field: 'Aufgaben' });
  const requirements = list(body.requirements, { maxItems: 15, maxLen: 220, field: 'Anforderungen' });
  const niceToHave = list(body.niceToHave, { maxItems: 10, maxLen: 220, field: 'Von Vorteil' });
  const benefits = list(body.benefits, { maxItems: 15, maxLen: 120, field: 'Benefits' });
  const skills = list(body.skills, { maxItems: 12, maxLen: 30, field: 'Faehigkeiten' });
  const questions = list(body.questions, { maxItems: 5, maxLen: 200, field: 'Fragen' });
  const howToApply = text(body.howToApply, { max: 1000, field: 'Hinweise zur Bewerbung' });
  const hours = text(body.hours, { max: 40, field: 'Arbeitszeit' });
  const languages = [];
  if (Array.isArray(body.languages)) {
    if (body.languages.length > 6) fail(400, 'Sprachen: hoechstens 6 Eintraege.');
    for (const l of body.languages) {
      const name = text(l && l.name, { max: 30, field: 'Sprache' });
      if (name) languages.push({ name, level: oneOf(l.level, LANG_LEVELS, 'good') });
    }
  }
  let salaryMin = money(body.salaryMin, 'Gehalt (von)');
  let salaryMax = money(body.salaryMax, 'Gehalt (bis)');
  if (salaryMin != null && salaryMax != null && salaryMin > salaryMax) fail(400, 'Das Mindestgehalt darf nicht hoeher sein als das Hoechstgehalt.');
  if (salaryMin == null && salaryMax == null) { salaryMin = null; salaryMax = null; }
  const salaryPeriod = oneOf(body.salaryPeriod, PERIODS, 'year');
  const showSalary = bool(body.showSalary, true);
  const showStats = { views: bool(body.showStats && body.showStats.views, false), applicants: bool(body.showStats && body.showStats.applicants, false), hired: bool(body.showStats && body.showStats.hired, false) };
  const positions = intParam(body.positions, { min: 1, max: 999, fallback: 1 });
  const startDate = body.startDate === 'asap' ? 'asap' : day(body.startDate, 'Startdatum');
  const deadline = day(body.deadline, 'Bewerbungsfrist');
  if (deadline && deadline < todayStr()) fail(400, 'Die Bewerbungsfrist liegt in der Vergangenheit.');
  return { title, category, type, mode, level, education, city, country, zip, summary, description, aboutRole, tasks, requirements, niceToHave, benefits, skills, questions, howToApply, hours, languages, salaryMin, salaryMax, salaryPeriod, showSalary, showStats, positions, startDate: startDate || 'asap', deadline };
}

// ── Bewerberprofil ──
function parseSeeker(storage, body) {
  const firstName = text(body.firstName, { min: 1, max: 50, field: 'Vorname' });
  const lastName = text(body.lastName, { min: 1, max: 50, field: 'Nachname' });
  const headline = text(body.headline, { min: 3, max: 100, field: 'Berufsbezeichnung' });
  const city = text(body.city, { min: 2, max: 80, field: 'Wohnort' });
  const country = oneOf(body.country, COUNTRIES, 'DE');
  const mail = email(body.email);
  const tel = phone(body.phone, true);
  const availability = oneOf(body.availability, AVAILABILITY, 'asap');
  const availableFrom = availability === 'date' ? day(body.availableFrom, 'Verfuegbar ab') : '';
  if (availability === 'date' && !availableFrom) fail(400, 'Bitte ein Datum fuer „Verfuegbar ab“ angeben.');
  const workAuth = oneOf(body.workAuth, WORK_AUTH, 'eu');
  const about = text(body.about, { max: 10000, field: 'Ueber mich' });
  const wishTypes = (Array.isArray(body.wishTypes) ? body.wishTypes : []).filter((x) => JOB_TYPES.includes(x)).slice(0, JOB_TYPES.length);
  const wishCategories = (Array.isArray(body.wishCategories) ? body.wishCategories : []).filter((x) => JOB_CATEGORIES.includes(x)).slice(0, 6);
  const wishModes = (Array.isArray(body.wishModes) ? body.wishModes : []).filter((x) => JOB_MODES.includes(x));
  const wishSalary = money(body.wishSalary, 'Gehaltswunsch');
  const wishSalaryPeriod = oneOf(body.wishSalaryPeriod, PERIODS, 'year');
  const skills = list(body.skills, { maxItems: 20, maxLen: 30, field: 'Faehigkeiten' });

  const experiences = [];
  if (body.experiences != null && !Array.isArray(body.experiences)) fail(400, 'Berufserfahrung ist ungueltig.');
  for (const e of body.experiences || []) {
    if (experiences.length >= 15) fail(400, 'Berufserfahrung: hoechstens 15 Eintraege.');
    const title = text(e && e.title, { min: 2, max: 100, field: 'Position' });
    const company = text(e && e.company, { min: 2, max: 100, field: 'Unternehmen' });
    const from = month(e && e.from, 'Beginn'); if (!from) fail(400, 'Bitte bei jeder Station den Beginn angeben.');
    const current = e.current === true;
    const to = current ? '' : month(e.to, 'Ende');
    if (!current && !to) fail(400, 'Bitte bei jeder Station das Ende angeben oder „aktuell“ waehlen.');
    if (to && to < from) fail(400, `Station „${title}“: Das Ende liegt vor dem Beginn.`);
    experiences.push({ title, company, from, to, current, description: text(e.description, { max: 5000, field: 'Beschreibung' }) });
  }
  const education = [];
  if (body.education != null && !Array.isArray(body.education)) fail(400, 'Ausbildung ist ungueltig.');
  for (const e of body.education || []) {
    if (education.length >= 10) fail(400, 'Ausbildung: hoechstens 10 Eintraege.');
    const degree = text(e && e.degree, { min: 2, max: 100, field: 'Abschluss' });
    const school = text(e && e.school, { min: 2, max: 100, field: 'Einrichtung' });
    const from = month(e && e.from, 'Beginn');
    const current = e.current === true;
    const to = current ? '' : month(e.to, 'Ende');
    if (from && to && to < from) fail(400, `Ausbildung „${degree}“: Das Ende liegt vor dem Beginn.`);
    education.push({ degree, school, from, to, current });
  }
  const languages = [];
  if (Array.isArray(body.languages)) {
    if (body.languages.length > 8) fail(400, 'Sprachen: hoechstens 8 Eintraege.');
    for (const l of body.languages) {
      const name = text(l && l.name, { max: 30, field: 'Sprache' });
      if (name) languages.push({ name, level: oneOf(l.level, LANG_LEVELS, 'good') });
    }
  }
  const links = { linkedin: url(body.links && body.links.linkedin, 'LinkedIn-Adresse'), website: url(body.links && body.links.website, 'Webseite') };
  const cv = body.cv ? cleanFile(storage, body.cv) : null;
  const documents = [];
  if (body.documents != null && !Array.isArray(body.documents)) fail(400, 'Unterlagen sind ungueltig.');
  for (const d of body.documents || []) {
    if (documents.length >= 6) fail(400, 'Hoechstens 6 weitere Unterlagen.');
    documents.push(cleanFile(storage, d, { label: d && d.label ? d.label : '' }));
  }
  return { firstName, lastName, headline, city, country, email: mail, phone: tel, availability, availableFrom, workAuth, about, wishTypes, wishCategories, wishModes, wishSalary, wishSalaryPeriod, skills, experiences, education, languages, links, cv, documents };
}

// Fehlende Pflichtangaben fuer eine Bewerbung
function seekerMissing(p) {
  const miss = [];
  if (!p) return ['profile'];
  if (!p.firstName) miss.push('firstName');
  if (!p.lastName) miss.push('lastName');
  if (!p.headline) miss.push('headline');
  if (!p.city) miss.push('city');
  if (!p.email) miss.push('email');
  if (!p.phone) miss.push('phone');
  if (!p.cv && !(p.experiences || []).length) miss.push('cvOrExperience');
  return miss;
}
function seekerCompleteness(p) {
  if (!p) return 0;
  const checks = [p.firstName && p.lastName, p.headline, p.city, p.email, p.phone, p.about, (p.experiences || []).length, (p.education || []).length, (p.skills || []).length, (p.languages || []).length, p.cv, (p.wishCategories || []).length || (p.wishTypes || []).length];
  return Math.round((checks.filter(Boolean).length / checks.length) * 100);
}
const seekerOut = (p) => (p ? {
  firstName: p.firstName, lastName: p.lastName, headline: p.headline, city: p.city, country: p.country, email: p.email, phone: p.phone,
  availability: p.availability, availableFrom: p.availableFrom || '', workAuth: p.workAuth, about: p.about || '', wishTypes: p.wishTypes || [], wishCategories: p.wishCategories || [],
  wishModes: p.wishModes || [], wishSalary: p.wishSalary == null ? null : p.wishSalary, wishSalaryPeriod: p.wishSalaryPeriod || 'year', skills: p.skills || [],
  experiences: p.experiences || [], education: p.education || [], languages: p.languages || [], links: p.links || { linkedin: '', website: '' },
  cv: fileOut(p.cv, true), documents: (p.documents || []).map((d) => fileOut(d, true)), updatedAt: p.updatedAt,
  completeness: seekerCompleteness(p), missing: seekerMissing(p)
} : null);

// Das, was ein Arbeitgeber von einer Bewerbung sieht (Momentaufnahme zum Bewerbungszeitpunkt)
function applicationOut(a, { user = null, job = null, employer = null, withProfile = false, internal = false } = {}) {
  const base = {
    id: a._id, jobId: a.jobId, status: a.status, createdAt: a.createdAt, updatedAt: a.updatedAt,
    coverLetter: a.coverLetter || '', answers: a.answers || [], history: a.history || [],
    message: a.lastMessage || ''
  };
  if (job) base.job = { id: job._id, title: job.title, city: job.city, type: job.type, status: job.status, questions: job.questions || [] };
  if (employer) base.employer = employerOut(employer);
  if (withProfile) {
    const p = a.profile || {};
    base.applicant = {
      user: user ? userCard(user) : null, firstName: p.firstName, lastName: p.lastName, headline: p.headline, city: p.city, country: p.country,
      email: p.email, phone: p.phone, availability: p.availability, availableFrom: p.availableFrom || '', workAuth: p.workAuth, about: p.about || '',
      skills: p.skills || [], experiences: p.experiences || [], education: p.education || [], languages: p.languages || [], links: p.links || {},
      wishSalary: p.wishSalary == null ? null : p.wishSalary, wishSalaryPeriod: p.wishSalaryPeriod || 'year'
    };
    base.files = (a.files || []).map(fileOut);
    if (internal) { base.employerNote = a.employerNote || ''; base.rating = a.rating || 0; }
  }
  return base;
}

// Besucher-Zaehler: je Person und Stelle hoechstens einmal pro Stunde
const viewSeen = new Map();
function countView(key) {
  const t = Date.now();
  const last = viewSeen.get(key);
  if (last && t - last < 3600000) return false;
  viewSeen.set(key, t);
  if (viewSeen.size > 20000) for (const [k, v] of viewSeen) if (t - v > 3600000) viewSeen.delete(k);
  return true;
}

async function loadEmployers(db, ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const list2 = await db.collection('employers').find({ _id: { $in: unique } }).toArray();
  return new Map(list2.map((e) => [e._id, e]));
}

function textOf(j) { return [j.title, j.summary, j.description, (j.skills || []).join(' '), j.city, (j.tasks || []).join(' '), (j.requirements || []).join(' ')].join(' ').toLowerCase(); }
function relevance(j, words) {
  let s = 0;
  const title = j.title.toLowerCase(); const skills = (j.skills || []).join(' ').toLowerCase(); const all = textOf(j);
  for (const w of words) {
    if (title.includes(w)) s += 5;
    if (skills.includes(w)) s += 3;
    if (all.includes(w)) s += 1;
  }
  return s;
}


// ── Abgeleitete Felder fuer schnelle Abfragen (werden beim Speichern gesetzt) ──
const escapeRe = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const yearlyOf = (j) => {
  const v = j.salaryMax != null ? j.salaryMax : j.salaryMin;
  if (v == null || !j.showSalary) return null;
  return j.salaryPeriod === 'hour' ? v * 1800 : j.salaryPeriod === 'month' ? v * 12 : v;
};
export function deriveJob(j, employer) {
  return {
    searchKey: textOf(j),
    locKey: (String(j.city || '') + ' ' + String(j.zip || '')).toLowerCase(),
    salaryYear: yearlyOf(j),
    employerVerified: !!(employer && employer.verified),
    fpTokens: fingerprint(j)
  };
}

// ── Kleiner Zwischenspeicher fuer oeffentliche Listen (wird bei jeder Aenderung geleert) ──
let jobsVer = 0;
const bumpJobs = () => { jobsVer++; };
const memo = new Map();
async function cached(key, ttlMs, fn) {
  const hit = memo.get(key);
  if (hit && hit.ver === jobsVer && Date.now() - hit.at < ttlMs) return hit.val;
  const val = await fn();
  memo.set(key, { ver: jobsVer, at: Date.now(), val });
  if (memo.size > 400) { const oldest = [...memo.keys()].slice(0, 100); for (const k of oldest) memo.delete(k); }
  return val;
}
const liveFilter = (today = todayStr()) => [
  { status: 'active' }, { underReview: { $ne: true } }, { expiresAt: { $gt: now() } },
  { $or: [{ deadline: '' }, { deadline: null }, { deadline: { $exists: false } }, { deadline: { $gte: today } }] }
];

// ── Moderation: Protokoll, Vertrauen, Benachrichtigung ──
async function modLog(db, entry) {
  await db.collection('jobmodlog').insertOne({ _id: newId(), at: now(), ...entry });
}
async function employerTrust(db, emp, employerId) {
  const approved = await db.collection('jobs').countDocuments({ employerId, modState: { $in: ['auto', 'approved'] } });
  const ageDays = emp && emp.createdAt ? (Date.now() - Date.parse(emp.createdAt)) / 86400000 : 0;
  return { approved, removed: (emp && emp.removedCount) || 0, ageDays };
}
async function dupOfOther(db, tokens, employerId, selfId) {
  if (!tokens || tokens.length < 4) return false;
  const others = await db.collection('jobs').find({ fpTokens: { $in: tokens }, employerId: { $ne: employerId } }).project({ fpTokens: 1 }).limit(30).toArray();
  return others.some((o) => o._id !== selfId && (o.fpTokens || []).filter((t) => tokens.includes(t)).length >= Math.min(5, Math.ceil(tokens.length * 0.6)));
}
/** Fuehrt die Vorpruefung aus und liefert { verdict, fields } fuer das Speichern. Bei hartem Verstoss wird abgelehnt. */
async function vetJob(db, user, emp, doc, selfId) {
  const fp = fingerprint(doc);
  const trust = await employerTrust(db, emp, user._id);
  const dup = await dupOfOther(db, fp, user._id, selfId);
  const verdict = screenJob(doc, { employer: emp, trust, dupOfOther: dup });
  if (verdict.decision === 'block') {
    await modLog(db, { kind: 'blocked', jobId: selfId || null, employerId: user._id, actorId: null, title: doc.title, flags: verdict.flags.map((f) => f.id), score: verdict.score });
    const why = explain(verdict.hard.length ? verdict.hard : verdict.flags).join(' ');
    fail(422, 'Diese Anzeige kann nicht veroeffentlicht werden. ' + why + ' Bitte aendere den Text und versuche es erneut.', { code: 'JOB_BLOCKED', reasons: [...new Set(verdict.hard.map((f) => f.reason))] });
  }
  return verdict;
}
const modFields = (verdict, { hold = false } = {}) => (verdict.decision === 'review'
  ? { underReview: hold, reviewAt: now(), modState: 'pending', modFlags: verdict.flags.map((f) => f.id), modReasons: [...new Set(verdict.flags.map((f) => f.reason))], modScore: verdict.score, modReason: '', modNote: '' }
  : { modState: 'auto', modFlags: verdict.flags.map((f) => f.id), modScore: verdict.score });
async function notifyEmployer(db, actor, job, text, textEn) {
  await notify(db, job.employerId, 'job', actor, { link: '#/jobs/manage', text, textEn }).catch(() => {});
}

const FACET_VALUES = { category: JOB_CATEGORIES, type: JOB_TYPES, mode: JOB_MODES };
/** Zaehlt je Facette die passenden Stellen. Nutzt in MongoDB eine Gruppierung, sonst eine schlanke Abfrage. */
async function facetCounts(col, base, selected) {
  const out = {};
  const conds = (skip) => { const c = []; for (const k of Object.keys(selected)) if (k !== skip && selected[k].length) c.push({ [k]: { $in: selected[k] } }); return c; };
  if (typeof col.aggregate === 'function') {
    await Promise.all(Object.keys(FACET_VALUES).map(async (key) => {
      const rows = await col.aggregate([{ $match: { $and: [...base, ...conds(key)] } }, { $group: { _id: '$' + key, n: { $sum: 1 } } }]).toArray();
      out[key] = Object.fromEntries(FACET_VALUES[key].map((v) => [v, 0]));
      for (const r2 of rows) if (out[key][r2._id] != null) out[key][r2._id] = r2.n;
    }));
    return out;
  }
  const rows = await col.find({ $and: base }).project({ category: 1, type: 1, mode: 1 }).limit(5000).toArray();
  for (const key of Object.keys(FACET_VALUES)) {
    out[key] = Object.fromEntries(FACET_VALUES[key].map((v) => [v, 0]));
    const need = conds(key);
    for (const row of rows) {
      let ok = true;
      for (const k of Object.keys(selected)) if (k !== key && selected[k].length && !selected[k].includes(row[k])) { ok = false; break; }
      if (ok && out[key][row[key]] != null) out[key][row[key]]++;
    }
    void need;
  }
  return out;
}

export function registerJobRoutes(r) {
  const J = (db) => db.collection('jobs');

  // ───────── Stellen suchen (oeffentlich) ─────────
  r.get('/api/jobs', async (ctx) => {
    const { db, query, user } = ctx;
    const q = String(query.q || '').trim().toLowerCase().slice(0, 80);
    const words = q.split(/\s+/).filter(Boolean).slice(0, 6);
    const city = String(query.city || '').trim().toLowerCase().slice(0, 80);
    const sort = oneOf(query.sort, ['new', 'relevance', 'salary'], q ? 'relevance' : 'new');
    const page = intParam(query.page, { min: 1, max: 500, fallback: 1 });
    const pick = (k, allowed) => String(query[k] || '').split(',').filter((x) => allowed.includes(x));
    const cats = pick('category', JOB_CATEGORIES), types = pick('type', JOB_TYPES), modes = pick('mode', JOB_MODES), levels = pick('level', JOB_LEVELS);
    const salaryMin = Number(query.salaryMin) > 0 ? Number(query.salaryMin) : 0;
    const days = intParam(query.days, { min: 0, max: 365, fallback: 0 });
    const employerId = query.employer ? String(query.employer).slice(0, 40) : '';
    const countries = pick('country', COUNTRIES), edus = pick('education', EDUCATIONS);
    const withSalary = query.withSalary === '1', verified = query.verified === '1';
    const sig = JSON.stringify([q, city, sort, page, cats, types, modes, levels, salaryMin, days, employerId, countries, edus, withSalary, verified, Math.floor(Date.now() / 60000)]);

    const data = await cached('jobs:' + sig, 20000, async () => {
      const today = todayStr();
      const since = days ? new Date(Date.now() - days * 86400000).toISOString() : '';
      const base = liveFilter(today);
      if (employerId) base.push({ employerId });
      for (const w of words) base.push({ searchKey: { $regex: escapeRe(w) } });
      if (city) base.push({ locKey: { $regex: escapeRe(city) } });
      if (since) base.push({ createdAt: { $gte: since } });
      if (levels.length) base.push({ level: { $in: levels } });
      if (salaryMin) base.push({ salaryYear: { $gte: salaryMin } });
      if (countries.length) base.push({ country: { $in: countries } });
      if (edus.length) base.push({ $or: [{ education: { $in: edus } }, ...(edus.includes('none') ? [{ education: '' }, { education: null }, { education: { $exists: false } }] : [])] });
      if (withSalary) base.push({ salaryYear: { $gte: 0 } });
      if (verified) base.push({ employerVerified: true });
      const own = [];
      if (cats.length) own.push({ category: { $in: cats } });
      if (types.length) own.push({ type: { $in: types } });
      if (modes.length) own.push({ mode: { $in: modes } });
      const full = { $and: [...base, ...own] };
      const col = J(db);
      const total = await col.countDocuments(full);
      const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
      let slice;
      if (sort === 'relevance' && words.length) {
        const cand = await col.find(full).sort({ createdAt: -1 }).limit(400).toArray();
        cand.sort((a2, b2) => relevance(b2, words) - relevance(a2, words) || (a2.createdAt < b2.createdAt ? 1 : -1));
        slice = cand.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
      } else {
        const order = sort === 'salary' ? { salaryYear: -1, createdAt: -1 } : { createdAt: -1 };
        slice = await col.find(full).sort(order).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).toArray();
      }
      const emp = await loadEmployers(db, slice.map((j) => j.employerId));
      // Zaehler je Bereich/Art/Ort-Typ, jeweils ohne den eigenen Filter
      const facets = await facetCounts(col, base, { category: cats, type: types, mode: modes });
      return { slice, emp, total, pages, facets };
    });

    let saved = new Set(), applied = new Map();
    if (user && data.slice.length) {
      const ids = data.slice.map((j) => j._id);
      const [s2, a2] = await Promise.all([
        db.collection('jobsaves').find({ userId: user._id, jobId: { $in: ids } }).toArray(),
        db.collection('applications').find({ applicantId: user._id, jobId: { $in: ids } }).toArray()
      ]);
      saved = new Set(s2.map((x) => x.jobId)); applied = new Map(a2.map((x) => [x.jobId, x.status]));
    }
    return { jobs: data.slice.map((j) => jobListOut(j, data.emp.get(j.employerId), { saved: saved.has(j._id), applied: applied.get(j._id) || null })), total: data.total, page, pages: data.pages, facets: data.facets };
  });

  // Orts-Vorschlaege aus den aktuell offenen Stellen
  r.get('/api/jobs/locations', async (ctx) => {
    const q = String(ctx.query.q || '').trim().toLowerCase().slice(0, 60);
    const all = await cached('locations', 300000, async () => {
      const act = await J(ctx.db).find({ $and: liveFilter() }).project({ city: 1, country: 1 }).limit(8000).toArray();
      const map = new Map();
      for (const j of act) { const k = String(j.city || '').trim(); if (!k) continue; const e = map.get(k.toLowerCase()) || { city: k, country: j.country, count: 0 }; e.count++; map.set(k.toLowerCase(), e); }
      return [...map.values()];
    });
    let out = all;
    if (q) out = out.filter((x) => x.city.toLowerCase().includes(q));
    out = [...out].sort((a2, b2) => (a2.city.toLowerCase().startsWith(q) ? 0 : 1) - (b2.city.toLowerCase().startsWith(q) ? 0 : 1) || b2.count - a2.count);
    return { locations: out.slice(0, 8) };
  });

  // ───────── Suchauftraege (Benachrichtigung bei neuen passenden Stellen) ─────────
  r.get('/api/jobs/alerts', async (ctx) => {
    const list2 = await ctx.db.collection('jobalerts').find({ userId: ctx.user._id }).sort({ createdAt: -1 }).limit(20).toArray();
    return { alerts: list2.map((a) => ({ id: a._id, name: a.name, filters: a.filters, createdAt: a.createdAt })) };
  }, { auth: true });
  r.post('/api/jobs/alerts', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('jalert:' + user._id, 30, 3600000);
    if (await db.collection('jobalerts').countDocuments({ userId: user._id }) >= 10) fail(400, 'Du kannst hoechstens 10 Suchauftraege speichern.');
    const f = body.filters && typeof body.filters === 'object' ? body.filters : {};
    const arr = (v, allowed) => (Array.isArray(v) ? v : []).filter((x) => allowed.includes(x));
    const filters = { q: text(f.q || '', { max: 80, field: 'Suchbegriff' }), city: text(f.city || '', { max: 80, field: 'Ort' }), category: arr(f.category, JOB_CATEGORIES), type: arr(f.type, JOB_TYPES), mode: arr(f.mode, JOB_MODES), level: arr(f.level, JOB_LEVELS), education: arr(f.education, EDUCATIONS), country: arr(f.country, COUNTRIES), salaryMin: Number(f.salaryMin) > 0 ? Number(f.salaryMin) : 0, withSalary: f.withSalary === true, verified: f.verified === true };
    const name = text(body.name || '', { max: 60, field: 'Name' }) || [filters.q, filters.city].filter(Boolean).join(' · ') || 'Alle Stellen';
    const id = newId();
    await db.collection('jobalerts').insertOne({ _id: id, userId: user._id, name, filters, createdAt: now() });
    return { alert: { id, name, filters } };
  }, { auth: true });
  r.delete('/api/jobs/alerts/:id', async (ctx) => {
    await ctx.db.collection('jobalerts').deleteOne({ _id: ctx.params.id, userId: ctx.user._id });
    return { ok: true };
  }, { auth: true });

  // Kennzahlen fuer die Startseite der Jobboerse
  r.get('/api/jobs/stats', async (ctx) => cached('stats', 120000, async () => {
    const col = J(ctx.db);
    const live = { $and: liveFilter() };
    const week = new Date(Date.now() - 7 * 86400000).toISOString();
    const [jobs, newThisWeek, emps] = await Promise.all([
      col.countDocuments(live),
      col.countDocuments({ $and: [...liveFilter(), { createdAt: { $gte: week } }] }),
      col.find(live).project({ employerId: 1 }).limit(8000).toArray()
    ]);
    return { jobs, employers: new Set(emps.map((j) => j.employerId)).size, newThisWeek };
  }));

  // ───────── Arbeitgeber-Profil ─────────
  r.get('/api/jobs/employer/me', async (ctx) => {
    const e = await ctx.db.collection('employers').findOne({ _id: ctx.user._id });
    return { employer: e ? employerOut(e, { full: true, own: true }) : null };
  }, { auth: true });

  r.put('/api/jobs/employer/me', async (ctx) => {
    const { db, user, body, storage } = ctx;
    ensureAdult(user);
    rateLimit('emp:' + user._id, 20, 3600000);
    const cur = await db.collection('employers').findOne({ _id: user._id });
    if (!cur && body.acceptTerms !== true) fail(400, 'Bitte bestaetige die Arbeitgeber-Regeln.');
    const doc = {
      companyName: text(body.companyName, { min: 2, max: 80, field: 'Firmenname' }),
      tagline: text(body.tagline, { max: 120, field: 'Slogan' }),
      industry: oneOf(body.industry, JOB_CATEGORIES, 'other'),
      size: oneOf(body.size, SIZES, ''),
      city: text(body.city, { min: 2, max: 80, field: 'Sitz der Firma' }),
      street: text(body.street, { max: 200, field: 'Adresse' }),
      geo: (() => {
        const g = body.geo; if (!g) return null;
        const lat = Number(g.lat), lng = Number(g.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) fail(400, 'Der Kartenpunkt ist ungueltig.');
        return { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 };
      })(),
      country: oneOf(body.country, COUNTRIES, 'DE'),
      website: url(body.website, 'Webseite'),
      description: text(body.description, { min: 30, max: 3000, field: 'Firmenbeschreibung' }),
      email: email(body.email, 'Kontakt-E-Mail'),
      phone: phone(body.phone, false),
      founded: body.founded ? intParam(body.founded, { min: 1800, max: new Date().getFullYear(), fallback: 0 }) || null : null,
      logo: null,
      updatedAt: now()
    };
    const ev = screenEmployer(doc);
    if (ev.decision === 'block') fail(422, 'Dieses Firmenprofil kann nicht gespeichert werden. ' + explain(ev.flags).join(' '), { code: 'EMPLOYER_BLOCKED' });
    if (cur && cur.suspended) fail(403, 'Dein Arbeitgeber-Profil ist gesperrt.', { code: 'EMPLOYER_SUSPENDED' });
    if (body.logo) { storage.assertOwnMedia(body.logo); doc.logo = { url: body.logo.url, publicId: body.logo.publicId, resourceType: 'image' }; }
    if (cur) {
      if (cur.logo && (!doc.logo || doc.logo.publicId !== cur.logo.publicId)) storage.destroy(cur.logo.publicId, 'image');
      await db.collection('employers').updateOne({ _id: user._id }, { $set: doc });
    } else {
      await db.collection('employers').insertOne({ _id: user._id, ...doc, verified: false, createdAt: now() });
    }
    return { employer: employerOut(await db.collection('employers').findOne({ _id: user._id }), { full: true, own: true }) };
  }, { auth: true });

  r.get('/api/jobs/employer/:id', async (ctx) => {
    const e = await ctx.db.collection('employers').findOne({ _id: ctx.params.id });
    if (!e) fail(404, 'Arbeitgeber nicht gefunden.');
    const today = todayStr();
    const jobs = (await J(ctx.db).find({ employerId: e._id, status: 'active' }).sort({ createdAt: -1 }).limit(100).toArray()).filter((j) => isLive(j, today));
    const hiredTotal = await ctx.db.collection('applications').countDocuments({ employerId: e._id, status: 'hired' });
    return { employer: { ...employerOut(e, { full: true }), hiredTotal }, jobs: jobs.map((j) => jobListOut(j, e)) };
  });

  // ───────── Bewerberprofil ─────────
  r.get('/api/jobs/seeker/me', async (ctx) => {
    const p = await ctx.db.collection('seekers').findOne({ _id: ctx.user._id });
    return { profile: seekerOut(p), prefill: p ? null : { firstName: String(ctx.user.name || '').split(' ')[0] || '', lastName: String(ctx.user.name || '').split(' ').slice(1).join(' '), email: ctx.user.email || '' } };
  }, { auth: true });

  r.put('/api/jobs/seeker/me', async (ctx) => {
    const { db, user, body, storage } = ctx;
    ensureSeekerAge(user);
    rateLimit('seek:' + user._id, 60, 3600000);
    const doc = parseSeeker(storage, body);
    const cur = await db.collection('seekers').findOne({ _id: user._id });
    if (cur) await db.collection('seekers').updateOne({ _id: user._id }, { $set: { ...doc, updatedAt: now() } });
    else await db.collection('seekers').insertOne({ _id: user._id, ...doc, createdAt: now(), updatedAt: now() });
    return { profile: seekerOut(await db.collection('seekers').findOne({ _id: user._id })) };
  }, { auth: true });

  r.delete('/api/jobs/seeker/me', async (ctx) => {
    await ctx.db.collection('seekers').deleteOne({ _id: ctx.user._id });
    return { ok: true };
  }, { auth: true });

  // ───────── Merkliste ─────────
  r.get('/api/jobs/saved', async (ctx) => {
    const { db, user } = ctx;
    const saves = await db.collection('jobsaves').find({ userId: user._id }).sort({ createdAt: -1 }).limit(200).toArray();
    const jobs = saves.length ? await J(db).find({ _id: { $in: saves.map((s) => s.jobId) } }).toArray() : [];
    const byId = new Map(jobs.map((j) => [j._id, j]));
    const emp = await loadEmployers(db, jobs.map((j) => j.employerId));
    const today = todayStr();
    return { jobs: saves.map((s) => byId.get(s.jobId)).filter(Boolean).map((j) => ({ ...jobListOut(j, emp.get(j.employerId), { saved: true }), expired: !isLive(j, today) })) };
  }, { auth: true });

  // ───────── Meine Bewerbungen ─────────
  r.get('/api/jobs/applications/mine', async (ctx) => {
    const { db, user } = ctx;
    const apps = await db.collection('applications').find({ applicantId: user._id }).sort({ createdAt: -1 }).limit(200).toArray();
    const jobs = apps.length ? await J(db).find({ _id: { $in: apps.map((a) => a.jobId) } }).toArray() : [];
    const byId = new Map(jobs.map((j) => [j._id, j]));
    const emp = await loadEmployers(db, jobs.map((j) => j.employerId));
    return { applications: apps.map((a) => { const j = byId.get(a.jobId); return { ...applicationOut(a, { job: j, employer: j ? emp.get(j.employerId) : null }), jobGone: !j }; }) };
  }, { auth: true });

  r.post('/api/jobs/applications/:id/withdraw', async (ctx) => {
    const { db, user, params } = ctx;
    const a = await db.collection('applications').findOne({ _id: params.id });
    if (!a || a.applicantId !== user._id) fail(404, 'Bewerbung nicht gefunden.');
    if (['withdrawn', 'hired'].includes(a.status)) fail(400, 'Diese Bewerbung kann nicht mehr zurueckgezogen werden.');
    const history = [...(a.history || []), { status: 'withdrawn', at: now(), by: 'applicant' }];
    await db.collection('applications').updateOne({ _id: a._id }, { $set: { status: 'withdrawn', updatedAt: now(), history } });
    await J(db).updateOne({ _id: a.jobId }, { $inc: { applicantsCount: -1 } }).catch(() => {});
    return { ok: true };
  }, { auth: true });

  // Einzelne Bewerbung: Bewerber selbst oder Arbeitgeber der Stelle
  r.get('/api/jobs/applications/:id', async (ctx) => {
    const { db, user, params } = ctx;
    const a = await db.collection('applications').findOne({ _id: params.id });
    if (!a) fail(404, 'Bewerbung nicht gefunden.');
    const job = await J(db).findOne({ _id: a.jobId });
    const isEmployer = a.employerId === user._id;
    if (!isEmployer && a.applicantId !== user._id) fail(404, 'Bewerbung nicht gefunden.');
    if (isEmployer && a.status === 'new') {
      const history = [...(a.history || []), { status: 'viewed', at: now(), by: 'employer' }];
      await db.collection('applications').updateOne({ _id: a._id }, { $set: { status: 'viewed', updatedAt: now(), history } });
      a.status = 'viewed'; a.history = history;
    }
    const applicant = isEmployer ? (await db.collection('users').findOne({ _id: a.applicantId })) : null;
    const emp = await db.collection('employers').findOne({ _id: a.employerId });
    return { application: applicationOut(a, { user: applicant, job, employer: emp, withProfile: true, internal: isEmployer }), role: isEmployer ? 'employer' : 'applicant' };
  }, { auth: true });

  r.patch('/api/jobs/applications/:id', async (ctx) => {
    const { db, user, params, body } = ctx;
    const a = await db.collection('applications').findOne({ _id: params.id });
    if (!a || a.employerId !== user._id) fail(404, 'Bewerbung nicht gefunden.');
    if (a.status === 'withdrawn') fail(400, 'Die Bewerbung wurde zurueckgezogen.');
    const set = { updatedAt: now() };
    if (body.employerNote !== undefined) set.employerNote = text(body.employerNote, { max: 2000, field: 'Notiz' });
    if (body.rating !== undefined) set.rating = intParam(body.rating, { min: 0, max: 5, fallback: 0 });
    let changed = false;
    if (body.status !== undefined) {
      const status = oneOf(body.status, EMPLOYER_SETTABLE, null);
      if (!status) fail(400, 'Ungueltiger Status.');
      const message = text(body.message || '', { max: 1000, field: 'Nachricht' });
      if (status !== a.status) {
        changed = true;
        set.status = status;
        if (message) set.lastMessage = message; else if (NOTIFY_STATUSES.includes(status)) set.lastMessage = '';
        set.history = [...(a.history || []), { status, at: now(), by: 'employer', message }];
      }
    }
    await db.collection('applications').updateOne({ _id: a._id }, { $set: set });
    if (changed && (set.status === 'hired' || a.status === 'hired')) await J(db).updateOne({ _id: a.jobId }, { $inc: { hiredCount: set.status === 'hired' ? 1 : -1 } }).catch(() => {});
    if (changed && NOTIFY_STATUSES.includes(set.status)) {
      const job = await J(db).findOne({ _id: a.jobId });
      const emp = await db.collection('employers').findOne({ _id: a.employerId });
      const co = emp ? emp.companyName : 'Ein Arbeitgeber';
      const labels = { shortlisted: ['hat deine Bewerbung in die engere Auswahl genommen', 'shortlisted your application'], interview: ['laedt dich zu einem Gespraech ein', 'invites you to an interview'], offer: ['macht dir ein Angebot', 'is making you an offer'], hired: ['hat dich eingestellt', 'has hired you'], rejected: ['hat sich gegen deine Bewerbung entschieden', 'has decided against your application'] }[set.status];
      await notify(db, a.applicantId, 'job', user, { link: '#/jobs/application/' + a._id, text: `${co} ${labels[0]} (${job ? job.title : 'Stelle'}).`, textEn: `${co} ${labels[1]} (${job ? job.title : 'job'}).` });
    }
    return { application: applicationOut(await db.collection('applications').findOne({ _id: a._id }), { withProfile: true, internal: true }) };
  }, { auth: true });

  // ───────── Arbeitgeber: eigene Stellen ─────────
  r.get('/api/jobs/mine', async (ctx) => {
    const { db, user } = ctx;
    const jobs = await J(db).find({ employerId: user._id }).sort({ createdAt: -1 }).limit(300).toArray();
    const apps = jobs.length ? await db.collection('applications').find({ employerId: user._id }).limit(5000).toArray() : [];
    const emp = await db.collection('employers').findOne({ _id: user._id });
    const today = todayStr();
    return {
      employer: emp ? employerOut(emp, { full: true }) : null,
      jobs: jobs.map((j) => {
        const mine = apps.filter((a) => a.jobId === j._id && a.status !== 'withdrawn');
        const byStatus = {}; for (const s of APP_STATUSES) byStatus[s] = 0; for (const a of mine) byStatus[a.status]++;
        return { ...jobListOut(j, emp), views: j.views || 0, applicants: mine.length, unseen: byStatus.new, byStatus, expiresAt: j.expiresAt, underReview: !!j.underReview, modState: j.modState || 'auto', modReason: j.modReason || '', modNote: j.modNote || '', modFlags: [], appealed: !!j.appealAt, live: isLive(j, today), expired: j.expiresAt <= now() || (!!j.deadline && j.deadline < today) };
      })
    };
  }, { auth: true });

  r.post('/api/jobs', async (ctx) => {
    const { db, user, body } = ctx;
    ensureAdult(user);
    rateLimit('jobnew:' + user._id, 20, 24 * 3600000);
    const emp = await db.collection('employers').findOne({ _id: user._id });
    if (!emp) fail(403, 'Lege zuerst ein Arbeitgeber-Profil an.', { code: 'NO_EMPLOYER' });
    if (emp.suspended) fail(403, 'Dein Arbeitgeber-Profil ist gesperrt. Du kannst keine neuen Stellen veroeffentlichen.', { code: 'EMPLOYER_SUSPENDED' });
    if (await J(db).countDocuments({ employerId: user._id, status: 'active' }) >= MAX_ACTIVE_JOBS) fail(400, `Du kannst hoechstens ${MAX_ACTIVE_JOBS} aktive Stellen gleichzeitig haben.`);
    const doc = parseJob(body);
    const dup = await J(db).findOne({ employerId: user._id, title: doc.title, city: doc.city, status: 'active' });
    if (dup) fail(409, 'Eine aktive Stelle mit gleichem Titel und Ort existiert bereits.');
    const verdict = await vetJob(db, user, emp, doc, null);
    // Neue, unbestaetigte Konten: wenige Anzeigen pro Tag (Schutz vor Massen-Spam)
    if (!emp.verified && emp.createdAt && Date.now() - Date.parse(emp.createdAt) < 3 * 86400000) rateLimit('jobnew3:' + user._id, 3, 24 * 3600000);
    let image = null;
    if (body.image) { ctx.storage.assertOwnMedia(body.image); image = { url: body.image.url, publicId: body.image.publicId }; }
    const id = newId();
    await J(db).insertOne({ _id: id, employerId: user._id, image, hiredCount: 0, ...doc, ...deriveJob(doc, emp), ...modFields(verdict), status: 'active', views: 0, applicantsCount: 0, appCountFixed: true, createdAt: now(), updatedAt: now(), expiresAt: new Date(Date.now() + JOB_LIFETIME_MS).toISOString() });
    bumpJobs();
    const created = await J(db).findOne({ _id: id });
    // Sofort veroeffentlicht; Auffaelliges wird nachtraeglich vom Team geprueft (Nachpruefung)
    if (verdict.decision === 'review') await modLog(db, { kind: 'held', jobId: id, employerId: user._id, actorId: null, title: doc.title, flags: verdict.flags.map((f) => f.id), score: verdict.score });
    notifyAlerts(db, created, emp, user).catch((e) => console.warn('Suchauftraege:', e.message));
    return { job: jobDetailOut(created, emp, { mine: true }), held: false, message: '' };
  }, { auth: true });

  // ───────── Einzelne Stelle ─────────
  r.get('/api/jobs/:id', async (ctx) => {
    const { db, user, params, ip } = ctx;
    const j = await J(db).findOne({ _id: params.id });
    const mine = !!(j && user && j.employerId === user._id);
    if (!j) fail(404, 'Stelle nicht gefunden.');
    if (!mine && !canModerate(user) && (j.underReview || ['paused', 'removed', 'suspended'].includes(j.status))) fail(404, 'Stelle nicht gefunden.');
    const emp = await db.collection('employers').findOne({ _id: j.employerId });
    if (!mine && countView((user ? user._id : ip) + ':' + j._id)) await J(db).updateOne({ _id: j._id }, { $inc: { views: 1 } });
    let saved = false, applied = null;
    if (user) {
      saved = !!(await db.collection('jobsaves').findOne({ _id: user._id + ':' + j._id }));
      const a = await db.collection('applications').findOne({ jobId: j._id, applicantId: user._id });
      if (a) applied = { id: a._id, status: a.status };
    }
    const seeker = user ? await db.collection('seekers').findOne({ _id: user._id }) : null;
    const hiredTotal = await db.collection('applications').countDocuments({ employerId: j.employerId, status: 'hired' });
    const detail = jobDetailOut(j, emp, { saved, applied, mine, mod: canModerate(user) }); detail.employer.hiredTotal = hiredTotal;
    return { job: { ...detail, live: isLive(j), closed: j.status === 'closed', mine, applied }, me: user ? { hasProfile: !!seeker, missing: seekerMissing(seeker), canApply: !mine } : null };
  });

  r.patch('/api/jobs/:id', async (ctx) => {
    const { db, user, params, body } = ctx;
    const j = await J(db).findOne({ _id: params.id });
    if (!j || j.employerId !== user._id) fail(404, 'Stelle nicht gefunden.');
    if (j.status === 'removed') fail(403, 'Diese Anzeige wurde entfernt. Du kannst Einspruch einlegen.', { code: 'JOB_REMOVED' });
    const emp = await db.collection('employers').findOne({ _id: user._id });
    if (emp && emp.suspended) fail(403, 'Dein Arbeitgeber-Profil ist gesperrt.', { code: 'EMPLOYER_SUSPENDED' });
    const set = { updatedAt: now() };
    if (body.status !== undefined) {
      const status = oneOf(body.status, ['active', 'paused', 'closed'], null);
      if (!status) fail(400, 'Ungueltiger Status.');
      if (j.underReview && status === 'active') fail(403, 'Diese Anzeige wird gerade vom Moderations-Team geprueft.');
      if (j.status === 'suspended') fail(403, 'Diese Anzeige ist gesperrt.');
      set.status = status;
      if (status === 'active' && j.expiresAt <= now()) set.expiresAt = new Date(Date.now() + JOB_LIFETIME_MS).toISOString();
    }
    if (body.image !== undefined) {
      if (body.image) {
        ctx.storage.assertOwnMedia(body.image);
        if (!j.image || j.image.publicId !== body.image.publicId) { set.image = { url: body.image.url, publicId: body.image.publicId }; if (j.image) ctx.storage.destroy(j.image.publicId, 'image'); }
      } else if (j.image) { set.image = null; ctx.storage.destroy(j.image.publicId, 'image'); }
    }
    let verdict = null;
    if (body.title !== undefined || body.description !== undefined) {
      const doc = parseJob({ ...j, ...body, deadline: body.deadline !== undefined ? body.deadline : (j.deadline && j.deadline >= todayStr() ? j.deadline : '') });
      Object.assign(set, doc, deriveJob(doc, emp));
      verdict = await vetJob(db, user, emp, doc, j._id);
      if (j.modState === 'changes' || j.modState === 'appeal') {
        // Nach einer Aenderungs-Bitte geht die Anzeige immer zurueck in die Pruefung
        Object.assign(set, modFields({ ...verdict, decision: 'review' }, { hold: true }));
      } else if (verdict.decision === 'review') Object.assign(set, modFields(verdict));
      else if (!j.underReview) Object.assign(set, modFields(verdict));
    }
    await J(db).updateOne({ _id: j._id }, { $set: set });
    bumpJobs();
    if (verdict && (set.modState === 'pending')) await modLog(db, { kind: 'held', jobId: j._id, employerId: user._id, actorId: null, title: set.title || j.title, flags: verdict.flags.map((f) => f.id), score: verdict.score, edited: true });
    const fresh = await J(db).findOne({ _id: j._id });
    return { job: jobDetailOut(fresh, emp, { mine: true }), held: !!fresh.underReview };
  }, { auth: true });

  r.post('/api/jobs/:id/renew', async (ctx) => {
    const { db, user, params } = ctx;
    const j = await J(db).findOne({ _id: params.id });
    if (!j || j.employerId !== user._id) fail(404, 'Stelle nicht gefunden.');
    if (j.underReview) fail(403, 'Diese Anzeige wird gerade vom Moderations-Team geprueft.');
    if (['removed', 'suspended'].includes(j.status)) fail(403, 'Diese Anzeige kann nicht verlaengert werden.');
    await J(db).updateOne({ _id: j._id }, { $set: { status: 'active', expiresAt: new Date(Date.now() + JOB_LIFETIME_MS).toISOString(), updatedAt: now(), ...(j.deadline && j.deadline < todayStr() ? { deadline: '' } : {}) } });
    bumpJobs();
    return { ok: true };
  }, { auth: true });

  r.delete('/api/jobs/:id', async (ctx) => {
    const { db, user, params } = ctx;
    const j = await J(db).findOne({ _id: params.id });
    if (!j) fail(404, 'Stelle nicht gefunden.');
    const own = j.employerId === user._id;
    if (!own && !canModerate(user)) fail(403, 'Keine Berechtigung.');
    await J(db).deleteOne({ _id: j._id });
    bumpJobs();
    if (!own) await modLog(db, { kind: 'deleted', jobId: j._id, employerId: j.employerId, actorId: user._id, title: j.title });
    await db.collection('jobsaves').deleteMany({ jobId: j._id });
    await db.collection('jobreports').deleteMany({ jobId: j._id });
    // Bewerbungen bleiben fuer die Bewerber sichtbar (Verlauf), werden aber als „Stelle entfernt“ gekennzeichnet
    if (!own) await notify(db, j.employerId, 'job', user, { link: '#/jobs/manage', text: `Deine Anzeige „${j.title}“ wurde vom Moderations-Team entfernt.`, textEn: `Your listing “${j.title}” was removed by the moderation team.` });
    return { ok: true };
  }, { auth: true });

  // ───────── Merken / Melden ─────────
  r.post('/api/jobs/:id/save', async (ctx) => {
    const { db, user, params } = ctx;
    rateLimit('jobsave:' + user._id, 200, 3600000);
    const j = await J(db).findOne({ _id: params.id });
    if (!j) fail(404, 'Stelle nicht gefunden.');
    await db.collection('jobsaves').updateOne({ _id: user._id + ':' + j._id }, { $set: { userId: user._id, jobId: j._id, createdAt: now() } }, { upsert: true });
    return { saved: true };
  }, { auth: true });
  r.delete('/api/jobs/:id/save', async (ctx) => {
    await ctx.db.collection('jobsaves').deleteOne({ _id: ctx.user._id + ':' + ctx.params.id });
    return { saved: false };
  }, { auth: true });

  r.post('/api/jobs/:id/report', async (ctx) => {
    const { db, user, params, body } = ctx;
    rateLimit('jobrep:' + user._id, 20, 3600000);
    const j = await J(db).findOne({ _id: params.id });
    if (!j) fail(404, 'Stelle nicht gefunden.');
    if (j.employerId === user._id) fail(400, 'Eigene Anzeigen kannst du nicht melden.');
    const reason = oneOf(body.reason, MOD_REASONS, null);
    if (!reason) fail(400, 'Bitte einen Grund waehlen.');
    const note = text(body.note || '', { max: 500, field: 'Hinweis' });
    // Gewicht der Meldung: Moderation zaehlt dreifach, sehr neue Konten und Konten mit vielen falschen Meldungen kaum
    const ageH = user.createdAt ? (Date.now() - Date.parse(user.createdAt)) / 3600000 : 1000;
    let w = canModerate(user) ? 3 : ageH < 24 ? 0.25 : 1;
    if ((user.jobFalseReports || 0) >= 5) w = 0;
    await db.collection('jobreports').updateOne({ _id: user._id + ':' + j._id }, { $set: { jobId: j._id, reporterId: user._id, reason, note, w, status: 'open', createdAt: now() } }, { upsert: true });
    const reps = await db.collection('jobreports').find({ jobId: j._id, status: 'open' }).toArray();
    const sum = reps.reduce((n, x) => n + (x.w == null ? 1 : x.w), 0);
    const severe = reps.filter((x) => ['scam', 'fee', 'illegal'].includes(x.reason) && (x.w == null ? 1 : x.w) >= 1).length >= 2;
    if ((sum >= REPORT_HIDE_AT || severe) && !j.underReview && j.status === 'active') {
      await J(db).updateOne({ _id: j._id }, { $set: { underReview: true, reviewAt: now(), modState: 'reported' } });
      bumpJobs();
      await modLog(db, { kind: 'reported_hidden', jobId: j._id, employerId: j.employerId, actorId: null, title: j.title, score: Math.round(sum * 10) / 10 });
    }
    return { ok: true };
  }, { auth: true });

  // ───────── Bewerben ─────────
  r.post('/api/jobs/:id/apply', async (ctx) => {
    const { db, user, params, body, storage } = ctx;
    ensureSeekerAge(user);
    rateLimit('apply:' + user._id, 30, 3600000);
    const j = await J(db).findOne({ _id: params.id });
    if (!j || !isLive(j)) fail(404, 'Diese Stelle ist nicht mehr verfuegbar.');
    if (j.employerId === user._id) fail(400, 'Du kannst dich nicht auf deine eigene Stelle bewerben.');
    const profile = await db.collection('seekers').findOne({ _id: user._id });
    const miss = seekerMissing(profile);
    if (miss.length) fail(400, 'Bitte vervollstaendige zuerst dein Bewerberprofil.', { code: 'PROFILE_INCOMPLETE', missing: miss });
    const prev = await db.collection('applications').findOne({ jobId: j._id, applicantId: user._id });
    if (prev && prev.status !== 'withdrawn') fail(409, 'Du hast dich bereits auf diese Stelle beworben.', { code: 'ALREADY_APPLIED' });

    const coverLetter = text(body.coverLetter, { max: 10000, field: 'Anschreiben' });
    const qs = j.questions || [];
    const given = Array.isArray(body.answers) ? body.answers : [];
    const answers = qs.map((q, i) => {
      const a = text(given[i], { max: 1000, field: 'Antwort' });
      if (!a) fail(400, `Bitte beantworte die Frage: „${q}“`);
      return { question: q, answer: a };
    });
    // Unterlagen: Auswahl aus dem Profil (ueber URL) + einmalige Zusatzdateien
    const pool = [...(profile.cv ? [{ ...profile.cv, label: 'Lebenslauf' }] : []), ...(profile.documents || [])];
    const wanted = Array.isArray(body.fileUrls) ? body.fileUrls : pool.map((f) => f.url);
    const files = pool.filter((f) => wanted.includes(f.url));
    const extra = Array.isArray(body.extraFiles) ? body.extraFiles : [];
    if (extra.length > 3) fail(400, 'Hoechstens 3 Zusatzdateien pro Bewerbung.');
    for (const f of extra) files.push(cleanFile(storage, f, { label: f && f.label ? f.label : 'Zusatzdatei' }));

    const snap = seekerOut(profile); delete snap.cv; delete snap.documents; delete snap.completeness; delete snap.missing; delete snap.updatedAt;
    const doc = { jobId: j._id, employerId: j.employerId, applicantId: user._id, status: 'new', profile: snap, coverLetter, answers, files, createdAt: now(), updatedAt: now(), history: [{ status: 'new', at: now(), by: 'applicant' }], employerNote: '', rating: 0 };
    let id;
    if (prev) { id = prev._id; await db.collection('applications').updateOne({ _id: id }, { $set: { ...doc, createdAt: prev.createdAt, reappliedAt: now() } }); await J(db).updateOne({ _id: j._id }, { $inc: { applicantsCount: 1 } }); } else { id = newId(); await db.collection('applications').insertOne({ _id: id, ...doc }); await J(db).updateOne({ _id: j._id }, { $inc: { applicantsCount: 1 } }); }
    await notify(db, j.employerId, 'job', user, { link: '#/jobs/application/' + id, text: `Neue Bewerbung von ${profile.firstName} ${profile.lastName} auf „${j.title}“.`, textEn: `New application from ${profile.firstName} ${profile.lastName} for “${j.title}”.` });
    return { application: applicationOut(await db.collection('applications').findOne({ _id: id }), { job: j }) };
  }, { auth: true });

  // Bewerbungen einer Stelle (nur Arbeitgeber)
  r.get('/api/jobs/:id/applications', async (ctx) => {
    const { db, user, params, query } = ctx;
    const j = await J(db).findOne({ _id: params.id });
    if (!j || j.employerId !== user._id) fail(404, 'Stelle nicht gefunden.');
    const status = oneOf(query.status, APP_STATUSES, '');
    const f = { jobId: j._id }; if (status) f.status = status;
    const apps = await db.collection('applications').find(f).sort({ createdAt: -1 }).limit(500).toArray();
    return {
      job: { id: j._id, title: j.title, city: j.city, status: j.status },
      applications: apps.map((a) => { const p = a.profile || {}; return { id: a._id, status: a.status, createdAt: a.createdAt, rating: a.rating || 0, name: `${p.firstName || ''} ${p.lastName || ''}`.trim(), headline: p.headline || '', city: p.city || '', availability: p.availability, availableFrom: p.availableFrom || '', hasCv: (a.files || []).length > 0, files: (a.files || []).length, experienceYears: yearsOf(p.experiences) }; })
    };
  }, { auth: true });

  // ───────── Moderation ─────────
  const needMod = (user) => { if (!canModerate(user)) fail(403, 'Nur das Moderations-Team hat Zugriff.'); };
  const REASON_LABEL = { scam: 'Betrugsverdacht', fee: 'Geld vom Bewerber verlangt', discrimination: 'Diskriminierung', misleading: 'Irrefuehrende Angaben', illegal: 'Unzulaessige Taetigkeit', duplicate: 'Kopie einer fremden Anzeige', spam: 'Spam / Werbung', contact: 'Kontakt ausserhalb der Plattform', other: 'Sonstiges' };

  // Warteschlange: neue Pruefungen, Meldungen, Einsprueche – dringendste zuerst
  r.get('/api/jobs/admin/queue', async (ctx) => {
    needMod(ctx.user);
    const { db, query } = ctx;
    const filter = oneOf(query.filter, ['all', 'pending', 'reported', 'appeal', 'changes'], 'all');
    const col = J(db);
    const mq = { $or: [{ underReview: true }, { modState: 'pending' }] };
    const states = { pending: ['pending'], reported: ['reported'], appeal: ['appeal'], changes: ['changes'], all: null }[filter];
    const jobs = (await col.find(mq).sort({ reviewAt: 1 }).limit(300).toArray()).filter((j) => !states || states.includes(j.modState || (j.underReview ? 'reported' : 'auto')));
    const appeals = filter === 'all' || filter === 'appeal' ? await col.find({ modState: 'appeal', underReview: { $ne: true } }).sort({ appealAt: 1 }).limit(100).toArray() : [];
    const list = [...jobs, ...appeals.filter((a2) => !jobs.some((x) => x._id === a2._id))];
    const emp = await loadEmployers(db, list.map((j) => j.employerId));
    const ids = list.map((j) => j._id);
    const reps = ids.length ? await db.collection('jobreports').find({ jobId: { $in: ids }, status: 'open' }).toArray() : [];
    const counts = { pending: await col.countDocuments({ modState: 'pending' }), reported: await col.countDocuments({ modState: 'reported' }), appeal: await col.countDocuments({ modState: 'appeal' }), changes: await col.countDocuments({ modState: 'changes' }) };
    const out = list.map((j) => {
      const e = emp.get(j.employerId);
      const rr = reps.filter((x) => x.jobId === j._id);
      const wsum = rr.reduce((n, x) => n + (x.w == null ? 1 : x.w), 0);
      const waitH = Math.round((Date.now() - Date.parse(j.reviewAt || j.appealAt || j.createdAt)) / 3600000);
      const priority = (j.modScore || 0) + wsum * 15 + (j.modState === 'appeal' ? 30 : 0) + Math.min(waitH, 72) / 2 - (e && e.verified ? 20 : 0);
      return {
        ...jobListOut(j, e), modState: j.modState || 'reported', modScore: j.modScore || 0, flags: j.modFlags || [], flagReasons: (j.modReasons || []).map((x) => ({ id: x, label: REASON_LABEL[x] || x })),
        reports: rr.map((x) => ({ reason: x.reason, label: REASON_LABEL[x.reason] || x.reason, note: x.note, weight: x.w == null ? 1 : x.w })), reportWeight: Math.round(wsum * 10) / 10,
        waitHours: waitH, priority: Math.round(priority), appealNote: j.appealNote || '', modNote: j.modNote || '',
        employerInfo: e ? { id: e._id, verified: !!e.verified, suspended: !!e.suspended, removedCount: e.removedCount || 0, ageDays: Math.round((Date.now() - Date.parse(e.createdAt || now())) / 86400000) } : null,
        description: String(j.description || '').slice(0, 1500), howToApply: j.howToApply || ''
      };
    }).sort((a2, b2) => b2.priority - a2.priority);
    return { queue: out, counts, total: out.length };
  }, { auth: true });

  // Alte Adresse bleibt erhalten
  r.get('/api/jobs/admin/flagged', async (ctx) => {
    needMod(ctx.user);
    const jobs = await J(ctx.db).find({ underReview: true }).sort({ reviewAt: -1 }).limit(100).toArray();
    const emp = await loadEmployers(ctx.db, jobs.map((j) => j.employerId));
    const reps = jobs.length ? await ctx.db.collection('jobreports').find({ jobId: { $in: jobs.map((j) => j._id) } }).toArray() : [];
    return { jobs: jobs.map((j) => ({ ...jobListOut(j, emp.get(j.employerId)), reports: reps.filter((x) => x.jobId === j._id).map((x) => ({ reason: x.reason, note: x.note })) })) };
  }, { auth: true });

  // Aktion auf eine Anzeige: approve | remove | changes | dismiss
  r.post('/api/jobs/:id/moderate', async (ctx) => {
    needMod(ctx.user);
    const { db, user, params, body } = ctx;
    const j = await J(db).findOne({ _id: params.id });
    if (!j) fail(404, 'Stelle nicht gefunden.');
    const action = oneOf(body.action, ['approve', 'remove', 'changes', 'dismiss'], null);
    if (!action) fail(400, 'Ungueltige Aktion.');
    if (j.employerId === user._id && (action === 'approve' || action === 'dismiss')) fail(403, 'Eigene Anzeigen kannst du nicht selbst freigeben. Das muss jemand anderes aus dem Team tun.', { code: 'SELF_REVIEW' });
    const reason = action === 'remove' || action === 'changes' ? oneOf(body.reason, MOD_REASONS, null) : null;
    if ((action === 'remove' || action === 'changes') && !reason) fail(400, 'Bitte einen Grund waehlen.');
    const note = text(body.note || '', { max: 500, field: 'Hinweis' });
    const emp = await db.collection('employers').findOne({ _id: j.employerId });
    const jobsCol = J(db);
    if (action === 'approve' || action === 'dismiss') {
      await jobsCol.updateOne({ _id: j._id }, { $set: { underReview: false, modState: 'approved', modReason: '', modNote: '', modBy: user._id, modAt: now() }, $unset: { appealAt: '', appealNote: '', reviewAt: '' } });
      // Meldungen: bei Freigabe als unbegruendet markieren; Melder mit vielen falschen Meldungen verlieren Gewicht
      const open = await db.collection('jobreports').find({ jobId: j._id, status: 'open' }).toArray();
      await db.collection('jobreports').updateMany({ jobId: j._id, status: 'open' }, { $set: { status: 'dismissed', resolvedAt: now() } });
      for (const x of open) if (x.reporterId && x.w !== 0) await db.collection('users').updateOne({ _id: x.reporterId }, { $inc: { jobFalseReports: 1 } }).catch(() => {});
      bumpJobs();
      if (j.modState === 'appeal') {
        await notifyEmployer(db, user, j, `Deine Anzeige „${j.title}“ wurde geprueft und ist jetzt veroeffentlicht.`, `Your listing “${j.title}” was reviewed and is now live.`);
        if (j.status === 'active') notifyAlerts(db, { ...j, underReview: false }, emp, user).catch(() => {});
      }
    } else if (action === 'remove') {
      await jobsCol.updateOne({ _id: j._id }, { $set: { status: 'removed', underReview: false, modState: 'removed', modReason: reason, modNote: note, modBy: user._id, modAt: now() }, $unset: { appealAt: '', appealNote: '' } });
      await db.collection('jobreports').updateMany({ jobId: j._id, status: 'open' }, { $set: { status: 'upheld', resolvedAt: now() } });
      if (emp) await db.collection('employers').updateOne({ _id: emp._id }, { $inc: { removedCount: 1 } });
      bumpJobs();
      await notifyEmployer(db, user, j, `Deine Anzeige „${j.title}“ wurde entfernt: ${REASON_LABEL[reason] || reason}. Du kannst in „Meine Stellen“ Einspruch einlegen.`, `Your listing “${j.title}” was removed: ${reason}. You can appeal under “My jobs”.`);
    } else if (action === 'changes') {
      await jobsCol.updateOne({ _id: j._id }, { $set: { underReview: true, modState: 'changes', modReason: reason, modNote: note, modBy: user._id, modAt: now() }, $unset: { appealAt: '', appealNote: '' } });
      bumpJobs();
      await notifyEmployer(db, user, j, `Bitte ueberarbeite deine Anzeige „${j.title}“: ${REASON_LABEL[reason] || reason}. Nach der Aenderung wird sie erneut geprueft.`, `Please revise your listing “${j.title}”: ${reason}. It will be re-checked after your edit.`);
    }
    await modLog(db, { kind: action, jobId: j._id, employerId: j.employerId, actorId: user._id, title: j.title, reason: reason || '', note });
    return { ok: true, action };
  }, { auth: true });

  // Alte Adresse: Freigabe
  r.post('/api/jobs/:id/review', async (ctx) => {
    needMod(ctx.user);
    const j = await J(ctx.db).findOne({ _id: ctx.params.id });
    if (!j) fail(404, 'Stelle nicht gefunden.');
    if (j.employerId === ctx.user._id) fail(403, 'Eigene Anzeigen kannst du nicht selbst freigeben.', { code: 'SELF_REVIEW' });
    await J(ctx.db).updateOne({ _id: j._id }, { $set: { underReview: false, modState: 'approved' } });
    await ctx.db.collection('jobreports').updateMany({ jobId: j._id, status: 'open' }, { $set: { status: 'dismissed', resolvedAt: now() } });
    bumpJobs();
    await modLog(ctx.db, { kind: 'approve', jobId: j._id, employerId: j.employerId, actorId: ctx.user._id, title: j.title });
    return { ok: true };
  }, { auth: true });

  // Einspruch des Arbeitgebers gegen Entfernen / Aenderungswunsch
  r.post('/api/jobs/:id/appeal', async (ctx) => {
    const { db, user, params, body } = ctx;
    rateLimit('jobappeal:' + user._id, 10, 24 * 3600000);
    const j = await J(db).findOne({ _id: params.id });
    if (!j || j.employerId !== user._id) fail(404, 'Stelle nicht gefunden.');
    if (j.modState === 'appeal' || (j.appealAt && Date.now() - Date.parse(j.appealAt) < 7 * 86400000)) fail(429, 'Du hast bereits Einspruch eingelegt. Das Team meldet sich.');
    if (!['removed', 'changes'].includes(j.modState)) fail(400, 'Gegen diese Anzeige gibt es nichts, wogegen du Einspruch einlegen kannst.');
    const msg = text(body.message, { min: 10, max: 800, field: 'Nachricht' });
    await J(db).updateOne({ _id: j._id }, { $set: { modState: 'appeal', appealAt: now(), appealNote: msg, reviewAt: now(), underReview: j.status === 'removed' ? false : true } });
    bumpJobs();
    await modLog(db, { kind: 'appeal', jobId: j._id, employerId: user._id, actorId: user._id, title: j.title, note: msg });
    return { ok: true };
  }, { auth: true });

  // Arbeitgeber bestaetigen / sperren
  r.post('/api/jobs/employer/:id/verify', async (ctx) => {
    needMod(ctx.user);
    const e = await ctx.db.collection('employers').findOne({ _id: ctx.params.id });
    if (!e) fail(404, 'Arbeitgeber nicht gefunden.');
    if (e._id === ctx.user._id) fail(403, 'Du kannst dein eigenes Unternehmen nicht selbst verifizieren. Das muss jemand anderes aus dem Team tun.', { code: 'SELF_VERIFY' });
    const verified = ctx.body.verified !== false;
    await ctx.db.collection('employers').updateOne({ _id: e._id }, { $set: { verified } });
    await J(ctx.db).updateMany({ employerId: e._id }, { $set: { employerVerified: verified } });
    bumpJobs();
    await modLog(ctx.db, { kind: verified ? 'verify' : 'unverify', jobId: null, employerId: e._id, actorId: ctx.user._id, title: e.companyName });
    return { verified };
  }, { auth: true });

  r.post('/api/jobs/employer/:id/suspend', async (ctx) => {
    needMod(ctx.user);
    const { db, user, params, body } = ctx;
    const e = await db.collection('employers').findOne({ _id: params.id });
    if (!e) fail(404, 'Arbeitgeber nicht gefunden.');
    if (e._id === user._id) fail(400, 'Du kannst dich nicht selbst sperren.');
    const suspend = body.suspend !== false;
    const reason = oneOf(body.reason, MOD_REASONS, 'other');
    const note = text(body.note || '', { max: 500, field: 'Hinweis' });
    if (suspend) {
      await db.collection('employers').updateOne({ _id: e._id }, { $set: { suspended: true, suspendedAt: now(), suspendReason: reason, suspendNote: note } });
      await J(db).updateMany({ employerId: e._id, status: 'active' }, { $set: { status: 'suspended', suspendedFromActive: true } });
      await notify(db, e._id, 'job', user, { link: '#/jobs/manage', text: `Dein Arbeitgeber-Profil wurde gesperrt: ${REASON_LABEL[reason] || reason}. Deine Anzeigen sind nicht mehr sichtbar.`, textEn: `Your employer profile was suspended: ${reason}. Your listings are hidden.` }).catch(() => {});
    } else {
      await db.collection('employers').updateOne({ _id: e._id }, { $set: { suspended: false }, $unset: { suspendedAt: '', suspendReason: '', suspendNote: '' } });
      await J(db).updateMany({ employerId: e._id, status: 'suspended', suspendedFromActive: true }, { $set: { status: 'active' }, $unset: { suspendedFromActive: '' } });
    }
    bumpJobs();
    await modLog(db, { kind: suspend ? 'suspend' : 'unsuspend', jobId: null, employerId: e._id, actorId: user._id, title: e.companyName, reason: suspend ? reason : '', note });
    return { suspended: suspend };
  }, { auth: true });

  r.get('/api/jobs/admin/log', async (ctx) => {
    needMod(ctx.user);
    const limit = intParam(ctx.query.limit, { min: 1, max: 200, fallback: 60 });
    const q = {};
    if (ctx.query.job) q.jobId = String(ctx.query.job).slice(0, 40);
    if (ctx.query.employer) q.employerId = String(ctx.query.employer).slice(0, 40);
    const rows = await ctx.db.collection('jobmodlog').find(q).sort({ at: -1 }).limit(limit).toArray();
    return { log: rows.map((x) => ({ id: x._id, at: x.at, kind: x.kind, jobId: x.jobId, employerId: x.employerId, actorId: x.actorId, title: x.title || '', reason: x.reason || '', note: x.note || '', flags: x.flags || [], score: x.score == null ? null : x.score })) };
  }, { auth: true });
}

function alertMatches(j, f, emp) {
  const t = textOf(j);
  if (f.q && !f.q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => t.includes(w))) return false;
  if (f.city && !(j.city + ' ' + (j.zip || '')).toLowerCase().includes(f.city.toLowerCase())) return false;
  for (const [k, key] of [['category', 'category'], ['type', 'type'], ['mode', 'mode'], ['level', 'level'], ['country', 'country']]) if ((f[k] || []).length && !f[k].includes(j[key])) return false;
  if ((f.education || []).length && !f.education.includes(j.education || 'none')) return false;
  if (f.withSalary && !salaryOut(j)) return false;
  if (f.verified && !(emp && emp.verified)) return false;
  if (f.salaryMin) { const v = j.salaryMax != null ? j.salaryMax : j.salaryMin; if (v == null || !j.showSalary) return false; const y = j.salaryPeriod === 'hour' ? v * 1800 : j.salaryPeriod === 'month' ? v * 12 : v; if (y < f.salaryMin) return false; }
  return true;
}
async function notifyAlerts(db, job, emp, actor) {
  const done = new Set();
  for (let skip = 0; skip < 20000; skip += 500) {
    const alerts = await db.collection('jobalerts').find({}).sort({ _id: 1 }).skip(skip).limit(500).toArray();
    if (!alerts.length) break;
    for (const a of alerts) {
      if (a.userId === actor._id || done.has(a.userId) || !alertMatches(job, a.filters || {}, emp)) continue;
      done.add(a.userId);
      await notify(db, a.userId, 'job', actor, { link: '#/jobs/view/' + job._id, text: `Neue Stelle zu deinem Suchauftrag „${a.name}“: ${job.title} (${emp ? emp.companyName : ''}).`, textEn: `New job for your saved search “${a.name}”: ${job.title} (${emp ? emp.companyName : ''}).` }).catch(() => {});
    }
    if (alerts.length < 500) break;
  }
}

function yearsOf(experiences) {
  let months = 0;
  const nowM = new Date().toISOString().slice(0, 7);
  for (const e of experiences || []) {
    const from = e.from, to = e.current ? nowM : e.to;
    if (!from || !to) continue;
    const m = (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + (Number(to.slice(5)) - Number(from.slice(5)));
    if (m > 0) months += m;
  }
  return Math.round((months / 12) * 10) / 10;
}

// Aufraeumen beim Loeschen eines Kontos
export async function purgeJobData(db, userId, storage = null) {
  // Hochgeladene Unterlagen (Lebenslauf, Zeugnisse, Logo, Stellenbild) mit dem Konto loeschen; geteilte Dateien bleiben (media-gc.js)
  if (storage) {
    try {
      const gone = [];
      const sk = await db.collection('seekers').findOne({ _id: userId });
      if (sk) gone.push(sk.cv, ...(sk.documents || []));
      const em = await db.collection('employers').findOne({ _id: userId });
      if (em) gone.push(em.logo);
      for (const j of await db.collection('jobs').find({ employerId: userId }).toArray()) gone.push(j.image);
      for (const a of await db.collection('applications').find({ applicantId: userId }).toArray()) gone.push(...(a.files || []));
      for (const f of gone) if (f && f.publicId) await storage.destroy(f.publicId, f.resourceType || 'raw');
    } catch { /* Aufraeumen ist ein Zusatz */ }
  }
  await Promise.all([
    db.collection('seekers').deleteOne({ _id: userId }),
    db.collection('employers').deleteOne({ _id: userId }),
    db.collection('jobs').deleteMany({ employerId: userId }),
    db.collection('applications').deleteMany({ $or: [{ applicantId: userId }, { employerId: userId }] }),
    db.collection('jobsaves').deleteMany({ userId }),
    db.collection('jobreports').deleteMany({ reporterId: userId }),
    db.collection('jobalerts').deleteMany({ userId })
  ]);
}

/** Beim Start: abgeleitete Suchfelder fuer aeltere Stellen nachtragen (seitenweise, ohne den Betrieb zu blockieren). */
export async function prepareJobs(db) {
  const col = db.collection('jobs');
  let done = 0;
  for (let round = 0; round < 200; round++) {
    const batch = await col.find({ searchKey: { $exists: false } }).limit(200).toArray();
    if (!batch.length) break;
    const emp = await loadEmployers(db, batch.map((j) => j.employerId));
    for (const j of batch) { await col.updateOne({ _id: j._id }, { $set: { ...deriveJob(j, emp.get(j.employerId)), modState: j.modState || (j.underReview ? 'reported' : 'auto') } }); done++; }
  }
  // Einmalig: Bewerbungszaehler aus den vorhandenen Bewerbungen herleiten (vorher wurde er nicht gepflegt)
  for (let round = 0; round < 200; round++) {
    const batch = await col.find({ appCountFixed: { $exists: false } }).limit(200).toArray();
    if (!batch.length) break;
    for (const j of batch) {
      const n = await db.collection('applications').countDocuments({ jobId: j._id, status: { $ne: 'withdrawn' } });
      const h = await db.collection('applications').countDocuments({ jobId: j._id, status: 'hired' });
      await col.updateOne({ _id: j._id }, { $set: { applicantsCount: n, hiredCount: h, appCountFixed: true } });
    }
  }
  if (done) { console.log(`Jobboerse: ${done} aeltere Stellen fuer die Suche vorbereitet.`); bumpJobs(); }
}
export const JOB_INDEXES = [
  ['jobs', { status: 1, underReview: 1, createdAt: -1 }], ['jobs', { status: 1, category: 1, createdAt: -1 }], ['jobs', { status: 1, salaryYear: -1 }],
  ['jobs', { employerId: 1, createdAt: -1 }], ['jobs', { underReview: 1, reviewAt: 1 }], ['jobs', { modState: 1 }], ['jobs', { fpTokens: 1 }], ['jobs', { expiresAt: 1 }],
  ['applications', { jobId: 1, createdAt: -1 }], ['applications', { applicantId: 1, createdAt: -1 }], ['applications', { employerId: 1, createdAt: -1 }],
  ['jobsaves', { userId: 1, jobId: 1 }], ['jobsaves', { jobId: 1 }], ['jobreports', { jobId: 1, status: 1 }], ['jobalerts', { userId: 1 }],
  ['jobmodlog', { at: -1 }], ['jobmodlog', { jobId: 1, at: -1 }], ['jobmodlog', { employerId: 1, at: -1 }], ['employers', { verified: 1 }]
];
