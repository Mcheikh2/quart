import { t, type Locale } from '@quart/shared'
import type { AppView } from '../../../shared/bridge'
import { cx } from '../hooks'
import { syncFooterModel, type FooterModel, type TextPart } from '../view'
import { Icon, type IconName } from './Icon'
import k from './kit.module.css'
import s from './Window.module.css'
import { quart } from '../runtime'

const ICONS: Record<NonNullable<FooterModel['icon']>, { name: IconName; className?: string }> = {
  ok: { name: 'cloud', className: s.ok },
  sync: { name: 'sync', className: s.sending },
  offline: { name: 'cloudOff', className: s.ink },
  kept: { name: 'sync' },
  server: { name: 'server' },
}

export function Parts({ parts }: { parts: TextPart[] }) {
  return (
    <>
      {parts.map((p, i) => {
        const className = p.num ? k.n : undefined
        return p.strong ? (
          <b key={i} className={className}>
            {p.text}
          </b>
        ) : p.num ? (
          <span key={i} className={className}>
            {p.text}
          </span>
        ) : (
          p.text
        )
      })}
    </>
  )
}

/** FR | EN: the language of the app, kept across launches. */
export function LangSwitch({ locale, className }: { locale: Locale; className?: string }) {
  return (
    <span className={cx(k.lang, className)} role="group" aria-label={t(locale, 'desktop.window.language')}>
      {(['fr', 'en'] as const).map((l) => (
        <button
          key={l}
          type="button"
          lang={l}
          aria-pressed={locale === l}
          onClick={() => locale !== l && void quart().setLocale(l)}
        >
          {l.toUpperCase()}
        </button>
      ))}
    </span>
  )
}

/** The sync footer: green only when everything is sent; offline says the work is kept here. */
export function Footer({ view, tz }: { view: AppView; tz: string }) {
  const model = syncFooterModel(view, view.locale, tz)
  const icon = model.icon ? ICONS[model.icon] : null
  return (
    <div className={s.foot}>
      <span className={s.status}>
        {icon && <Icon name={icon.name} className={icon.className} />}
        {model.parts.length > 0 && (
          <span className={s.tx}>
            <Parts parts={model.parts} />
          </span>
        )}
      </span>
      <LangSwitch locale={view.locale} className={s.lang} />
    </div>
  )
}
