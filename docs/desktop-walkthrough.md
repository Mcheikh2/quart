# Desktop app walkthrough on Windows

This is about the first version of the app, in Electron (`apps/desktop`). The website's sign-in has changed since, and an installed copy can't sign in any more. The current Windows app is [apps/desktop-rs](../apps/desktop-rs/README.md), with [its own walkthrough](desktop-rs-walkthrough.md).

It ran on a Windows 11 PC with three screens on 9 and 10 November 2026, against a production build of `apps/web`.

## In short

**What works.** On Windows the desktop app does its whole job against a real server:

- sign-in, the timer, switching project, the idle question, working offline and catching up afterwards;
- screenshots (2 per 10 minutes, all three screens in one image), deleting your own, and the 10 minutes going with it;
- a company turned read-only, which stops the timer and locks Start;
- stopping, after which nothing more is recorded;
- the tray icon: a click opens the window, and its menu works.

The owner's Today page shows all of it. The installer installs per user (the only choice its screens offer; an administrator can still force an all-users install with `/allusers`), runs, and uninstalls without leaving anything behind.

**What didn't work, and is now fixed** (each with tests):

1. **The demo data broke screenshots.** `seed:demo` wrote screenshot keys the storage refused, so the desktop app's "Dernière capture" never showed for demo people. It now writes valid keys and a small placeholder image (a drawn app window, not a real screen).
2. **The production app kept Electron's developer menu.** Ctrl+R reloaded the window and Ctrl+Shift+I opened DevTools. Windows builds now have no menu; macOS gets a minimal one (About, Hide, Quit, Edit).
3. **The installed app could take no screenshot, and no app ever recorded which programs were in use.**
   - The installer left out sharp's Windows binary, so every screenshot would have failed.
   - The active-window module had no Windows binary at all, in development too. Without it, it doesn't fail; it just never finds a window.
   
   Both binaries are now installed and shipped.
   - A test checks the development install.
   - The build checks the packed app: `apps/desktop/build/after-pack.cjs` fails `dist:win` when a native binary is missing from it, then runs the packed app's `--smoke`. That check now fails when the active-window module's binding is missing or won't load.
   - The gate was checked both ways on 10 November: a normal build passes, and a build that left out the get-windows binding failed.
4. **The tray icon didn't follow a light taskbar.** It stayed white on a light taskbar and was almost invisible. Electron never reports the taskbar colour change, so the app now reads it from Windows when Windows announces a settings change.
5. **The installer could fail without saying so, and uninstalling left 130 MB behind.**
   - An antivirus blocked `Quart.exe`, and the installer still exited "success" with no app installed. It now stops with exit code 2 and a message in French and English.
   - The uninstaller also says so when files stay behind.
   - The uninstaller now removes the installer's 130 MB copy kept for updates. It still keeps it during an update.
   - `apps/desktop/scripts/check-uninstall.ps1` lists anything left.
   - **Since then:** the installer is per user only, with no folder choice. Before, a chosen folder whose path already contained "quart" (say `C:\Users\Jacquart\Documents`) was used as is, and uninstalling would have deleted it.

**Before selling it:**

- **Code signing, and antivirus vendors.** An antivirus flagged the unsigned app as a threat on 9 November and quarantined it. It removed `Quart.exe`, the uninstaller, the installer and the shortcuts, which is why an earlier uninstall left 166 files behind. It then blocked those exact paths for a while. Customers' antivirus software can do the same. Before selling, Quart needs:
  - a code-signing certificate (EV is best for SmartScreen);
  - false-positive submissions to the big antivirus vendors.
- **Uninstalling now deletes the app's data on this computer**: the sign-in, changes not sent yet, and screenshots not uploaded yet. Leaving screen captures and a live sign-in behind after removing the app seemed worse than losing unsent changes, which only exist after time offline. An update keeps the data. To keep it on uninstall too, delete the `RMDir /r "$APPDATA\@quart\desktop"` line in `apps/desktop/build/installer.nsh`. electron-builder's own `deleteAppDataOnUninstall` stays off: it would also delete `%APPDATA%\Quart`, which isn't Quart's.

**Still to check on a Windows test machine** (it shuts the session down). Ending the Windows session now stops the timer (`quitFlow` in `apps/desktop/src/main/windows/lifecycle.ts`). That can't be seen without a real shutdown:

- [ ] Start a timer, work a few minutes, then **Start › Power › Shut down**. Quart may show for a moment on Windows' "apps preventing shutdown" screen. Windows must then go on by itself within about 5 s, without anyone pressing "Shut down anyway". After the next start-up, the web shows the entry stopped at the shutdown time, with its open 10-minute block.
- [ ] The same with **Restart**, and with **Sign out**.
- [ ] Offline (Wi-Fi off), then shut down: the stop is kept on the computer and is sent at the next launch. Nothing asks about the night.
- [ ] A forced end (`shutdown /s /f /t 0`): Quart has no time to send anything. At the next launch, either the stop it queued goes out, or the idle question opens at the last sign of life. The night is never counted without asking.

**What's left for the Mac** (now in [desktop-macos-checklist.md](desktop-macos-checklist.md), sections 3.1, 3.2 and 5.6):

- the menu-bar icon and its elapsed time;
- the Screen Recording and Accessibility permission prompts;
- the minimal app menu (About, Hide, Quit, Edit);
- sharp's Mac binaries in the dmg: two packages per architecture (the same packaging trap as on Windows), and `--smoke` on the packaged `.app`;
- the dmg, signing and notarisation;
- this whole walkthrough on a real Mac.

## Setup

- **Server:** `next start` on port 3100, bound to 127.0.0.1, with:
  - a temporary PGlite database;
  - `STORAGE_DRIVER=local` and a temporary `STORAGE_LOCAL_DIR`;
  - `APP_URL=http://localhost:3101`.
- **Network:** a small TCP relay on port 3101 forwarded to 3100 and stood in for the network. Stopping it was "pulling the cable"; the browser used 3100 directly.
- **Data:** `db:migrate`, then `seed:demo`. Settings: 2 screenshots per 10 minutes and idle after 1 minute, plus a second project, "Site interne", for the switch.
- **The tracking run** used the built app unpackaged (`electron-vite build`, then `electron .`), with `QUART_API_URL=http://localhost:3101`, signed in as `sara@demo.quart`. After the antivirus's quarantine on the 9th, the unpackaged app was the safer choice for a long run. The installed app was checked on its own afterwards (section 6).
- **Pictures:** the window shots below have the screenshot thumbnail covered.

## Results

### 1. Demo data: "Dernière capture" works

The sign-in screen ([01](desktop-walkthrough/01-sign-in.png)) takes Sara's demo login. After the seed fix, the first sign-in shows the demo's last screenshot (the placeholder image) with Delete ([02](desktop-walkthrough/02-demo-last-screenshot.png)). Before the fix the list answered 500 for every demo member.

### 2. Tracking run (10 November, 12:54 → 13:27, 33 minutes, block boundaries 13:00, 13:10 and 13:20)

| Time | What happened | Result |
|---|---|---|
| 12:54:14 | Start on "Clients" | Tracking ([03](desktop-walkthrough/03-tracking.png), the same screen on the 9th) |
| 12:54 → 12:59 | No keyboard or mouse; the idle question opened after 1 minute, and was answered at 12:59 with **Supprimer et continuer** | The entry stopped at 12:54:15; a new one started at 12:59:03; the gap is gone ([04](desktop-walkthrough/04-idle-prompt.png)) |
| 12:59 → 13:11 | The idle question came back every minute (see "Surprises"); answered **Garder les … min** (keep) | Each span counted, as idle time. From 13:10 the 60-minute threshold set on the web applied |
| 13:09:38 | **Switched project** to "Site interne" | A new entry ("Démarré à 13:09") |
| 13:09:46 → 13:20:44 | **Relay stopped**: the 13:10–13:20 block entirely offline | Footer "Hors ligne, 2 modifications gardées sur ce poste"; tracking went on ([05](desktop-walkthrough/05-offline.png)) |
| 13:20:44 | Relay back | Queue empty at 13:21:10, "Synchronisé à 13:21" |
| 13:22:38 | Deleted the 13:09 screenshot in the app ([06](desktop-walkthrough/06-delete-sheet.png)) | See section 3 |
| 13:23 | Company set to **read_only** in the database (server restarted) | At the next settings check (13:27) the app stopped: "Arrêté à 13:27 par le changement de statut", the read-only notice, Start disabled, pickers hidden ([08](desktop-walkthrough/08-read-only.png)) |
| 13:28 | Company set back to **active** | The sign-in was kept. By 13:33 the notice was gone, Start was back, and the 6 waiting changes were sent |

The idle question also worked live on the 9th (14:42, answered "Supprimer et continuer").

A day-old queue drained too. The app was closed on the 9th with a stop and a block still unsent. When the app restarted on the 10th, both were sent within seconds of reaching the server.

### 3. The owner's Today page

Read from the page itself ([before](desktop-walkthrough/07a-today-before-delete.png), [after](desktop-walkthrough/07b-today-after-delete.png)).

**Before the delete**, Sara's bar held:

- the seeded morning;
- a 1-second entry at 12:54:14;
- the **discarded gap**, 12:54–12:59, with no bar;
- work from 12:59 to 13:09:39, with the kept idle time hatched;
- the **project switch**: a new entry from 13:09:39 (Today shows entries, not project names);
- work from 13:10.

There were **3 screenshot dots** (12:59:29, 13:03:38 and 13:09:30), and the total was 4 h 44 at 13:21.

**After deleting the 13:09 screenshot in the desktop app:**

- The total dropped by **10 minutes**. By the delete at 13:22 the running timer had added another minute, so the total went from 4 h 45 to 4 h 35, and the app's "Aujourd'hui" fell by the same.
- The 13:00–13:10 slot is gone from the bar, and the running entry now says "Démarré à 13:10".
- **Two dots went**, 13:03 and 13:09: both screenshots were in the same 10-minute block, and deleting one removes its block, as designed.

**Storage:** the deleted block's 4 files (2 images, 2 thumbnails) are gone from the storage folder, and the other blocks' files are still there.

The two screenshots taken offline (13:13 and 13:15) and the 13:24 one arrived later, after the read-only spell. On the final page Sara's day ends "Arrêt à 13:38", with dots at 12:59, 13:13, 13:15 and 13:24.

### 4. Stop, then nothing more

- Started again at 13:37:24 and stopped with **Arrêter** at 13:38:09.
- Then a full block passed, 13:40–13:50. At 13:50:54:
  - nothing was waiting in the app, and no screenshot was pending on disk;
  - no new file was in storage since 13:34;
  - Today showed no work and no dot after 13:38:09.

### 5. Tray

| Check | Result |
|---|---|
| The icon shows the state | **Yes**: the full mark (cobalt quarter) while tracking, on the dark taskbar (9th) |
| Left-click opens the window | **Yes**: the window was hidden, a click on the icon showed it (9th) |
| Menu while tracking | **Yes**: "Suivi en cours, 0 h 01", "Clients" (both greyed), "Arrêter le suivi", "Ouvrir Quart", "Arrêter le suivi et quitter". "Ouvrir Quart" opened the hidden window |
| Tooltip | **Yes**, while signed out: "Quart : non connecté" (10th) |
| Light taskbar | **Failed, then fixed.** With the taskbar switched to light, the icon stayed white for 9 s and more (9th). Electron's value never changed. After the fix, a check on the 10th with the same window setup saw Windows' message arrive and the light/dark value read right both ways. The new icon itself still has to be looked at |
| Stopped and signed-out menus, "Démarrer : <projet>", "Arrêter le suivi", the quit items, the icon swap on stop | **Not seen live yet.** They are covered by the tray-menu tests (`tray model shows Stop and the project label when running, Start when stopped`, `tray model: stopped with no last project disables Start`, `tray model: read-only/suspended disable Start`) and "Stop tracking and quit" by `lifecycle.test.ts` |

### 6. Install and uninstall

Installer built with `pnpm --filter @quart/desktop dist:win`, under another file name (see "Surprises").

1. **9 November: the antivirus.**
   - The default install folder had `Quart.exe` blocked by the antivirus (left over from its quarantine that morning).
   - The installer wrote every other file and still exited with **0**.
   - With the new check it exits with **2**.
2. **10 November, the block gone: `/S` install** to `%LOCALAPPDATA%\Programs\Quart`. Exit 0 in 7 s: 189 files, the Start-menu and desktop shortcuts, and the uninstall entry "Quart 0.1.0".
3. **Native modules.** `Quart.exe --smoke`:
   - **First install: failed**, because sharp could not load.
   - That build also had no get-windows binding; its smoke check passed only because it didn't test one.
   - **After the fix:** "native ok: uiohook, get-windows, sharp (node 24.22.2, electron 45.2.3)", with get-windows returning a real window.
   - Reinstalling over it kept the sign-in and the data, as an update does.
4. **5-minute run** of the installed app against the server, 13:56:04 → 14:01:22. It started already signed in as Sara and tracked. It took **2 screenshots** (13:58 and 14:00, encoded by sharp), and both were uploaded when the timer stopped. Its log had no errors.
5. **Single instance.** With the window hidden, a second `Quart.exe` exited at once (code 0); the first instance's window came back and took the focus. Same 4 processes before and after.
6. **Uninstall** with `apps/desktop/scripts/check-uninstall.ps1`: the uninstaller with `/S`, then a wait for its copy in `%TEMP%`, then the checks. The script is now read-only by default; this needs `-RunUninstaller`.
   - install folder, Start-menu and desktop shortcuts, both registry keys (`…\Uninstall\34324c2c-…` and `HKCU\Software\34324c2c-…`), `%APPDATA%\@quart\desktop` and `%APPDATA%\@quart`: **all gone**;
   - **left behind**: `%LOCALAPPDATA%\@quartdesktop-updater\installer.exe`, the installer's own 130 MB copy, which electron-builder never removes. It is now removed on uninstall (not on update) and checked by the script. A second install and uninstall came back **clean**;
   - not counted: NSIS's own copy in `%TEMP%\~nsu.tmp`, which Windows deletes at the next restart.

The menu fix in the packaged app was checked by its tests and by trying Ctrl+R and Ctrl+Shift+I through DevTools: no reload, and no DevTools window. That proves little, though: a control window with Electron's default menu didn't react to those DevTools key presses either. A real check needs real keystrokes in a focused Quart window. Packaged builds now also turn DevTools off in every window's settings, so no shortcut, menu or later code can open them.

**Later on 10 November (built, not installed):**
- `dist:win` rebuilt with the afterPack gate: "native binaries present (win32-x64)", then the packed app's "native ok: uiohook, get-windows, sharp".
- **The file check fails when it should.** A build that left the get-windows binding out (a temporary `files` exclusion) failed with "The packed app is missing native binaries … get-windows binding (win32-x64)".
- **The smoke run fails when it should.** A build that didn't unpack get-windows failed in the packed app's `--smoke`.
- **Why the smoke check runs on a copy.** It runs from a copy of the exe (`Quart-smoke-<pid>.exe`, deleted afterwards). After running the packed `Quart.exe` itself, electron-builder could no longer write to it ("UNKNOWN: unknown error, open …\Quart.exe"); the antivirus is the likely cause.

## Surprises

- **The antivirus.** See "Before selling it". Its quarantine log names `Quart.exe`, `Uninstall Quart.exe`, the installer, the uninstaller's temporary copy, both shortcuts and some files in the app's data.
- **A game controller is not activity, and its input never reaches Quart.** With a controller in use, Windows saw input every second but the input hook saw none; it did see a 1-pixel mouse move. So for Quart the person was idle, which is right, since only keyboard and mouse count. In a real day that means an idle question every few minutes for someone using only a controller or a pen.
- **New settings and projects reach the desktop app slowly.** Settings are re-read every 10 minutes and apply from the next 10-minute block, so a raised idle threshold took about 10 minutes to apply. A new project shows in the picker after up to 10 minutes. A read-only company stops the app at the next check, here after 4 minutes. A "refresh now" when the window opens would help.
- **With no keyboard or mouse, finished blocks and screenshots wait on the computer.** They stay local until no idle answer could still remove them, which with a 60-minute threshold can be an hour. Stopping the timer sends them at once. This is by design (no time shown that might be taken back), but the footer only counts what's queued, not what waits for that.
- **The "other device" notice at the first sign-in** says "ce minuteur s'est donc arrêté" though this computer's timer never ran. The demo's Sara had a running entry from the seed.
- **The app switched to English** after signing in as a new demo person, though Sara's account is French. It holds `locale: "en"` in its session file without the language buttons being pressed. Worth a look.
- **The tray's accessible name** read "Quart : non connecté Quart: not logged in". Windows seems to keep the first tooltip, set in English before the session loaded.
- **electron-builder couldn't write `Quart Setup 0.1.0.exe`**, because the antivirus kept the path blocked. The walkthrough built `Quart-Setup-0.1.0-walkthrough.exe` instead, with `-c.nsis.artifactName=…`, and deleted it afterwards.
- **The tracker tests are timing-sensitive under load.** With `pnpm -r test`, which runs the packages side by side, one tracker test failed in each of two runs, a different one each time. One was a 5-second timeout (`block flushed at each 10-minute boundary and on stop`); the other was `shots captured only while tracking, at planned times`. Each passed on its own. One package at a time (`pnpm -r --workspace-concurrency=1 test`), all 683 tests pass.
- **The test suites leave empty `quart-test-mail-*` folders** in `%TEMP%`. The web test setup's cleanup doesn't remove them.
