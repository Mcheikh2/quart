import { useEffect, useRef, useState, type FormEvent } from 'react'
import { t } from '@quart/shared'
import type { AppView, BridgeErrorCode } from '../bridge'
import { Icon, type IconName } from '../components/Icon'
import k from '../components/kit.module.css'
import { cx } from '../hooks'
import { Notices, WithContact } from './Notices'
import s from './SignIn.module.css'
import { quart, showsDevControls } from '../runtime'

interface SignInError {
  code: BridgeErrorCode | undefined
  text: string
}

/** Nobody's fault and nothing at risk (offline): neutral. The rest needs the person. */
function errorStyle(code: BridgeErrorCode | undefined): { tone: string; icon: IconName } {
  if (code === 'offline') return { tone: k.neu!, icon: 'cloudOff' }
  if (code === 'suspended') return { tone: k.err!, icon: 'ban' }
  return { tone: k.err!, icon: 'alert' }
}

/**
 * Signed out. "Se connecter" starts the sign-in, which happens in the person's own browser: this
 * window never asks for credentials or sees a key, and says where to go on meanwhile. Nothing is
 * recorded while the timer is stopped, and the lede says so first. Development builds keep
 * "Avancé", the server address; a packaged build has one fixed server and none of that code.
 */
export function SignIn({ view }: { view: AppView }) {
  const locale = view.locale
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<SignInError | null>(null)
  const [advOpen, setAdvOpen] = useState(false)
  const [server, setServer] = useState(view.serverUrl)
  const [serverError, setServerError] = useState<string | null>(null)
  /** The first button: "Se connecter", or "Open the page again" while the browser has the sign-in. */
  const firstRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (view.browserSignIn || !busy) firstRef.current?.focus()
    // When the screen opens, turns to the browser, or comes back from it.
  }, [view.browserSignIn, busy])

  // Saved elsewhere (reset, another window): the field follows.
  useEffect(() => setServer(view.serverUrl), [view.serverUrl])

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    setError(null)
    setBusy(true)
    try {
      if (import.meta.env.DEV && advOpen && server.trim() !== view.serverUrl) {
        const r = await quart().setServerUrl(server.trim() === '' ? null : server)
        if (!r.ok) {
          setServerError(r.error)
          return
        }
      }
      const r = await quart().signIn()
      // A closed sign-in is no error.
      if (!r.ok && r.code !== 'cancelled') setError({ code: r.code, text: r.error })
    } catch {
      setError({ code: 'generic', text: t(locale, 'auth.generic') })
    } finally {
      setBusy(false)
    }
  }

  const waiting = view.browserSignIn
  const quiet = (waiting || !advOpen) && view.persistentSession && view.notices.length === 0
  const style = error ? errorStyle(error.code) : null

  return (
    <div className={cx(s.si, quiet ? s.mid : view.notices.length > 0 ? s.withNotice : s.top)}>
      <Notices view={view} inline />
      <div role="status">
        <h2>{t(locale, waiting ? 'desktop.signIn.browserTitle' : 'auth.login.title')}</h2>
        <p className={s.lede}>{t(locale, waiting ? 'desktop.signIn.browserLede' : 'desktop.signIn.lede')}</p>
      </div>
      {waiting ? (
        <div className={s.form}>
          <button ref={firstRef} type="button" className={cx(k.btn, k.sec, k.lg, k.full)} onClick={() => void quart().reopenSignIn()}>
            <Icon name="ext" />
            {t(locale, 'desktop.signIn.browserReopen')}
          </button>
          <button type="button" className={cx(k.btn, k.gho, k.lg, k.full, s.cancel)} onClick={() => void quart().cancelSignIn()}>
            {t(locale, 'common.cancel')}
          </button>
        </div>
      ) : (
        <form className={s.form} onSubmit={(e) => void submit(e)} noValidate>
          {error && style && (
            <div className={cx(k.alert, style.tone)} role="alert">
              <Icon name={style.icon} />
              <span>
                <WithContact text={error.text} contact={view.sellerContact} />
              </span>
            </div>
          )}
          <button
            ref={firstRef}
            type="submit"
            className={cx(k.btn, k.pri, k.lg, k.full, s.submit)}
            aria-busy={busy}
            disabled={busy}
          >
            {busy && <span className={k.spin} aria-hidden="true" />}
            {busy ? t(locale, 'desktop.signIn.loggingIn') : t(locale, 'auth.login.submit')}
          </button>
          {import.meta.env.DEV && showsDevControls() && (
            <Advanced
              view={view}
              busy={busy}
              open={advOpen}
              setOpen={setAdvOpen}
              server={server}
              setServer={setServer}
              serverError={serverError}
              setServerError={setServerError}
            />
          )}
        </form>
      )}
      {!view.persistentSession && (
        <div className={s.note}>
          <Icon name="lock" />
          <span>{t(locale, 'desktop.signIn.noEncryption')}</span>
        </div>
      )}
    </div>
  )
}

/**
 * "Avancé": the Quart server address, for a local or test server. Development builds only: a
 * packaged build talks to the one it was built for.
 */
function Advanced(props: {
  view: AppView
  busy: boolean
  open: boolean
  setOpen: (f: (o: boolean) => boolean) => void
  server: string
  setServer: (v: string) => void
  serverError: string | null
  setServerError: (v: string | null) => void
}) {
  const { view, busy, open, setOpen, server, setServer, serverError, setServerError } = props
  const locale = view.locale
  const custom = server.trim() !== view.defaultServerUrl

  const resetServer = async () => {
    setServerError(null)
    setServer(view.defaultServerUrl)
    const r = await quart().setServerUrl(null)
    if (!r.ok) setServerError(r.error)
  }

  return (
    <>
      <button
        type="button"
        className={cx(s.adv, busy && s.hidden)}
        aria-expanded={open}
        aria-controls="advanced"
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name={open ? 'chev' : 'right'} />
        {t(locale, 'desktop.signIn.advanced')}
      </button>
      {open && (
        <div className={s.advBody} id="advanced">
          <div className={s.lblRow}>
            <label className={k.lbl} htmlFor="server">
              {t(locale, 'desktop.signIn.server')}
            </label>
            {custom && (
              <button type="button" className={cx(k.btn, k.gho, s.reset)} onClick={() => void resetServer()} disabled={busy}>
                {t(locale, 'desktop.signIn.serverReset')}
              </button>
            )}
          </div>
          <span className={cx(k.fld, s.field, busy && k.dis)}>
            <Icon name="server" />
            <input
              id="server"
              type="url"
              inputMode="url"
              spellCheck={false}
              placeholder={view.defaultServerUrl}
              value={server}
              disabled={busy}
              aria-invalid={serverError !== null}
              aria-describedby="server-hint"
              onChange={(e) => {
                setServer(e.target.value)
                setServerError(null)
              }}
            />
          </span>
          <p id="server-hint" className={cx(s.hint, serverError !== null && s.hintErr)} role={serverError ? 'alert' : undefined}>
            {serverError ?? t(locale, 'desktop.signIn.serverHint')}
          </p>
        </div>
      )}
    </>
  )
}
