# PushFlow Pro — Firebase-style Push Notifications (Railway ready)

Your own web push notification service. Dashboard + API + client SDK.
No Firebase needed — uses standard Web Push (VAPID), works in Chrome,
Edge, Firefox and Android browsers. iOS Safari 16.4+ works when the
site is added to the Home Screen.

## Deploy on Railway (5 minutes)

1. Push this folder to a GitHub repo (or use Railway CLI: `railway up`).
2. Railway → **New Project → Deploy from GitHub repo** → pick the repo.
3. Open the service → **Variables** and add:
   - `ADMIN_PASSWORD` = a strong password (dashboard send)
   - `API_KEY` = a long random key (API send)
   - `VAPID_SUBJECT` = `mailto:you@example.com`
   - `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` — generate once on your PC:
     ```
     npm install
     npm run generate-vapid
     ```
     ⚠️ Set these in Railway. Without them, new keys are generated on
     every redeploy and existing subscribers stop receiving pushes.
4. Service → **Settings → Networking → Generate Domain**.
5. Open your domain → tap **Enable Notifications** → send a test. Done.

## Add push to your other website

1. Copy `public/sw.js` to that website's root so it opens at
   `https://your-site.com/sw.js` (browser rule: service worker must be
   on the same domain as the page).
2. Add:
   ```html
   <script src="https://YOUR-APP.up.railway.app/sdk.js"></script>
   <button onclick="PushFlow.subscribe({ userId: 'user123', tags: ['news'] })">
     Enable Notifications
   </button>
   ```

## API

| Endpoint | Auth | What |
|---|---|---|
| `GET /api/health` | – | health check |
| `GET /api/stats` | – | subscribers / delivered / failed |
| `GET /api/vapid-public-key` | – | public key for clients |
| `POST /api/subscribe` | – | save a browser subscription |
| `POST /api/unsubscribe` | – | remove a subscription |
| `POST /api/send` | `x-api-key` or `x-admin-password` | send push |
| `GET /api/subscribers` | admin | list subscribers |
| `GET /api/history` | admin | last 50 campaigns |

Send examples:

```bash
# Broadcast to everyone
curl -X POST https://YOUR-APP.up.railway.app/api/send \
  -H "Content-Type: application/json" -H "x-api-key: YOUR_API_KEY" \
  -d '{"title":"Hello!","body":"New update","url":"https://your-site.com"}'

# One user only / one tag only
-d '{"title":"Hi","body":"...","userId":"user123"}'
-d '{"title":"News","body":"...","tagFilter":"news"}'
```

Response: `{ ok, targets, delivered, failed, removedDead }`

## Notes / limits (honest)

- This is **web** push. It does not replace Firebase for native
  Android/iOS apps (those need FCM/APNs) — browsers only.
- Subscribers are stored in `data/db.json` on the server. Railway's
  filesystem resets on redeploy, so for a big permanent list add a
  Railway Volume mounted at `/app/data`, or move to Postgres later.
- Push requires HTTPS — Railway domains are HTTPS, so you're fine.
