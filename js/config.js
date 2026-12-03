// Zentrale Einstellungen der Webseite
export const API_BASE = (window.AO_API_BASE || 'https://a-o-xbg0.onrender.com').replace(/\/$/, '');
export const GOOGLE_CLIENT_ID = '39886214336-k1vqu4of00726fb21qbubf73vke2siff.apps.googleusercontent.com';

export const CATEGORIES = ['Islam', 'Christentum', 'Judentum', 'Sport', 'Entertainment', 'Gaming', 'Kochen', 'Natur',
  'Nasheed', 'Technik', 'Reisen', 'Tiere', 'Fitness', 'News', 'Kunst', 'Community', 'Sudan', 'Hilfsprojekte'];

// Ab wann ein Aufruf zaehlt (wie bei YouTube erst nach echter Wiedergabezeit)
export const VIEW_RULES = {
  minSeconds: 30,      // spaetestens nach 30 s Wiedergabe …
  minFraction: 0.5,    // … oder nach der Haelfte bei kurzen Clips
  imageSeconds: 5      // Bildbeitraege: nach 5 s Ansehen
};

export const AD_PLACEHOLDER_SECONDS = 15;
export const POLL_CHAT_MS = 3000;
export const POLL_BADGES_MS = 20000;
