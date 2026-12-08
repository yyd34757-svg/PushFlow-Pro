# PushFlow Pro — Firebase-style Push Notifications

Your own push notification platform: user accounts, multiple apps,
per-app Project ID + API key, professional 3D dashboard, and a
permanent Postgres database so data never gets erased on redeploy.

Live: https://pushflow-pro.onrender.com

## How it works (like Firebase)

1. **Sign up** at `/signup` — your first app is created automatically.
2. **Add apps** in the dashboard (My Apps) — each app gets its own
   Project ID + API key.
3. **Connect your app** (Connect App tab):
   - Website: copy `sw.js` to your site root + paste the SDK snippet
     with your Project ID.
   - Any backend/app: `POST /api/send` with header `x-api-key`.
4. **Send** from the dashboard or API — broadcast, one `userId`, or a
   `tagFilter` group.

## Deploy (Render / Railway)

Build: `npm install` · Start: `npm start` · Health: `/api/health`

Environment variables:

| Key | What |
|---|---|
| `DATABASE_URL` | Postgres connection string (free: neon.tech). **Without it data is stored in a local file and erased on redeploy.** |
| `SESSION_SECRET` | Long random string for login sessions |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | Generate once: `npm run generate-vapid` |
| `VAPID_SUBJECT` | `mailto:you@example.com` |
| `ADMIN_PASSWORD` | Optional legacy broadcast password |

## API

| Endpoint | Auth | What |
|---|---|---|
| `POST /api/auth/signup` / `login` / `logout`, `GET /api/auth/me` | – / cookie | accounts |
| `GET/POST /api/projects`, `DELETE /api/projects/:id` | login | your apps |
| `POST /api/projects/:id/regenerate-key` | login | new API key |
| `GET /api/projects/:id/stats` / `subscribers` | login | per-app data |
| `POST /api/subscribe` / `unsubscribe` | projectId | called by SDK |
| `POST /api/send` | `x-api-key` or login | send push |
| `GET /api/stats`, `/api/health`, `/api/vapid-public-key` | – | public |

```bash
curl -X POST https://pushflow-pro.onrender.com/api/send \
  -H "Content-Type: application/json" \
  -H "x-api-key: pf_live_YOUR_KEY" \
  -d '{"title":"Hello!","body":"New update","url":"https://your-site.com"}'
```

## Honest limits

- This is **web push** (VAPID): Chrome/Edge/Firefox/Android browsers
  and installed web apps (PWA). iOS Safari 16.4+ needs Home Screen add.
- Native Android/iOS app binaries can only receive push via
  Google FCM / Apple APNs — no third party can replace that channel.
  Use a WebView/PWA inside the app, or trigger sends via the REST API.
- Push requires HTTPS (Render/Railway domains already are).
