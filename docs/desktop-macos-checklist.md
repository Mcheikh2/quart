# Quart desktop on macOS: what to verify later

Status: the macOS code paths are written and the pure parts are unit-tested, but nothing here has run on a Mac yet: that takes a Mac and an Apple Developer account. Items marked **(unsure)** must be confirmed on a real machine.

One thing comes first: an installed copy of this app has no way to sign in to the current website yet. Its Clerk sign-in window isn't built (`apps/desktop/src/main/auth/clerk-token-source.ts`).

## 1. What the code already does

- `apps/desktop/src/main/os/mac-permissions.ts` reads Screen Recording (`systemPreferences.getMediaAccessStatus('screen')`) and Accessibility (`isTrustedAccessibilityClient(false)`, which never prompts). On Windows and Linux it returns `'n/a'` and the system is never asked.
- The tracker refuses to start the timer on a Mac until both are granted. It shows a notice (French or English) with an "Open settings" button. The button opens `x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture` (or `...?Privacy_Accessibility` when only Accessibility is missing).
- The permissions are read again when an app window regains focus and when the Mac wakes from sleep, so the notice clears without a restart.
- The first time Screen Recording is "not determined", the app makes one tiny capture request so macOS adds Quart to the Screen Recording list. The first time Accessibility is missing, the app asks the system to show its Accessibility prompt once.
- `get-windows` is called with `accessibilityPermission: false`, so Quart never asks for URL reading. Window titles need Screen Recording and are only read when the company allows titles.
- The renderer must show the notice's `action` label as a button and call `window.quart.runNoticeAction(notice.id)` when it is pressed. (Check that the notice list does this.)

## 2. What you need first

1. An **Apple Developer Program** membership (99 USD per year).
2. A **Developer ID Application** certificate (created in the developer portal, installed in the Keychain of the Mac that builds). This is the certificate for apps distributed outside the App Store. Not "Apple Development", not "Mac App Store".
3. **Notarization credentials**, one of:
   - an App Store Connect **API key** (`.p8` file, Key ID, Issuer ID). Preferred, no password to rotate; or
   - an Apple ID with an **app-specific password** and your Team ID.
4. A **Mac** with Xcode command line tools (`xcode-select --install`), or a cloud Mac (MacStadium, AWS EC2 Mac, a GitHub Actions `macos-latest` runner).
5. Node 24 and pnpm 9.14.2 on that Mac. Run `pnpm install` there so the macOS prebuilt binaries of `uiohook-napi`, `sharp` and `get-windows` are installed (the Windows ones are not reusable).

## 3. electron-builder config to flip

File: `apps/desktop/electron-builder.yml`, section `mac`. Today:

```yaml
mac:
  target: dmg
  category: public.app-category.productivity
  hardenedRuntime: true
  entitlements: build/entitlements.mac.plist
  entitlementsInherit: build/entitlements.mac.plist
  notarize: false
```

`notarize: false` stays until the credentials exist. When they do:

- Set `notarize: true`. **(unsure)** In recent electron-builder versions `notarize` is a boolean and the credentials come from environment variables; older versions used an object with a team ID. Check the version pinned in `package.json`.
- Export the credentials in the build shell:
  - API key route: `APPLE_API_KEY=/path/AuthKey_XXXX.p8`, `APPLE_API_KEY_ID=XXXX`, `APPLE_API_ISSUER=<issuer uuid>`
  - Apple ID route: `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`
- Signing picks the "Developer ID Application" certificate from the Keychain automatically. To be explicit, set `CSC_NAME="Your Name (TEAMID)"`. In CI, use `CSC_LINK` (base64 `.p12`) and `CSC_KEY_PASSWORD`.
- Choose architectures: `target: [{ target: dmg, arch: [arm64, x64] }]` (or `universal`). **(unsure)** A universal build merges native addons; check that `uiohook-napi` and `sharp` ship both architectures.
- Add a `zip` target next to the dmg. **(unsure)** `electron-updater` updates macOS apps from the zip, not the dmg, and reads `latest-mac.yml`.
- Keep `npmRebuild: false` and the `asarUnpack` list as they are.
- Optional: add `mac.icon: build/icon.icns`.

Build commands (on the Mac, from the repo root):

```bash
pnpm install
pnpm --filter @quart/desktop dist:mac
```

The output is in `apps/desktop/dist/`. Check the result:

```bash
codesign --verify --deep --strict --verbose=2 apps/desktop/dist/mac-arm64/Quart.app
spctl --assess --type execute --verbose apps/desktop/dist/mac-arm64/Quart.app   # expect: accepted, source=Notarized Developer ID
xcrun stapler validate apps/desktop/dist/Quart-*.dmg
```

### 3.1 Native binaries in the packaged app

Added after the Windows walkthrough (`docs/desktop-walkthrough.md`), where the installer twice shipped without a native binary while every test was green.

- [ ] **sharp needs two packages per architecture on macOS:**
  - `@img/sharp-darwin-<arch>`, the binding;
  - `@img/sharp-libvips-darwin-<arch>`, libvips itself.
  
  Both are optional dependencies of optional dependencies, which is exactly what electron-builder left out on Windows. The Windows fix, `@img/sharp-win32-x64` as a direct optional dependency of `@quart/desktop`, is not enough here: add both darwin packages (each architecture you build, pinned to the version the installed sharp expects) as direct optional dependencies, and extend `test/native-deps.test.ts` to check them on a Mac.
- [ ] **pnpm skips the other architecture's packages.** Even as direct optional dependencies, pnpm installs only the packages for the CPU it runs on. On an Apple-silicon Mac, an x64 or universal build then finds no `@img/sharp-darwin-x64` or `@img/sharp-libvips-darwin-x64`, and the afterPack gate fails the build (correctly, but with no hint why). Either set, in the root `package.json`:

  ```json
  "pnpm": { "supportedArchitectures": { "os": ["current"], "cpu": ["arm64", "x64"] } }
  ```

  then run `pnpm install` again, or build each architecture on a Mac of that architecture.
- [ ] **The afterPack gate must pass.** `build/after-pack.cjs` fails `dist:mac` when `Contents/Resources/app.asar.unpacked/node_modules` lacks:
  - the two sharp packages for each built architecture;
  - `get-windows/main` (on macOS get-windows runs this helper, not a `.node` binding);
  - `uiohook-napi/prebuilds/darwin-<arch>`.
  
  On a universal build it wants both architectures. The darwin file patterns are written from the package layouts, not yet seen in a real `.app` (**unsure**). Fix them if a good build fails.
- [ ] **Run the smoke check on the packaged app.** The gate runs it on Windows only:

  ```bash
  apps/desktop/dist/mac-arm64/Quart.app/Contents/MacOS/Quart --smoke
  # expect: native ok: uiohook, get-windows, sharp (...)
  ```

  On macOS the smoke check only loads get-windows: asking for the active window could bring up the Accessibility prompt.

### 3.2 The application menu

The packaged app has a minimal menu (`src/main/app-menu.ts`): Quart (About, Hide, Hide Others, Show All, Quit) and Edit. DevTools are also off in packaged builds (`webPreferences.devTools`).

- [ ] Cmd+R does nothing (no reload), and Cmd+Opt+I does nothing (no DevTools).
- [ ] Edit › Copy and Paste work in the sign-in fields, with the keys and from the menu.
- [ ] The labels follow the app language (FR | EN in the window footer).
- [ ] Cmd+Q quits (the timer stops first). Cmd+W and Cmd+M do nothing: there is no Window menu. Decide whether Cmd+W should hide the window to the menu bar.

## 4. Entitlements (`apps/desktop/build/entitlements.mac.plist`)

The hardened runtime blocks things Electron needs, so each line below lifts one restriction.

| Entry | Why it is there | Status |
| --- | --- | --- |
| `com.apple.security.cs.allow-jit` | V8 generates machine code at runtime. Electron apps crash at launch under the hardened runtime without it. | Standard for Electron. |
| `com.apple.security.cs.disable-library-validation` | The hardened runtime only loads libraries signed by Apple or by the same team. The native addons (`uiohook-napi`, `sharp` and its `@img` libraries, `get-windows`) are prebuilt by third parties. Without this the app may fail to load them. | **(unsure)** Needed in practice for prebuilt addons. For the strictest setup, try without it first; if the addons load (they are re-signed by electron-builder with our identity, which may be enough), drop it. |
| `com.apple.security.cs.allow-unsigned-executable-memory` | Not included. Electron's current default entitlements need only `allow-jit`. | If the app crashes at launch with a code-signing memory error, add it and note it here. |

Deliberately not added:

- **No App Sandbox** (`com.apple.security.app-sandbox`). Quart is distributed outside the App Store, and a global input hook cannot work inside the sandbox.
- **No camera, microphone or similar entitlements.** Not used.
- **No Info.plist usage strings.** Screen Recording and Accessibility have no `NS...UsageDescription` key; macOS shows its own dialog text and it cannot be customised. (`NSScreenCaptureUsageDescription` is not read for these prompts. **(unsure)**)

## 5. Manual test script

Do this on a clean user account, or reset permissions first: `tccutil reset ScreenCapture com.quart.desktop` and `tccutil reset Accessibility com.quart.desktop`.

### 5.1 Install and first launch

- [ ] Open the dmg, drag Quart to Applications, launch it. No "damaged" or "unidentified developer" warning (that proves signing and notarization).
- [ ] The app opens; French or English follows the system language.
- [ ] Sign in with a real company account (a local web build or a staging server). A packaged app takes its default server from `QUART_API_URL` at build time only (`QUART_API_URL=https://… pnpm --filter @quart/desktop dist:mac`); otherwise type the address under "Advanced" on the sign-in screen.

### 5.2 Permission prompts

- [ ] With no permissions granted, press Start. The timer does **not** start; a notice appears in the right language with an "Open settings" / "Ouvrir les réglages" button.
- [ ] macOS shows its own Accessibility prompt, and Quart appears in the Screen Recording list.
- [ ] The button opens System Settings on the correct pane (Screen Recording while it is missing, otherwise Accessibility).
- [ ] Grant Screen Recording. macOS may ask to "Quit & Reopen": do it, and confirm the notice still shows for what is missing.
- [ ] Grant Accessibility. Click back to Quart: the notice disappears without a restart. Press Start: the timer runs.
- [ ] **(unsure)** Counting input may need the **Input Monitoring** permission as well as Accessibility on some macOS versions. If keyboard and mouse activity stay at zero while Accessibility is granted, check Privacy and Security, then Input Monitoring. Electron has no public API to read Input Monitoring, so the fix would be a check that the hook delivers events.
- [ ] Revoke Screen Recording while the timer runs and note what happens (captures fail and the "capture failed" notice appears). The code does not stop a running timer when a permission is revoked.

### 5.3 Menu-bar icon

The tracking state must always be visible. The icon's code is in `apps/desktop/src/main/tray.ts` and `tray-menu.ts`. It works on Windows and has never run on a Mac.

- [ ] The icon is a **template image** (black with transparency, file name ending in `Template.png`, plus `Template@2x.png`) so macOS tints it.
- [ ] It is visible and readable in **light** mode, **dark** mode, and over a dark or colourful wallpaper.
- [ ] It changes between tracking and not tracking, and the change is visible without colour (shape or fill), since template images have no colour.
- [ ] On a notched MacBook with a crowded menu bar, the icon is not hidden (macOS hides overflowing items).

### 5.4 Screenshots

- [ ] Start a timer with a company setting of 3 screenshots per 10 minutes. Screenshots appear on the web dashboard.
- [ ] **Retina:** the image is sharp and not a quarter-size crop; its width is at most 1920 px.
- [ ] **External display:** with a second screen connected (different sizes, ideally one Retina and one not), the composite shows both screens in the right positions, not stretched.
- [ ] Unplug the external display while the timer runs; captures continue with one screen.
- [ ] With "blur screenshots" on, the stored image is blurred.
- [ ] Window titles appear only if the company allows them; with titles off, only the app name is stored.

### 5.5 Sleep, wake and idle

- [ ] Run the timer, close the lid for longer than the idle threshold, reopen. The idle prompt appears; "keep" and "discard" both work and the totals match.
- [ ] A short sleep (shorter than the threshold) shows no prompt.
- [ ] Lock the screen (Control Command Q) while tracking; no screenshots are taken while locked.
- [ ] After wake with no network, the data waits locally and syncs when the network returns.

### 5.6 Quit, windows and dock

- [ ] Closing the window leaves the app running (macOS convention); the timer keeps going.
- [ ] Quit (Command Q) with the timer running: the time is saved; relaunch shows the entry closed and synced.
- [ ] **Log Out, Restart and Shut Down** (Apple menu) with the timer running. Quart holds the end for a few seconds to stop the timer and send it (`powerMonitor` 'shutdown', then `before-quit`, in `quitFlow`). Check that **macOS doesn't cancel the log-out** ("Quart canceled log out") and needs no second try. Quart quits within about 5 s. After logging back in, the web shows the entry stopped at that time. If macOS cancels, shorten `SESSION_END_LIMIT_MS` / `QUIT_LIMIT_MS` in `apps/desktop/src/main/windows/lifecycle.ts`, or stop holding `before-quit` while the system is shutting down.
- [ ] Clicking the dock icon with no window open opens one.

### 5.7 Updates

- [ ] Build both versions with `QUART_UPDATE_URL` set to an https static folder that serves `latest-mac.yml`, the zip and the dmg of the newer one (the feed is fixed in the build; a packaged app ignores the variable at run time, and an http feed fails the build). Launch the older packaged build: it finds, downloads and offers the update.
- [ ] After the update the app is still signed and notarized (run `spctl --assess` again) and the permissions persist. If macOS asks for the permissions again after an update, the signing identity changed between versions; fix the certificate or Team ID.

### 5.8 Uninstall

- [ ] Quit Quart and drag it to the Trash. Note what stays behind: `~/Library/Application Support/@quart/desktop` (outbox, token, timer state; Electron names it after `apps/desktop/package.json`'s name) and the permission entries in System Settings. Decide whether to give users a "remove my data" step.
- [ ] Reinstall: signing in works again.

## 6. After it passes

- Record the macOS version and chip you tested, and every item you had to change, at the bottom of this file.
- Turn each **(unsure)** line above into a plain statement.
