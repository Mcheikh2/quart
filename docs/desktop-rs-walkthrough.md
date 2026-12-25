# Rust desktop app walkthrough on Windows

The Rust app (`apps/desktop-rs`) ran on a Windows 11 PC (three screens) on 25 December 2026, against `apps/web` on the same computer. The Electron app's walkthrough is [desktop-walkthrough.md](desktop-walkthrough.md). Why and how the app was rebuilt: [the design](desktop-rs-design.md).

## In short

**What works.** On Windows the Rust app does the Electron app's job, against the website's real code:

- signing in through the browser;
- the timer, switching project, the idle question, the computer sleeping;
- working offline, also behind a hotel's sign-in page, and catching up afterwards;
- screenshots (3 per 10 minutes, all three screens in one picture), blurring them, deleting one with its 10 minutes;
- window titles, and switching them off in the middle of the work;
- a read-only company, a second person on the same computer, a device key the server refuses;
- the tray icon and its menu, a second start, quitting, a crash, and Windows ending the session.

**It is much smaller.** The installer weighs 5.0 MB; the Electron one, 130.9 MB. A program that is already on the computer (WebView2, part of Windows 11) draws the window instead of a copy of Chromium. While tracking, Quart's own process used 0.26 % of one processor core and 7 MB of memory, and the WebView2 behind its window 0.42 % and 198 MB. The Electron app was never measured this way.

**What is not done:**

- The installer is built, but installing, updating and uninstalling the app with it **haven't been tried yet**.
- Only Windows is covered, not the Mac.
- Sign-in was only tried with the development accounts, not with the real Clerk or over https.

**Before anyone uses it for real:**

- run the migration `0005_device_codes` on the website's database;
- build with `QUART_API_URL`. Without it, the app looks for the website at `http://localhost:3000`;
- get a code-signing certificate. An antivirus let the Rust app run, but in November it quarantined the unsigned Electron app, and others may do the same here.

**Known problems on the website:**

- **It can write window titles to its own log.** When the database refuses a block of activity, the whole error is logged, with the titles in it (`apps/web/src/server/http.ts`, `errorResponse`).
- **Signing out doesn't end the device key on the server.** The app deletes its copy, but the website offers no way to end the key itself. A stolen copy would work for 180 days after its last use. Deactivating the person does end it.
- The login page still says that the desktop app has its own sign-in.
- Four tests of `auth-actions.test.ts` fail because they use a fixed date that has passed.

## The new screens

Signing in used to be a form in the app. Now it is one button, and the person's browser does the rest.

| 1. The app, signed out | 2. While the browser is open |
|---|---|
| ![The sign-in screen: a title, one sentence and the button "Se connecter"](desktop-rs-walkthrough/01-sign-in.png) | ![The app says "Continuez dans votre navigateur", with the buttons "Rouvrir la page" and "Annuler"](desktop-rs-walkthrough/02-in-the-browser.png) |

| 3. The website asks | 4. After "Connecter" | After "Annuler" |
|---|---|---|
| ![The page "Connecter cet ordinateur ?" with the computer's name, the account, and the buttons "Connecter" and "Annuler"](desktop-rs-walkthrough/03-web-connect.png) | ![The page "C'est connecté"](desktop-rs-walkthrough/04-web-connected.png) | ![The page "Rien n'a été connecté"](desktop-rs-walkthrough/05-web-cancelled.png) |

Someone who isn't logged in on the website sees its usual login page before step 3. The computer's name in the picture is made up.

The app's icon is new as well: ![The Quart mark on a white square with rounded corners](desktop-rs-walkthrough/10-icon.png)

All the other screens are unchanged: 23 views, drawn by the old code and by the new one, are identical to the pixel.

| Tracking | The idle question | Offline | A read-only company |
|---|---|---|---|
| ![The timer running](desktop-rs-walkthrough/06-tracking.png) | ![The question after a minute without activity](desktop-rs-walkthrough/07-idle.png) | ![The footer says "Hors ligne, 3 modifications gardées sur ce poste"](desktop-rs-walkthrough/08-offline.png) | ![The notice, no pickers, and Start disabled](desktop-rs-walkthrough/09-read-only.png) |

The small screenshot in these pictures is the demo data's drawn placeholder.

## Still to check

On a real install:

- [ ] Install, start from the Start menu, sign in, track for 10 minutes, quit.
- [ ] Update: install a version built with `build:update`, publish a newer one, quit. The next start is the new version, still signed in. The README's "Publish an update" says how. Everything before the installation itself has been tried (see "The finished program").
- [ ] Open a newer installer by hand: the data stays.
- [ ] Uninstall from Windows' settings, then run `apps/desktop-rs/scripts/check-uninstall.ps1`: nothing is left. The page's box "Delete the application data" is ticked beforehand; unticked, the data stays.
- [ ] Do the same on a computer with another antivirus.

On a Windows test machine:

- [ ] Shut down, restart and sign out of Windows with the timer running, online and offline. Here Quart was only sent the messages Windows sends at that moment.
- [ ] A forced end (`shutdown /s /f /t 0`): at the next launch the idle question opens at the last sign of life.
- [ ] A touch screen and a pen: they should count as activity.
- [ ] A company proxy. Windows' own proxy setting is used; automatic scripts, SOCKS proxies and proxies with a password are not supported.

With the real website:

- [ ] Sign in over https with a real Clerk account.
- [ ] Sign in through "forgot password" or by creating an account: the way back to the page of step 3 is lost there. "Rouvrir la page" in the app should be enough.

## Setup

- **Website:** the development server on port 3230 (127.0.0.1), with the demo data, the fake Clerk accounts, and a temporary database and picture folder.
- **Network:** a small relay on port 3231, between the app and the website. It could cut the line, never answer, or answer everything with a hotel's sign-in page.
- **App:** a development build with its data in a folder of its own. Then the release build, the program people get, from sign-in to sign-out. The figures above come from the development build, which is the slower one.
- **Company settings:** 3 screenshots per 10 minutes, idle after 1 minute. For the release build, the demo company's own: 1 screenshot, 5 minutes.
- **The run was scripted:** clicks, sleep and the end of the session were simulated with the messages Windows sends for them, and mouse events that move nothing stood in for activity.
- **Pictures:** no real screenshot and no real computer name is in `docs/`.

## Results

### Signing in and accounts

| What was done | Result |
|---|---|
| Sign in with no network, then behind a hotel's page | The app says it can't reach the server and opens no browser |
| Sign in, open the page again, cancel in the app, cancel in the browser, connect | Each did what it says. No code stays in the browser's address |
| Sign in with the computer's usual browser | It opened the page. Cancelled in the app |
| Sign out offline with the timer running, then a second person signs in | The first person's changes are set aside and never sent under the second one's key. They go out when the first person is back |
| End the app in the middle of a sign-in, while it reads the new person's account | The files name the right person. The database shows that nothing went to the wrong one |
| The server refuses the device key | Signed out, the key deleted, the work kept on the disk with its end |

### Time

| What was done | Result |
|---|---|
| Stop and start behind the hotel's page, then with the line cut | 3, then 6 changes kept on the computer. All were sent, in order, 1.4 s after the network came back |
| Sleep for 66 s with the timer running | The idle question on waking. "Supprimer et continuer": the sleep isn't counted |
| A minute with nobody at the keyboard | The idle question. "Garder cette minute": the same entry goes on |
| Switch from "Clients" to "Site interne" | One entry ends and the next one starts at the same instant |
| The company becomes read-only while the timer runs | The timer stops, the notice shows, Start is off in the window and in the tray menu. Active again: Start is back and what waited is sent |
| Kill the app while tracking, open it again at once | The same entry goes on |
| Kill it, open it again after 75 s | The idle question, from the last sign of life. "Supprimer et arrêter" stops the entry there |
| Open it without a network, or behind the hotel's page | Signed in and ready in under a second; it tracks, and sends everything later |
| Windows ends the session, online | Stop sent; the app has ended after 0.3 s |
| Windows ends the session, offline | Stop written to the disk; the app has ended after 2.8 s (Windows allows 5). Sent at the next launch, with no question |

### Screenshots and titles

| What was done | Result |
|---|---|
| One full block, 16:50 to 17:00 | Exactly 3 screenshots, each 1920 × 393 for the three screens, with a thumbnail 320 pixels wide. The files leave the computer once sent |
| Blurring on, 17:12 to 17:30 | Every picture stored on the website was blurred. By its code, the app blurs a picture before writing it to the disk |
| Window titles on, then off on the website at 17:22 | The block that was open then, 17:20 to 17:30, holds no title at all |
| Total of that run | 1,085 s in the blocks, exactly the length of the entry |
| Delete a screenshot | Asked first, refused without a network, then gone with its 10 minutes |

### Window, tray and program

| What was done | Result |
|---|---|
| Tray menu, running and stopped | The right entries. "Arrêter le suivi et quitter" ended the app in 0.2 s, with the stop sent |
| Tray menu held open for 13 s while the minute changed | Still whole, and "Arrêter le suivi" stopped the timer |
| Close the window | It hides, tracking goes on, and a click on the icon brings it back |
| Minimise it, close it to the tray, bring it back | The page rests while nobody can see it, and has the keyboard again when it returns |

### The finished program

The release build, started like any program.

| What was done | Result |
|---|---|
| `Quart.exe --smoke` | "native ok: encode, capture, app in front, encryption, input" |
| Start it twice | The second one ends by itself in 0.07 s, and the first one's window comes back |
| Quit without ever signing in | It writes no data of its own. WebView2 makes its folder (6 MB) |
| Sign in through the browser, start, close to the tray | Ready 0.6 s after the start. The screenshot is sent, leaves the computer's disk, and shows in the window |
| 7 minutes in the tray, then a click on the icon | The timer shows the right time at once |
| "Arrêter le suivi et quitter", then open it again | Still signed in, with the right totals. The times on the website match |
| Open it again inside the same 10 minutes, after their one screenshot | **This went wrong at first:** it took a second screenshot, the website refused it, and the app said "1 modification refusée". Fixed, and tried again: no second screenshot and no message |
| Sign out, quit | The device key is deleted |
| Version 0.1.0 with an update feed on this computer that offers 0.1.1 | It finds and downloads the update by itself at launch. With a wrong signature: "The signature verification failed", and the update is refused. The app was ended before it could install anything |

### Against the original

- **The tests.** 531 for the Rust code and 37 for the screens, all passing. The Electron app's tests that still apply are among them. Four more are started by hand: three need a real screen, a real mouse and keyboard, or a running website, and one measures how fast a picture is encoded.
- **400 random stories** of 180 steps each, played on the original's tracker and on the Rust one, and compared after every step. For a fair comparison the original was given six of the corrections first.
  - 380 are identical at every step.
  - 19 differ in small things, such as the moment a message is logged or a total is refreshed, and end the same.
  - 1 ends differently, on purpose: the person gives up a sign-in that the browser has just approved. The Rust app then connects nothing; the Electron app connects anyway.

### Problems found and fixed

Reading all the code again, once against the original and once for security and privacy, turned up 11 different problems in the app, all fixed.

- **Six were in the original already**, and are still in the Electron app. The worst: ending the app at the wrong moment of a sign-in could later send one person's hours under another person's name. They are among the ten flaws listed in the design's section 5; the tenth is the second screenshot above.
- **Five were new in the Rust app:**
  - the tray menu went dead when the minute changed while it was open;
  - the app stayed offline when Windows names a proxy for each protocol;
  - requests to this computer itself went through the proxy too;
  - on a computer without WebView2, the installer fetched Microsoft's set-up over an unprotected connection;
  - no test checked that each button reaches its own command.

Apart from hours under the wrong name, none of them loses or invents tracked time. A twelfth is the website's log, above.

## Surprises and limits

- **A hidden page kept drawing.** WebView2 isn't told that its window is hidden or minimised, so the page drew about 180 times a second for nobody. The app now tells it.
- **After a long outage, sending can take up to 5 minutes to start again.** The app waits longer after each failed try, and remembers it across a restart. The Electron app does the same.
- **Opening the app again inside the same 10 minutes loses activity, but no time.** After a quit or a crash the app counts from zero, and the website keeps one count for each 10 minutes: what came before the restart in those minutes is gone, the list of apps included. The hours stay exact. Same in the Electron app.
- **A read-only company shows "Arrêté à 18:39" without the reason.** The website closes the entry itself, so the app only learns that it has ended. The notice above it gives the reason. Same in the Electron app.
- **Input isn't seen while a program run as administrator is in front.** Windows hides it from ordinary programs.
