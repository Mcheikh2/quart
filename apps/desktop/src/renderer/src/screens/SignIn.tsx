import { useEffect, useRef, useState, type FormEvent } from 'react'
import { t } from '@quart/shared'
import type { AppView, BridgeErrorCode } from '../../../shared/bridge'
import { Icon, type IconName } from '../components/Icon'
import k from '../components/kit.module.css'
import { cx } from '../hooks'
import { Notices, WithContact } from './Notices'
import s from './SignIn.module.css'
import { quart } from '../runtime'

interface SignInError {
  code: BridgeErrorCode | undefined
  text: string
}

/** Offline is nobody's fault and nothing is at risk: neutral. The rest needs the person. */
function errorStyle(code: BridgeErrorCode | undefined): { tone: string; icon: IconName } {
  if (code === 'offline') return { tone: k.neu!, icon: 'cloudOff' }
  if (code === 'suspended') return { tone: k.err!, icon: 'ban' }
  return { tone: k.err!, icon: 'alert' }
}

/**
 * Log in with the Quart account. Nothing is recorded while the timer is stopped, and the lede
 * says so first. "Advanced" holds the server address, for a company that hosts its own.
 */
export function SignIn({ view }: { view: AppView }) {
  const locale = view.locale
  const [email, setEmail] = useState(view.lastEmail ?? '')
  const [password, setPassword] = useState('')
  const [show, setShow] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<SignInError | null>(null)
  const [advOpen, setAdvOpen] = useState(false)
  const [server, setServer] = useState(view.serverUrl)
  const [serverError, setServerError] = useState<string | null>(null)
  const emailRef = useRef<HTMLInputElement>(null)
  const passwordRef = useRef<HTMLInputElement>(null)
  const refocusPassword = useRef(false)

  useEffect(() => {
    ;(email ? passwordRef : emailRef).current?.focus()
    // Only when the screen opens.
  }, [])

  useEffect(() => {
    if (busy || !refocusPassword.current) return
    refocusPassword.current = false
    passwordRef.current?.focus()
  }, [busy])

  // Saved elsewhere (reset, another window): the field follows.
  useEffect(() => setServer(view.serverUrl), [view.serverUrl])

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    if (email.trim().length < 3) return emailRef.current?.focus()
    if (!password) return passwordRef.current?.focus()
    setError(null)
    setBusy(true)
    try {
      if (advOpen && server.trim() !== view.serverUrl) {
        const r = await quart().setServerUrl(server.trim() === '' ? null : server)
        if (!r.ok) {
          setServerError(r.error)
          return
        }
      }
      const r = await quart().signIn(email.trim(), password)
      if (r.ok) return
      setError({ code: r.code, text: r.error })
      if (r.code === 'invalid_credentials') {
        // The e-mail stays; the password is cleared and focused once the fields unlock.
        setPassword('')
        refocusPassword.current = true
      }
    } catch {
      setError({ code: 'generic', text: t(locale, 'auth.generic') })
    } finally {
      setBusy(false)
    }
  }

  const resetServer = async () => {
    setServerError(null)
    setServer(view.defaultServerUrl)
    const r = await quart().setServerUrl(null)
    if (!r.ok) setServerError(r.error)
  }

  const quiet = !advOpen && view.persistentSession && view.notices.length === 0
  const style = error ? errorStyle(error.code) : null
  const custom = server.trim() !== view.defaultServerUrl

  return (
    <div className={cx(s.si, quiet ? s.mid : view.notices.length > 0 ? s.withNotice : s.top)}>
      <Notices view={view} inline />
      <h2>{t(locale, 'auth.login.title')}</h2>
      <p className={s.lede}>{t(locale, 'desktop.signIn.lede')}</p>
      <form className={s.form} onSubmit={(e) => void submit(e)} noValidate>
        <label className={k.lbl} htmlFor="email">
          {t(locale, 'auth.login.email')}
        </label>
        <span className={cx(k.fld, s.field, busy && k.dis)}>
          <Icon name="mail" />
          <input
            ref={emailRef}
            id="email"
            type="email"
            autoComplete="username"
            spellCheck={false}
            placeholder={t(locale, 'auth.login.emailPlaceholder')}
            value={email}
            disabled={busy}
            onChange={(e) => setEmail(e.target.value)}
          />
        </span>
        <label className={k.lbl} htmlFor="password">
          {t(locale, 'auth.login.password')}
        </label>
        <span className={cx(k.fld, s.field, busy && k.dis)}>
          <Icon name="key" />
          <input
            ref={passwordRef}
            id="password"
            className={s.password}
            type={show ? 'text' : 'password'}
            autoComplete="current-password"
            value={password}
            disabled={busy}
            onChange={(e) => setPassword(e.target.value)}
          />
          {!busy && (
            <button
              type="button"
              className={s.eye}
              aria-label={t(locale, show ? 'desktop.signIn.hidePassword' : 'desktop.signIn.showPassword')}
              aria-pressed={show}
              onClick={() => setShow((v) => !v)}
            >
              <Icon name={show ? 'eyeOff' : 'eye'} />
            </button>
          )}
        </span>
        {error && style && (
          <div className={cx(k.alert, style.tone)} role="alert">
            <Icon name={style.icon} />
            <span>
              <WithContact text={error.text} contact={view.sellerContact} />
            </span>
          </div>
        )}
        <button type="submit" className={cx(k.btn, k.pri, k.lg, k.full, s.submit)} aria-busy={busy} disabled={busy}>
          {busy && <span className={k.spin} aria-hidden="true" />}
          {busy ? t(locale, 'desktop.signIn.loggingIn') : t(locale, 'auth.login.submit')}
        </button>
        <button
          type="button"
          className={cx(s.adv, busy && s.hidden)}
          aria-expanded={advOpen}
          aria-controls="advanced"
          onClick={() => setAdvOpen((o) => !o)}
        >
          <Icon name={advOpen ? 'chev' : 'right'} />
          {t(locale, 'desktop.signIn.advanced')}
        </button>
        {advOpen && (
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
      </form>
      {!view.persistentSession && (
        <div className={s.note}>
          <Icon name="lock" />
          <span>{t(locale, 'desktop.signIn.noEncryption')}</span>
        </div>
      )}
    </div>
  )
}
