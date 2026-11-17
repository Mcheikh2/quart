import { useState, type ReactNode } from 'react'
import { t, type Locale } from '@quart/shared'
import type { AppNotice, AppView, NoticeKind } from '../../../shared/bridge'
import { Icon, type IconName } from '../components/Icon'
import k from '../components/kit.module.css'
import { cx } from '../hooks'
import { isDismissible, noticeTone, orderNotices } from '../view'
import s from './Notices.module.css'
import { quart } from '../runtime'

const ICON: Record<NoticeKind, IconName> = {
  company_suspended: 'ban',
  company_read_only: 'lock',
  mac_permissions: 'alert',
  outbox_corrupt: 'alert',
  stop_rejected: 'alert',
  dropped: 'alert',
  signed_out: 'out',
  other_device: 'devices',
  capture_failed: 'image',
  account_busy: 'hour',
  account_incomplete: 'alert',
  entry_reconciled: 'alert',
  running_adopted: 'alert',
}

/** The seller's address, set apart like a link (it can be selected and copied). */
export function WithContact({ text, contact }: { text: string; contact: string }): ReactNode {
  const at = contact ? text.indexOf(contact) : -1
  if (at === -1) return text
  return (
    <>
      {text.slice(0, at)}
      <span className={k.link}>{contact}</span>
      {text.slice(at + contact.length)}
    </>
  )
}

/** "3 changes refused": the figure in number style. */
function Title({ text }: { text: string }) {
  const m = /^(\d+)(.*)$/s.exec(text)
  if (!m) return <b>{text}</b>
  return (
    <b>
      <span className={k.n}>{m[1]}</span>
      {m[2]}
    </b>
  )
}

function Notice({ notice, locale, contact }: { notice: AppNotice; locale: Locale; contact: string }) {
  const tone = noticeTone(notice.kind)
  const dismissible = isDismissible(notice.kind)
  const serious = tone === 'attn' || tone === 'susp'
  return (
    <div className={cx(s.ntc, tone !== 'neutral' && s[tone], !dismissible && s.nox)} role={serious ? 'alert' : 'status'}>
      <Icon name={ICON[notice.kind]} />
      <div>
        <Title text={notice.title} />
        <p>
          <WithContact text={notice.text} contact={contact} />
        </p>
        {notice.action && (
          <div className={s.act}>
            <button type="button" className={cx(k.btn, k.pri, k.sm)} onClick={() => void quart().runNoticeAction(notice.id)}>
              <Icon name="ext" />
              {notice.action}
            </button>
          </div>
        )}
      </div>
      {dismissible && (
        <button
          type="button"
          className={s.x}
          aria-label={t(locale, 'desktop.notice.dismiss')}
          title={t(locale, 'desktop.notice.dismiss')}
          onClick={() => void quart().dismissNotice(notice.id)}
        >
          <Icon name="x" />
        </button>
      )}
    </div>
  )
}

/**
 * The notices, most serious first. One is shown in full; the others fold into one counted line
 * that opens on click, so the timer's Start / Stop stays on screen.
 */
export function Notices({ view, inline = false }: { view: AppView; inline?: boolean }) {
  const [open, setOpen] = useState(false)
  const { top, rest } = orderNotices(view.notices)
  if (!top) return null
  const locale = view.locale
  const more = t(locale, rest.length === 1 ? 'desktop.notice.more.one' : 'desktop.notice.more.many', { count: rest.length })
  return (
    <div className={cx(s.ntcs, inline && s.inline)}>
      <Notice notice={top} locale={locale} contact={view.sellerContact} />
      {rest.length > 0 && (
        // Its text is its accessible name: "2 autres avis, Capture manquée, Suivi sur…" (the badge is
        // read through the hidden phrase, the titles as shown).
        <button type="button" className={cx(s.ntc, s.min)} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <span className={s.cnt} aria-hidden="true">
            {rest.length}
          </span>
          <span className={k.srOnly}>{`${more}, `}</span>
          <b className={s.tx}>{rest.map((n) => n.title).join(', ')}</b>
          <span className={s.ctl}>
            <Icon name={open ? 'up' : 'chev'} />
          </span>
        </button>
      )}
      {open && rest.map((n) => <Notice key={n.id} notice={n} locale={locale} contact={view.sellerContact} />)}
    </div>
  )
}
