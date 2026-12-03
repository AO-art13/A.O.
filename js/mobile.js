// ─────────────────────────────────────────────────────────────
//  Geräte-Härtung (iOS/Safari, iPadOS, Android) + KI-Widget-Schutz
//  Wird einmal beim Start aus main.js aufgerufen.
// ─────────────────────────────────────────────────────────────

// ── 1. Dynamische Viewport-Höhe ──────────────────────────────
// iOS/Android ändern die Höhe, wenn Adressleiste oder Tastatur
// erscheinen. CSS nutzt var(--app-h); hier wird sie aktuell gehalten.
let lastViewportH = 0;
function syncViewport() {
  const vv = window.visualViewport;
  // Beim Zoomen (Pinch) bleibt das Layout gleich hoch – nicht mitschrumpfen.
  if (vv && vv.scale > 1.05) return;
  const h = Math.round((vv ? vv.height : window.innerHeight) || 0);
  if (h > 0 && h !== lastViewportH) {
    lastViewportH = h;
    document.documentElement.style.setProperty('--app-h', h + 'px');
  }
}

// ── 2. Geräteklassen (für CSS-Feinheiten) ────────────────────
function markDevice() {
  const ua = navigator.userAgent || '';
  const iOS = /iP(hone|ad|od)/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  document.documentElement.classList.toggle('is-ios', iOS);
  document.documentElement.classList.toggle('is-android', /Android/i.test(ua));
  document.documentElement.classList.toggle('is-touch', (navigator.maxTouchPoints || 0) > 0);
}

// ── 3. Fremde KI-Widgets erkennen und entfernen ───────────────
// Diese Buttons werden nicht von A.O. geladen, sondern von
// Browser-Erweiterungen oder Hosting-Diensten in die Seite injiziert.
const AI_SELECTOR = [
  '#chatgpt-floating-button',
  '[data-testid="chatgpt-floating-button"]',
  '[aria-label="ChatGPT"]',
  '[aria-label="OpenAI"]',
  '[aria-label="Ask AI"]',
  '[aria-label="AI Assistant"]',
  '[id*="chatgpt" i]', '[id*="openai" i]', '[id*="copilot" i]', '[id*="gemini" i]',
  '[id*="claude" i]', '[id*="perplexity" i]', '[id*="ai-assistant" i]', '[id*="ai-chat" i]',
  '[id*="ai-widget" i]', '[id*="ai-button" i]', '[id*="ai-fab" i]',
  '[class*="chatgpt" i]', '[class*="openai" i]', '[class*="copilot" i]', '[class*="gemini" i]',
  '[class*="claude" i]', '[class*="perplexity" i]', '[class*="ai-assistant" i]', '[class*="ai-chat" i]',
  '[class*="ai-widget" i]', '[class*="ai-button" i]', '[class*="ai-fab" i]'
].join(',');

const AI_HOST = /(^|\.)(chatgpt\.com|chat\.openai\.com|openai\.com|copilot\.microsoft\.com|gemini\.google\.com|bard\.google\.com|claude\.ai|perplexity\.ai|sider\.ai|grok\.com|deepseek\.com)$/i;

// Wörter, die auf ein KI-/Assistenz-Widget hindeuten (bewusst eng gefasst,
// damit normale Klassen wie „main“ oder „email“ nicht getroffen werden).
const AI_WORDS = /(^|[^a-z])(chatgpt|openai|copilot|gemini|claude|perplexity|sider|monica|merlin|funkel|grok|deepseek|ki[-_ ]?assistent|ai[-_ ]?(assistant|chat|bot|widget|button|fab|float))([^a-z]|$)/i;
const AI_TEXT = /(ask ai|ai[-_ ]?chat|chat with ai|ki[-_ ]?chat|ki[-_ ]?assistent|open assistant|✨|🪄|🤖)/i;

function attrText(el) {
  return [
    el.id, typeof el.className === 'string' ? el.className : '',
    el.getAttribute && el.getAttribute('aria-label'),
    el.getAttribute && el.getAttribute('title'),
    el.getAttribute && el.getAttribute('data-testid'),
    el.getAttribute && el.getAttribute('data-widget'),
    el.getAttribute && el.getAttribute('src'),
    el.getAttribute && el.getAttribute('href')
  ].filter(Boolean).join(' ');
}

function looksLikeAI(el) {
  if (!el || el.nodeType !== 1) return false;
  if (AI_WORDS.test(attrText(el))) return true;
  const txt = (el.innerText || el.textContent || '').slice(0, 80);
  return AI_TEXT.test(txt);
}

// Nur schwebende Elemente in der unteren rechten Ecke anfassen –
// niemals normale Seiteninhalte, Menüs oder unsere eigenen Leisten.
function isFloatingCorner(el) {
  let cs;
  try { cs = getComputedStyle(el); } catch { return false; }
  if (cs.position !== 'fixed') return false;
  const r = el.getBoundingClientRect();
  if (r.width < 8 || r.height < 8) return false;
  const cornerX = r.right > window.innerWidth - Math.max(180, window.innerWidth * 0.28);
  const cornerY = r.bottom > window.innerHeight - Math.max(180, window.innerHeight * 0.28);
  return cornerX && cornerY;
}

const OWN_UI = '#app,#proApp,#watchOverlay,#chatModal,#nowPlayingBar,#toastHost,.toast-host,.ao-modal-backdrop,.sidebar-backdrop,.music-vol-win,.settings-menu,.ao-menu';

function removeAIWidgets() {
  // 1) bekannte Selektoren
  document.querySelectorAll(AI_SELECTOR).forEach((el) => el.remove());

  // 2) iframes von KI-Diensten
  document.querySelectorAll('iframe').forEach((f) => {
    try { if (AI_HOST.test(new URL(f.src, location.href).hostname)) f.remove(); } catch { /* ignorieren */ }
  });

  // 3) unbekannte, frei schwebende Widgets unten rechts
  if (!document.body) return;
  const candidates = new Set(document.body.children);
  document.querySelectorAll('body [style*="fixed"], body [class*="widget" i], body [class*="floating" i], body [class*="fab" i]')
    .forEach((el) => candidates.add(el));
  candidates.forEach((el) => {
    if (!el || el.nodeType !== 1) return;
    if (el.matches(OWN_UI)) return;
    if (el.closest(OWN_UI)) return; // nie in die App selbst eingreifen
    if (!isFloatingCorner(el)) return;
    if (looksLikeAI(el)) { el.remove(); return; }
    // Container ohne eigenen Namen: pruefen, ob ein Kind ein KI-Widget ist
    if (el.querySelector && el.querySelector(AI_SELECTOR)) el.remove();
  });
}

let sweepQueued = false;
function queueSweep() {
  if (sweepQueued) return;
  sweepQueued = true;
  setTimeout(() => { sweepQueued = false; removeAIWidgets(); }, 120);
}

function guardAIWidgets() {
  removeAIWidgets();
  // Nachzügler: manche Erweiterungen injizieren erst nach Sekunden
  [400, 1200, 3000, 6000].forEach((ms) => setTimeout(removeAIWidgets, ms));
  const mo = new MutationObserver((muts) => {
    for (const m of muts) {
      for (const node of m.addedNodes || []) {
        if (node.nodeType !== 1) continue;
        if (node.matches && node.matches(AI_SELECTOR)) { node.remove(); continue; }
        const cls = typeof node.className === 'string' ? node.className : '';
        const style = (node.getAttribute && node.getAttribute('style')) || '';
        if (/fixed/.test(style) || /widget|floating|fab/i.test(cls)) { queueSweep(); return; }
        // Nur wenn ein bekanntes KI-Element im neuen Teilbaum steckt, wird
        // ein vollständiger Durchlauf geplant (spart Arbeit bei Feed-Updates).
        if (node.querySelector && node.querySelector(AI_SELECTOR)) { queueSweep(); return; }
      }
    }
  });
  mo.observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('pageshow', queueSweep);
}

// ── 4. Start ─────────────────────────────────────────────────
export function initMobile() {
  markDevice();
  syncViewport();

  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncViewport);
    window.visualViewport.addEventListener('scroll', syncViewport);
  }

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(syncViewport, 120);
  });
  window.addEventListener('orientationchange', () => setTimeout(syncViewport, 350));

  // Beim Wechsel auf Desktop die mobile Seitenleiste schließen
  window.addEventListener('resize', () => {
    if (window.innerWidth > 860) document.body.classList.remove('sidebar-drawer-open');
  });

  // iOS: fokussiertes Eingabefeld nicht hinter der Tastatur verstecken
  document.addEventListener('focusin', (e) => {
    const el = e.target;
    if (!el || !el.matches || !el.matches('input, textarea, select')) return;
    if (!document.body.classList.contains('chat-open')) return;
    setTimeout(() => {
      try { el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch { /* ignorieren */ }
    }, 300);
  });

  guardAIWidgets();
}
