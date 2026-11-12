import type { ReactNode } from 'react';
import type { Locale } from '@quart/shared';
import { LangSwitch } from '../(auth)/LangSwitch';
import auth from '../(auth)/auth.module.css';
import { SellerBrand } from './SellerTag';
import a from './admin.module.css';

/**
 * The seller's sign-in pages (docs/design/admin-screens.html, "signin" and "twofa"): the same
 * family as the customer's, on frost, with the "Vendeur" tag beside the wordmark. The brand is not
 * a link: leaving mid-sign-in would only lose the step. Each sheet sets its own width (400 px, or
 * 600 px for the authenticator setup).
 */
export function SignInFrame({ locale, children }: { locale: Locale; children: ReactNode }) {
  return (
    <div className={auth.page}>
      <SellerBrand locale={locale} className={a.signInBrand} />
      <main className={a.main}>{children}</main>
      <LangSwitch locale={locale} className={auth.lang} />
    </div>
  );
}
