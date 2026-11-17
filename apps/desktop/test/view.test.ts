import { describe, expect, it } from 'vitest'
import {
  deleteSheetModel,
  formatTimer,
  idlePromptModel,
  initials,
  startupFailureModel,
  isDismissible,
  noticeTone,
  orderNotices,
  statsModel,
  syncFooterModel,
  timerModel,
} from '../src/renderer/src/view'
import { makeView, notice, NOW, runningView, S1 } from './fixtures/view'

const TZ = 'Europe/Paris'
const shot = (blockStart: string, takenAt: string) => ({
  id: S1,
  blockStart,
  takenAt,
  blurred: false,
  thumbUrl: 'https://store.test/t',
  deletable: true,
})

describe('view helpers', () => {
  it('view helpers format today/week totals and activity in FR and EN', () => {
    expect(statsModel(runningView(), 'fr')).toEqual({ today: '5 h 02', week: '21 h 47', activity: '81 %', activityRatio: 0.81 })
    expect(statsModel(runningView(), 'en')).toEqual({ today: '5h 02m', week: '21h 47m', activity: '81%', activityRatio: 0.81 })
    // Nothing tracked in the last 10 minutes: a dash, and an empty meter.
    expect(statsModel(makeView(), 'fr')).toEqual({ today: '3 h 46', week: '20 h 31', activity: '–', activityRatio: null })
    expect(statsModel(makeView(), 'en')).toMatchObject({ today: '3h 46m', week: '20h 31m', activity: '–' })
  })

  it('formats the timer as hh:mm:ss and counts from the start', () => {
    expect(formatTimer(0)).toBe('00:00:00')
    expect(formatTimer(2 * 3600 + 14 * 60 + 36)).toBe('02:14:36')
    expect(formatTimer(101 * 3600)).toBe('101:00:00')
    expect(timerModel(runningView(), 'fr', NOW, TZ)).toMatchObject({
      running: true,
      timer: '02:14:36',
      since: 'Démarré à 12:14',
      strip: { label: 'Suivi en cours', detail: '1 capture toutes les 10 min' },
    })
    expect(timerModel(runningView(), 'en', NOW, TZ).strip).toEqual({ label: 'Tracking', detail: '1 screenshot every 10 min' })
  })

  it('stopped: zeros, the stop time of today, and the reason when the status changed', () => {
    expect(timerModel(makeView(), 'fr', NOW, TZ)).toMatchObject({
      running: false,
      timer: '00:00:00',
      since: 'Arrêté à 12:04',
      strip: { label: "À l'arrêt", detail: "Rien n'est enregistré" },
      showPickers: true,
      canStart: true,
    })
    expect(timerModel(makeView(), 'en', NOW, TZ).since).toBe('Stopped at 12:04')
    const ro = makeView({
      company: { ...makeView().company!, status: 'read_only' },
      notices: [notice('company_read_only')],
      lastStoppedAt: '2026-11-09T08:00:00.000Z',
      lastStopByStatus: true,
    })
    expect(timerModel(ro, 'fr', NOW, TZ).since).toBe('Arrêté à 09:00 par le changement de statut')
    // A stop from another day says nothing.
    expect(timerModel(makeView({ lastStoppedAt: '2026-11-08T16:00:00.000Z' }), 'fr', NOW, TZ).since).toBeNull()
  })

  it('suspended view disables start and hides pickers', () => {
    const view = makeView({
      company: { ...makeView().company!, status: 'suspended' },
      notices: [notice('company_suspended')],
      lastShot: shot('2026-11-09T07:50:00.000Z', '2026-11-09T07:56:00.000Z'),
    })
    expect(timerModel(view, 'fr', NOW, TZ)).toMatchObject({
      showPickers: false,
      canStart: false,
      shot: { state: 'unavailable', text: 'Suppression indisponible' },
    })
  })

  it('read-only hides the pickers and disables start but keeps Delete', () => {
    const view = makeView({
      company: { ...makeView().company!, status: 'read_only' },
      notices: [notice('company_read_only')],
      lastShot: shot('2026-11-09T07:50:00.000Z', '2026-11-09T07:56:00.000Z'),
    })
    expect(timerModel(view, 'fr', NOW, TZ)).toMatchObject({ showPickers: false, canStart: false, shot: { state: 'delete' } })
  })

  it('macOS permissions keep the pickers but wait for the permissions', () => {
    const view = makeView({ platform: 'macos', notices: [notice('mac_permissions')] })
    expect(timerModel(view, 'fr', NOW, TZ)).toMatchObject({
      showPickers: true,
      canStart: false,
      since: 'En attente des autorisations macOS',
    })
  })

  it('the last screenshot: its time and screens, and Delete only once its 10 minutes are over', () => {
    const done = timerModel(
      makeView({ lastShotDisplays: 1, lastShot: shot('2026-11-09T10:50:00.000Z', '2026-11-09T10:58:00.000Z') }),
      'fr',
      NOW,
      TZ,
    )
    expect(done.shot).toEqual({ id: S1, meta: '11:58, écran principal', state: 'delete', text: 'Supprimer' })
    // Taken on another computer, or before a restart: how many screens it holds isn't known.
    const unknown = timerModel(makeView({ lastShot: shot('2026-11-09T10:50:00.000Z', '2026-11-09T10:58:00.000Z') }), 'fr', NOW, TZ)
    expect(unknown.shot).toMatchObject({ meta: '11:58' })
    const two = timerModel(
      makeView({ lastShotDisplays: 2, lastShot: shot('2026-11-09T10:50:00.000Z', '2026-11-09T10:58:00.000Z') }),
      'en',
      NOW,
      TZ,
    )
    expect(two.shot).toMatchObject({ meta: '11:58, 2 screens', text: 'Delete' })
    // Taken at 14:23 in the 14:20 block: deletable from 14:30.
    const open = timerModel(makeView({ lastShot: shot('2026-11-09T13:20:00.000Z', '2026-11-09T13:23:00.000Z') }), 'fr', NOW, TZ)
    expect(open.shot).toEqual({ id: S1, meta: '14:23', state: 'waiting', text: 'Supprimable à partir de 14:30' })
    expect(timerModel(makeView(), 'fr', NOW, TZ).shot).toBeNull()
  })

  it('notice order puts the most serious first and folds the rest', () => {
    const all = [
      notice('account_busy'),
      notice('capture_failed'),
      notice('other_device'),
      notice('signed_out'),
      notice('dropped'),
      notice('stop_rejected'),
      notice('outbox_corrupt'),
      notice('mac_permissions'),
      notice('account_incomplete'),
      notice('company_read_only'),
      notice('company_suspended'),
    ]
    const { top, rest } = orderNotices(all)
    expect(top?.kind).toBe('company_suspended')
    expect(rest.map((n) => n.kind)).toEqual([
      'company_read_only',
      'mac_permissions',
      'account_incomplete',
      'outbox_corrupt',
      'stop_rejected',
      'dropped',
      'signed_out',
      'other_device',
      'capture_failed',
      'account_busy',
    ])
    expect(orderNotices([notice('other_device'), notice('dropped')])).toEqual({
      top: notice('dropped'),
      rest: [notice('other_device')],
    })
    expect(orderNotices([])).toEqual({ top: null, rest: [] })
  })

  it('states are not dismissible; each kind has its tone', () => {
    for (const k of ['company_read_only', 'company_suspended', 'mac_permissions'] as const) expect(isDismissible(k)).toBe(false)
    for (const k of ['dropped', 'stop_rejected', 'outbox_corrupt', 'capture_failed', 'other_device', 'signed_out', 'account_busy', 'account_incomplete'] as const) {
      expect(isDismissible(k)).toBe(true)
    }
    expect(noticeTone('other_device')).toBe('work')
    expect(noticeTone('company_read_only')).toBe('ro')
    expect(noticeTone('company_suspended')).toBe('susp')
    for (const k of ['stop_rejected', 'dropped', 'outbox_corrupt', 'mac_permissions', 'account_incomplete'] as const) expect(noticeTone(k)).toBe('attn')
    for (const k of ['capture_failed', 'signed_out', 'account_busy'] as const) expect(noticeTone(k)).toBe('neutral')
  })

  it('the sync footer says what matters', () => {
    expect(syncFooterModel(makeView(), 'fr', TZ)).toEqual({ icon: 'ok', parts: [{ text: 'Synchronisé à 12:05' }] })
    expect(syncFooterModel(makeView({ pending: 3 }), 'fr', TZ)).toEqual({
      icon: 'sync',
      parts: [{ text: '3', strong: true, num: true }, { text: ' modifications en attente' }],
    })
    expect(syncFooterModel(makeView({ pending: 1 }), 'en', TZ)).toEqual({
      icon: 'sync',
      parts: [{ text: '1', strong: true, num: true }, { text: ' change waiting' }],
    })
    expect(syncFooterModel(makeView({ online: false, pending: 3 }), 'fr', TZ)).toEqual({
      icon: 'offline',
      parts: [{ text: 'Hors ligne', strong: true }, { text: ', ' }, { text: '3', num: true }, { text: ' modifications gardées sur ce poste' }],
    })
    expect(syncFooterModel(makeView({ online: false }), 'en', TZ)).toEqual({
      icon: 'offline',
      parts: [{ text: 'Offline', strong: true }, { text: ', nothing waiting' }],
    })
    // Signed out: what is still queued, else the custom server, else nothing.
    const out = { signedIn: false, user: null, lastSyncAt: null }
    expect(syncFooterModel(makeView({ ...out, pending: 2 }), 'fr', TZ)).toEqual({
      icon: 'kept',
      parts: [{ text: '2', num: true }, { text: ' modifications gardées sur ce poste' }],
    })
    expect(syncFooterModel(makeView({ ...out, serverUrl: 'https://quart.carthagestudio.tn' }), 'en', TZ)).toEqual({
      icon: 'server',
      parts: [{ text: 'Server: quart.carthagestudio.tn' }],
    })
    expect(syncFooterModel(makeView(out), 'en', TZ)).toEqual({ icon: null, parts: [] })
  })

  it('the idle prompt counts the minutes away and draws the bar', () => {
    const view = runningView({ idlePrompt: { idleSince: '2026-11-09T13:16:36.000Z' } })
    const m = idlePromptModel(view, 'fr', NOW, TZ)!
    expect(m).toMatchObject({
      minutes: 12,
      title: 'Aucune activité depuis 14:16 (12 min)',
      body: 'Le minuteur a continué pendant ce temps. Que faire de ces 12 minutes ?',
      keep: 'Garder les 12 min',
      axis: { from: '13:56', idle: '14:16', to: '14:28' },
    })
    expect(m.idleStart).toBeCloseTo(20 / 32, 5)
    expect(idlePromptModel(runningView(), 'fr', NOW, TZ)).toBeNull()
    expect(idlePromptModel(view, 'en', NOW, TZ)?.keep).toBe('Keep the 12 min')
    // One minute reads as one.
    const one = runningView({ idlePrompt: { idleSince: '2026-11-09T13:27:36.000Z' } })
    expect(idlePromptModel(one, 'fr', NOW, TZ)).toMatchObject({
      keep: 'Garder cette minute',
      body: 'Le minuteur a continué pendant ce temps. Que faire de cette minute ?',
    })
    expect(idlePromptModel(one, 'en', NOW, TZ)?.keep).toBe('Keep this minute')
  })

  it('the delete sheet names the exact 10 minutes', () => {
    const m = deleteSheetModel(shot('2026-11-09T10:50:00.000Z', '2026-11-09T10:58:00.000Z'), 'fr', NOW, TZ)
    expect(m).toMatchObject({
      badge: 'Capture de 11:58',
      title: 'Supprimer cette capture ?',
      body: "Les 10 minutes de 11:50 à 12:00 sont aussi retirées de votre temps. C'est définitif.",
      confirm: 'Supprimer la capture et ses 10 min',
      axis: { from: '11:30', start: '11:50', end: '12:00' },
    })
    expect(m.cut.left).toBeCloseTo(20 / 34, 5)
    expect(m.cut.width).toBeCloseTo(10 / 34, 5)
  })

  it('a failed start still has a title bar for this platform, in the system language', () => {
    const win = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quart/0.1.0 Chrome/140 Electron/45.2.3 Safari/537.36'
    const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Electron/45.2.3'
    expect(startupFailureModel('fr-FR', win)).toEqual({
      locale: 'fr',
      platform: 'windows',
      title: "Quart n'a pas pu démarrer",
      body: "Fermez cette fenêtre et rouvrez Quart. Si cela se reproduit, redémarrez l'ordinateur.",
    })
    expect(startupFailureModel('en-GB', mac)).toMatchObject({ locale: 'en', platform: 'macos', title: "Quart couldn't start" })
  })

  it('initials for the account button', () => {
    expect(initials('Camille Roux')).toBe('CR')
    expect(initials('  sara ')).toBe('S')
    expect(initials('Jean-Pierre de la Fontaine')).toBe('JF')
    expect(initials('')).toBe('?')
  })
})
