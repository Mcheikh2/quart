import { useEffect, useMemo } from 'react'
import { Footer } from './components/Footer'
import { TitleBar } from './components/TitleBar'
import s from './components/Window.module.css'
import { useAppView, useNow } from './hooks'
import { IdlePrompt } from './screens/IdlePrompt'
import { SignIn } from './screens/SignIn'
import { Timer } from './screens/Timer'
import { localZone, startupFailureModel } from './view'

/** The window: title bar, sign-in or the timer, the sync footer, and the idle prompt over them. */
export function App() {
  const { view, error } = useAppView()
  const now = useNow(1000)
  const tz = useMemo(localZone, [])

  useEffect(() => {
    if (view) document.documentElement.lang = view.locale
  }, [view?.locale])

  if (!view) return error ? <StartFailed /> : <div className={s.win} />
  return (
    <div className={s.win}>
      <TitleBar view={view} />
      {view.signedIn ? <Timer view={view} now={now} tz={tz} /> : <SignIn key="sign-in" view={view} />}
      <Footer view={view} tz={tz} />
      {view.signedIn && view.idlePrompt && <IdlePrompt view={view} now={now} tz={tz} />}
    </div>
  )
}

/**
 * The tracker couldn't start, so there is no view. The window has no system frame: it keeps
 * its title bar (to move, minimize and close it, which quits the app) and says what to do.
 */
function StartFailed() {
  const m = startupFailureModel(navigator.language, navigator.userAgent)
  useEffect(() => {
    document.documentElement.lang = m.locale
  }, [m.locale])
  return (
    <div className={s.win}>
      <TitleBar
        view={{ locale: m.locale, platform: m.platform, signedIn: false, user: null, company: null, timer: { status: 'stopped' } }}
      />
      <div className={s.failed} role="alert">
        <h2>{m.title}</h2>
        <p>{m.body}</p>
      </div>
    </div>
  )
}
