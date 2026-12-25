/** Rules the window and the tray both read off the view. Pure: no Node or Electron. */
import type { AppView } from './bridge'

/** The company can't track: read-only or suspended (by its status, or by its notice). */
export function trackingBlocked(view: AppView): boolean {
  const status = view.company?.status
  return (
    status === 'read_only' ||
    status === 'suspended' ||
    view.notices.some((n) => n.kind === 'company_read_only' || n.kind === 'company_suspended')
  )
}

/** The seller suspended the company. */
export function companySuspended(view: AppView): boolean {
  return view.company?.status === 'suspended' || view.notices.some((n) => n.kind === 'company_suspended')
}
