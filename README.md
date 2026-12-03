# Entrecon 3.0 — complete application

The same website you've been testing, now backed by a real server and database, plus Android and iOS apps built from the same code.

```
server/   Node.js API + PostgreSQL (accounts, roles, payments, passes, check-in, organiser tools)
public/   The website and web app (served by the server; also bundled into the mobile apps)
mobile/   Capacitor project → Android (Play Store) and iOS (App Store) apps
```

## What's real now

| Area | How it works |
|---|---|
| Sign-in | One-time code by email. Mobile verification by SMS. Account recovery by mobile. Optional Google sign-in. Sessions last 60 days. |
| Roles | Member, startup, investor, incubator/accelerator, partner, expert. Review status is decided on the server. The browser can't approve itself. |
| Review queue | Organisers (ADMIN_EMAILS) approve, ask for more info or decline. The person gets an in-app notification and an email. |
| Payments | Razorpay Standard Checkout. The server prices every cart, including team discount, codes, referrals and GST. It verifies the signature and issues gap-free invoice numbers (EC/26-27/0001). A webhook is the safety net. Without keys it runs in test mode with the payment simulator. |
| Bank transfer | Passes are reserved. An organiser clicks "Money received" and the passes turn active. |
| Investor passes | Free application. The pass activates when the investor account is approved. |
| Passes | Each pass has a signed QR code. Transfers issue a new code, and the old one stops working at the door. Passes named for someone else appear for that person to claim. |
| Refunds | Follows the policy (90% / 50% / 0% by date) through the Razorpay refunds API. |
| Door check-in | `/door` scans QR codes with the phone camera or takes a typed pass ID. It flags passes that are already inside, cancelled, unpaid or replaced. Admins add door staff from the dashboard. |
| Shared community data | Team invites and joining, investor 1-on-1 requests and answers, incubator cohort links, partner complimentary passes, notifications. All of it is shared across devices and people. |
| Pitch decks | Uploaded to the server. Verified investors can open decks a founder chooses to share. |
| Organiser dashboard | Revenue, sales by pass, check-ins, review counts, bank transfers waiting, attendee CSV export, door staff. |
| Works offline | Installable web app. Passes and QR codes stay on the phone. |

The shareable demo link still runs entirely in the browser. Live mode switches on when the page is served by this server (`/config.js`) or opened in the mobile app.

## Run it on your computer (5 minutes)

With Docker: `docker compose up`, then open http://localhost:8080. Sign up as `admin@entrecon.in` to get the organiser tools. Login codes appear on screen in this mode.

Without Docker: install Node 20 and PostgreSQL 16, then:
```
cd server
cp .env.example .env        # set DATABASE_URL, ADMIN_EMAILS; set NODE_ENV=development and SHOW_CODES=1 for local
npm install
npm start                   # creates the tables on first run
node test/api-smoke.js http://localhost:8080   # 38 end-to-end checks
```

## Put it online

**Render (simplest):** push this folder to a private GitHub repo. In Render, choose New → Blueprint → the repo. `render.yaml` creates the web service, the PostgreSQL database (Singapore) and a disk for decks. Fill in PUBLIC_URL, ADMIN_EMAILS, SMTP and Razorpay in the dashboard. Railway, DigitalOcean App Platform and AWS also work, using the Dockerfile.

Point your domain (for example `app.entrecon.in`) at the service and set `PUBLIC_URL` to it.

### Before launch
1. **APP_SECRET**: a long random string. Never change it after passes are issued, or every QR code stops working.
2. **Email**: a sending domain with SPF and DKIM set up, so login codes don't land in spam.
3. **SMS**: MSG91 needs a DLT-registered sender and template (TRAI rules) before codes reach Indian numbers.
4. **Razorpay**: complete KYC. Put the live keys in the environment. Add the webhook URL `https://YOUR-DOMAIN/api/payments/webhook` with the events `payment.captured` and `refund.processed`.
5. **Tax details**: seller GSTIN, registered address and bank details (SELLER_*, BANK_*). Ask your CA to confirm the GST treatment (place of supply is set to Uttar Pradesh for event passes).
6. **Database backups**: managed Postgres backs up daily. Check that it's switched on.

## Test on Vercel (free while testing)

The same code also runs on Vercel, so you can keep a test site there while the live site runs on Render.
On Vercel, pitch decks are stored inside the database and limited to 4 MB, because Vercel has no disk and caps uploads.
Vercel's free Hobby plan is for non-commercial use, so use it for testing only and sell real passes from Render (or Vercel Pro).

1. **Database:** create a free project at neon.com (Singapore region) and copy its connection string.
   You can also add Neon from the Vercel project's Storage tab, which fills in DATABASE_URL for you.
2. **Import:** vercel.com/new → import GKmalikster/Entrecon. Framework is detected as Express. Leave build settings as they are.
3. **Environment variables** (Settings → Environment Variables):
   - `DATABASE_URL` — the Neon connection string (skip if you added Neon from the Storage tab)
   - `APP_SECRET` — any random text of 40+ characters
   - `ADMIN_EMAILS` — your email
   - `SHOW_CODES` = `1` — shows login codes on screen while testing (ignored once Razorpay keys are added)
   - optional: `SMTP_URL`, `MAIL_FROM` to email codes instead
4. **Deploy.** The tables are created on the first visit. Open `https://<your-project>.vercel.app/#me` and sign up with your admin email.

Every push to `master` redeploys both Vercel and Render.

The website lives in `public/` (Vercel serves that folder directly; Render, Docker and the mobile apps use the same folder).

## Mobile apps

```
cd mobile
npm install
API_URL=https://app.entrecon.in npm run android   # opens Android Studio → Build → Generate Signed Bundle (.aab) → Play Console
API_URL=https://app.entrecon.in npm run ios       # on a Mac with Xcode → Product → Archive → App Store Connect
```
- App ID: `in.entrecon.app`. Icons and splash screens are already generated in the brand colours.
- Add the app origins to the server's CORS (already included by default: `capacitor://localhost`, `https://localhost`).
- Store accounts: Google Play developer ($25 once) and Apple Developer Program ($99 a year).
- Apple and Google allow Razorpay for event passes because they are real-world goods and services.
- After changing the website, run `npm run sync` and publish a new app version.

## API overview

- `POST /api/auth/start|verify|google|logout|recover/*|mobile/*|email/*`
- `GET /api/me/state`, `PUT /api/me`, `DELETE /api/me`
- `/api/me/team/join`, `/api/me/meetings`, `/api/me/links`, `/api/me/comps`, `/api/me/claims/claim`, `/api/me/passes/:id/assign`, `/api/me/notes/read`
- `POST /api/payments/order|verify|test-confirm|reserve|apply|refund|webhook`
- `POST /api/files` (decks), `GET /api/files/:id`
- `/api/admin/decide|stats|orders/:id/paid|staff|attendees.csv|checkin`

All data lives in PostgreSQL. The schema is in `server/migrations/001_init.sql`.
