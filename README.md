
This project stores its content in a local SQLite database on the server. It does not require Supabase or another hosted database.

## Deploy with Dockdeploy

Use this path when deploying through Dockdeploy. Select **Git + compose**, not **Git repository**: the Dockerfile-only option in that form does not mount persistent storage, so admin-published content could disappear when its container is replaced. The Compose stack keeps `/data/blog.sqlite` in a named Docker volume. Configure your domain and HTTPS in your hosting platform or reverse proxy; the application does not manage domains or certificates.

In **New deployment**, enter:

| Field | Value |
| --- | --- |
| Name | `chombezo` |
| Server | Your configured VPS |
| Source | **Git + compose** |
| Repository | Your GitHub repository URL |
| Branch or tag | The branch containing this deployment file |
| Compose file | `docker-compose.dockdeploy.yml` |
| Container port, if requested | `3000` |

If the Git + compose screen does not offer a Compose-file path, configure it to use `docker-compose.dockdeploy.yml`.

In the deployment's **Environment variables** field, add one `KEY=value` per line. Use your own email and a generated password of at least 24 characters. Add the PalmPesa API token from your private dashboard; do not paste it into Git or this chat. The app defaults the PalmPesa customer name, email, and callback URL to the values below; they can be overridden if needed.

```dotenv
ADMIN_EMAIL=you@example.com
ADMIN_PASSWORD=replace-with-a-generated-password-at-least-24-characters
PALMPESA_API_TOKEN=your-private-palmpesa-api-token
PALMPESA_SIGNING_SECRET=optional-secret-issued-by-palmpesa
APP_BASE_URL=https://wakubwa.chombezo.online
PALMPESA_CALLBACK_URL=https://wakubwa.chombezo.online/api/webhook/palmpesa
PALMPESA_CUSTOMER_EMAIL=daviskavenuke@gmail.com
PALMPESA_CUSTOMER_NAME=Juma Hassan Shaibu
PREMIUM_MEDIA_PROTECTION_CONFIRMED=false
```

Route the deployment's **container port 3000** through your hosting platform or reverse proxy. Configure your domain, DNS, and HTTPS there; no domain value is required by the app. The compose file creates a persistent named volume for SQLite; do not delete that volume when redeploying or removing the application.

Before enabling checkout, ensure every premium media origin denies unauthorized direct access, configure the PalmPesa token, and change `PREMIUM_MEDIA_PROTECTION_CONFIRMED=false` to `true` in Dockdeploy's environment settings and redeploy. Payment status is confirmed through PalmPesa's authenticated status endpoint; callback notifications are reconciled against that endpoint, and only `COMPLETED` grants access. A `503` while the media-protection flag is disabled is intentional and prevents payment for media that is still publicly accessible.

After deploy, confirm `/admin`, `/api/content`, and `/api/access/status` return `200` through your configured public URL. Sign in at `/admin`, publish one article, video, gallery item, and product, and confirm each appears publicly. Redeploy once and confirm the records remain; this verifies Dockdeploy preserved its volume.

Existing content in the current workspace database is not included in Git. If `data/blog.sqlite` exists and contains articles or products you need to keep, make a consistent backup before deploying:

```sh
node --input-type=module -e "import Database from 'better-sqlite3'; const db = new Database('data/blog.sqlite', { readonly: true }); await db.backup('/tmp/blog-production.sqlite'); db.close();"
scp /tmp/blog-production.sqlite YOUR_SSH_USER@YOUR_SERVER:/tmp/blog-production.sqlite
```

After the Dockdeploy volume has been created, stop the app from the panel, find the volume name with `sudo docker volume ls`, then copy the backup into that named volume (replace `DOCKDEPLOY_BLOG_VOLUME` with its actual name):

```sh
sudo docker run --rm \
	-v DOCKDEPLOY_BLOG_VOLUME:/data \
	-v /tmp/blog-production.sqlite:/backup.sqlite:ro \
	alpine:3.20 sh -c 'cp /backup.sqlite /data/blog.sqlite && chown 1000:1000 /data/blog.sqlite'
```

Start the app again from Dockdeploy. SQLite migrations run on startup. Skip this transfer for a new site; its initial article seed list is empty, so publish articles in the admin panel.

## Run locally

```sh
npm ci
```

Create `.env` with your own `ADMIN_EMAIL` and private, long `ADMIN_PASSWORD` before exposing the site. These exact values are the credentials to enter at **Admin Panel**; the application has no default admin account. Then run:

```sh
npm run dev
```

Open <http://localhost:3000>. The first start creates the SQLite database at `DB_PATH` (by default `./data/blog.sqlite`). Starter video and gallery records are added once when the database is first initialized.

## Production VPS Deployment (Docker)

This project needs the Express server in `server.ts` and a persistent SQLite database; a static frontend-only deployment does not provide those API routes or durable database storage. Video records and stream URLs are loaded through the app API. Use the Docker deployment below or a hosting platform that supports the Node server and persistent storage.

## Premium video payments

In **Admin Panel → Videos**, mark each new or edited video as Free or Premium. Videos are free by default. Premium checkout costs 1,500 TZS and grants the signed-in account access to every premium video for five hours from provider confirmation. Free videos remain available without payment, so an active package unlocks the complete video catalog. Viewers create an account with a unique username and a 4–10-character password (any characters are allowed) before checkout. Enter a Tanzanian mobile number beginning with `06` or `07`. Any payment already pending from before a price change is safely retried and confirmed at its original stored amount; all new payments use the current 1,500 TZS price.

The server creates payments through PalmPesa v2's `POST https://palmpesa.co.tz/api/v2/async/payments` endpoint using the private API token and sends `transaction_id`, the fixed TZS amount, normalized Tanzanian mobile number, customer details, and the callback URL. It stores PalmPesa's returned `order_id`, then checks that order with `GET https://palmpesa.co.tz/api/v2/async/payments/{order_id}`. A `202 Accepted`, `INITIATING`, `PENDING`, or `AMBIGUOUS` response is not proof of payment. Only an authenticated provider response confirming `COMPLETED` grants access.

For this site, set the callback URL to exactly `https://wakubwa.chombezo.online/api/webhook/palmpesa`. PalmPesa sends a `POST` JSON callback with `event`, `event_id`, `transaction_id`, `order_id`, `status`, `amount`, and `currency`, plus the `X-PalmPesa-Event-Id` header. The server validates the event/header, matches transaction, order, amount, and currency against the saved payment, and then checks the authenticated PalmPesa status endpoint before applying the result. Events are recorded by `event_id` so retries do not duplicate entitlements. A late `payment.completed` callback is accepted even if the payment had previously expired; the payment-status page continues checking an expired order for up to 24 hours so an open or returning viewer can see that late grant.

The callback handler accepts `payment.completed`, `payment.cancelled`, `payment.rejected`, `payment.initiation_failed`, and `payment.expired`. It replies only after reconciliation; the provider status request has a five-second timeout so callback handling stays within PalmPesa's ten-second response window. Temporary provider failures receive a non-2xx response so PalmPesa can retry. If PalmPesa issued your account a signing secret, put it in `PALMPESA_SIGNING_SECRET`; the server then requires and verifies the timestamped HMAC against the exact raw JSON body. Leave this variable blank when no signing secret was issued. Do not invent a secret or configure it in browser-visible variables.

`GET https://wakubwa.chombezo.online/api/webhook/palmpesa` is a read-only health check, not the callback. It reports `ready`, the callback method/path, and whether checkout is enabled. `ready: true` means the server has a PalmPesa token and valid HTTPS callback configuration; `checkoutEnabled: true` additionally requires `PREMIUM_MEDIA_PROTECTION_CONFIRMED=true`. PalmPesa must be able to reach the HTTPS `POST` route from outside the hosting network. The browser independently polls the app's `GET /api/payments/status/{reference}` route; this polls PalmPesa no more frequently than once per 15 seconds per order, below PalmPesa's documented 120 requests/minute status limit.

Payment completion and entitlement extension are idempotent and transactional. Premium entitlements are attached to the signed-in user account, so the customer must log back in with that same account to use purchased access on another browser/device. Passwords are bcrypt-hashed, and the browser receives an HttpOnly account-session cookie whose opaque token is stored only as a SHA-256 hash. Versioned migrations in `migrations/` run automatically and transactionally at server startup. Migration 003 adds account and payment-ownership fields without deleting or rewriting existing content, payment, or premium-session records. Back up `data/blog.sqlite` before deploying.

Add these server-only values to `.env` (never use a `VITE_` prefix).

```dotenv
PALMPESA_API_TOKEN=
PALMPESA_SIGNING_SECRET=
APP_BASE_URL=https://wakubwa.chombezo.online
PALMPESA_CALLBACK_URL=https://wakubwa.chombezo.online/api/webhook/palmpesa
PALMPESA_CUSTOMER_EMAIL=daviskavenuke@gmail.com
PALMPESA_CUSTOMER_NAME=Juma Hassan Shaibu
PREMIUM_MEDIA_PROTECTION_CONFIRMED=false
```

The viewer flow polls PalmPesa's authenticated v2 order-status endpoint. PalmPesa posts event notifications to the configured public HTTPS callback URL; the server matches the event ID, transaction, order, amount, and currency, then verifies current status through PalmPesa before applying an update. The checkout amount is 1,500 TZS. Closing the checkout dialog leaves payment confirmation running; use **Ghairi ombi na ujaribu tena** to stop monitoring and dismiss a pending request. Abandoned payments do not prevent the account from starting another checkout.

### PalmPesa production checklist

1. In the PalmPesa dashboard, confirm the merchant account is approved for API access and copy the current API token into the server's `PALMPESA_API_TOKEN` environment variable. Never commit or share the token.
2. Set `APP_BASE_URL=https://wakubwa.chombezo.online` and `PALMPESA_CALLBACK_URL=https://wakubwa.chombezo.online/api/webhook/palmpesa` in the deployed service. Set `PALMPESA_SIGNING_SECRET` only if PalmPesa supplied one. Redeploy after changing environment variables.
3. Check `https://wakubwa.chombezo.online/api/webhook/palmpesa` in a browser or with `curl -i`. With payment configuration present, the new health response is HTTP `200` and includes `{"ready":true,"callbackMethod":"POST","callbackPath":"/api/webhook/palmpesa","checkoutEnabled":true}`. If media protection is not confirmed, `checkoutEnabled` is `false`; HTTP `503` or `ready:false` means the token/callback configuration is missing or invalid.
4. From an external network, confirm the domain has a valid HTTPS certificate and the callback path is not blocked by a proxy, firewall, bot challenge, or login page. The health-check `GET` must be public; the callback `POST` must reach the same path and return a 2xx response after successful reconciliation.
5. Before accepting production payments, restrict the premium media at its storage origin so a visitor cannot bypass the app's access checks with the direct media URL. Only then set `PREMIUM_MEDIA_PROTECTION_CONFIRMED=true` and redeploy. Keep it false if the origin is public; checkout intentionally returns HTTP `503` in that state.
6. Create an account on the site and make a real low-value payment to your own phone only when ready to be charged. Approve the phone prompt, then confirm the account has access and a premium playback request succeeds. Check server logs for `[payment-info] PalmPesa callback processed.` and verify duplicate callback retries do not create another entitlement. Also test a declined/cancelled request does not grant access. Automated tests use a mock and never charge money.

PalmPesa's current API contract and callback event definitions are documented at [documentation.palmpesa.co.tz](https://documentation.palmpesa.co.tz/). If the provider changes its v2 response or callback schema, update the matching server parser and `tests/mockPaymentProvider.ts` together before deploying.

The admin may configure HTTPS video URLs from any host. For each admin video, paste one complete media URL into the empty stream field; replace the whole field rather than appending to an existing URL. Malformed or concatenated URLs are rejected. HTTPS videos play through the app's same-origin stream proxy, which forwards byte-range requests; the media host must return the file as `video/mp4` and support byte ranges. No token key is needed for public MP4 files. New databases are seeded with the default videos; existing video records are preserved on startup. Bunny CDN (`*.b-cdn.net`) playlists and segments are proxied by the app with the site's referrer; Bunny must allow public playback (turn off Bunny token authentication and any incompatible referrer restrictions). Premium playback remains access-controlled by the app. HLS child playlists, keys, and segments are proxied only when they remain on that stream's original HTTPS host and path; cross-host HLS references are rejected. Set `PREMIUM_MEDIA_PROTECTION_CONFIRMED=true` only after verifying that the media origin itself does not expose premium content publicly.

The six current storage links are publicly accessible. Marking the first two as premium gates them in this app, but does not prevent someone from opening a public storage URL directly. Restrict those two files at the storage host before accepting paid premium access.

Premium source URLs are excluded from public metadata and the frontend bundle. The one-time browser local-storage import only migrates existing posts and gallery images. The PalmPesa mock exists only in the automated test harness and is never imported by the application server. Tests are in `tests/premiumAccess.test.ts` and `tests/premiumIntegration.test.ts`; run `npm test` and `npm run lint`. No live PalmPesa charge is made by the tests. Configure the private API token, public HTTPS callback URL, customer email, and protected video origins before production sales.

The app runs on container port `3000` and does not configure domains, DNS, or TLS. With `docker-compose.yml`, port `3015` on the VPS maps to the app's container port `3000`; point a local reverse proxy at `http://127.0.0.1:3015`. Dockdeploy exposes the container port `3000` for its own routing. The SQLite file lives in the VPS project directory at `./data/blog.sqlite`.

### 1. Configure your hosting platform

Configure your domain, DNS, HTTPS certificate, and reverse proxy independently of this application. With the VPS `docker-compose.yml`, forward requests to `127.0.0.1:3015`. The app port is bound to loopback and should not be exposed directly to the internet.

```sh
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
sudo ufw status
```

### 2. Install Docker on Ubuntu

```sh
sudo apt update
sudo apt install -y docker.io docker-compose-v2 git
sudo systemctl enable --now docker
```

Use `sudo docker compose` below unless your VPS user is configured for Docker access.

### 3. Copy the project to the VPS

Clone your repository (replace the placeholder with its Git URL):

```sh
sudo mkdir -p /opt/blog
sudo chown "$USER":"$USER" /opt/blog
git clone YOUR_GIT_REPOSITORY_URL /opt/blog
cd /opt/blog
```

For later deployments, run `git pull` from this directory before rebuilding.

If you already have articles or admin-published content in a local `data/blog.sqlite`, it is not included in Git. Before the first VPS start, make a consistent SQLite backup from the machine that owns that database and copy it to the server. Do not copy a live database together with its `-wal` or `-shm` files.

```sh
node --input-type=module -e "import Database from 'better-sqlite3'; const db = new Database('data/blog.sqlite', { readonly: true }); await db.backup('/tmp/blog-production.sqlite'); db.close();"
scp /tmp/blog-production.sqlite YOUR_SSH_USER@YOUR_SERVER:/tmp/blog-production.sqlite
```

On the VPS, after creating `/opt/blog/data` and before starting Compose, install the backup as the persistent app database:

```sh
sudo mkdir -p /opt/blog/data
sudo cp /tmp/blog-production.sqlite /opt/blog/data/blog.sqlite
sudo chown 1000:1000 /opt/blog/data/blog.sqlite
```

Skip this transfer for a genuinely new site; startup will create the schema and seed the starter videos, gallery, and products. The built-in article seed list is empty, so publish articles in the admin panel or import the existing database.

### 4. Configure private admin credentials

Generate a password on the VPS and keep it private:

```sh
openssl rand -base64 36
```

Create the private environment file from the template, generate a strong admin password, then edit the file:

```dotenv
cp .env.example .env
openssl rand -base64 36
nano .env
```

Set `ADMIN_EMAIL` to your email and paste the generated password into `ADMIN_PASSWORD`; it must be at least 24 characters. Production intentionally refuses to start with blank or sample admin credentials. Set `PALMPESA_API_TOKEN`. The customer name, email, and callback URL use the defaults shown above. The app confirms payments through PalmPesa's authenticated order-status endpoint; callbacks are only notifications and are reconciled against that endpoint. Payments remain disabled until the API token and media-protection confirmation are configured. PalmPesa may reject a request if the callback URL is not publicly reachable or customer contact data is not accepted.

For premium media, use HTTPS video URLs. Before accepting payments, make sure the media provider itself denies direct unauthorized access; the app proxy cannot make a public origin URL private. Keep `PREMIUM_MEDIA_PROTECTION_CONFIRMED=false` until you have tested the origin access rule, then set it to `true` to enable checkout. Never put secrets in `VITE_` variables, Git, or messages. Restrict the file:

```sh
chmod 600 .env
```

Confirm Compose can read the environment before starting:

```sh
docker compose config --quiet
```

### 5. Create persistent storage and start the site

The Node container runs as UID `1000`; give it write access to the host data directory, then build and start the app:

```sh
mkdir -p data
sudo chown -R 1000:1000 data
sudo docker compose up -d --build
sudo docker compose ps
```

SQLite does not need a separately installed database server or a manual database-creation command. On first startup, the app creates `data/blog.sqlite`, creates its tables, and seeds the initial product, video, and gallery records. `docker-compose.yml` mounts host `./data` into the app at `/data`, so the database survives container rebuilds and restarts. Keep this directory on persistent VPS storage.

Check app startup and health with:

```sh
sudo docker compose ps
sudo docker compose logs --tail=100 blog
curl -I http://localhost:3015/admin
curl -sS -o /dev/null -w 'content API: %{http_code}\n' http://localhost:3015/api/content
```

`/admin`, `/api/content`, and `/api/access/status` should return `200`:

```sh
curl -sS -o /dev/null -w 'access API: %{http_code}\n' http://localhost:3015/api/access/status
```

If `blog` is unhealthy, inspect its logs before exposing the site; production startup intentionally fails if the admin email/password are blank or still sample values.

### 6. Open the admin panel

Visit your configured public URL at `/admin` and sign in with the `ADMIN_EMAIL` and `ADMIN_PASSWORD` from the VPS `.env`. Publish a test article, video, gallery image, and product, then verify each appears on its public page. Admin changes are saved in `/data/blog.sqlite` inside the container and persist at `/opt/blog/data/blog.sqlite` on the VPS. Image and video fields store links; the linked media must remain available at those URLs.

### 7. Update and back up

Back up and verify the live database **before** pulling or deploying code. Startup applies pending migrations automatically, so a pre-deploy backup is the recovery point if an update fails.

```sh
backup="blog-$(date -u +%Y%m%dT%H%M%SZ).sqlite"
sudo docker compose exec -T blog node --input-type=module -e "import Database from 'better-sqlite3'; const db = new Database('/data/blog.sqlite'); await db.backup('/data/$backup'); db.close();"
```

Verify the backup, then copy it off the VPS before deploying. Stop and investigate if the integrity check does not return `ok`.

```sh
sudo docker compose exec -T blog node --input-type=module -e "import Database from 'better-sqlite3'; const db = new Database('/data/$backup', { readonly: true }); console.log(db.pragma('integrity_check')); db.close();"
```

Copy the verified backup off the VPS before deployment. On the VPS, find the exact filename:

```sh
ls -t /opt/blog/data/blog-*.sqlite | head -n 1
```

Then, from your local computer, download that file:

```sh
scp YOUR_SSH_USER@YOUR_SERVER:/opt/blog/data/blog-TIMESTAMP.sqlite /your/private/backup/location/
```

Then update and deploy:

```sh
git pull
sudo docker compose config --quiet
sudo docker compose up -d --build
sudo docker compose ps
sudo docker compose logs --tail=100 blog
curl -sS -o /dev/null -w 'content API: %{http_code}\n' http://localhost:3015/api/content
```

Confirm the service is healthy and check the public site and admin panel before considering the update complete. Keep the pre-deploy backup until those checks pass. Never run `docker compose down -v` to update the app; it deletes Compose-managed database volumes. Copy backups off the VPS as well, because a backup on the same disk does not protect against disk loss. Keep `.env`, the database, and media assets/URLs under your normal private backup and recovery procedures.

`ADMIN_EMAIL`, `ADMIN_PASSWORD`, and `DB_PATH` are server-side settings. Never expose them using a `VITE_` prefix or in client-side code. If browser content from the old local-storage version must be migrated, sign in once on the browser that contains it; the existing one-time migration imports posts and gallery images.
