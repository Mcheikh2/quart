import { t, type Locale } from '@quart/shared';
import { Wordmark } from '@/components/Wordmark';
import { cx } from '@/components/cx';
import a from './admin.module.css';

/** "Vendeur" / "Seller": beside the wordmark on every seller screen, never on a customer one. */
export function SellerTag({ locale, className }: { locale: Locale; className?: string }) {
  return <span className={cx(a.tag, className)}>{t(locale, 'admin.tag')}</span>;
}

/** The wordmark and the tag, as they sit above the sign-in sheets (28 px) or in a top bar. */
export function SellerBrand({ locale, height = 28, className }: { locale: Locale; height?: number; className?: string }) {
  return (
    <div className={cx(a.brand, className)}>
      <Wordmark height={height} />
      <SellerTag locale={locale} />
    </div>
  );
}
