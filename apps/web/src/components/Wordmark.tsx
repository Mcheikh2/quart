import { cx } from './cx';
import s from './Wordmark.module.css';

/*
 * The approved mark A and its wordmark, inlined from @quart/ui-tokens/brand (wordmark.svg and
 * mark-mono.svg; a test checks the paths still match the files). Inline rather than an <img> so
 * the page's colours apply: the dial and the letters take the text colour, the quarter cobalt.
 */

/** The dial: its ring (3 units), the four hour marks (2 units) and the lifted quarter. */
const RING = 'M26.5 16.5A11 11 0 1 1 15.5 5.5';
const MARKS = 'M15.5 27.5V24M4.5 16.5H8M14.5 5.5V9M26.5 17.5H23';
const QUARTER = 'M17 15V3A12 12 0 0 1 29 15Z';

/** "quart" in Instrument Sans Semibold at 88 % width, outlined (q, u, a, r, t). */
const LETTERS = [
  'M52.89 29L52.89 20.24L53.25 20.32Q52.94 21.83 51.72 22.69Q50.51 23.54 48.88 23.54Q47.23 23.54 46.01 22.66Q44.79 21.78 44.15 20.14Q43.51 18.5 43.51 16.23Q43.51 13.91 44.19 12.23Q44.88 10.55 46.12 9.61Q47.37 8.67 49.08 8.67Q50.73 8.67 51.88 9.57Q53.03 10.46 53.25 12.09L53.03 12.14L53.03 8.98L56.27 8.98L56.27 29ZM50 20.8Q51.4 20.8 52.2 19.61Q53 18.42 53 16.12Q53 13.77 52.2 12.62Q51.4 11.47 50 11.47Q48.57 11.47 47.78 12.65Q46.98 13.82 46.98 16.15Q46.98 18.47 47.76 19.63Q48.55 20.8 50 20.8Z',
  'M62.54 23.54Q61.33 23.54 60.44 23.02Q59.54 22.5 59.07 21.57Q58.59 20.63 58.59 19.37L58.59 8.98L61.95 8.98L61.95 18.67Q61.95 19.7 62.45 20.25Q62.96 20.8 63.88 20.8Q64.75 20.8 65.38 20.36Q66.01 19.93 66.37 19.19Q66.74 18.44 66.74 17.55L67.13 20.35Q66.54 21.83 65.35 22.69Q64.16 23.54 62.54 23.54ZM66.91 23.26L66.91 20.26L66.74 20.26L66.74 8.98L70.13 8.98L70.13 23.26Z',
  'M79.83 23.26Q79.69 22.73 79.6 22.1Q79.52 21.47 79.52 20.63L79.41 20.63L79.41 13.32Q79.41 12.26 78.92 11.75Q78.43 11.25 77.45 11.25Q76.41 11.25 75.85 11.77Q75.29 12.28 75.21 13.21L72.1 13.21Q72.21 11.22 73.67 9.96Q75.12 8.7 77.62 8.7Q80.11 8.7 81.41 9.92Q82.71 11.14 82.71 13.46L82.71 20.63Q82.71 21.27 82.8 21.93Q82.88 22.59 83.05 23.26ZM75.63 23.54Q73.86 23.54 72.8 22.52Q71.74 21.5 71.74 19.76Q71.74 18 72.81 16.9Q73.89 15.81 76.08 15.17L80.11 13.91L80.11 16.29L77.2 17.07Q76.1 17.44 75.59 17.98Q75.07 18.53 75.07 19.4Q75.07 20.15 75.54 20.57Q76.02 20.99 76.83 20.99Q77.95 20.99 78.68 20.38Q79.41 19.76 79.41 18.81L79.74 20.77Q79.27 22.17 78.2 22.85Q77.14 23.54 75.63 23.54Z',
  'M85.04 23.26L85.04 8.98L88.29 8.98L88.29 12.37L88.4 12.37L88.4 23.26ZM88.4 15.28L87.98 12.42Q88.46 10.52 89.48 9.61Q90.5 8.7 91.9 8.7Q92.35 8.7 92.6 8.78L92.6 12.03Q92.49 12 92.28 11.99Q92.07 11.98 91.76 11.98Q90.11 11.98 89.26 12.77Q88.4 13.57 88.4 15.28Z',
  'M99.59 23.54Q97.27 23.54 96.16 22.42Q95.05 21.3 95.05 19.12L95.05 6.01L98.44 4.64L98.44 19.14Q98.44 19.98 98.9 20.42Q99.37 20.85 100.37 20.85Q100.77 20.85 101.07 20.8Q101.38 20.74 101.66 20.6L101.66 23.2Q101.35 23.37 100.81 23.46Q100.26 23.54 99.59 23.54ZM92.73 11.64L92.73 8.98L101.63 8.98L101.63 11.64Z',
];

/** The wordmark's viewBox: the 32-unit mark plus the letters. */
const WORD_W = 102.5;
const WORD_H = 32;

/** The dial, in the text colour; the quarter in cobalt, or in the text colour for `mono`. */
function Dial({ mono }: { mono: boolean }) {
  return (
    <>
      <path className={s.line} d={RING} fill="none" strokeWidth={3} />
      <path className={s.line} d={MARKS} fill="none" strokeWidth={2} />
      <path className={mono ? s.ink : s.quarter} d={QUARTER} />
    </>
  );
}

/**
 * The wordmark (mark and "quart"), named "Quart" for assistive tech. `height` in px; the width
 * follows the file's proportions. 24 px in the top bar, 28 px above the sign-in sheets.
 */
export function Wordmark({ height = 24, className }: { height?: number; className?: string }) {
  return (
    <svg
      className={cx(s.svg, className)}
      viewBox={`0 0 ${WORD_W} ${WORD_H}`}
      width={(height * WORD_W) / WORD_H}
      height={height}
      role="img"
      aria-label="Quart"
      focusable="false"
    >
      <Dial mono={false} />
      {LETTERS.map((d) => (
        <path key={d} className={s.ink} d={d} />
      ))}
    </svg>
  );
}

/** The mark alone in one colour (mark-mono.svg), named "Quart". `size` in px. */
export function MarkMono({ size = 32, className }: { size?: number; className?: string }) {
  return (
    <svg
      className={cx(s.svg, className)}
      viewBox="0 0 32 32"
      width={size}
      height={size}
      role="img"
      aria-label="Quart"
      focusable="false"
    >
      <Dial mono />
    </svg>
  );
}
