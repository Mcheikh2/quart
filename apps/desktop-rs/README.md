# Quart desktop, in Rust

The Windows desktop tracker, rebuilt in Rust with [Tauri 2](https://v2.tauri.app). Tracking, storage, sync and everything that touches Windows is Rust. The window shows the same React screens as the Electron app (`apps/desktop`), in the WebView2 that Windows already has.

Why and how it is built this way: `docs/desktop-rs-design.md`.

## What you need

- Windows 10 or 11 (64-bit) with WebView2 (Windows 11 has it)
- Node 22.12 or newer and pnpm 9
- Rust 1.92+ with the MSVC toolchain, and Visual Studio's "Desktop development with C++" build tools

Then `pnpm install` at the root of the repository.

The commands below are for Git Bash. In PowerShell, set a variable first (`$env:QUART_FAKE_CLERK = '1'`), then run the command without it.

## Run it

The app signs in through the website, so start that first. The website's database needs the migration `0005_device_codes` (`seed:demo` applies it; so does `pnpm --filter @quart/web db:migrate`).

```sh
cp apps/web/.env.example apps/web/.env.local                      # once: the website's settings
QUART_FAKE_CLERK=1 pnpm --filter @quart/web seed:demo             # once, with the website stopped
QUART_FAKE_CLERK=1 pnpm --filter @quart/web dev -H 127.0.0.1      # http://localhost:3000
pnpm --filter @quart/desktop-rs dev                               # the app
```

Click "Log in" in the app: a page opens in your browser. Log in there as `sara@demo.quart` / `demo-password-1`, then click Connect.

If another program already uses port 3000, choose another port and tell both sides:

```sh
QUART_FAKE_CLERK=1 APP_URL=http://127.0.0.1:3230 pnpm --filter @quart/web dev -H 127.0.0.1 -p 3230
QUART_API_URL=http://127.0.0.1:3230 pnpm --filter @quart/desktop-rs dev
```

Without `APP_URL` the website still gives out addresses on port 3000, and the screenshots go there.

To talk to another server, start the app with `QUART_API_URL=https://…`, or use "Advanced" on its sign-in screen. Both exist in development builds only.

## Test it

From `apps/desktop-rs`:

```sh
cargo test --workspace --features quart-core/testing     # Rust
cargo clippy --workspace --all-targets --features quart-core/testing
cargo fmt --all --check
pnpm test                                                # the screens and the settings files
pnpm typecheck
```

Tests marked `#[ignore]` use the real screen, mouse and keyboard of the computer they run on. Start them by hand, one at a time.

Two more switches exist in debug builds only, for tests that drive the app itself (`app/src/dev.rs`): `QUART_DATA_DIR` keeps everything it writes in one folder, and `QUART_SIGN_IN_URL_FILE` writes the sign-in page's address to a file instead of opening the browser.

## Build the installer

```sh
QUART_API_URL=https://quart.example.com pnpm --filter @quart/desktop-rs build
```

This gives `target/release/Quart.exe` and `target/release/bundle/nsis/Quart_<version>_x64-setup.exe`. These are fixed when the app is built, and a release build never reads them again:

| Variable | What it sets |
|---|---|
| `QUART_API_URL` | The server. Must be https, or http on localhost. Default: `http://localhost:3000` |
| `QUART_SELLER_CONTACT` | The address shown to a company whose access is suspended |
| `QUART_UPDATE_URL`, `QUART_UPDATE_PUBKEY` | The update feed and the public key its installers are signed with. Without both, updates are off |

`Quart.exe --smoke` checks that this build's parts work on this computer (input, screen capture, encoding, encryption, the app in front). It opens no window and keeps nothing.

On a computer without WebView2, the installer runs Microsoft's set-up of it, which needs the internet. That set-up is fetched when the installer is built.

The installer is not signed, so SmartScreen warns and an antivirus may block it. `scripts/check-uninstall.ps1` lists anything an uninstall left behind.

## Publish an update

An installed copy that was built with an update feed looks for a newer version at launch and every 6 hours, downloads it, and installs it when Quart quits. The release program has done this up to the installation itself, which nobody has tried on a real computer yet.

Once, make the key that signs the updates. Keep it safe: without it, installed copies can never be updated again.

```sh
pnpm --filter @quart/desktop-rs exec tauri signer generate -w ~/.tauri/quart.key
```

Build every version you give to people like this, the first one too, always with the same feed and key:

```sh
export QUART_API_URL=https://quart.example.com
export QUART_UPDATE_URL=https://quart.example.com/updates/latest.json
export QUART_UPDATE_PUBKEY="$(cat ~/.tauri/quart.key.pub)"
export TAURI_SIGNING_PRIVATE_KEY=~/.tauri/quart.key TAURI_SIGNING_PRIVATE_KEY_PASSWORD=…
pnpm --filter @quart/desktop-rs build:update
```

It makes the installer and `latest.json`, and says where to put them online: the installer first. Raise `version` in `app/tauri.conf.json` before each new one.

## Where things are

| Folder | What it holds |
|---|---|
| `crates/core` | API types and checks, the queue on the disk, texts, the interfaces between the parts, test fakes |
| `crates/tracking` | Activity per 10-minute block, idle detection, screenshot moments, the timer |
| `crates/sync` | API client, sync engine, stored device key |
| `crates/tracker` | Drives all of the above and builds what the window shows |
| `crates/signin` | Sign-in through the browser |
| `crates/os` | Windows: input counting, the app in front, screen capture, sleep and shutdown, encryption |
| `app` | The Tauri app: window, tray, commands, quitting, updates, installer |
| `ui` | The React screens |

Three rules hold the code together:

- The tracker runs on one thread, and its state is `Rc`/`RefCell`. Never hold a borrow across an `await`, nor while calling a listener.
- Every change is on the disk before it is sent.
- Nothing is counted, sampled or captured unless the timer runs. Of an input event, only the kind of device is ever read.

The texts live in `packages/shared/src/i18n`. After changing them, run `pnpm i18n` here: Rust reads a copy, and a test fails when it is out of date.

## What it writes on the computer

- `%APPDATA%\com.quart.desktop`: the session, the timer, the queue, pictures waiting to be sent, and the device key (encrypted for this Windows user)
- `%LOCALAPPDATA%\com.quart.desktop`: what WebView2 keeps for the window

Uninstalling removes both, unless the person unticks the box. An update keeps them.
