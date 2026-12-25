import { useRef, useState } from 'react'
import { t } from '@quart/shared'
import type { AppView } from '../bridge'
import { cx, useDismiss } from '../hooks'
import { initials } from '../view'
import { Icon, Mark } from './Icon'
import k from './kit.module.css'
import s from './Window.module.css'
import { quart } from '../runtime'

/**
 * The window's own title bar (the window has no system frame): the wordmark, the account button
 * once signed in, and minimize / close on Windows. On macOS the system draws the traffic lights.
 */
/** What the title bar reads: also given on its own when the app couldn't start. */
export type TitleBarView = Pick<AppView, 'locale' | 'platform' | 'signedIn' | 'user' | 'company' | 'timer'>

export function TitleBar({ view }: { view: TitleBarView }) {
  const locale = view.locale
  const mac = view.platform === 'macos'
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  useDismiss(open, [button, menu], () => setOpen(false))
  const running = view.timer.status === 'running'

  const logOut = () => {
    setOpen(false)
    void quart().signOut()
  }

  return (
    <>
      <div className={cx(s.bar, mac && s.mac)} data-tauri-drag-region="deep">
        {mac && <span className={s.lights} aria-hidden="true" />}
        <span className={s.logo}>
          <Mark />
          quart
        </span>
        <span className={s.sp} />
        {view.signedIn && view.user && (
          <button
            ref={button}
            type="button"
            className={s.av}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label={t(locale, 'shell.account')}
            title={view.user.name}
            onClick={() => setOpen((o) => !o)}
          >
            {initials(view.user.name)}
          </button>
        )}
        {!mac && (
          <>
            <button
              type="button"
              className={s.wc}
              aria-label={t(locale, 'desktop.window.minimize')}
              title={t(locale, 'desktop.window.minimize')}
              onClick={() => void quart().windowControl('minimize')}
            >
              <Icon name="min" />
            </button>
            <button
              type="button"
              className={s.wc}
              aria-label={t(locale, 'desktop.window.close')}
              title={t(locale, 'desktop.window.close')}
              onClick={() => void quart().windowControl('close')}
            >
              <Icon name="x" />
            </button>
          </>
        )}
      </div>
      {open && view.user && (
        <div ref={menu} className={cx(k.pop, s.menu)} role="menu" aria-label={t(locale, 'shell.account')}>
          <div className={s.acct}>
            <b>{view.user.name}</b>
            <span>{view.user.email}</span>
            {view.company && <span>{view.company.name}</span>}
          </div>
          <hr />
          <button
            type="button"
            role="menuitem"
            className={k.opt}
            onClick={() => {
              setOpen(false)
              void quart().openWebDashboard()
            }}
            autoFocus
          >
            <Icon name="ext" />
            {t(locale, 'desktop.account.openWeb')}
          </button>
          <button type="button" role="menuitem" className={k.opt} onClick={logOut}>
            <Icon name="out" />
            {t(locale, 'shell.logout')}
          </button>
          {running && <p className={s.note}>{t(locale, 'desktop.account.logoutNote')}</p>}
        </div>
      )}
    </>
  )
}
