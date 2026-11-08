import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { PRODUCT_NAME } from '@quart/shared'
import './styles/tokens.css'

const root = document.getElementById('root')
if (!root) throw new Error('root element missing')

document.body.style.cssText =
  'margin:0;background:var(--enamel);color:var(--ink);font-family:Archivo,system-ui,sans-serif'

createRoot(root).render(
  <StrictMode>
    <main style={{ padding: 24 }}>{PRODUCT_NAME}</main>
  </StrictMode>
)
