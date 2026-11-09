#!/usr/bin/env node
/**
 * Renders the tray / menu-bar icons from the brand SVGs in @quart/ui-tokens/brand:
 *
 *   pnpm --filter @quart/desktop icons
 *
 * Sources: tray-{on,off}-16.svg and tray-{on,off}-32.svg, drawn on their pixel grids in graphite
 * (#131A26) and cobalt (#2340F0). `on` is the 16 px mark (brand/mark-16.svg: the open dial plus the
 * lifted cobalt quarter) while tracking; `off` is the dial alone, with no quarter (stopped or logged out).
 * The two differ in shape, not only in colour, because macOS template images turn the cobalt black.
 * Re-run after the mark changes.
 *
 * Output, in resources/icons/:
 * - Windows, which never recolours tray icons, so both taskbar themes are shipped:
 *   win-{on,off}-{light,dark}.png at 16 px, plus @1.25x, @1.5x and @2x for scaled displays.
 *   `light` is for a light taskbar (graphite + cobalt); `dark` for a dark one (white + #5C74FF).
 * - macOS template images (black and alpha; the system tints them):
 *   mac{On,Off}Template.png at 16 px and @2x at 32 px.
 */
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

const here = dirname(fileURLToPath(import.meta.url))
const out = join(here, '..', 'resources', 'icons')
const brand = dirname(fileURLToPath(import.meta.resolve('@quart/ui-tokens/brand/tray-on-16.svg')))

const INK = '#131A26'
const COBALT = '#2340F0'
const palettes = {
  light: { [INK]: INK, [COBALT]: COBALT },
  dark: { [INK]: '#FFFFFF', [COBALT]: '#5C74FF' },
  template: { [INK]: '#000000', [COBALT]: '#000000' },
}

/** Windows scale factors and the grid each one is drawn from. */
const WIN_SCALES = [
  { suffix: '', px: 16, grid: 16 },
  { suffix: '@1.25x', px: 20, grid: 16 },
  { suffix: '@1.5x', px: 24, grid: 16 },
  { suffix: '@2x', px: 32, grid: 32 },
]
const MAC_SCALES = [
  { suffix: '', px: 16, grid: 16 },
  { suffix: '@2x', px: 32, grid: 32 },
]

function recolour(svg, palette) {
  return svg.replace(/#[0-9A-Fa-f]{6}/g, (hex) => palette[hex.toUpperCase()] ?? hex)
}

async function render(state, grid, palette, px, file) {
  const svg = recolour(await readFile(join(brand, `tray-${state}-${grid}.svg`), 'utf8'), palette)
  // Rasterise at the target size straight from the vector (no up- or down-scaling of pixels).
  await sharp(Buffer.from(svg), { density: (72 * px) / grid })
    .resize(px, px)
    .png()
    .toFile(join(out, file))
  return file
}

await mkdir(out, { recursive: true })
const written = []
for (const state of ['on', 'off']) {
  for (const theme of ['light', 'dark']) {
    for (const { suffix, px, grid } of WIN_SCALES) {
      written.push(await render(state, grid, palettes[theme], px, `win-${state}-${theme}${suffix}.png`))
    }
  }
  const Name = state === 'on' ? 'On' : 'Off'
  for (const { suffix, px, grid } of MAC_SCALES) {
    written.push(await render(state, grid, palettes.template, px, `mac${Name}Template${suffix}.png`))
  }
}
console.log(`Wrote ${written.length} icons to ${out}`)
