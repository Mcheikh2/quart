/**
 * The Graduation design tokens (docs/design/rebrand),
 * as typed values. `src/tokens.css` declares the same values as CSS custom properties on `:root`;
 * a test keeps the two in step. Light only.
 */
export const tokens = {
  color: {
    paper: '#FFFFFF',
    frost: '#F2F4F7',
    rule: '#E2E6EC',
    rule2: '#C9D0DA',
    steel: '#5B6577',
    ink: '#131A26',
    cobalt: '#2340F0',
    'cobalt-d': '#1A31C9',
    /** Cobalt on dark surfaces: the dark favicon and the dark tray icons, where #2340F0 is too dim. */
    'cobalt-on-dark': '#5C74FF',
    wash: '#EDF0FE',
    verm: '#C2410C',
    'verm-w': '#FDF0E8',
    idle: '#8C96A8',
  },
  /** Status pill tints: background and text. */
  pill: {
    work: { bg: '#EDF0FE', fg: '#1A31C9' },
    idle: { bg: '#EEF0F3', fg: '#4A5466' },
    late: { bg: '#FDF0E8', fg: '#A5370A' },
    off: { bg: '#FFFFFF', fg: '#5B6577' },
    stop: { bg: '#E6E9EE', fg: '#131A26' },
    trial: { bg: '#EDF0FE', fg: '#1A31C9' },
    active: { bg: '#E9F4EE', fg: '#1D6B45' },
    ro: { bg: '#FFF4D6', fg: '#7A5300' },
    susp: { bg: '#FDF0E8', fg: '#A5370A' },
  },
  /** font-stretch: numbers, the desktop timer, the wordmark. */
  width: { num: '82%', timer: '78%', logo: '88%' },
  radius: { bar: '2px', tag: '4px', ctl: '6px', sheet: '10px' },
  space: { row: '56px', ctl: '32px', gutter: '24px' },
  shadow: {
    /** Toasts and menus (directions.html §A). */
    float: '0 12px 28px -10px rgba(19, 26, 38, 0.45)',
    /** Sheets and popovers over a window: the idle prompt, pickers (desktop-screens.html). */
    sheet: '0 0 0 1px #E2E6EC, 0 16px 40px -8px rgba(19, 26, 38, 0.28)',
  },
  font: { sans: '"Instrument Sans", system-ui, sans-serif' },
} as const;

export type Tokens = typeof tokens;

/** The CSS custom properties (without the leading `--`) that `tokens.css` declares for `t`. */
export function cssVars(t: Tokens): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(t.color)) out[name] = value;
  for (const [tone, { bg, fg }] of Object.entries(t.pill)) {
    out[`pill-${tone}-bg`] = bg;
    out[`pill-${tone}-fg`] = fg;
  }
  for (const [name, value] of Object.entries(t.width)) out[`w-${name}`] = value;
  for (const [name, value] of Object.entries(t.radius)) out[`r-${name}`] = value;
  for (const [name, value] of Object.entries(t.space)) out[name] = value;
  for (const [name, value] of Object.entries(t.shadow)) out[`shadow-${name}`] = value;
  for (const [name, value] of Object.entries(t.font)) out[`font-${name}`] = value;
  return out;
}
