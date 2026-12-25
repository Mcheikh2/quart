# Quart

Time tracking for companies, in French and English. People start a timer in a small Windows app, and the company follows the day on the website as it happens.

![The website's Today page, with the Windows app tracking in front of it](docs/preview/quart.png)

Quart records only while a timer is running: the time per project and task, the apps used, and how many seconds had keyboard or mouse input (never what was typed). Depending on the company's settings, it also takes up to three screenshots every 10 minutes and keeps the titles of the windows used. In the app, people can delete their latest screenshot the same day; its 10 minutes of time go with it.

The project is still in development. [What works and what's missing](#what-works-and-whats-missing) is further down.

## Preview

Every person, company and hour in these pictures is made up.

### The website

| Projects and tasks | People, roles and teams |
|---|---|
| ![The Projects page: each project with its tasks, and a form to create one](docs/preview/projects.png) | ![The Team page: each person's role, team and status, and a form to invite someone](docs/preview/team.png) |

| Settings, and what they make Quart record | The same day in French |
|---|---|
| ![The Settings page: the schedule, screenshots, idle time, and a summary of what is recorded](docs/preview/settings.png) | ![The Today page in French](docs/preview/today-fr.png) |

The panel on the right of Settings is ahead of the code: websites aren't recorded, old screenshots aren't deleted, and the My data page doesn't exist yet.

### The Windows app

From left to right: stopped, tracking, back after a break, and tracking without internet.

![Four windows of the app: stopped, tracking, the question about 12 idle minutes, and offline with 3 changes kept on the computer](docs/preview/desktop.png)

### Signing in

"Log in" opens the browser, the person confirms the computer there, and the app gets a key of its own. It never sees the password.

![The app's Log in button, the page "Connect this computer?" in the browser, and the app once signed in](docs/preview/sign-in.png)

| Signing up a company | The sign-in of Quart's own team |
|---|---|
| ![The sign-up form](docs/preview/sign-up.png) | ![The sign-in form of Quart's own team](docs/preview/seller-sign-in.png) |

### The look

The website and the app share their colours, font and logo. In development, the website shows them at `/kit`, along with every button, field and table.

![The brand kit: logo, colours, type, corners and spacing](docs/preview/brand-kit.png)

### Designs of pages that aren't built yet

These are drawings from [docs/design](docs/design/README.md), not screenshots.

| Week | Timesheets |
|---|---|
| ![Design of the week view: hours per person and per day](docs/preview/design-week.png) | ![Design of the Timesheets page: one person's day, entry by entry](docs/preview/design-timesheets.png) |

| Screenshots | Activity |
|---|---|
| ![Design of the Screenshots page: one person's day in pictures](docs/preview/design-screenshots.png) | ![Design of the Activity page: active time per day, apps and websites](docs/preview/design-activity.png) |

| Reports | Time off |
|---|---|
| ![Design of the Reports page: a month by project, then by person](docs/preview/design-reports.png) | ![Design of the Time off page: the month's calendar and the requests to approve](docs/preview/design-time-off.png) |

| My data, for each person | Trials, for Quart's own team |
|---|---|
| ![Design of the My data page: everything Quart keeps from 10 minutes of work](docs/preview/design-my-data.png) | ![Design of the Trials page: companies on trial and when each trial ends](docs/preview/design-trials.png) |

## What works and what's missing

What works:

- Signing up a company, invitations, teams, and four roles: owner, admin, manager and member. Managers see the people in their teams, and members see only themselves.
- Projects and their tasks.
- Today: who is working, stopped, late or off, each person's hours and activity, and a short list of what needs a look, such as someone who hasn't started or whose activity is low.
- Settings: the schedule, screenshots (none to three every 10 minutes, blurred or not), idle time and window titles.
- The Windows app: the timer, activity, screenshots, the question about idle time, and work kept on the computer while offline.
- The sign-in of Quart's own team, at `/admin`, with an authenticator app.

What's missing:

- The pages drawn above, the month view, and the rest of `/admin`, where Quart's own team will manage the companies.
- Seeing the screenshots. The website only shows when they were taken, and the app only shows people their latest one.
- Deleting old screenshots automatically. Settings asks how many days to keep them, but nothing deletes them yet.
- The end of the 14-day trial. The date is stored, but nothing happens on that day and no page shows it.
- Sending emails. For now the invitation link is shown on the Team page.
- Billing.
- The browser extension. Without it, the websites people visit aren't recorded.
- The Mac app.
- A signed installer. Until then, Windows warns before it runs.
- Some tests of the Windows app on real computers: installing, updating and uninstalling it, and signing in with real Clerk accounts over https. So far it has only signed in with the fake accounts described below, with the website on the same computer.

## How it's made

It's a pnpm monorepo:

| Folder | What it holds |
|---|---|
| `apps/web` | The website and the API the apps use (`/api/v1`). Next.js, React and Drizzle, on Postgres or a local PGlite folder. Accounts and sign-in are Clerk's. |
| `apps/desktop-rs` | The Windows app, in Rust with Tauri. Its installer weighs 5 MB. It has [its own README](apps/desktop-rs/README.md). |
| `apps/desktop` | The first version of the app, in Electron. Its installer weighs 131 MB. The code for the Mac is here too, but it has never run on one. |
| `packages/shared` | What every app shares: the API's types and checks, the rules, and the French and English texts. |
| `packages/ui-tokens` | The colours, the font and the logo. |
| `docs` | Designs and walkthroughs, listed [at the end](#docs). |

## Run it locally

You need Node 22.12 or newer and pnpm 9. There's no database to install and no Clerk account to open: the data goes into a local folder, and a fake Clerk plays the accounts.

```sh
pnpm install
cp apps/web/.env.example apps/web/.env.local
QUART_FAKE_CLERK=1 pnpm --filter @quart/web seed:demo
QUART_FAKE_CLERK=1 pnpm --filter @quart/web dev -H 127.0.0.1
```

In PowerShell, run `$env:QUART_FAKE_CLERK = '1'` first, then the same commands without `QUART_FAKE_CLERK=1` in front.

Open http://localhost:3000 and log in. The password is `demo-password-1` for everyone:

- `owner@demo.quart` is the owner, and sees everyone on Today
- `sara@demo.quart` is a member, and sees only her own day

Good to know:

- `seed:demo` makes the demo company and applies the migrations. Stop the website before running it: a PGlite folder is opened by one process at a time. With local storage (the default) it also writes a placeholder image for each demo screenshot.
- The demo is a single day, today, and the pictures show it at about 14:30 in Tunis. Earlier in the day Today looks emptier; later, the running timers go on and the hours get longer. To see it as in the pictures, add `--tz` and a zone where it's mid-afternoon, such as `--tz America/New_York`. On another day, run it again.
- The website does not migrate on startup. To begin without the demo data, run `pnpm --filter @quart/web db:migrate` once, then sign up at `/signup`.
- Invitation emails are not sent yet: the invite link is shown on the Team page and written to the dev mail outbox (`MAIL_OUTBOX_DIR`, default `.mail-outbox`).

### With real Clerk accounts

With `CLERK_SECRET_KEY` in `apps/web/.env.local`, and without `QUART_FAKE_CLERK`, `seed:demo` finds or creates each demo person in that Clerk application, with the password `demo-password-1` and the address verified, and links them. Running it again finds the same accounts. That is meant for a development instance's key (`sk_test_…`): a production key (`sk_live_…`) is refused before anything is written, unless you pass `--allow-live-clerk`.

Without the key, or with `QUART_FAKE_CLERK=1`, the demo people get the fake ids that fake mode knows. Those ids don't work with real Clerk accounts: after adding the key, run `seed:demo` again.

### Environment

`apps/web/.env.example` lists the variables. These matter before going live:

- `DATABASE_URL`: a `postgres://` address. The default is a local PGlite folder.
- `STORAGE_SIGNING_SECRET`: signs the links to the screenshots. Use a long random value, because the one in the example is public.
- `STORAGE_DRIVER=s3`, with the `S3_*` variables: keeps the screenshots in S3 or Cloudflare R2 instead of a local folder.
- `APP_URL`: the website's public address, without a trailing slash. Invitation links are built from it (default `http://localhost:3000`).
- `SELLER_CONTACT_EMAIL`: the address of Quart's own team, shown to a suspended company and in the seat-limit message. Required in production, and it must be one plain address.
- Clerk: `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` and `CLERK_WEBHOOK_SIGNING_SECRET` (webhooks at `/api/clerk/webhook`). Production refuses to start without them, or with `QUART_FAKE_CLERK=1`.
- `QUART_DESKTOP_ORIGIN`: the origin of the Electron app's sign-in window, default `quart-auth://app`. `POST /api/v1/auth/device-exchange` accepts only Clerk session tokens made for it (their `azp`).

Every page is sent with a strict, nonce-based Content-Security-Policy (`apps/web/src/server/csp.ts`): scripts run only with the response's nonce, and besides this origin only the hosts Clerk needs are allowed, Cloudflare's bot check included (none in fake mode).

### Fake mode

`QUART_FAKE_CLERK=1` runs the website against a fake Clerk, with no network and no real accounts. Its sessions are an unsigned cookie anyone could forge, so in fake mode the pages answer loopback requests only (a `Host` of `localhost`, `127.0.0.1` or `[::1]`; anything else, or no `Host`, gets 403), and production refuses fake mode whatever else is set. The apps' API (`/api/v1`) has no such check, and the `Host` header is only the client's word: binding the server to `127.0.0.1` (`-H`) is what actually keeps others out.

The sign-in screens work end to end: a dev-only route, `POST /api/dev/fake-clerk` (a 404 outside `next dev` with `QUART_FAKE_CLERK=1` on a loopback host), plays Clerk's part.

- Every Quart user is an account there, with the demo password `demo-password-1` (so `owner@demo.quart` signs in after `seed:demo`). Sign-ups made on the screens are accounts too. After a restart of the server their password is `demo-password-1` as well.
- Email codes (sign-up, reset) are written to the dev mail outbox (`MAIL_OUTBOX_DIR`) and printed in the server log.
- `QUART_FAKE_CLERK_TOTP=sara@demo.quart` (comma-separated addresses) gives those accounts the authenticator: its code is always `424242`, and the backup codes are `k7mp3xq2`, `4hdwtn8c`, `r9vb2kzt`, `m3qx8wfa` and `p6jt4ncy` (each works once).
- Five wrong passwords or codes lock the account for an hour. A password in the fake's breach list (`password1234`, for one) is refused.
- A seller's authenticator setup works there too: the key is made up, the code that turns it on is `424242`, and it gives ten new backup codes. A session's password and code can be made older with `POST /api/dev/fake-clerk` `{"op":"session.age","minutes":721}` (sent with the browser's cookies), to reach the 12-hour code step without waiting.
- The Electron app's sign-in can be played too: `{"op":"session.token"}` (with the session's cookies) gives the session's token, for a minute and for the desktop's origin, as Clerk does in the sign-in window. `POST /api/v1/auth/device-exchange` trades it for a device key.
- `POST /api/dev/device-key` `{"email":…,"deviceName":…,"platform":…}` gives a device key with no password and no Clerk token (`simulate:device` uses it). Same gate: a 404 anywhere but `next dev` with `QUART_FAKE_CLERK=1` on a loopback host.

### Seller area (`/admin`)

The seller area is where Quart's own team works, at `/admin`. Its accounts are Clerk users too: a seller is a Quart super-admin with no membership, whose Clerk account has the authenticator app on, and who passed a second factor in the last 12 hours. A customer never opens `/admin`, and a seller never opens the dashboard or the desktop API. For now `/admin` holds only the sign-in: its pages are still to come.

Seller access is given from the command line, in a real terminal (stop the website first for a local PGlite database):

```sh
pnpm --filter @quart/web superadmin:grant -- --email seller@quart.app --name "Yassine Amri"
```

It uses the Clerk account with that address, or makes one through Clerk's Backend API (asking for its password, twice, without showing it), links it to a Quart user and sets the flag. An address with a company membership is refused. In fake mode (`QUART_FAKE_CLERK=1`) every address is already an account, with the demo password.

Then sign in at `/admin/login`:

- the first time, the authenticator's setup (`/admin/setup`): the key as a QR code and as text, the first code, then ten backup codes shown once. Clerk wants a password typed in the last 10 minutes before it makes the key, so a longer gap asks for it again first;
- after that, the password and a code from the authenticator (or a backup code);
- every 12 hours, the code again (`/admin/verify`).

Each sign-in is recorded once in the audit log (`admin.signin`). Failed attempts stay with Clerk, which locks an account after repeated failures.

### Tests and build

```sh
pnpm test        # every package's tests
pnpm typecheck   # tsc --noEmit in every package
pnpm --filter @quart/web build
```

The Rust code has its own tests: see [its README](apps/desktop-rs/README.md#test-it).

## The Windows app, in Rust

`apps/desktop-rs` is the app in the pictures above. It needs Rust and Visual Studio's C++ build tools. With the website running in fake mode, as above:

```sh
pnpm --filter @quart/desktop-rs dev
```

[Its README](apps/desktop-rs/README.md) says what to install, how to build the installer and how to publish an update.

The first version of the app, in Electron, is still in `apps/desktop`. The next section is about that one. An installed copy can't sign in to the current website yet. In development it can: start the website in fake mode, as above, and the app with `QUART_FAKE_CLERK=1` and `QUART_DEV_EMAIL=sara@demo.quart`.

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

- A real app gets its key from someone who signed in: the Rust app with a code from the browser (`POST /api/v1/auth/device-code`), the Electron app with Clerk's session token (`POST /api/v1/auth/device-exchange`). `packages/shared/src/api.ts` lists the errors of both.
- `--minutes` is how long ago the timer started (up to 7 days).
- `--keep-running` leaves the timer running, so the person shows as working on Today.
- It exits with a non-zero code and prints the error code if the API refuses anything, including each activity block it rejects (by index and code; see `BlocksUploadResponse` in `packages/shared/src/api.ts`).

## Docs

- The Rust app: [its design](docs/desktop-rs-design.md) and [its walkthrough on Windows](docs/desktop-rs-walkthrough.md), with what was tried and what doesn't work yet
- The Electron app: [its walkthrough on Windows](docs/desktop-walkthrough.md) and [the checklist for the Mac](docs/desktop-macos-checklist.md)
- [docs/design](docs/design/README.md): the mockups, as HTML pages and pictures

## Licence

No licence has been chosen yet: the code is here to read, not to reuse. The font, Instrument Sans, comes with its own, the [SIL Open Font License](packages/ui-tokens/fonts/OFL.txt).
