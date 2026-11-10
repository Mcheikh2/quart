// Runs inside Electron main (`electron . --smoke`): proves the native modules load.
export async function runSmoke(): Promise<number> {
  const checks: Array<[string, () => Promise<unknown>]> = [
    ['uiohook', () => import('uiohook-napi')],
    [
      'get-windows',
      async () => {
        // Without its native binding get-windows does not fail: it finds no window, ever.
        const { activeWindow } = await import('get-windows')
        if (!(await activeWindow())) throw new Error('no active window found: is the native binding missing?')
      }
    ],
    [
      'sharp',
      async () => {
        const { default: sharp } = await import('sharp')
        const buf = await sharp({
          create: { width: 8, height: 8, channels: 3, background: '#1b2430' }
        })
          .blur(1)
          .webp()
          .toBuffer()
        if (buf.length === 0) throw new Error('empty webp output')
      }
    ]
  ]
  for (const [name, load] of checks) {
    try {
      await load()
    } catch (err) {
      console.error(`native FAIL: ${name}: ${err instanceof Error ? err.stack : String(err)}`)
      return 1
    }
  }
  console.log('native ok: uiohook, get-windows, sharp (node ' + process.versions.node + ', electron ' + process.versions.electron + ')')
  return 0
}
