export interface ActiveWindowSampler {
  sample(opts: { includeTitle: boolean }): Promise<{ app: string; title: string | null } | null>
}

interface WindowLike {
  title?: string
  owner?: { name?: string; path?: string }
}

export interface GetWindowsOptions {
  screenRecordingPermission: boolean
  accessibilityPermission: boolean
}

export interface GetWindowsModule {
  activeWindow(options?: GetWindowsOptions): Promise<WindowLike | undefined>
}

const basename = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? ''

export function createGetWindowsSampler(
  load: () => Promise<GetWindowsModule> = () => import('get-windows') as unknown as Promise<GetWindowsModule>,
): ActiveWindowSampler {
  return {
    async sample({ includeTitle }) {
      try {
        // On macOS the screen-recording permission is what exposes titles; without
        // consent we never ask for it, and URLs (accessibility) are never wanted.
        const win = await (
          await load()
        ).activeWindow({ screenRecordingPermission: includeTitle, accessibilityPermission: false })
        if (!win) return null
        const app = (win.owner?.name ?? '').trim() || basename((win.owner?.path ?? '').trim())
        if (!app) return null
        // The title is read only when the company allows it.
        return { app, title: includeTitle ? (win.title ?? null) : null }
      } catch {
        return null
      }
    },
  }
}
