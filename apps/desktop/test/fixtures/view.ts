import type { AppNotice, AppView, NoticeKind } from '../../src/shared/bridge'

export const P1 = '44444444-4444-4444-8444-444444444444'
export const P2 = '55555555-5555-4555-8555-555555555555'
export const K1 = '66666666-6666-4666-8666-666666666666'
export const E1 = '77777777-7777-4777-8777-777777777777'
export const S1 = '88888888-8888-4888-8888-888888888888'

/** 2026-11-09 14:28:36 in Paris (UTC+1). */
export const NOW = new Date('2026-11-09T13:28:36.000Z')

/** A signed-in, stopped view, in French, for Camille; `over` replaces top-level fields. */
export function makeView(over: Partial<AppView> = {}): AppView {
  return {
    signedIn: true,
    locale: 'fr',
    platform: 'windows',
    user: { name: 'Camille Roux', email: 'camille@carthagestudio.tn', locale: 'fr' },
    company: {
      name: 'Carthage Studio',
      status: 'active',
      tracking: { screenshotsPer10Min: 1, blurScreenshots: false, idleMinutes: 5, trackWindowTitles: false, trackFullUrls: false },
    },
    projects: [
      { id: P1, name: 'Refonte portail Atlas', tasks: [{ id: K1, name: "Maquettes de l'espace client" }] },
      { id: P2, name: 'Application mobile Sfax', tasks: [] },
    ],
    timer: { status: 'stopped' },
    today: { workedSeconds: 3 * 3600 + 46 * 60, activity: null },
    week: { workedSeconds: 20 * 3600 + 31 * 60 },
    lastShot: null,
    lastShotDisplays: null,
    idlePrompt: null,
    notices: [],
    online: true,
    pending: 0,
    lastSyncAt: '2026-11-09T11:05:00.000Z',
    persistentSession: true,
    serverUrl: 'http://localhost:3000',
    defaultServerUrl: 'http://localhost:3000',
    lastStoppedAt: '2026-11-09T11:04:00.000Z',
    lastStopByStatus: false,
    lastSelection: { projectId: P1, taskId: K1 },
    lastEmail: 'camille@carthagestudio.tn',
    sellerContact: 'contact@quart.app',
    ...over,
  }
}

/** The same view with the timer running since 12:14:00 Paris (2 h 14 min 36 s before NOW). */
export function runningView(over: Partial<AppView> = {}): AppView {
  return makeView({
    timer: { status: 'running', entryId: E1, projectId: P1, taskId: K1, startedAt: '2026-11-09T11:14:00.000Z' },
    today: { workedSeconds: 5 * 3600 + 2 * 60, activity: 0.81 },
    week: { workedSeconds: 21 * 3600 + 47 * 60 },
    ...over,
  })
}

export function notice(kind: NoticeKind, title: string = kind): AppNotice {
  return { id: kind, kind, title, text: `${kind} body` }
}
