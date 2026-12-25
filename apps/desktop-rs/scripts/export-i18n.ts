/**
 * Copies the texts the Rust side needs from `@quart/shared` to `crates/core/i18n/<locale>.json`,
 * as one flat list (`desktop.tray.open` → text). The window's page uses the dictionaries directly.
 * `pnpm i18n` writes the files; `test/i18n.test.ts` fails when they are out of date.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { en, fr } from '@quart/shared'

/** The groups the tracker, the tray and the notices read; the rest belongs to the web app. */
const GROUPS = ['desktop.error', 'desktop.notice', 'desktop.timer.start', 'desktop.tray', 'auth.generic', 'company.suspended']

type Node = string | { readonly [key: string]: Node }

function flatten(node: Node, path: string, out: Record<string, string>): void {
  if (typeof node === 'string') {
    if (GROUPS.some((g) => path === g || path.startsWith(`${g}.`))) out[path] = node
    return
  }
  for (const [key, child] of Object.entries(node)) flatten(child, path === '' ? key : `${path}.${key}`, out)
}

export function exportedTexts(locale: 'fr' | 'en'): string {
  const out: Record<string, string> = {}
  flatten(locale === 'fr' ? fr : en, '', out)
  return `${JSON.stringify(out, null, 2)}\n`
}

export const textFile = (locale: 'fr' | 'en') => fileURLToPath(new URL(`../crates/core/i18n/${locale}.json`, import.meta.url))

export const savedTexts = (locale: 'fr' | 'en') => readFileSync(textFile(locale), 'utf8')

export function writeTexts(): void {
  for (const locale of ['fr', 'en'] as const) writeFileSync(textFile(locale), exportedTexts(locale))
}

// Run as a script, not imported by the test.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) writeTexts()
