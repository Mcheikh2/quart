import { Archivo } from 'next/font/google';

/** Archivo with its width axis, as `--font-archivo`: the root layout and global-error use it. */
export const archivo = Archivo({
  variable: '--font-archivo',
  subsets: ['latin'],
  axes: ['wdth'],
});
