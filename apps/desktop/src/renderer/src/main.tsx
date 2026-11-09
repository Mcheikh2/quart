import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
// Graduation: the bundled Instrument Sans and the shared tokens, then the window's base styles.
import '@quart/ui-tokens/fonts.css'
import '@quart/ui-tokens/tokens.css'
import './styles/base.css'
import { App } from './App'

const root = document.getElementById('root')
if (!root) throw new Error('root element missing')

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>
)
