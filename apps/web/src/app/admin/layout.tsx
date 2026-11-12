import type { Metadata } from 'next';

/** Search engines stay out of the seller area. */
export const metadata: Metadata = { robots: { index: false, follow: false } };

/**
 * The seller area's root (/admin). It has no customer shell: the sign-in pages draw their own
 * frame (SignInFrame) with the "Vendeur" tag beside the wordmark, and the signed-in pages get
 * the seller's top bar (Task 11). Nothing here checks who is signing in: each page does, and each
 * server action does as its first statement (`requireAdmin`, or the challenge for the sign-in
 * steps), because a layout's check never covers an action posted to directly.
 */
export default function AdminLayout({ children }: { children: React.ReactNode }) {
  return children;
}
