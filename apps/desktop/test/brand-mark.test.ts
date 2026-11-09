import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const brand = (name: string) => readFileSync(require.resolve(`@quart/ui-tokens/brand/${name}`), 'utf8')
const iconSource = readFileSync(join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'components', 'Icon.tsx'), 'utf8')
const paths = (svg: string) => [...svg.matchAll(/\bd="([^"]+)"/g)].map((m) => m[1]!)

describe('the mark in the window', () => {
  // The title bar draws the mark inline (so it can use the token colours); it must not drift from the brand files.
  for (const file of ['mark.svg', 'mark-16.svg']) {
    it(`Mark draws the same shapes as @quart/ui-tokens/brand/${file}`, () => {
      const shapes = paths(brand(file))
      expect(shapes.length).toBeGreaterThan(0)
      for (const d of shapes) expect(iconSource, d).toContain(`d="${d}"`)
    })
  }
})
