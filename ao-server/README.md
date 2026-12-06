# A.O. – Backend

Node.js-Server für die A.O.-Plattform (Videos, Shorts, Nasheeds, Profile, Gruppen- und Privatchats).
Das Frontend liegt auf Netlify und spricht diesen Server über `/api/...` an.

## Start

```bash
npm install
npm start            # Produktion (braucht MONGODB_URI)
npm run dev          # Lokal ohne Datenbank: In-Memory + Dateien in ./data/uploads
```

## Umgebungsvariablen (Render → Environment)

| Variable          | Pflicht | Beschreibung |
|-------------------|---------|--------------|
| `MONGODB_URI`     | ja      | Verbindungs-URL zur MongoDB (z. B. MongoDB Atlas) |
| `CLOUDINARY_URL`  | ja      | `cloudinary://API_KEY:API_SECRET@CLOUD_NAME` – Speicher für Videos, Bilder, Nasheeds |
| `GOOGLE_CLIENT_ID`| nein    | Standard ist die Client-ID der A.O.-Webseite |
| `JWT_SECRET`      | nein    | Wird sonst einmalig erzeugt und in der Datenbank gespeichert |
| `SITE_URL`        | für Mails | Adresse der Webseite, z. B. `https://fluffy-truffle-6ded56.netlify.app` (Links in E-Mails) |
| `RESEND_API_KEY` oder `BREVO_API_KEY` | für Mails | Schlüssel des E-Mail-Dienstes |
| `MAIL_FROM`       | für Mails | Absender, z. B. `A.O. <noreply@deine-domain.de>` |
| `MIN_AGE`         | nein    | Mindestalter (Standard 16) |

## Aufbau

| Datei            | Inhalt |
|------------------|--------|
| `server.js`      | Start, Routing, Anmeldung pro Anfrage |
| `core.js`        | HTTP-Hilfen, Router, JWT, Passwörter, Eingabeprüfung |
| `model.js`       | Einstellungen, Ausgabeformate |
| `api-auth.js`    | Google-Login, E-Mail-Login, Sitzungen, Passwort |
| `api-users.js`   | Profile, Folgen, Blockieren, Benachrichtigungen, Export, Konto löschen |
| `api-videos.js`  | Beiträge, Aufrufe (verzögert & entdoppelt), Likes, Kommentare, Werbe-Aufrufe |
| `api-chats.js`   | Gruppen & Privatnachrichten (Antworten, Reaktionen, Umfragen, Admins …) |
| `mailer.js`      | E-Mail-Versand (Resend/Brevo): Bestätigung, Passwort zurücksetzen |
| `backup.js` / `restore.js` | Datensicherung (`node backup.js datei.ndjson.gz`) und Wiederherstellung |
| `storage.js`     | Signierte Direkt-Uploads zu Cloudinary |
| `google.js`      | Prüfung der Google-ID-Tokens |
| `memdb.js`       | In-Memory-Datenbank für lokale Tests |
