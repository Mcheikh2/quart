'use client';

/**
 * The 12-hour code (admin-screens.html "twofa", the code step; Plan 3C Task 4): a signed-in seller
 * whose session last passed its second factor more than 12 hours ago, or never, gives a code from
 * the authenticator or a backup code. Clerk checks it (second-factor reverification of the same
 * session), and the seller area opens. "Recommencer" signs out, back to the seller's log-in.
 */
import { t, type Locale } from '@quart/shared';
import { CodeStep } from '../../(auth)/CodeStep';
import { useFlows, useNavigate } from '../../(auth)/clerk-flows';
import { LogoutButton } from '../../(auth)/flow-ui';
import auth from '../../(auth)/auth.module.css';
import { cancelChallengeAction } from '../login/actions';

export function VerifyForm({ locale, email }: { locale: Locale; email: string }) {
  const flows = useFlows();
  const navigate = useNavigate();
  return (
    <CodeStep
      locale={locale}
      email={email}
      start="totp"
      seller
      submit={({ strategy, code }) => flows.seller.verify({ strategy: strategy === 'backup_code' ? 'backup_code' : 'totp', code })}
      onDone={() => navigate('/admin', { reload: true })}
      restart={
        <LogoutButton to="/admin/login" action={cancelChallengeAction} className={auth.inlineLink} formClassName={auth.inlineForm}>
          {t(locale, 'auth.code.restart')}
        </LogoutButton>
      }
    />
  );
}
