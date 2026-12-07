# Cross-device photo sharing

The static photo booth uses a small Express API. MongoDB Atlas stores room names, token hashes and Cloudinary asset IDs. Cloudinary stores the private photos. The API checks the room token before reading, replacing, or proxying photos; provider credentials stay on the server. No photos leave a device until someone creates or joins a shared strip and submits a half.

Each private room expires after 30 days. The API periodically removes expired room documents and their Cloudinary photos. Each participant contributes exactly four JPEGs; the browser reduces each image and the server enforces a 400,000-character encoded-photo limit.

## 1. Create provider accounts

1. Create a MongoDB Atlas cluster and database user. Allow connections from your backend host in Atlas Network Access.
2. Create a Cloudinary account and copy its cloud name, API key, and API secret from the dashboard.
3. Use a managed Node host for the API, such as Render, Railway, Fly.io, or another provider that supports persistent environment variables and outbound connections.

## 2. Configure and run the API locally

```powershell
npm install
Copy-Item .env.example .env
```

Set the real values in `.env`:

| Variable | Value |
| --- | --- |
| `PORT` | Local API port, normally `3000` |
| `MONGODB_URI` | Atlas connection string for the app's database |
| `MONGODB_DB` | Database name, for example `other_half` |
| `CLOUDINARY_CLOUD_NAME` | Cloudinary cloud name |
| `CLOUDINARY_API_KEY` | Cloudinary API key |
| `CLOUDINARY_API_SECRET` | Cloudinary API secret; server only |
| `FRONTEND_ORIGINS` | Comma-separated exact browser origins, for example `http://localhost:5500,http://127.0.0.1:5500` |
| `ROOM_TTL_DAYS` | Optional room lifetime; defaults to `30` |
| `RATE_LIMIT_MAX` | Optional per-IP API requests per 15 minutes; defaults to `300` |

Never put `.env`, the Atlas password, the Cloudinary API secret, or a Cloudinary signed URL in frontend files or commit them. `.gitignore` excludes local environment files.

Start the API with `npm start`. It connects to Atlas, creates its MongoDB indexes, schedules hourly expired-room/photo cleanup, and serves `/api/health`.

## 3. Deploy the API

1. Deploy this project with `npm start` as its start command and Node 20 or newer.
2. Add the values above as the host's private environment variables. Set `FRONTEND_ORIGINS` to the exact HTTPS origin serving the frontend—no trailing slash or wildcard.
3. Wait for the service to pass its `/api/health` check. Confirm Atlas permits connections from the selected host.
4. In `backend-config.js`, set `apiBaseUrl` to the deployed service's HTTPS `/api` URL, such as `https://your-service.example/api`.
5. Deploy the static website over HTTPS. Both the site and API need valid HTTPS origins in production.

For local development, start `npm start` and serve the frontend from `http://localhost:5500` or `http://127.0.0.1:5500` (for example with an editor's live-server extension), then add that exact origin to `FRONTEND_ORIGINS`.

The frontend checks `/api/health` when opened and makes one bounded automatic retry if needed. On Render's free tier, a sleeping service may take a couple of minutes to wake; the page shows a startup message and offers a manual retry if it is still unavailable. Invite links remain in the address bar during a startup failure so they can be retried. The site does not send periodic health keepalives; while a shared room is open and visible, it polls room status once per minute so both participants can see updates.

## 4. Share a strip

The first person takes four photos and chooses **create our shared strip**. The API saves their images privately and returns a unique invite. Use the share sheet or copy the link. The other person opens it, contributes four photos, and submits their half. Both browser sessions check for updates, display the same four rows with both participants side by side, and download the same combined PNG.

The private invite key is placed after `#` in the URL, so browsers do not send it as an HTTP request path or referrer. The key is stored locally for returning to the room and is never stored in Atlas in plaintext. Every API photo URL requires an `Authorization` bearer token; image bytes are proxied through the API only after the room token is verified. Share invites only with the intended person.

## API endpoints

- `GET /api/health` — process readiness.
- `POST /api/rooms` — create a room and upload the first four photos.
- `GET /api/rooms/:roomId/status` — check room state.
- `GET /api/rooms/:roomId` — read room state with the participant token.
- `GET /api/rooms/:roomId/photos/:role` — securely fetch one participant's four photos.
- `PUT /api/rooms/:roomId/half` — save or replace the authenticated participant's half.

The server validates UUIDs, 64-character random tokens, names, four-photo counts, JPEG data URLs, and per-photo payload limits. It uses exact-origin CORS, Helmet headers, JSON body-size limits, a per-IP rate limit, hashed room credentials, and authenticated image proxying. The API includes hourly cleanup and also cleans expired rooms during startup; no public Cloudinary photo URLs or signed delivery URLs are returned to the browser.

## Operations and limits

Expired photos are deleted from Cloudinary and their Atlas metadata is removed by the API's hourly cleanup job. If the service is permanently stopped, run it again to perform its startup cleanup. Monitor the API logs and provider usage; the rate limiter is process-local, so run one API instance unless you replace it with a shared rate-limit store.

The generated invite gives its holder access to the shared strip, and that participant can replace their own half. There are no user accounts or email delivery; sharing happens through the device's native share sheet or a copied invite. Cloudinary and Atlas must be configured by the site owner—this repository does not include credentials and cannot enable cross-device sharing until those services are provisioned.
