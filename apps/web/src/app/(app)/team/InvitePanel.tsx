'use client';

import { createContext, useContext, useState, useTransition, type ReactNode } from 'react';
import { t, type Locale } from '@quart/shared';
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
  const error = result && !result.ok ? result.error : undefined;
  const done = result?.ok ? result : null;

  return (
    <>
      <div className={ui.panel}>
        <form
          noValidate
          // Not <form action>: React would reset the controlled role radios after sending.
          onSubmit={(e) => {
            e.preventDefault();
            setCopied(false);
            invite(new FormData(e.currentTarget));
          }}
        >
          <div className={ui.field}>
            <label className={ui.lbl} htmlFor="invite-email">
              {t(locale, 'team.invite.email')}
            </label>
            <input
              id="invite-email"
              name="email"
              type="email"
              className={ui.inp}
              autoComplete="off"
              placeholder={t(locale, 'team.invite.emailPlaceholder')}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'invite-error' : undefined}
            />
          </div>
          <div className={ui.field} role="radiogroup" aria-labelledby="invite-role">
            <span className={ui.lbl} id="invite-role">
              {t(locale, 'team.invite.role')}
            </span>
            <div className={`${ui.switch} ${ui.full}`}>
              {ROLE_OPTIONS.map((r) => (
                <label key={r}>
                  <input
                    type="radio"
                    name="role"
                    value={r}
                    checked={role === r}
                    onChange={() => setRole(r)}
                  />
                  {t(locale, `role.${r}`)}
                </label>
              ))}
            </div>
            <p className={ui.hint}>{t(locale, HINTS[role])}</p>
          </div>
          {error ? (
            <p className={ui.err} id="invite-error" role="alert">
              {error}
            </p>
          ) : null}
          <button className={`${ui.btn} ${ui.lg} ${ui.block}`} type="submit" disabled={pending}>
            {t(locale, 'team.invite.submit')}
          </button>
        </form>
      </div>

      {done ? (
        <div className={`${ui.panel} ${s.done}`} aria-live="polite">
          <p>
            {withBold(
              t(locale, done.reissued ? 'team.invite.recreated' : 'team.invite.created', {
                email: '\u0000',
              }),
              done.email,
            )}
          </p>
          <small>{t(locale, 'team.invite.note', { days: done.days })}</small>
          <div className={s.copy}>
            <input
              className={`${ui.inp} ${ui.sm}`}
              readOnly
              value={done.url}
              aria-label={t(locale, 'team.invite.linkLabel')}
              onFocus={(e) => e.currentTarget.select()}
            />
            <button
              type="button"
              className={ui.btn}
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
            </button>
          </div>
        </div>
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
    <button
      type="button"
      className={ui.quiet}
      title={title}
      disabled={pending}
      onClick={() => reissue(inviteId)}
    >
      {label}
    </button>
  );
}
