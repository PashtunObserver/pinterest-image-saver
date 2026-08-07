# Pinterest Image Saver — Chrome Extension (Manifest V3)

Detects eligible images on the page you're currently viewing and saves them to a
Pinterest board of your choice, using Pinterest's **official REST API v5** and its
**official OAuth 2.0 authorization flow**. No cookies, sessions, or credentials are
ever read from pinterest.com.

---

## 1. How authentication works (read this first)

Pinterest's `/v5/oauth/token` endpoint authenticates the calling app with **HTTP
Basic auth built from `client_id:client_secret`**. Pinterest does not currently
document a PKCE / public-client flow that lets a pure browser extension exchange an
authorization code for a token *without* that secret. A Chrome extension's code is
fully readable by anyone who installs it — Pinterest itself warns that if your
secret leaks you must reset it — so the extension **cannot** embed the secret
directly.

The closest compliant, secure solution (and the one this extension uses) is:

1. The extension opens Pinterest's own hosted authorization page via
   `chrome.identity.launchWebAuthFlow` (`https://www.pinterest.com/oauth/`). You log
   in and approve scopes entirely on pinterest.com — the extension never sees your
   password.
2. Pinterest redirects back with a short-lived authorization `code`.
3. The extension sends only that code to a **tiny proxy you deploy and control**
   (a Cloudflare Worker, ~70 lines, provided in `proxy/worker.js`). The proxy holds
   the client secret as a server-side secret and performs the actual
   `POST /v5/oauth/token` exchange.
4. The proxy returns the access/refresh token to the extension, which stores it in
   `chrome.storage.local` (never synced, never sent anywhere except
   `api.pinterest.com`).

This is a few extra minutes of setup, but it's the only architecture that keeps your
Pinterest app's client secret out of a redistributable browser extension while still
using Pinterest's real, current API.

---

## 2. Pinterest developer application setup

1. Go to the [Pinterest Developer Portal](https://developers.pinterest.com/) and
   sign in with the Pinterest account whose boards you want to save to.
2. **My apps → Create app.** Give it any name/description.
3. Note the **App ID (`client_id`)** and **App secret (`client_secret`)** shown on
   the app's page.
4. Under **Redirect URIs**, add the URL the extension will show you on its Options
   page — it looks like:
   ```
   https://<your-extension-id>.chromiumapp.org/
   ```
   You'll get the exact value after loading the unpacked extension once (see §4);
   `chrome.identity.getRedirectURL()` derives it from your extension's ID.
5. Under scopes, make sure the app can request:
   - `boards:read`
   - `pins:read`
   - `pins:write`
   - `user_accounts:read`
6. New Pinterest apps start in **trial mode**, limited to the app owner's own
   account — which is exactly this use case (you saving images to your own
   boards), so no further app review is required for personal use. If you later
   want other people to use your deployed extension with their own Pinterest
   accounts, Pinterest requires submitting the app for review.
7. Some Pinterest API capabilities (and higher rate limits) are only available to
   apps associated with a **Pinterest business account** — if board listing or pin
   creation returns a permissions error, convert your Pinterest account to a free
   business account from Pinterest's account settings.

---

## 3. Deploy the token-exchange proxy

Any small server that can hold a secret works; Cloudflare Workers' free tier is
enough and requires no server management.

```bash
npm install -g wrangler
wrangler login
# from the proxy/ folder:
wrangler init pinterest-image-saver-proxy --from-dash=false   # or just use worker.js directly
wrangler secret put PINTEREST_CLIENT_ID
wrangler secret put PINTEREST_CLIENT_SECRET
```

Open `proxy/worker.js` and set `ALLOWED_ORIGIN` to
`chrome-extension://<your-extension-id>` (from §4), then:

```bash
wrangler deploy
```

Copy the resulting `https://*.workers.dev` URL — you'll paste it into the
extension's Options page in §5.

Any other backend (Node/Express on Vercel, an AWS Lambda, etc.) works too, as long
as it implements the same two POST cases handled in `proxy/worker.js`:
`grant_type=authorization_code` and `grant_type=refresh_token`.

---

## 4. Install the extension in Chrome

1. Open `chrome://extensions`.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select the `pinterest-image-saver/` folder.
4. Note the **extension ID** Chrome assigns (shown on the card). Your OAuth
   redirect URI is `https://<that-id>.chromiumapp.org/`.
5. Register that redirect URI in your Pinterest app (§2) and set `ALLOWED_ORIGIN` in
   the proxy to `chrome-extension://<that-id>` (§3), then redeploy the proxy if you
   already deployed it before knowing the ID.

---

## 5. Configure and connect

1. Click the extension icon → **Options** (or right-click the icon → Options).
2. Under **Pinterest Settings**, enter your **Client ID** and **proxy URL**, click
   **Save**.
3. Close Options, open the extension popup on any webpage, and click
   **Connect Pinterest**. Approve the requested scopes on Pinterest's page.
4. Adjust **Image Settings** (minimum width/height, whether to include background
   images or lazy-loaded images) and **Saving Settings** (delay between requests,
   retries, duplicate handling) as you like — defaults are sensible.

---

## 6. Using it

1. Open any webpage and click the extension icon.
2. It scans the page for eligible images and shows a preview grid with checkboxes,
   dimensions, and a live count ("Images Found: 37").
3. Pick a Pinterest board from the searchable dropdown (your last-used board is
   remembered).
4. Use **Select All / Deselect All / Remove Duplicates / Remove Invalid** to curate
   the set, or just click individual thumbnails to toggle them.
5. Click **Save Selected Images** or **Save All Images**. A progress bar shows
   `n / total`, live success/fail counts, and per-failure reasons. One failed image
   never stops the rest. When done, use **Retry Failed** if needed.
6. If you close the popup mid-save, the background service worker keeps
   processing (see §9 for the MV3 caveat) and reopening the popup shows current
   progress.

---

## 7. Project structure

```
pinterest-image-saver/
├── manifest.json
├── popup/            popup.html / .css / .js — main UI
├── content/           content.js — image detection (injected on demand)
├── background/        service-worker.js — auth, API calls, save job queue
├── options/            options.html / .css / .js — settings UI
├── pinterest/          auth.js (OAuth), api.js (REST v5 client)
├── storage/             database.js — settings, history/dedupe, job state
├── utils/                utils.js — shared helpers
├── proxy/                 worker.js — deployable OAuth token-exchange proxy
└── icons/
```

---

## 8. Permissions explained

| Permission | Why it's needed |
|---|---|
| `activeTab` | Lets the extension read the tab you clicked the icon on, without access to every open tab. |
| `scripting` | Injects `content/content.js` into the current tab **only when you click the icon**, so image detection code isn't running on every page you visit. |
| `storage` | Stores settings, OAuth tokens, save history, and in-progress job state locally. |
| `identity` | Required for `chrome.identity.launchWebAuthFlow`, which drives Pinterest's OAuth screen. |
| `alarms` | Reserved for future scheduled retry support; currently unused but declared so it can be added without a re-review. |
| `host_permissions: api.pinterest.com, www.pinterest.com` | Needed to call the Pinterest REST API and to launch the OAuth authorization page. |

Deliberately **not requested**: `<all_urls>`, `tabs`, `cookies`, `webRequest`, or any
permission that would let the extension read data on pages you haven't actively
opened the popup on.

---

## 9. Known API/platform limitations

- **No public-client OAuth for Chrome extensions.** As explained in §1, Pinterest
  requires a client secret at token-exchange time, so a proxy is mandatory — the
  extension cannot function purely client-side. This is a Pinterest platform
  limitation, not a workaround around it: the proxy performs exactly Pinterest's
  documented `POST /v5/oauth/token` call, nothing more.
- **Rate limits are not published as fixed numbers.** Pinterest enforces limits per
  app and per user across a few endpoint categories and returns HTTP 429 with a
  `Retry-After` header when exceeded; the extension respects that header and backs
  off exponentially on repeated failures rather than guessing a safe request rate.
- **Business account / app review.** Some scopes or higher throughput may require a
  Pinterest business account, and distributing the extension for *other* users'
  accounts requires Pinterest's standard app review — using it for your own account
  in trial mode does not.
- **MV3 service worker lifecycle.** Chrome can terminate the background service
  worker after ~30s of inactivity. Active network calls reset that timer, so a save
  job in progress normally keeps the worker alive; job progress is nonetheless
  persisted to `chrome.storage.local` after every image so that if the worker *is*
  killed (e.g., the browser restarts mid-job), reopening the popup shows exactly
  what completed and lets you resume/retry the remainder — full silent
  continuation while the popup stays closed indefinitely is not something MV3
  guarantees.
- **Pin creation from `image_url`.** The API can create a Pin directly from a public
  image URL (`media_source.source_type: "image_url"`), so the extension does not
  download and re-upload image bytes itself — this only works for images Pinterest's
  servers can fetch (i.e., publicly accessible, non-authenticated URLs). Private or
  signed URLs that expire quickly may fail; those show up as a failed item with the
  API's reason.

---

## 10. Testing checklist

- [ ] Page with exactly 1 qualifying image
- [ ] Page with 100+ images
- [ ] Page using lazy-loaded images (`data-src`, `srcset`)
- [ ] Page with duplicate image URLs → **Remove Duplicates** works
- [ ] Page with WebP / AVIF images
- [ ] Images injected dynamically after load (infinite scroll) → **Refresh Images**
      picks them up
- [ ] Pinterest account connected → boards load and are selectable/searchable
- [ ] Pinterest authentication expired → popup shows "Pinterest authentication
      required" with a reconnect path
- [ ] An invalid/broken image URL in the batch → job continues, shows failure reason
- [ ] Network interruption mid-save → failed items recorded, retry works
- [ ] Simulated/actual API rate limiting (429) → extension waits and retries rather
      than failing immediately
- [ ] Attempting to re-save an already-saved image → skipped as duplicate unless
      "Allow duplicate images" is on
- [ ] Popup closed mid-save, then reopened → progress is shown, job continues
- [ ] Browser restarted mid-save → reopening popup shows last known job state
- [ ] Multiple Pinterest boards → correct board receives the Pins; last-used board
      is remembered
- [ ] Empty webpage (no images) → "No eligible images found" empty state
- [ ] Page full of tracking pixels/icons/sprites → correctly excluded
- [ ] Very large images → detected and sized correctly
- [ ] Non-public/signed image URLs → fails gracefully with Pinterest's reason
- [ ] Responsive `srcset` images → highest-resolution candidate is picked
- [ ] `chrome://` or Web Store pages → popup explains the page can't be scanned
      instead of crashing

---

## 11. Security notes

- No Pinterest cookies, session tokens, or passwords are ever read, stored, or
  transmitted by this extension.
- The only network destinations are `api.pinterest.com`, `www.pinterest.com`
  (OAuth screen), and the proxy URL you explicitly configure and deploy yourself.
- OAuth tokens live only in `chrome.storage.local` (not synced across devices).
- The proxy's `ALLOWED_ORIGIN` check + Pinterest's own redirect URI allow-list
  together prevent other sites or extensions from using your deployed proxy or
  intercepting the OAuth code.
