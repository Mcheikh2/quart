import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { AppView } from '../../shared/bridge'

/** Placeholder until Task 13: shows the bridge's view as JSON, to prove `window.quart` works. */
function DebugView() {
  const [view, setView] = useState<AppView | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    window.quart.getView().then(setView, (e: unknown) => setError(String(e)))
    return window.quart.onView(setView)
  }, [])
  return (
    <main>
      <h1>Quart (bridge debug view)</h1>
      <pre id="view">{error ?? (view ? JSON.stringify(view, null, 2) : 'loading…')}</pre>
    </main>
  )
}

const root = document.getElementById('root')
if (!root) throw new Error('root element missing')

createRoot(root).render(
  <StrictMode>
    <DebugView />
  </StrictMode>
)
