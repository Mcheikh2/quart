# Quart

Time-tracking SaaS for companies, in French and English. A pnpm monorepo.

## Layout

- `packages/shared` - `@quart/shared`: code shared by every app (constants, types, API schemas, rules)
- `apps/web` - the web app and the public tracking API (`/api/v1`)
- `docs/` - design direction

## Run it locally

Requires Node 22+ and pnpm 9.

```sh
pnpm install
```

1. Create `apps/web/.env.local` from `apps/web/.env.example`. The local default database is a PGlite folder (no Postgres needed):

   ```
   DATABASE_URL=pglite://./.data/dev
   APP_URL=http://localhost:3000
   ```

   `APP_URL` is the app's public address, without a trailing slash: invitation links are built from it (default `http://localhost:3000`). Set it to the real address anywhere else.

2. Fill it with the demo company (this also applies the migrations). Stop `pnpm dev` first: a PGlite folder is opened by one process at a time.

   ```sh
   pnpm --filter @quart/web seed:demo
   ```

3. Start the app and open http://localhost:3000.

   ```sh
   pnpm --filter @quart/web dev
   ```

Demo logins (password `demo-password-1` for both):

- `owner@demo.quart` - the owner, sees everyone on Today
- `sara@demo.quart` - an employee, sees only her own day

Without the demo data, sign up at `/signup`. The app does not migrate on startup, so on a fresh database run `pnpm --filter @quart/web db:migrate` once first (`seed:demo` does it for you). Invitation emails are not sent yet: the invite link is shown on the Team page and written to the dev mail outbox (`MAIL_OUTBOX_DIR`, default `.mail-outbox`).

Other commands:

```sh
pnpm test        # every package's tests
pnpm typecheck   # tsc --noEmit in every package
pnpm --filter @quart/web build
```

## Simulate a desktop app

`simulate:device` plays the part of the desktop app using only the public API: it signs in as a device, starts a timer on the first project and task, uploads 10-minute activity blocks, sends a heartbeat, then stops the timer. It is the reference client for the desktop app.

```sh
pnpm --filter @quart/web simulate:device -- \
  --email sara@demo.quart --password demo-password-1 --minutes 30 \
  [--base http://localhost:3000] [--keep-running]
```

- `--minutes` is how long ago the timer started (up to 7 days).
- `--keep-running` leaves the timer running, so the person shows as working on Today.
- It exits with a non-zero code and prints the error code if the API refuses anything, including each activity block it rejects (by index and code; see `BlocksUploadResponse` in `packages/shared/src/api.ts`).

## What Plan 1 covers

Sign-up with a 14-day trial, log-in, invitations, people and roles, teams, projects and tasks, company tracking settings, the Today screen (who is working, activity and totals), and the device API (`/api/v1`: device login, running entry, entries, activity blocks, heartbeat). Everything is in French and English.

Not in Plan 1: the desktop app, the browser extension, screenshots upload, timesheets and reports, billing, and real email delivery. They follow in later plans.

