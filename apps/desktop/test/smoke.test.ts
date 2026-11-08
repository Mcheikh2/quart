import { describe, expect, it } from 'vitest'
import { PRODUCT_NAME } from '@quart/shared'

describe('desktop workspace', () => {
  it('resolves @quart/shared', () => {
    expect(PRODUCT_NAME).toBe('Quart')
  })
})
