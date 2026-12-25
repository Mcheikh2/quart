# Quart

Time-tracking SaaS for companies, in French and English. A pnpm monorepo.

## Layout

- `packages/shared` - `@quart/shared`: code shared by every app (constants, types, API schemas, rules)
- `packages/ui-tokens` - `@quart/ui-tokens`: the Graduation design tokens, font and mark
- `apps/web` - the web app and the public tracking API (`/api/v1`)
- `apps/desktop` - `@quart/desktop`: the Electron desktop tracker (Windows now, macOS later)
- `apps/desktop-rs` - `@quart/desktop-rs`: the same tracker for Windows, in Rust and Tauri, with [its own README](apps/desktop-rs/README.md)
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

2. Fill it with the demo company (this also applies the migrations). Stop `pnpm dev` first: a PGlite folder is opened by one process at a time. With local storage (the default) it also writes a placeholder image for each demo screenshot.

   ```sh
   pnpm --filter @quart/web seed:demo
   ```

3. Start the app and open http://localhost:3000.

   ```sh
   pnpm --filter @quart/web dev
   ```

Demo people:

- `owner@demo.quart` - the owner, sees everyone on Today
- `sara@demo.quart` - an employee, sees only her own day

Accounts and sign-in are Clerk's (Plan 3C). With `CLERK_SECRET_KEY` in `apps/web/.env.local`, `seed:demo` finds or creates each demo person in that Clerk application, with the password `demo-password-1` and the address verified, and links them; re-running finds the same accounts. That is meant for a development instance's key (`sk_test_…`): a production key (`sk_live_…`) is refused before anything is written, unless you pass `--allow-live-clerk`. Without the key (or with `QUART_FAKE_CLERK=1`) they get the fake ids fake mode knows: run the app with `QUART_FAKE_CLERK=1` (development only; see Environment) and sign in with the same password. Either way, a Clerk user with one of these addresses, verified, is also linked at its first sign-in.

Without the demo data, sign up at `/signup`. The app does not migrate on startup, so on a fresh database run `pnpm --filter @quart/web db:migrate` once first (`seed:demo` does it for you). Invitation emails are not sent yet: the invite link is shown on the Team page and written to the dev mail outbox (`MAIL_OUTBOX_DIR`, default `.mail-outbox`).

### Environment

`apps/web/.env.example` lists every variable with a comment. Two matter before going live:

- `SELLER_CONTACT_EMAIL`: the seller's address, shown to a suspended company and in the seat-limit message. Required in production, and it must be one plain address.
- Clerk: `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` and `CLERK_WEBHOOK_SIGNING_SECRET` (webhooks at `/api/clerk/webhook`). Production refuses to start without them, or with `QUART_FAKE_CLERK=1`. In development, either put the development instance's keys in `apps/web/.env.local`, or run against Quart's fake Clerk (no network, no real accounts), bound to this machine only:

  ```sh
  QUART_FAKE_CLERK=1 pnpm --filter @quart/web dev -H 127.0.0.1
  ```

  Its sessions are an unsigned cookie anyone could forge, so fake mode answers loopback requests only (a `Host` of `localhost`, `127.0.0.1` or `[::1]`; anything else, or no `Host`, gets 403), and production refuses it whatever else is set. The `Host` header is the client's word, though: binding the server to `127.0.0.1` (`-H`) is what actually keeps others out.

  The sign-in screens work end to end in fake mode: a dev-only route, `POST /api/dev/fake-clerk` (a 404 outside `next dev` with `QUART_FAKE_CLERK=1` on a loopback host), plays Clerk's part.
  - Every Quart user is an account there, with the demo password `demo-password-1` (so `owner@demo.quart` signs in after `seed:demo`); sign-ups made on the screens are accounts too, until the server restarts.
  - Email codes (sign-up, reset) are written to the dev mail outbox (`MAIL_OUTBOX_DIR`) and printed in the server log.
  - `QUART_FAKE_CLERK_TOTP=sara@demo.quart` (comma-separated addresses) gives those accounts the authenticator: its code is always `424242`, and the backup codes are `k7mp3xq2`, `4hdwtn8c`, `r9vb2kzt`, `m3qx8wfa` and `p6jt4ncy` (each works once).
  - Five wrong passwords or codes lock the account for an hour; a password in the fake's breach list (`password1234`, for one) is refused.
  - A seller's authenticator setup works there too: the key is made up, the code that turns it on is `424242`, and it gives ten new backup codes. A session's password and code can be made older with `POST /api/dev/fake-clerk` `{"op":"session.age","minutes":721}` (sent with the browser's cookies), to reach the 12-hour code step without waiting.
  - The desktop's sign-in can be played too: `{"op":"session.token"}` (with the session's cookies) gives the session's token, for a minute and for the desktop's origin, as Clerk does in the desktop's sign-in window; `POST /api/v1/auth/device-exchange` trades it for a device key.
  - `POST /api/dev/device-key` `{"email":…,"deviceName":…,"platform":…}` gives a device key with no password and no Clerk token (`simulate:device` uses it). Same gate: a 404 anywhere but `next dev` with `QUART_FAKE_CLERK=1` on a loopback host.
- `QUART_DESKTOP_ORIGIN`: the desktop's sign-in window origin, default `quart-auth://app`. `POST /api/v1/auth/device-exchange` accepts only Clerk session tokens made for it (their `azp`).

  Every page is sent with a strict, nonce-based Content-Security-Policy (`apps/web/src/server/csp.ts`): scripts run only with the response's nonce, and only Clerk's hosts are allowed besides this origin (none in fake mode).

### Seller area (`/admin`)

Quart's own team works at `/admin`. Since Plan 3C its accounts are Clerk users too: a seller is a Quart super-admin with no membership, whose Clerk account has the authenticator app on, and who passed a second factor in the last 12 hours. A customer never opens `/admin`, and a seller never opens the dashboard or the desktop API.

Seller access is given from the command line, in a real terminal (stop `pnpm dev` first for a local PGlite database):

```sh
pnpm --filter @quart/web superadmin:grant -- --email seller@quart.app --name "Yassine Amri"
```

It uses the Clerk account with that address, or makes one through Clerk's Backend API (asking for its password, twice, without showing it), links it to a Quart user and sets the flag. An address with a company membership is refused. In fake mode (`QUART_FAKE_CLERK=1`) every address is already an account, with the demo password.

Then sign in at `/admin/login`:
- the first time, the authenticator's setup (`/admin/setup`): the key as a QR code and as text, the first code, then ten backup codes shown once. Clerk wants a password typed in the last 10 minutes before it makes the key, so a longer gap asks for it again first;
- after that, the password and a code from the authenticator (or a backup code);
- every 12 hours, the code again (`/admin/verify`).

Each sign-in is recorded once in the audit log (`admin.signin`). Failed attempts stay with Clerk, which locks an account after repeated failures.

Other commands:

```sh
pnpm test        # every package's tests
pnpm typecheck   # tsc --noEmit in every package
pnpm --filter @quart/web build
```

## Desktop app (Windows)

Run it in development against the local web app (seed the demo first):

```sh
pnpm --filter @quart/web dev        # the server, http://localhost:3000
pnpm --filter @quart/desktop dev    # the app
```

Log in as `sara@demo.quart` / `demo-password-1`. The timer window opens; closing it hides it to the tray icon, where tracking goes on. Quit from the tray menu. (Plan 3C: the server's password sign-in for devices is gone; until the desktop signs in through Clerk, Plan 3C Task 6, its sign-in screen can't get a key.)

**Server address.** The app talks to `http://localhost:3000` unless told otherwise:

- `QUART_API_URL` sets the default **when the app is built**, e.g. `QUART_API_URL=https://quart.example.com pnpm --filter @quart/desktop dist:win`. It is written into the installer; a packaged app never reads it at run time. It must be https (http only on localhost), or the build fails.
- In development (`pnpm --filter @quart/desktop dev`, or the built app started with `electron .`), the same variable also works at launch: `QUART_API_URL=http://localhost:3100 pnpm --filter @quart/desktop dev`.
- In the app, on the sign-in screen: "Avancé" / "Advanced", then the server address. It is saved in `%APPDATA%\@quart\desktop\config.json`. It must be https, except on localhost, and it can't change while someone is signed in or while changes for the current server are still waiting to be sent.

**Updates.** `QUART_UPDATE_URL` is the update feed (a folder serving `latest.yml` and the installers), also fixed when the app is built, and https only. Without it, updates are off and the app never checks. Only a packaged app updates.

**Installer.**

```sh
pnpm --filter @quart/desktop dist:win
```

This gives `apps/desktop/dist/Quart Setup <version>.exe`, an NSIS installer.

- **Per user.** The installer's screens offer no "all users" choice and no folder choice, and no administrator rights are needed. It installs into `%LOCALAPPDATA%\Programs\Quart`, because uninstalling deletes that folder. An administrator can still force an install for every user from the command line with `/allusers` (or `/S /allusers`): it then goes into the fixed `Program Files\Quart`, and uninstalling cleans it up the same way.
- **Silent install:** `/S`.
- **Not signed yet**, so SmartScreen warns and an antivirus may block it (see the walkthrough).
- **A failed install says so:** the installer exits with code 2 and shows a message if some of its files could not be written.

**The build checks what it packed.** `apps/desktop/build/after-pack.cjs` fails `dist:win` / `dist:mac` when a native binary is missing from the packed app. On Windows it also runs the packed app's `--smoke`. The binaries it checks are sharp's, get-windows' Windows binding and the input hook's.

**Uninstall** from Windows Settings › Apps, or with `"Uninstall Quart.exe" /S`.

- It removes the app's data, `%APPDATA%\@quart\desktop` (sign-in, unsent changes, screenshots not uploaded yet), and the installer's copy kept for updates. An update keeps both.
- With `/S` the uninstaller's own exit code doesn't reach you: it runs from a copy in `%TEMP%`.
- `apps/desktop/scripts/check-uninstall.ps1` lists anything of Quart left on the computer, and only reads. With `-RunUninstaller` it uninstalls first and waits for that copy to finish.

**Native modules.** `pnpm --filter @quart/desktop smoke:native` checks that the native modules (input hook, active window, sharp) load in development.

Note that `pnpm install` downloads get-windows' Windows binding from GitHub (its install script, which `pnpm.onlyBuiltDependencies` allows). Offline, or behind a firewall that blocks GitHub, it falls back to compiling it, which needs a C++ toolchain (Visual Studio Build Tools). Without either, the active-window module finds no window and app usage is never recorded.

The Windows walkthrough, with what works and what's left for the Mac, is [docs/desktop-walkthrough.md](docs/desktop-walkthrough.md); the Mac checklist is [docs/desktop-macos-checklist.md](docs/desktop-macos-checklist.md).

## Simulate a desktop app

`simulate:device` plays the part of the desktop app: it gets a device key, starts a timer on the first project and task, uploads 10-minute activity blocks, sends a heartbeat, then stops the timer. Past the key it uses only the public API; it is the reference client for the desktop app.

The key comes from the dev-only `POST /api/dev/device-key`, with no password and no Clerk token, so the server must run in fake mode on loopback:

```sh
QUART_FAKE_CLERK=1 pnpm --filter @quart/web dev -H 127.0.0.1
pnpm --filter @quart/web simulate:device -- \
  --email sara@demo.quart --minutes 30 \
  [--base http://127.0.0.1:3000] [--keep-running]
```

- The real desktop signs in through Clerk instead, then trades Clerk's session token for the key at `POST /api/v1/auth/device-exchange` (`DeviceExchangeRequest` in `packages/shared/src/api.ts` lists its errors).
- `--minutes` is how long ago the timer started (up to 7 days).
- `--keep-running` leaves the timer running, so the person shows as working on Today.
- It exits with a non-zero code and prints the error code if the API refuses anything, including each activity block it rejects (by index and code; see `BlocksUploadResponse` in `packages/shared/src/api.ts`).

## What Plan 1 covers

Sign-up with a 14-day trial, log-in, invitations, people and roles, teams, projects and tasks, company tracking settings, the Today screen (who is working, activity and totals), and the device API (`/api/v1`: device login, running entry, entries, activity blocks, heartbeat). Everything is in French and English.

Not in Plan 1: the desktop app, the browser extension, screenshots upload, timesheets and reports, billing, and real email delivery. They follow in later plans.

Plan 2 (branch `plan-2-desktop`) adds the Windows desktop app, screenshots (upload, thumbnails, deleting your own) and the employee's own totals.

## Docs

- Desktop walkthrough on Windows: [docs/desktop-walkthrough.md](docs/desktop-walkthrough.md)
- The desktop app in Rust: [design](docs/desktop-rs-design.md), [walkthrough on Windows](docs/desktop-rs-walkthrough.md)
