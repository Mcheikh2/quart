'use client';

import { createContext, useContext, useState, useTransition, type ReactNode } from 'react';
import { t, type Locale } from '@quart/shared';
import { Button } from '@/components/Button';
import { Field } from '@/components/Field';
import { Icon } from '@/components/Icon';
import { Segmented } from '@/components/Segmented';
import { Sheet } from '@/components/Sheet';
import { cx } from '@/components/cx';
import { FormProblem } from '../ActionForm';
import type { MessageLink } from '../action';
import { inviteAction, reissueInviteAction, type InviteResult } from './actions';
import ui from '../ui.module.css';
import s from './team.module.css';

interface InviteState {
  result: InviteResult | null;
  pending: boolean;
  invite: (form: FormData) => void;
  reissue: (inviteId: string) => void;
}

const Ctx = createContext<InviteState | null>(null);

/**
 * Holds the last invitation link so the panel on the right can show it, whether it came from the
 * form or from a pending row's "New link" button. The link is only ever in this state: the
 * server keeps a hash.
 */
export function InviteProvider({ children }: { children: ReactNode }) {
  const [result, setResult] = useState<InviteResult | null>(null);
  const [pending, start] = useTransition();
  const state: InviteState = {
    result,
    pending,
    invite: (form) =>
      start(async () => {
        setResult(await inviteAction(form));
      }),
    reissue: (id) =>
      start(async () => {
        setResult(await reissueInviteAction(id));
      }),
  };
  return <Ctx.Provider value={state}>{children}</Ctx.Provider>;
}

function useInvite(): InviteState {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('InviteProvider is missing');
  return ctx;
}

const ROLE_OPTIONS = ['employee', 'manager', 'admin'] as const;
type InviteRole = (typeof ROLE_OPTIONS)[number];
const HINTS = {
  employee: 'team.invite.hintEmployee',
  manager: 'team.invite.hintManager',
  admin: 'team.invite.hintAdmin',
} as const;

/** The sentence with the address in bold: the template holds a NUL where the address goes. */
function withBold(template: string, email: string): ReactNode[] {
  return template
    .split('\u0000')
    .flatMap((piece, i, all) => (i < all.length - 1 ? [piece, <b key={i}>{email}</b>] : [piece]));
}

/**
 * A refusal with its link to the seller in place (the seat limit's "contactez-nous"). The action
 * built the sentence around those words, so they stand in it once; without a link, the sentence.
 */
function withLink(message: string, link: MessageLink | undefined): ReactNode {
  const at = link ? message.indexOf(link.text) : -1;
  if (!link || at < 0) return message;
  return (
    <>
      {message.slice(0, at)}
      <a href={link.href}>{link.text}</a>
      {message.slice(at + link.text.length)}
    </>
  );
}

/**
 * "Inviter une personne" (the customer frame of admin-screens.html): a sheet with the address, the
 * role switch and its hint, then any refusal the action returns (the seat limit's place, above the
 * button, the address and role kept), then the one cobalt action. A new link shows in a second
 * sheet under it.
 */
export function InvitePanel({ locale }: { locale: Locale }) {
  const { result, pending, invite } = useInvite();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<InviteRole>('employee');
  const [copied, setCopied] = useState(false);
  // A sent invitation frees the address field for the next one.
  const [seen, setSeen] = useState(result);
  if (seen !== result) {
    setSeen(result);
    if (result?.ok && !result.reissued) setEmail('');
  }
  const refusal = result && !result.ok ? result : null;
  const error = refusal?.error;
  const done = result?.ok ? result : null;

  return (
    <>
      <Sheet aria-labelledby="invite-title">
        <header className={ui.sheetHead}>
          <h2 className={ui.sheetTitle} id="invite-title">
            {t(locale, 'team.invite.title')}
          </h2>
        </header>
        <form
          className={cx(ui.pad, s.inviteForm)}
          noValidate
          // Not <form action>: React would reset the role switch after sending.
          onSubmit={(e) => {
            e.preventDefault();
            setCopied(false);
            invite(new FormData(e.currentTarget));
          }}
        >
          <Field
            id="invite-email"
            name="email"
            type="email"
            label={t(locale, 'team.invite.email')}
            autoComplete="off"
            placeholder={t(locale, 'team.invite.emailPlaceholder')}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? 'invite-error' : undefined}
          />
          <div className={s.group}>
            <span className={s.groupLabel}>{t(locale, 'team.invite.role')}</span>
            <Segmented
              label={t(locale, 'team.invite.role')}
              name="role"
              value={role}
              onChange={(r) => setRole(r as InviteRole)}
              items={ROLE_OPTIONS.map((r) => ({ value: r, label: t(locale, `role.${r}`) }))}
            />
            <p className={s.hint}>{t(locale, HINTS[role])}</p>
          </div>
          {refusal ? <FormProblem id="invite-error">{withLink(refusal.error, refusal.contact)}</FormProblem> : null}
          <Button className={s.send} variant="primary" type="submit" disabled={pending}>
            {t(locale, 'team.invite.submit')}
          </Button>
        </form>
      </Sheet>

      {done ? (
        <Sheet as="div" className={s.done} aria-live="polite">
          <p className={s.doneLine}>
            <Icon name="check" />
            <span>
              {withBold(
                t(locale, done.reissued ? 'team.invite.recreated' : 'team.invite.created', {
                  email: '\u0000',
                }),
                done.email,
              )}
            </span>
          </p>
          <p className={s.note}>{t(locale, 'team.invite.note', { days: done.days })}</p>
          <Field
            className={s.link}
            label={t(locale, 'team.invite.linkLabel')}
            labelHidden
            readOnly
            value={done.url}
            onFocus={(e) => e.currentTarget.select()}
          />
          <div>
            <Button
              variant="secondary"
              icon={copied ? 'check' : undefined}
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(done.url);
                  setCopied(true);
                } catch {
                  // No clipboard access: the field above is selectable.
                }
              }}
            >
              {t(locale, copied ? 'team.invite.copied' : 'team.invite.copy')}
            </Button>
          </div>
        </Sheet>
      ) : null}
    </>
  );
}

/** "New link" on a pending invitation: issues a fresh link and shows it in the panel. */
export function ResendButton({
  inviteId,
  label,
  title,
}: {
  inviteId: string;
  label: string;
  title: string;
}) {
  const { reissue, pending } = useInvite();
  return (
    <Button
      variant="ghost"
      size="sm"
      className={s.rowAction}
      title={title}
      disabled={pending}
      onClick={() => reissue(inviteId)}
    >
      {label}
    </Button>
  );
}
