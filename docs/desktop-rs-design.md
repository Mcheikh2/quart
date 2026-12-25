# Quart: the desktop app in Rust

Date: 2026-12-25
Status: built

## 1. What and why

The desktop app is rebuilt in Rust, with Tauri 2 for its window. Tauri's window shows the existing React screens in the WebView2 that Windows already has, so Quart no longer ships a copy of Chromium and Node.

What the person gets: the same app, much smaller and lighter. The Electron installer weighs 130.9 MB.

- **Same behaviour.** The TypeScript app is the specification: same rules for counting time, idle, sleep, offline work, screenshots and sync; same files on the disk. Its tests are ported with it.
- **Same look.** The React screens are copied, not redrawn.
- **Not in this work:** macOS (the logic is kept portable, but the parts that talk to the system are Windows only), the website beyond the sign-in page, the browser extension.
- The Electron app stays in `apps/desktop` for now.

## 2. Approaches considered

1. **Rust engine and Tauri window, React screens kept** (chosen). The screens survive as they are; all tracking, storage and network code is Rust.
2. **Everything in Rust, screens included** (egui, Slint, Iced). No web page at all, but every screen would have to be redrawn, and text, focus and screen-reader support are weaker.
3. **Keep Electron, move only the heavy parts to Rust modules.** Least work, and none of the gain: Chromium still ships.

## 3. Parts

`apps/desktop-rs/`, one Cargo workspace and one npm package (`@quart/desktop-rs`):

| Crate | What it holds |
|---|---|
| `crates/core` | API types and checks, the durable outbox, texts, the interfaces between parts, test fakes |
| `crates/sync` | API client, sync engine, thumbnail download, stored device key |
| `crates/tracking` | Activity per 10-minute block, idle detection, screenshot moments, picture layout, the timer |
| `crates/tracker` | Drives all of the above and builds the window's view |
| `crates/os` | Windows: input counting, app in front, screen capture, sleep and session events, encryption |
| `crates/signin` | Sign-in through the browser |
| `app` | The Tauri app: window, tray, commands, quitting, updates, installer |
| `ui` | The React screens |

Only `os` and `app` know about Windows. `tracker` sees interfaces (`core::ports`), so its tests run on a fake clock, disk and server.

**Threads.** The tracker runs on one thread of its own (a tokio current-thread runtime with a `LocalSet`), with plain `Rc`/`RefCell` state: between two awaits nothing else runs, which is what the TypeScript code relies on. The window's commands reach it through a channel and views go back as events. The tracker never waits for the window's thread. Screenshots are captured and encoded on worker threads.

## 4. Signing in through the browser

Clerk has no Rust or Tauri kit, and its Electron one is a beta. The person signs in where Clerk is already at home, the website, and the app receives a Quart device key. This is the usual way for desktop apps (RFC 8252, with PKCE, RFC 7636).

1. The app checks that the server answers. If not, it says so and opens nothing.
2. It makes a secret (`verifier`), its SHA-256 (`challenge`) and a random `state`, listens on `127.0.0.1` on a free port, and opens `<server>/connect?port&state&challenge&device&platform`.
3. The page asks a signed-out person to log in first, then shows the account and the computer's name: **Connect** or **Cancel**. Nothing is connected without that click.
4. Connect stores a single-use code (2 minutes, kept as a hash, tied to the challenge, the account and the computer) and sends the browser to `http://127.0.0.1:<port>/callback?code&state`.
5. The app checks `state`, sends the browser on to `<server>/connect/done` (so the code doesn't stay in the address bar) and trades code + verifier for a device key at `POST /api/v1/auth/device-code`.

A stolen code is useless without the verifier, and works once. The page never redirects anywhere but `127.0.0.1`. Signing out of the app never signs the browser out.

One attempt runs at a time; it ends after 10 minutes. The window meanwhile says "Continue in your browser", with "Open the page again" and "Cancel".

Consequences: the app never sees a password or a Clerk token; `device-exchange` stays for the Electron app.

## 5. What differs from the Electron app

| | Electron | Rust |
|---|---|---|
| Sign-in | Clerk's own window (not built yet) | the person's browser |
| An answer that isn't Quart's (a hotel's sign-in page) | could reach the tracker as data | treated as "offline": retried, nothing dropped |
| Company proxy | ignored | Windows' setting is used, also when it names a proxy per protocol; `HTTPS_PROXY` and the like go first; never for this computer's own addresses. Automatic proxy scripts, SOCKS and proxies with a password are not supported |
| Data folder | `%APPDATA%\@quart\desktop` | `%APPDATA%\com.quart.desktop` (nothing to move: the Electron app was never released) |
| Displays with different zoom levels | laid out by scaled size | laid out in real pixels |
| Updates | feed address | feed address **and** signature key; off unless the build has both |
| Links to pictures (sending one, showing one) | any web address | https only |
| `outbox.json` | | also says whose changes it holds (`userId`) |
| `session.json` | | also says that the person signed out (`signedOut`), and how many screenshots the latest block has (`lastShots`) |

**Flaws of the original, not carried over.** They came up while porting, while reading everything again, and when the finished program was run (the last one). Each has a test that failed before its fix; the Electron app still has them.

1. Time went on counting between Stop and the moment the stop was saved.
2. "Keep" could undo a stop that was being saved.
3. An entry started and stopped within a second got an end the server refuses.
4. A sign-out was lost when the app ended before it was over, or when the key's file could not be deleted.
5. When only some requests got through, the app tried again as fast as the network goes.
6. A quit during a sign-in, or a lost session file, could send one person's hours under another person's name.
7. A screenshot was sent to a plain http link, had the server given one.
8. Without Windows' encryption, an earlier key stayed on the disk.
9. An answer from the network was read whole, whatever its size.
10. Opened again inside the same 10 minutes, the app took more screenshots than the company allows, then told the person that a change had been refused.

## 6. Windows details

- **Input.** Raw Input on a hidden window, registered only while the timer runs. The app asks Windows only for the *header* of each event (which kind of device), so a key code or a pointer position is never read, let alone stored. At most one signal per second and per kind leaves that thread.
- **App in front.** Its name as Task Manager shows it; the title only when the company turned titles on.
- **Capture.** Each display, once per planned moment; one picture, WebP, within the server's limits, blurred first when the company asks for it. The unblurred pixels stay in memory.
- **Device key.** Encrypted with DPAPI for this Windows user. If Windows can't, it lives in memory only.
- **Shutdown, restart, log-off.** A hidden window on its own thread hears the end of the session. The timer's stop is written first, then sent for 2.5 s; 4 s at most in all, inside the 5 s Windows allows. Tauri's own exit handler waits for that same shutdown, because its window library ends the process as soon as the handler returns.
- **Tray.** Same menus and icons. Closing the window hides it while the tray icon exists; without one, closing quits.

## 7. Security and privacy rules

These are the product's promises, and each has a test:

1. No input counting, app sampling or screenshot while the timer is stopped, the person is signed out, the computer sleeps, or an idle question is open.
2. What is typed, clicked or copied is never read.
3. Window titles are read only when the company turned them on. Turning them off applies as soon as the app learns it (it asks every 10 minutes), to the block in progress too.
4. Every change is on the disk before it is sent; a queue is never sent under another person's key. The queue says whose it is, and a person is written down before their key; changes nobody is known to have made are set aside, with a notice.
5. The window (a web page) can call the app's listed commands and nothing else: no network, no files, no other Tauri API. Every argument is checked in Rust.
6. No key, code, signed link, window title or picture is ever logged.

## 8. Installer and updates

NSIS, per user, French and English, not signed. As before, the installer reports files an antivirus blocked instead of claiming success, and uninstalling removes the app's data (an update doesn't); the person can untick that. Microsoft's set-up of WebView2 travels in the installer, for a computer without it: Tauri's default fetches it over plain http. Updates use Tauri's signed updates: checked at launch and every 6 hours, installed when the app quits; off unless the build sets both `QUART_UPDATE_URL` and `QUART_UPDATE_PUBKEY`.

## 9. How it is proven

- Every Electron test that still applies, ported to Rust or kept for the screens; what does not apply is listed with its reason.
- 400 random stories of 180 steps, played on the original and on the Rust tracker, and compared after every step.
- A live run against the real web server (local, fake Clerk accounts): sign-in through the browser page, tracking, offline, screenshot, idle, sign-out, quitting, and Windows ending the session.
- The installer: built, and the app in it checked with `--smoke`. Installing, updating and uninstalling on a real computer is still open; `scripts/check-uninstall.ps1` then lists what is left behind.
- All the code read again twice: against the TypeScript source, and for security and privacy.

What came out of it: `docs/desktop-rs-walkthrough.md`.
