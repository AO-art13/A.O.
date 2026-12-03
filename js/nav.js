// ─────────────────────────────────────────────────────────────
//  Navigation ueber Hash-Routen (teilbare Links, Zurueck-Taste)
//    #/                 Startseite      #/trending   #/subs   #/community
//    #/music            Nasheeds        #/donate     #/shorts (Pro-Modus)
//    #/settings/privacy Einstellungen   #/studio     #/profile/@name/videos
//    #/video/<id>       Video ansehen (Overlay)      #/chat/<chatId>
// ─────────────────────────────────────────────────────────────
import { $$, $ } from './util.js';

const views = new Map();      // Name → { el, show(params), hide() }
const overlays = new Map();   // Name → { open(params), close() }
let currentView = null;
let currentOverlay = null;
let baseHash = '#/';
let overlayFromApp = false; // Overlay innerhalb der Seite geoeffnet? (dann fuehrt „Zurueck“ dorthin)

export function registerView(name, def) { views.set(name, def); }
export function registerOverlay(name, def) { overlays.set(name, def); }

export function go(hash) {
  if (location.hash === hash) handleRoute();
  else location.hash = hash;
}

export function currentRoute() { return parse(location.hash); }

function parse(hash) {
  const parts = (hash || '#/').replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  return { name: parts[0] || 'home', args: parts.slice(1) };
}

/** Schliesst ein Overlay und kehrt zur Seite darunter zurueck */
export function closeOverlay() {
  if (overlayFromApp) history.back();
  else go(baseHash);
}

function handleRoute() {
  const route = parse(location.hash);

  if (overlays.has(route.name)) {
    if (!currentOverlay) overlayFromApp = !!currentView;
    if (currentOverlay && currentOverlay.name !== route.name) currentOverlay.def.close();
    currentOverlay = { name: route.name, def: overlays.get(route.name) };
    currentOverlay.def.open(route.args);
    if (!currentView) showView(parse(baseHash));
    return;
  }
  if (currentOverlay) { currentOverlay.def.close(); currentOverlay = null; }
  baseHash = location.hash || '#/';
  showView(route);
}

function showView(route) {
  const name = views.has(route.name) ? route.name : 'home';
  const def = views.get(name);
  if (currentView && currentView.name !== name && currentView.def.hide) currentView.def.hide();
  $$('.app-view').forEach((el) => { el.hidden = el.dataset.view !== (def.viewId || name); });
  currentView = { name, def };
  document.body.dataset.view = name;
  $$('.left [data-nav]').forEach((b) => b.classList.toggle('active', b.dataset.nav === name));
  document.body.classList.remove('sidebar-drawer-open');
  def.show(route.args);
  if (!def.keepScroll) window.scrollTo({ top: 0 });
}

export function refreshCurrentView() {
  if (currentView) currentView.def.show(parse(baseHash).args);
}

export function initNav() {
  window.addEventListener('hashchange', handleRoute);
  // Alte Links (?video=… / ?group=…) auf neue Routen umbiegen
  const params = new URLSearchParams(location.search);
  if (params.get('video')) {
    history.replaceState(null, '', location.pathname + '#/video/' + encodeURIComponent(params.get('video')));
  }
  handleRoute();
  const sb = $('#sidebarToggle');
  if (sb) sb.addEventListener('click', () => {
    if (window.innerWidth <= 860) document.body.classList.toggle('sidebar-drawer-open');
    else document.body.classList.toggle('sidebar-collapsed');
  });
  const backdrop = $('.sidebar-backdrop');
  if (backdrop) backdrop.addEventListener('click', () => document.body.classList.remove('sidebar-drawer-open'));
}
