import { existsSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { buildTrayMenuModel, trayIconFile, trayStatus, type TrayItem } from '../src/main/tray-menu'
import { makeView, notice, NOW, P1, runningView } from './fixtures/view'

const labels = (items: TrayItem[]) => items.map((i) => (i.type === 'separator' ? '---' : i.label))
const byId = (items: TrayItem[], id: string) => items.find((i) => i.id === id)

describe('tray menu model', () => {
  it('tray model shows Stop and the project label when running, Start when stopped', () => {
    const running = buildTrayMenuModel(runningView(), 'fr', NOW)
    expect(labels(running)).toEqual([
      'Suivi en cours, 2 h 14',
      'Refonte portail Atlas',
      '---',
      'Arrêter le suivi',
      'Ouvrir Quart',
      '---',
      'Arrêter le suivi et quitter',
    ])
    expect(running.map((i) => [i.id, i.enabled])).toEqual([
      ['status', false],
      ['project', false],
      [expect.any(String), false],
      ['stop', true],
      ['open', true],
      [expect.any(String), false],
      ['stopAndQuit', true],
    ])
    expect(running.filter((i) => i.type === 'separator')).toHaveLength(2)

    const stopped = buildTrayMenuModel(makeView(), 'fr', NOW)
    expect(labels(stopped)).toEqual([
      "À l'arrêt, 3 h 46 aujourd'hui",
      '---',
      'Démarrer : Refonte portail Atlas',
      'Ouvrir Quart',
      '---',
      'Quitter Quart',
    ])
    expect(byId(stopped, 'start')?.enabled).toBe(true)
    expect(byId(stopped, 'status')?.enabled).toBe(false)
  })

  it('labels are translated', () => {
    expect(labels(buildTrayMenuModel(runningView({ locale: 'en' }), 'en', NOW))).toEqual([
      'Tracking, 2h 14m',
      'Refonte portail Atlas',
      '---',
      'Stop tracking',
      'Open Quart',
      '---',
      'Stop tracking and quit',
    ])
    expect(labels(buildTrayMenuModel(makeView(), 'en', NOW))).toEqual([
      'Stopped, 3h 46m today',
      '---',
      'Start: Refonte portail Atlas',
      'Open Quart',
      '---',
      'Quit Quart',
    ])
    const out = makeView({ signedIn: false, user: null, company: null, projects: [] })
    expect(labels(buildTrayMenuModel(out, 'fr', NOW))).toEqual(['Non connecté', '---', 'Se connecter…', '---', 'Quitter Quart'])
    expect(labels(buildTrayMenuModel(out, 'en', NOW))).toEqual(['Not logged in', '---', 'Log in…', '---', 'Quit Quart'])
    expect(byId(buildTrayMenuModel(out, 'en', NOW), 'signIn')?.enabled).toBe(true)
  })

  it('tray model: stopped with no last project disables Start', () => {
    for (const view of [
      makeView({ lastSelection: null }),
      // The last project was archived since: it is no longer in the list.
      makeView({ lastSelection: { projectId: '99999999-9999-4999-8999-999999999999', taskId: null } }),
    ]) {
      const items = buildTrayMenuModel(view, 'fr', NOW)
      expect(byId(items, 'start')).toMatchObject({ label: 'Démarrer', enabled: false })
    }
  })

  it('tray model: read-only/suspended disable Start', () => {
    const company = makeView().company!
    for (const status of ['read_only', 'suspended'] as const) {
      const items = buildTrayMenuModel(makeView({ company: { ...company, status } }), 'fr', NOW)
      expect(byId(items, 'start')).toMatchObject({ enabled: false })
    }
    for (const kind of ['company_read_only', 'company_suspended'] as const) {
      const items = buildTrayMenuModel(makeView({ notices: [notice(kind)] }), 'fr', NOW)
      expect(byId(items, 'start')).toMatchObject({ enabled: false })
    }
  })

  it('shortens a long project name so the menu stays narrow', () => {
    const long = 'Refonte complète du portail client Atlas Assurances et migration'
    const view = runningView({ projects: [{ id: P1, name: long, tasks: [] }] })
    const label = byId(buildTrayMenuModel(view, 'fr', NOW), 'project')!.label
    expect(label.length).toBeLessThanOrEqual(40)
    expect(label.endsWith('…')).toBe(true)
    expect(long.startsWith(label.slice(0, -1).trimEnd())).toBe(true)
  })

  it('status: icon state, tooltip and the macOS title follow the timer', () => {
    expect(trayStatus(runningView(), 'fr', NOW)).toEqual({
      state: 'tracking',
      tooltip: 'Quart : suivi en cours, 2 h 14',
      title: '2 h 14',
    })
    expect(trayStatus(runningView(), 'en', NOW)).toEqual({ state: 'tracking', tooltip: 'Quart: tracking, 2h 14m', title: '2h 14m' })
    expect(trayStatus(makeView(), 'fr', NOW)).toEqual({ state: 'stopped', tooltip: "Quart : à l'arrêt", title: '' })
    expect(trayStatus(makeView({ signedIn: false, user: null }), 'en', NOW)).toEqual({
      state: 'signedOut',
      tooltip: 'Quart: not logged in',
      title: '',
    })
  })

  it('icons: the full mark while tracking, the hollow disc otherwise, per taskbar theme; templates on macOS', async () => {
    expect(trayIconFile('tracking', 'windows', false)).toBe('win-on-light.png')
    expect(trayIconFile('tracking', 'windows', true)).toBe('win-on-dark.png')
    expect(trayIconFile('stopped', 'windows', false)).toBe('win-off-light.png')
    expect(trayIconFile('signedOut', 'windows', true)).toBe('win-off-dark.png')
    expect(trayIconFile('tracking', 'macos', true)).toBe('macOnTemplate.png')
    expect(trayIconFile('stopped', 'macos', false)).toBe('macOffTemplate.png')
    const dir = join(import.meta.dirname, '..', 'resources', 'icons')
    for (const state of ['tracking', 'stopped'] as const) {
      for (const [platform, dark] of [['windows', false], ['windows', true], ['macos', false]] as const) {
        const file = trayIconFile(state, platform, dark)
        const base = join(dir, file)
        expect(existsSync(base), file).toBe(true)
        expect(await sharp(base).metadata()).toMatchObject({ width: 16, height: 16, format: 'png' })
        const retina = base.replace(/\.png$/, '@2x.png')
        expect(await sharp(retina).metadata()).toMatchObject({ width: 32, height: 32 })
      }
    }
  })
})
