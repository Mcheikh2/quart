import { describe, expect, it } from 'vitest'
import { exportedTexts, savedTexts } from '../scripts/export-i18n'

describe('the texts built into the Rust side', () => {
  it.each(['fr', 'en'] as const)('are the ones of @quart/shared (%s)', (locale) => {
    // Out of date? Run `pnpm --filter @quart/desktop-rs i18n`.
    expect(savedTexts(locale)).toBe(exportedTexts(locale))
  })
})
