/**
 * The window's line icons, drawn as in docs/design/desktop-screens.html (24 px grid, 1.75 stroke,
 * shown at 16 px). Decorative unless a `label` is given.
 */
import type { CSSProperties, ReactElement } from 'react'

const paths = {
  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="M16 16l4 4" />
    </>
  ),
  chev: <path d="M7 10l5 5 5-5" />,
  up: <path d="M7 14l5-5 5 5" />,
  right: <path d="M10 6l6 6-6 6" />,
  check: <path d="M5 12.5l4.5 4.5L19 7.5" />,
  x: <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />,
  min: <path d="M6.5 12h11" />,
  trash: <path d="M4.5 7h15M10 4h4M6.5 7l.8 12.2a1 1 0 0 0 1 .8h7.4a1 1 0 0 0 1-.8L17.5 7M10 11v5M14 11v5" />,
  cloud: (
    <>
      <path d="M7 18.5h10.5a3.5 3.5 0 0 0 .4-7A5.5 5.5 0 0 0 7.3 10a4.25 4.25 0 0 0-.3 8.5z" />
      <path d="M9.5 14l2 2 3.5-3.5" />
    </>
  ),
  cloudOff: (
    <>
      <path d="M9 7.3A5.5 5.5 0 0 1 17.9 11.5a3.5 3.5 0 0 1 2.3 5.6M16 18.5H7a4.25 4.25 0 0 1-.6-8.46" />
      <path d="M4 4l16 16" />
    </>
  ),
  sync: (
    <>
      <path d="M19.5 12a7.5 7.5 0 0 1-13 5.1M4.5 12a7.5 7.5 0 0 1 13-5.1" />
      <path d="M17.8 3.5v3.6h-3.6M6.2 20.5v-3.6h3.6" />
    </>
  ),
  stop: <rect x="6.5" y="6.5" width="11" height="11" rx="1.5" />,
  play: <path d="M8 5.5v13l10-6.5z" />,
  alert: (
    <>
      <path d="M12 4.5l8.5 15h-17z" />
      <path d="M12 10v4.5M12 17.2h.01" />
    </>
  ),
  lock: (
    <>
      <rect x="5.5" y="10.5" width="13" height="9" rx="2" />
      <path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" />
    </>
  ),
  ban: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M6.5 6.5l11 11" />
    </>
  ),
  hour: <path d="M7 4.5h10M7 19.5h10M8 4.5c0 4 8 4.5 8 7.5s-8 3.5-8 7.5M16 4.5c0 4-8 4.5-8 7.5s8 3.5 8 7.5" />,
  image: (
    <>
      <rect x="4" y="5" width="16" height="14" rx="2" />
      <circle cx="9" cy="10" r="1.5" />
      <path d="M20 16l-5-5-8 8" />
    </>
  ),
  mail: (
    <>
      <rect x="3.5" y="5.5" width="17" height="13" rx="2" />
      <path d="M4 7l8 6 8-6" />
    </>
  ),
  key: (
    <>
      <circle cx="8" cy="15" r="3.5" />
      <path d="M10.5 12.5l8-8M15.5 7.5l2.5 2.5M17 6l2 2" />
    </>
  ),
  eye: (
    <>
      <path d="M3 12s3.3-6 9-6 9 6 9 6-3.3 6-9 6-9-6-9-6z" />
      <circle cx="12" cy="12" r="2.5" />
    </>
  ),
  eyeOff: (
    <>
      <path d="M3 12s3.3-6 9-6 9 6 9 6-3.3 6-9 6-9-6-9-6z" />
      <circle cx="12" cy="12" r="2.5" />
      <path d="M4 4l16 16" />
    </>
  ),
  devices: (
    <>
      <rect x="3.5" y="5" width="12" height="9" rx="1.5" />
      <path d="M7 18h5M9.5 14v4" />
      <rect x="16.5" y="9" width="4.5" height="9.5" rx="1" />
    </>
  ),
  out: (
    <>
      <path d="M14 4.5H7a1.5 1.5 0 0 0-1.5 1.5v12A1.5 1.5 0 0 0 7 19.5h7" />
      <path d="M11 12h9M17 9l3 3-3 3" />
    </>
  ),
  ext: (
    <>
      <path d="M13.5 5.5h5v5M18.5 5.5l-8 8" />
      <path d="M16.5 14v3.5a1.5 1.5 0 0 1-1.5 1.5H7a1.5 1.5 0 0 1-1.5-1.5V9.5A1.5 1.5 0 0 1 7 8h3.5" />
    </>
  ),
  server: (
    <>
      <rect x="4" y="4.5" width="16" height="6" rx="1.5" />
      <rect x="4" y="13.5" width="16" height="6" rx="1.5" />
      <path d="M7.5 7.5h.01M7.5 16.5h.01" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 7.5V12l3 2" />
    </>
  ),
} satisfies Record<string, ReactElement>

export type IconName = keyof typeof paths

/** Filled shapes (the start and stop glyphs) instead of strokes. */
const FILLED: ReadonlySet<IconName> = new Set(['play', 'stop'])

export function Icon({
  name,
  className,
  style,
  label,
}: {
  name: IconName
  className?: string
  style?: CSSProperties
  label?: string
}) {
  const filled = FILLED.has(name)
  return (
    <svg
      className={className ? `ic ${className}` : 'ic'}
      viewBox="0 0 24 24"
      style={filled ? { fill: 'currentColor', stroke: 'none', ...style } : style}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
    >
      {paths[name]}
    </svg>
  )
}

/**
 * The quarter-hour mark: an open dial with ticks and its first quarter lifted out in cobalt.
 * Up to 16 px it draws @quart/ui-tokens/brand/mark-16.svg (snapped to the pixel grid, 12 o'clock tick only),
 * above that brand/mark.svg. Same shapes as the brand files (test/brand-mark.test.ts).
 */
export function Mark({ size = 16 }: { size?: number }) {
  return (
    <svg viewBox="0 0 32 32" width={size} height={size} aria-hidden="true" focusable="false">
      {size <= 16 ? (
        <>
          <path d="M24 18A10 10 0 1 1 14 8" fill="none" stroke="var(--ink)" strokeWidth={4} />
          <path d="M13 8V14" fill="none" stroke="var(--ink)" strokeWidth={2} />
          <path d="M16 16V4A12 12 0 0 1 28 16Z" fill="var(--cobalt)" />
        </>
      ) : (
        <>
          <path d="M26.5 16.5A11 11 0 1 1 15.5 5.5" fill="none" stroke="var(--ink)" strokeWidth={3} />
          <path d="M15.5 27.5V24M4.5 16.5H8M14.5 5.5V9M26.5 17.5H23" fill="none" stroke="var(--ink)" strokeWidth={2} />
          <path d="M17 15V3A12 12 0 0 1 29 15Z" fill="var(--cobalt)" />
        </>
      )}
    </svg>
  )
}
