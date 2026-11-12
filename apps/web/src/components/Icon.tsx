import type { ReactElement } from 'react';
import { cx } from './cx';
import s from './Icon.module.css';

/**
 * Two kinds of drawing, as in docs/design/rebrand/directions.html §A:
 * - status glyphs (dot, half, triangle, slash-circle, square): small filled shapes at their own
 *   size (8 to 10 px), each in its status colour. With a label they say a status without colour.
 * - line icons: a 24 px grid, 1.75 stroke in the current text colour, shown at 16 px.
 */
interface Drawing {
  kind: 'glyph' | 'line';
  /** viewBox width and height; a glyph is drawn 1 unit = 1 px. */
  box: readonly [number, number];
  body: ReactElement;
}

const glyph = (w: number, h: number, body: ReactElement): Drawing => ({ kind: 'glyph', box: [w, h], body });
const line = (body: ReactElement): Drawing => ({ kind: 'line', box: [24, 24], body });

const ring = <circle cx="4.5" cy="4.5" r="3.75" fill="none" stroke="currentColor" strokeWidth="1.5" />;

const DRAWINGS = {
  /** Working: a filled dot. */
  dot: glyph(9, 9, <circle cx="4.5" cy="4.5" r="4.5" />),
  /** Not started / idle: a ring, half filled. */
  half: glyph(
    9,
    9,
    <>
      {ring}
      <path d="M4.5 0a4.5 4.5 0 0 0 0 9z" />
    </>,
  ),
  /** Late: a triangle. */
  triangle: glyph(10, 9, <path d="M5 0l5 9H0z" />),
  /** Off: a ring crossed by a bar. */
  'slash-circle': glyph(
    9,
    9,
    <>
      {ring}
      <rect x="2" y="3.75" width="5" height="1.5" />
    </>,
  ),
  /** Stopped: a square. */
  square: glyph(8, 8, <rect width="8" height="8" rx="1.5" />),

  hourglass: line(<path d="M7 4.5h10M7 19.5h10M8 4.5c0 4 8 4.5 8 7.5s-8 3.5-8 7.5M16 4.5c0 4-8 4.5-8 7.5s8 3.5 8 7.5" />),
  check: line(<path d="M5 12.5l4.5 4.5L19 7.5" />),
  lock: line(
    <>
      <rect x="5.5" y="10.5" width="13" height="9" rx="2" />
      <path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" />
    </>,
  ),
  'no-entry': line(
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M6.5 6.5l11 11" />
    </>,
  ),
  'chevron-down': line(<path d="M7 10l5 5 5-5" />),
  'chevron-up': line(<path d="M7 14l5-5 5 5" />),
  'chevron-left': line(<path d="M14 6l-6 6 6 6" />),
  'chevron-right': line(<path d="M10 6l6 6-6 6" />),
  search: line(
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="M16 16l4 4" />
    </>,
  ),
  x: line(<path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />),
  download: line(<path d="M12 4.5v11M7.5 11l4.5 4.5 4.5-4.5M5 19.5h14" />),
  undo: line(<path d="M9.5 14.5L5 10l4.5-4.5M5 10h9.5a4.5 4.5 0 0 1 0 9H11" />),
  /** Archive (a project, a task): a box under its lid. */
  archive: line(
    <>
      <rect x="4" y="4.5" width="16" height="4.5" rx="1" />
      <path d="M5.5 9v9.5a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1V9M10 12.5h4" />
    </>,
  ),
  /** An invitation not accepted yet. */
  mail: line(
    <>
      <rect x="3.5" y="5.5" width="17" height="13" rx="2" />
      <path d="M4 7l8 6 8-6" />
    </>,
  ),
  plus: line(<path d="M12 5.5v13M5.5 12h13" />),
  /** Log out: a door frame, and an arrow leaving it. */
  'sign-out': line(<path d="M14 4.5H7a1.5 1.5 0 0 0-1.5 1.5v12A1.5 1.5 0 0 0 7 19.5h7M11 12h9M17 9l3 3-3 3" />),
  /** A password, a backup code. */
  key: line(
    <>
      <circle cx="8" cy="15" r="3.5" />
      <path d="M10.5 12.5l8-8M15.5 7.5l2.5 2.5M17 6l2 2" />
    </>,
  ),
  /** Show a hidden value. */
  eye: line(
    <>
      <path d="M3 12s3.3-6 9-6 9 6 9 6-3.3 6-9 6-9-6-9-6z" />
      <circle cx="12" cy="12" r="2.5" />
    </>,
  ),
  /** Hide it again. */
  'eye-off': line(
    <>
      <path d="M4 4l16 16" />
      <path d="M9.9 6.3A9 9 0 0 1 12 6c5.7 0 9 6 9 6a15 15 0 0 1-2.6 3.3M6.5 7.9A15 15 0 0 0 3 12s3.3 6 9 6a8.6 8.6 0 0 0 3.6-.8" />
      <path d="M10.2 10.3a2.5 2.5 0 0 0 3.5 3.5" />
    </>,
  ),
  copy: line(
    <>
      <rect x="8.5" y="8.5" width="11" height="11" rx="2" />
      <path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5" />
    </>,
  ),
  /** The authenticator app, on a phone. */
  phone: line(
    <>
      <rect x="7" y="3.5" width="10" height="17" rx="2" />
      <path d="M11 17.5h2" />
    </>,
  ),
  /** Other people: an invitation, someone else's company. */
  users: line(
    <>
      <circle cx="9" cy="9" r="3.2" />
      <path d="M3.5 19c.6-3 2.8-4.6 5.5-4.6s4.9 1.6 5.5 4.6" />
      <path d="M15.5 6.3a3 3 0 0 1 0 5.6M17.5 14.7c1.5.6 2.6 2 3 4.3" />
    </>,
  ),
} satisfies Record<string, Drawing>;

export type IconName = keyof typeof DRAWINGS;

/**
 * One icon of the set, as inline SVG with `data-icon` set to its name. Decorative (hidden from
 * assistive tech) unless a `label` is given. Size it with CSS (`width`/`height`) through
 * `className`; the default is the drawing's own size.
 */
export function Icon({ name, label, className }: { name: IconName; label?: string; className?: string }) {
  const { kind, box, body } = DRAWINGS[name];
  const [w, h] = box;
  const size = kind === 'line' ? { width: 16, height: 16 } : { width: w, height: h };
  return (
    <svg
      className={cx(s.icon, kind === 'line' ? s.line : s.glyph, className)}
      data-icon={name}
      data-kind={kind}
      viewBox={`0 0 ${w} ${h}`}
      {...size}
      strokeWidth={kind === 'line' ? 1.75 : undefined}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
    >
      {body}
    </svg>
  );
}
