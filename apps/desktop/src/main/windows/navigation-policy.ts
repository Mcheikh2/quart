export interface NavigationPolicy {
  /** ELECTRON_RENDERER_URL in dev, otherwise undefined. */
  devServerUrl?: string | undefined
  /** file:// URL of the bundled renderer directory (with trailing slash). */
  rendererDirUrl: string
  /** Hosts whose https links may open in the default browser. Empty for now. */
  externalAllowList?: readonly string[]
}

function parse(url: string): URL | null {
  try {
    return new URL(url)
  } catch {
    return null
  }
}

/** True when the URL belongs to the app itself (dev server origin or bundled renderer file). */
export function isAppUrl(url: string, policy: NavigationPolicy): boolean {
  const u = parse(url)
  if (!u) return false
  if (policy.devServerUrl) {
    const dev = parse(policy.devServerUrl)
    if (dev && (u.protocol === 'http:' || u.protocol === 'https:') && u.origin === dev.origin) {
      return true
    }
  }
  if (u.protocol === 'file:') {
    const dir = parse(policy.rendererDirUrl)
    return !!dir && u.pathname.startsWith(dir.pathname) && !u.pathname.includes('..')
  }
  return false
}

/** True when a link may be handed to the user's default browser. */
export function isExternalAllowed(url: string, policy: NavigationPolicy): boolean {
  const u = parse(url)
  if (!u || u.protocol !== 'https:') return false
  return (policy.externalAllowList ?? []).includes(u.hostname)
}
