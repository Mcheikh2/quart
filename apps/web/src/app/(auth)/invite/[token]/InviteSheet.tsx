import type { ReactNode } from 'react';
import { t, type Locale, type MessageKey } from '@quart/shared';
import { Sheet } from '@/components/Sheet';
import type { Role } from '@/server/role-rules';
import { bold } from '../../fields';
import s from '../../auth.module.css';

/**
 * A valid invitation's sheet: who invites, to which company, the address and the role, then the
 * page's form (`children`) and the trust line. The invite link and the pending invitation of a
 * signed-in account (`/finish`) share it.
 */
export function InviteSheet({
  locale,
  inviter,
  company,
  email,
  role,
  children,
}: {
  locale: Locale;
  inviter: string;
  company: string;
  email: string;
  role: Role;
  children: ReactNode;
}) {
  const lede = t(locale, 'auth.invite.lede', { inviter: '{inviter}', company: '{company}' });
  return (
    <Sheet as="div" className={s.sheet}>
      <h1 className={s.title}>{t(locale, 'auth.invite.title')}</h1>
      <p className={s.lede}>{bold(lede, { inviter, company })}</p>
      <dl className={s.facts}>
        <div>
          <dt>{t(locale, 'auth.invite.email')}</dt>
          <dd>{email}</dd>
        </div>
        <div>
          <dt>{t(locale, 'auth.invite.role')}</dt>
          <dd>{t(locale, `role.${role}` as MessageKey)}</dd>
        </div>
      </dl>
      {children}
      <p className={s.fine}>{t(locale, 'auth.invite.trust')}</p>
    </Sheet>
  );
}
