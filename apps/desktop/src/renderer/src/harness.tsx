/**
 * Dev only: every state of the window, from fixtures, to compare with the approved mockups
 * (docs/design/desktop-screens.html, rebrand/a-desktop.png). Served by the Vite dev server at
 * /harness.html?s=<state>&l=fr|en and never built into the app. The real window code renders;
 * only the bridge and the clock are fakes. On the sign-in states, `r=<reply>` picks what
 * "Se connecter" answers (see `replies`), and `prod=1` draws the window as a packaged build does
 * (no "Avancé").
 */
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { t, type Locale, type MessageKey, type ScreenshotDto } from '@quart/shared'
import '@quart/ui-tokens/fonts.css'
import '@quart/ui-tokens/tokens.css'
import './styles/base.css'
import type { AppNotice, AppView, BridgeErrorCode, BridgeResult, NoticeKind, QuartBridge } from '../../shared/bridge'
import { App } from './App'
import { setRuntime } from './runtime'

const params = new URLSearchParams(location.search)
const state = params.get('s') ?? 'running'
const reply = params.get('r') ?? 'unauthorized'
let locale: Locale = params.get('l') === 'en' ? 'en' : 'fr'

/** An instant of the mockups' day, in this machine's time zone. */
const at = (h: number, m: number, s = 0) => new Date(2026, 10, 9, h, m, s)
const iso = (h: number, m: number, s = 0) => at(h, m, s).toISOString()
const H = 3600
const M = 60

const P_ATLAS = '44444444-4444-4444-8444-444444444441'
const K_WIRES = '66666666-6666-4666-8666-666666666661'
const CONTACT = 'contact@quart.app'

const SHORT = [
  { id: P_ATLAS, fr: 'Refonte portail Atlas', en: 'Atlas portal redesign', tasks: [{ id: K_WIRES, fr: "Maquettes de l'espace client", en: 'Client area wireframes' }] },
  { id: '44444444-4444-4444-8444-444444444442', fr: 'Application mobile Sfax', en: 'Sfax mobile app', tasks: [] },
  { id: '44444444-4444-4444-8444-444444444443', fr: 'Site vitrine Carthage Studio', en: 'Carthage Studio website', tasks: [] },
  { id: '44444444-4444-4444-8444-444444444444', fr: 'Support client', en: 'Customer support', tasks: [] },
  { id: '44444444-4444-4444-8444-444444444445', fr: 'Interne : réunions et administratif', en: 'Internal: meetings and admin', tasks: [] },
  {
    id: '44444444-4444-4444-8444-444444444446',
    fr: "Refonte complète de l'espace adhérents Mutuelle Atlas",
    en: 'Complete redesign of the Mutuelle Atlas members area',
    tasks: [],
  },
]
const LONG = [
  {
    id: P_ATLAS,
    name: 'Atlas Insurance customer portal redesign and migration',
    tasks: [{ id: K_WIRES, name: 'Client area wireframes, second review round' }],
  },
]

function notice(kind: NoticeKind, l: Locale, count = 1): AppNotice {
  const tt = (key: MessageKey, vars?: Record<string, string | number>) => t(l, key, vars)
  const plain = (key: string) => ({
    title: tt(`desktop.notice.${key}.title` as MessageKey),
    text: tt(`desktop.notice.${key}.body` as MessageKey),
  })
  const base = { id: kind, kind }
  switch (kind) {
    case 'company_suspended':
      return { ...base, title: tt('desktop.notice.companySuspended.title'), text: tt('company.suspended', { email: CONTACT }) }
    case 'dropped': {
      const f = count === 1 ? 'one' : 'many'
      return { ...base, title: tt(`desktop.notice.dropped.title.${f}`, { count }), text: tt(`desktop.notice.dropped.body.${f}`) }
    }
    case 'mac_permissions':
      return {
        ...base,
        title: tt('desktop.notice.macPermissions.title'),
        text: tt('desktop.notice.macPermissions.both'),
        action: tt('desktop.notice.openSettings'),
      }
    case 'other_device':
      return { ...base, ...plain('otherDevice') }
    case 'company_read_only':
      return { ...base, ...plain('companyReadOnly') }
    case 'signed_out':
      return { ...base, ...plain('signedOut') }
    case 'account_incomplete':
      return {
        ...base,
        title: tt('auth.finish.title'),
        text: tt('desktop.notice.accountIncomplete.body'),
        action: tt('desktop.notice.accountIncomplete.action'),
      }
    case 'stop_rejected':
      return { ...base, ...plain('stopRejected') }
    case 'outbox_corrupt':
      return { ...base, ...plain('outboxCorrupt') }
    case 'capture_failed':
      return { ...base, ...plain('captureFailed') }
    case 'account_busy':
      return { ...base, ...plain('accountBusy') }
    default:
      return { ...base, title: kind, text: '' }
  }
}

const shot = (block: [number, number], taken: [number, number]): ScreenshotDto => ({
  id: '88888888-8888-4888-8888-888888888881',
  blockStart: iso(...block),
  takenAt: iso(...taken),
  blurred: false,
  thumbUrl: 'https://store.invalid/thumb',
  deletable: true,
})

/** The clock and the view of each state. */
function fixture(l: Locale): { now: Date; view: AppView } {
  const projects = SHORT.map((p) => ({ id: p.id, name: p[l], tasks: p.tasks.map((k) => ({ id: k.id, name: k[l] })) }))
  const company = (status: NonNullable<AppView['company']>['status'] = 'active') => ({
    name: 'Carthage Studio',
    status,
    tracking: { screenshotsPer10Min: 1 as const, blurScreenshots: false, idleMinutes: 5, trackWindowTitles: false, trackFullUrls: false },
  })
  const signedIn: AppView = {
    signedIn: true,
    locale: l,
    platform: 'windows',
    user: { name: 'Camille Roux', email: 'camille@carthagestudio.tn', locale: l },
    company: company(),
    projects,
    timer: { status: 'stopped' },
    today: { workedSeconds: 3 * H + 46 * M, activity: null },
    week: { workedSeconds: 20 * H + 31 * M },
    lastShot: shot([11, 50], [11, 58]),
    lastShotDisplays: null,
    idlePrompt: null,
    notices: [],
    online: true,
    pending: 0,
    lastSyncAt: iso(12, 5),
    persistentSession: true,
    serverUrl: 'http://localhost:3000',
    defaultServerUrl: 'http://localhost:3000',
    lastStoppedAt: iso(12, 4),
    lastStopByStatus: false,
    lastSelection: { projectId: P_ATLAS, taskId: K_WIRES },
    lastEmail: 'camille@carthagestudio.tn',
    sellerContact: CONTACT,
  }
  const running: AppView = {
    ...signedIn,
    timer: { status: 'running', entryId: '77777777-7777-4777-8777-777777777771', projectId: P_ATLAS, taskId: K_WIRES, startedAt: iso(12, 14) },
    today: { workedSeconds: 5 * H + 2 * M, activity: 0.81 },
    week: { workedSeconds: 21 * H + 47 * M },
    lastShot: shot([14, 10], [14, 18]),
    lastSyncAt: iso(14, 28),
  }
  const signedOut: AppView = {
    ...signedIn,
    signedIn: false,
    user: null,
    company: null,
    projects: [],
    lastShot: null,
    lastSyncAt: null,
    lastEmail: null,
  }
  const stoppedAt = (h: number, m: number) => at(h, m, 30)
  const notices = (...kinds: NoticeKind[]) => kinds.map((k) => notice(k, l))

  switch (state) {
    case 'signin':
      return { now: at(9, 0), view: signedOut }
    case 'signin-filled':
      return { now: at(9, 0), view: { ...signedOut, lastEmail: 'camille@carthagestudio.tn' } }
    case 'signin-advanced':
      return {
        now: at(9, 0),
        view: { ...signedOut, lastEmail: 'camille@carthagestudio.tn', persistentSession: false, serverUrl: 'https://quart.carthagestudio.tn' },
      }
    case 'signin-incomplete':
      return { now: at(9, 0), view: { ...signedOut, notices: notices('account_incomplete') } }
    case 'signed-out':
      return { now: at(9, 0), view: { ...signedOut, lastEmail: 'camille@carthagestudio.tn', notices: notices('signed_out'), pending: 2 } }
    case 'stopped':
      return { now: stoppedAt(12, 5), view: signedIn }
    case 'stopped-long':
      return { now: stoppedAt(12, 5), view: { ...signedIn, projects: LONG } }
    case 'running':
    case 'account':
      return { now: at(14, 28, 36), view: running }
    case 'synced':
      return { now: at(14, 31), view: { ...running, lastSyncAt: iso(14, 31) } }
    case 'waiting':
      return { now: at(14, 28, 36), view: { ...running, pending: Number(params.get('n') ?? 3) } }
    case 'offline':
      return { now: at(14, 28, 36), view: { ...running, online: false, pending: Number(params.get('n') ?? 3) } }
    case 'notice-other':
      return {
        now: stoppedAt(14, 3),
        view: { ...signedIn, notices: notices('other_device'), lastStoppedAt: iso(14, 2), today: { workedSeconds: 5 * H + 2 * M, activity: null }, week: { workedSeconds: 21 * H + 47 * M }, lastSyncAt: iso(14, 3) },
      }
    case 'notice-ro':
    case 'notice-susp': {
      const status = state === 'notice-ro' ? 'read_only' : 'suspended'
      return {
        now: stoppedAt(9, 1),
        view: {
          ...signedIn,
          company: company(status),
          notices: notices(state === 'notice-ro' ? 'company_read_only' : 'company_suspended'),
          lastStoppedAt: iso(9, 0),
          lastStopByStatus: true,
          today: { workedSeconds: 47 * M, activity: null },
          week: { workedSeconds: 21 * H + 47 * M },
          lastShot: shot([8, 50], [8, 56]),
          lastSyncAt: iso(9, 1),
        },
      }
    }
    case 'notice-mac':
      return {
        now: stoppedAt(8, 40),
        view: { ...signedIn, platform: 'macos', notices: notices('mac_permissions'), lastStoppedAt: null, lastSyncAt: iso(8, 40) },
      }
    case 'notice-stacked':
      return {
        now: at(14, 28, 36),
        view: { ...running, notices: [notice('dropped', l, 3), notice('capture_failed', l), notice('other_device', l)], pending: 2, lastShot: null },
      }
    case 'notice':
      return { now: at(14, 28, 36), view: { ...running, notices: [notice((params.get('k') ?? 'capture_failed') as NoticeKind, l, Number(params.get('n') ?? 1))] } }
    case 'delete':
      return { now: stoppedAt(12, 5), view: signedIn }
    case 'delete-wait':
      return {
        now: at(14, 36),
        view: { ...running, today: { workedSeconds: 5 * H + 8 * M, activity: 0.78 }, week: { workedSeconds: 21 * H + 53 * M }, lastShot: shot([14, 30], [14, 33]), lastSyncAt: iso(14, 36) },
      }
    case 'idle':
      return {
        now: at(14, 17),
        view: { ...running, timer: { ...(running.timer as Extract<AppView['timer'], { status: 'running' }>), startedAt: iso(11, 50, 9) }, idlePrompt: { idleSince: iso(14, 5) } },
      }
    default:
      return { now: at(14, 28, 36), view: running }
  }
}

let current = fixture(locale)
const listeners = new Set<(v: AppView) => void>()
const emit = () => listeners.forEach((fn) => fn(current.view))

/** What "Se connecter" answers (`r=`): each refusal of the device exchange, offline, or a closed sign-in. */
const replies: Record<string, { code: BridgeErrorCode; key?: MessageKey }> = {
  unauthorized: { code: 'unauthorized', key: 'desktop.error.signInUnconfirmed' },
  offline: { code: 'offline', key: 'desktop.error.signInOffline' },
  suspended: { code: 'suspended' },
  deactivated: { code: 'account_deactivated', key: 'auth.deactivated' },
  seller: { code: 'seller_account', key: 'desktop.error.sellerAccount' },
  unavailable: { code: 'clerk_unavailable', key: 'desktop.error.clerkUnavailable' },
  incomplete: { code: 'account_incomplete', key: 'desktop.notice.accountIncomplete.body' },
  generic: { code: 'generic', key: 'auth.generic' },
  cancelled: { code: 'cancelled' },
}

const fake: QuartBridge = {
  getView: async () => current.view,
  onView: (cb) => {
    listeners.add(cb)
    return () => void listeners.delete(cb)
  },
  signIn: (): Promise<BridgeResult> => {
    if (reply === 'busy') return new Promise(() => undefined)
    const r = replies[reply] ?? replies.unauthorized!
    const error = r.key ? t(locale, r.key) : r.code === 'suspended' ? t(locale, 'company.suspended', { email: CONTACT }) : ''
    return new Promise((resolve) =>
      setTimeout(() => {
        // As the tracker does: an unfinished account is said by its notice.
        if (r.code === 'account_incomplete') {
          current = { ...current, view: { ...current.view, notices: [notice('account_incomplete', locale)] } }
          emit()
        }
        resolve({ ok: false, code: r.code, error })
      }, 150),
    )
  },
  signOut: async () => undefined,
  start: async () => undefined,
  stop: async () => undefined,
  switchTo: async () => undefined,
  resolveIdle: async () => undefined,
  deleteScreenshot: async () => ({ ok: false, code: 'offline', error: t(locale, 'desktop.error.deleteOffline') }),
  setLocale: async (l) => {
    locale = l
    current = fixture(l)
    emit()
  },
  dismissNotice: async (id) => {
    current = { ...current, view: { ...current.view, notices: current.view.notices.filter((n) => n.id !== id) } }
    emit()
  },
  runNoticeAction: async () => undefined,
  setServerUrl: async () => ({ ok: true }),
  shotThumb: async () => null,
  openWebDashboard: async () => undefined,
  windowControl: async () => undefined,
}

setRuntime({ bridge: fake, now: current.now, devControls: params.get('prod') !== '1' })

const root = document.getElementById('root')
if (!root) throw new Error('root element missing')
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
