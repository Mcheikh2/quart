import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { t } from '@quart/shared';
import { tokens } from '@quart/ui-tokens';
import wordmark from '@quart/ui-tokens/brand/wordmark.svg';
import {
  Button,
  buttonClass,
  CompanyStatusPill,
  type CompanyDisplayStatus,
  Field,
  Icon,
  type IconName,
  PERSON_PILL,
  Segmented,
  Select,
  Sheet,
  StatusPill,
  Table,
  Tabs,
} from '@/components';
import type { BoardStatus } from '@/server/board';
import { getRequestLocale } from '@/server/locale';
import { LangSwitch } from '../(auth)/LangSwitch';
import { StatusPage } from '../StatusPage';
import { DialogChoiceDemo, DialogDemo, ToastDemo, ToastSpecimen } from './demos';
import { kitEnabled } from './enabled';
import s from './kit.module.css';

export const metadata: Metadata = { title: 'Kit', robots: { index: false, follow: false } };

/*
 * The component kit, for developers and screenshots: first the brand kit as drawn in
 * docs/design/rebrand/a-kit.png (built from the real components), then every component in every
 * state, then the 404 and error pages. Captions are developer notes (English); the sample
 * product copy is French, as in the mockups. Off in production unless QUART_SHOW_KIT is set.
 */

const COLOURS = [
  { token: 'paper', name: 'Papier', use: 'Surfaces' },
  { token: 'frost', name: 'Givre', use: 'Page' },
  { token: 'rule', name: 'Trait', use: 'Rules, grid' },
  { token: 'steel', name: 'Acier', use: 'Secondary text' },
  { token: 'ink', name: 'Graphite', use: 'Text, now line' },
  { token: 'cobalt', name: 'Cobalt', use: 'Work, action' },
  { token: 'verm', name: 'Vermillon', use: 'Attention only' },
] as const satisfies ReadonlyArray<{ token: keyof typeof tokens.color; name: string; use: string }>;

const PERSON: Array<[BoardStatus, string]> = [
  ['working', 'Au travail'],
  ['not_started', 'Sans activité'],
  ['late', 'En retard'],
  ['off', 'En congé'],
  ['stopped', 'À l’arrêt'],
];

const COMPANY: Array<[CompanyDisplayStatus, string]> = [
  ['trial', 'Essai'],
  ['active', 'Active'],
  ['read_only', 'Lecture seule'],
  ['suspended', 'Suspendue'],
];

const ICONS: IconName[] = [
  'dot',
  'half',
  'triangle',
  'slash-circle',
  'square',
  'hourglass',
  'check',
  'lock',
  'no-entry',
  'chevron-down',
  'chevron-up',
  'chevron-left',
  'chevron-right',
  'search',
  'x',
  'download',
  'undo',
];

const TEAMS = [
  { value: 'all', label: 'Toutes les équipes' },
  { value: 'design', label: 'Design' },
  { value: 'ops', label: 'Opérations' },
];

const RANGE = [
  { value: 'day', label: 'Jour' },
  { value: 'week', label: 'Semaine', disabled: true, hint: 'Bientôt' },
  { value: 'month', label: 'Mois', disabled: true, hint: 'Bientôt' },
];

const COMPANIES: Array<{
  name: string;
  site: string;
  owner: string;
  email: string;
  seats: string;
  active: number;
  status: CompanyDisplayStatus;
  selected?: boolean;
}> = [
  { name: 'Medina Digital', site: 'medinadigital.tn', owner: 'Sami Ferchichi', email: 'sami@medinadigital.tn', seats: '24 / 25', active: 21, status: 'active' },
  { name: 'Carthage Studio', site: 'carthagestudio.tn', owner: 'Yasmine Belhadj', email: 'yasmine@carthagestudio.tn', seats: '7 / 10', active: 6, status: 'trial', selected: true },
  { name: 'Sfax Conseil', site: 'sfaxconseil.tn', owner: 'Mehdi Karray', email: 'm.karray@sfaxconseil.tn', seats: '12 / 12', active: 0, status: 'read_only' },
  { name: 'Oasis Retail', site: 'oasis-retail.tn', owner: 'Rania Chaabane', email: 'rania@oasis-retail.tn', seats: '3 / 40', active: 0, status: 'suspended' },
];

/** The mark from @quart/ui-tokens/brand (mark.svg; mark-16.svg at 16 px and under), recoloured by CSS. */
function Mark({ size, dark = false }: { size: number; dark?: boolean }) {
  return (
    <svg viewBox="0 0 32 32" width={size} height={size} className={dark ? s.markDark : s.mark} aria-hidden="true">
      {size <= 16 ? (
        <>
          <path className={s.dial} d="M24 18A10 10 0 1 1 14 8" fill="none" strokeWidth={4} />
          <path className={s.dial} d="M13 8V14" fill="none" strokeWidth={2} />
          <path className={s.quarter} d="M16 16V4A12 12 0 0 1 28 16Z" />
        </>
      ) : (
        <>
          <path className={s.dial} d="M26.5 16.5A11 11 0 1 1 15.5 5.5" fill="none" strokeWidth={3} />
          <path className={s.dial} d="M15.5 27.5V24M4.5 16.5H8M14.5 5.5V9M26.5 17.5H23" fill="none" strokeWidth={2} />
          <path className={s.quarter} d="M17 15V3A12 12 0 0 1 29 15Z" />
        </>
      )}
    </svg>
  );
}

function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={s.group}>
      <span className={s.lbl}>{label}</span>
      {children}
    </div>
  );
}

export default async function Kit() {
  await connection(); // decided per request: QUART_SHOW_KIT is read at run time, not at build
  if (!kitEnabled(process.env)) notFound();
  const locale = await getRequestLocale();

  return (
    <div className={s.page}>
      {/* ------------------------------------------------ the brand kit, as in a-kit.png */}
      <header className={s.cap}>
        <h1>Brand kit</h1>
        <span>Instrument Sans, cobalt on white, ruler graduations</span>
      </header>
      <div className={s.frame}>
        <div className={s.kit}>
          <section className={s.brand}>
            <h2 className={s.h}>Mark and wordmark</h2>
            <div className={s.lockup}>
              <Image src={wordmark} alt="Quart" height={64} unoptimized priority />
            </div>
            <div className={s.icons}>
              <div className={s.appIcon} style={{ width: 56, height: 56 }}>
                <Mark size={34} />
              </div>
              <div className={`${s.appIcon} ${s.appIconDark}`} style={{ width: 40, height: 40 }}>
                <Mark size={24} dark />
              </div>
              <div className={s.appIcon} style={{ width: 24, height: 24, borderRadius: 5 }}>
                <Mark size={16} />
              </div>
            </div>
            <p className={s.note}>
              <b>The mark is a quarter of an hour.</b> A clock face with its first quarter lifted out in
              cobalt: “quart” as a measure of time. The wordmark is Instrument Sans Semibold at 88 % width,
              set tight.
            </p>
            <p className={s.note}>
              <b>One accent, one meaning.</b> Cobalt marks tracked work, the primary action and the selected
              item. Graphite marks “now”. Vermilion appears only when someone needs attention.
            </p>
          </section>

          <section className={s.cell}>
            <h2 className={s.h}>Colour</h2>
            <div className={s.swatches}>
              {COLOURS.map(({ token, name, use }) => (
                <div key={token} className={s.swatch}>
                  <i style={{ background: `var(--${token})` }} />
                  <b>{name}</b>
                  <span>{tokens.color[token]}</span>
                  <span>{use}</span>
                </div>
              ))}
            </div>
            <div className={`${s.swatches} ${s.tints}`}>
              <div className={s.swatch}>
                <i style={{ background: 'var(--wash)' }} />
                <span>Wash {tokens.color.wash}</span>
              </div>
              <div className={s.swatch}>
                <i className={s.hatch} />
                <span>Idle hatch</span>
              </div>
              <div className={s.swatch}>
                <i className={s.manual} />
                <span>Manual, dashed</span>
              </div>
              <div className={s.swatch}>
                <i style={{ background: 'var(--pill-active-bg)' }} />
                <span>Active</span>
              </div>
              <div className={s.swatch}>
                <i style={{ background: 'var(--pill-ro-bg)' }} />
                <span>Read-only</span>
              </div>
              <div className={s.swatch}>
                <i style={{ background: 'var(--pill-late-bg)' }} />
                <span>Late</span>
              </div>
              <div className={s.swatch}>
                <i style={{ background: 'var(--pill-stop-bg)' }} />
                <span>Stopped</span>
              </div>
            </div>
          </section>

          <section className={s.cell}>
            <h2 className={s.h}>Type</h2>
            <div className={s.type}>
              <div>
                <div className={s.big}>Aa 09</div>
                <p className={s.fam}>
                  <b>Instrument Sans</b>
                  <br />
                  <span>
                    Bundled with the app, variable weight and width. UI at 100 % width; numbers at 82 % width
                    with tabular figures, so columns of hours line up.
                  </span>
                </p>
              </div>
              <div className={s.scale}>
                <span>Title 32/36</span>
                <div className={s.tTitle}>Jeudi 12 novembre</div>
                <span>Heading 20/24</span>
                <div className={s.tHeading}>Carthage Studio</div>
                <span>Body 14/20</span>
                <div>Camille Roux demande 30 min de temps manuel.</div>
                <span>Small 12/16</span>
                <div className={s.tSmall}>Début prévu à 09:00, aucun congé posé.</div>
                <span>Figures 16, 82 %</span>
                <div className={`n ${s.tFigures}`}>5 h 41&nbsp;&nbsp; 4 h 19&nbsp;&nbsp; 81&#8239;%&nbsp;&nbsp; 08:00 14:32</div>
                <span>Timer 56, 78 %</span>
                <div className={s.tTimer}>02:14:36</div>
              </div>
            </div>
          </section>

          <section className={`${s.cell} ${s.row3}`}>
            <div>
              <h2 className={s.h}>Radius follows size</h2>
              <div className={s.radii}>
                <div style={{ width: 36, height: 22, borderRadius: 'var(--r-bar)' }}>2</div>
                <div style={{ width: 44, height: 28, borderRadius: 'var(--r-tag)' }}>4</div>
                <div style={{ width: 64, height: 32, borderRadius: 'var(--r-ctl)' }}>6</div>
                <div style={{ width: 96, height: 56, borderRadius: 'var(--r-sheet)' }}>10</div>
              </div>
              <p className={s.p}>
                2 for time bars, 4 for tags, 6 for controls, 10 for sheets. Nothing is fully round except status
                dots and avatars.
              </p>
            </div>
            <div>
              <h2 className={s.h}>Elevation is rare</h2>
              <div className={s.radii}>
                <div className={s.flat}>flat + rule</div>
                <div className={s.floating}>floating</div>
              </div>
              <p className={s.p}>
                Pages are flat sheets separated by 1 px rules. Only things that float (toasts, menus, the idle
                prompt) cast a shadow.
              </p>
            </div>
            <div>
              <h2 className={s.h}>Spacing, 4 px base</h2>
              <div className={s.space}>
                {[4, 8, 12, 16, 24, 32, 48].map((n) => (
                  <div key={n}>
                    <i style={{ height: n }} />
                    <span>{n}</span>
                  </div>
                ))}
              </div>
              <p className={s.p}>
                Rows are 56 px, controls 32 px, page gutter 24 px. Density stays even so the grid reads like a
                ruler.
              </p>
            </div>
          </section>

          <section className={`${s.cell} ${s.comp}`}>
            <div className={s.cgrp}>
              <h2 className={s.h}>Components</h2>
              <span className={s.lbl}>Buttons: primary, secondary, ghost, danger</span>
              <div className={s.line}>
                <Button variant="primary">Approuver</Button>
                <Button>Refuser</Button>
                <Button variant="ghost">Tout voir</Button>
                <Button variant="danger" icon="no-entry">
                  Suspendre
                </Button>
              </div>
              <span className={s.lbl}>Input and select</span>
              <div className={s.line}>
                <Field
                  id="kit-search"
                  className={s.w190}
                  label="Rechercher une personne"
                  labelHidden
                  icon="search"
                  defaultValue="Camille"
                />
                <Select className={s.w170} aria-label="Équipe" options={TEAMS} />
              </div>
            </div>
            <div className={s.cgrp}>
              <h2 className={`${s.h} ${s.ghostHead}`} aria-hidden="true">
                .
              </h2>
              <span className={s.lbl}>Status: shape and label, never colour alone</span>
              <div className={s.line}>
                {PERSON.slice(0, 3).map(([st, label]) => (
                  <StatusPill key={st} status={st} label={label} />
                ))}
              </div>
              <div className={s.line}>
                {PERSON.slice(3).map(([st, label]) => (
                  <StatusPill key={st} status={st} label={label} />
                ))}
              </div>
              <span className={s.lbl}>Company status</span>
              <div className={s.line}>
                {COMPANY.map(([st, label]) => (
                  <CompanyStatusPill key={st} status={st} label={label} />
                ))}
              </div>
            </div>
            <div className={s.cgrp}>
              <h2 className={`${s.h} ${s.ghostHead}`} aria-hidden="true">
                .
              </h2>
              <span className={s.lbl}>Toast</span>
              <ToastSpecimen />
              <span className={s.lbl}>Table row</span>
              <Table label="Entreprises">
                <Table.Row>
                  <Table.Cell header="row">
                    Nord Ingénierie
                    <span className={s.sub}>Julien Marchand</span>
                  </Table.Cell>
                  <Table.Cell align="end" className={`n ${s.strong}`}>
                    46 / 60
                  </Table.Cell>
                  <Table.Cell align="end" className={s.fit}>
                    <CompanyStatusPill status="active" label="Active" />
                  </Table.Cell>
                </Table.Row>
              </Table>
            </div>
          </section>
        </div>
      </div>

      {/* ------------------------------------------------ every component, every state */}
      <header className={s.cap} id="states">
        <h1>Every state</h1>
        <span>Hover, tab through and click: the focus ring is 2 px cobalt, 2 px out</span>
      </header>
      <div className={s.states}>
        <Sheet className={s.block} padded aria-labelledby="k-buttons">
          <h2 className={s.h} id="k-buttons">
            Button
          </h2>
          {(['primary', 'secondary', 'ghost', 'danger'] as const).map((variant) => (
            <Group key={variant} label={variant}>
              <div className={s.line}>
                <Button variant={variant}>Enregistrer</Button>
                <Button variant={variant} icon="download">
                  Exporter en CSV
                </Button>
                <Button variant={variant} size="sm">
                  Petit
                </Button>
                <Button variant={variant} icon="chevron-left" aria-label="Page précédente" />
                <Button variant={variant} size="sm" icon="chevron-right" aria-label="Page suivante" />
                <Button variant={variant} disabled>
                  Indisponible
                </Button>
              </div>
            </Group>
          ))}
        </Sheet>

        <Sheet className={s.block} padded aria-labelledby="k-fields">
          <h2 className={s.h} id="k-fields">
            Field and Select
          </h2>
          <div className={s.grid2}>
            <Field label="Nom de l’entreprise" placeholder="Carthage Studio" name="company" />
            <Field label="E-mail professionnel" type="email" defaultValue="camille@carthage.tn" hint="On y envoie l’invitation." />
            <Field label="Mot de passe" type="password" defaultValue="court" error="10 caractères minimum." />
            <Field label="Fuseau horaire" defaultValue="Africa/Tunis" disabled hint="Réglé par l’entreprise." />
            <Field label="Rechercher" icon="search" placeholder="Entreprise, propriétaire ou e-mail" type="search" />
            <Select label="Équipe" options={TEAMS} defaultValue="design" />
            <Select label="Formule" options={[{ value: 'monthly', label: 'Mensuel' }]} disabled />
          </div>
        </Sheet>

        <Sheet className={s.block} padded aria-labelledby="k-pills">
          <h2 className={s.h} id="k-pills">
            StatusPill and CompanyStatusPill
          </h2>
          <Group label="StatusPill: every BoardStatus (icon and tone from PERSON_PILL)">
            <div className={s.line}>
              {PERSON.map(([st, label]) => (
                <span key={st} className={s.pillDoc}>
                  <StatusPill status={st} label={label} />
                  <code>
                    {st}: {PERSON_PILL[st].icon}
                  </code>
                </span>
              ))}
            </div>
          </Group>
          <Group label="CompanyStatusPill: every CompanyDisplayStatus">
            <div className={s.line}>
              {COMPANY.map(([st, label]) => (
                <CompanyStatusPill key={st} status={st} label={label} />
              ))}
            </div>
          </Group>
        </Sheet>

        <Sheet className={s.block} padded aria-labelledby="k-nav">
          <h2 className={s.h} id="k-nav">
            Tabs and Segmented
          </h2>
          <Group label="Tabs in a 56 px top bar (the current one is aria-current=page)">
            <div className={s.bar}>
              <Tabs
                label="Navigation principale (exemple)"
                items={[
                  { href: '/kit#k-nav', label: 'Aujourd’hui', current: true },
                  { href: '/kit#k-buttons', label: 'Équipe', current: false },
                  { href: '/kit#k-fields', label: 'Projets', current: false },
                  { href: '/kit#k-table', label: 'Paramètres', current: false },
                ]}
              />
            </div>
          </Group>
          <Group label="Tabs with counts">
            <div className={s.bar}>
              <Tabs
                label="Vues des entreprises (exemple)"
                items={[
                  { href: '/kit#k-table', label: 'Entreprises', current: false, count: 214 },
                  { href: '/kit#k-nav', label: 'Essais', current: true, count: 37 },
                  { href: '/kit#k-pills', label: 'Journal', current: false },
                ]}
              />
            </div>
          </Group>
          <Group label="Segmented: a radio group; disabled options carry their hint">
            <div className={s.line}>
              <Segmented label="Période" name="range" value="day" items={RANGE} />
              <Segmented
                label="Période de facturation"
                name="billing"
                value="month"
                items={[
                  { value: 'month', label: 'Mensuel' },
                  { value: 'year', label: 'Annuel' },
                ]}
              />
            </div>
          </Group>
        </Sheet>

        <Sheet className={s.block} padded aria-labelledby="k-overlays">
          <h2 className={s.h} id="k-overlays">
            Toast and Dialog
          </h2>
          <Group label="Toast: floats at the bottom of the window, closes after 8 s unless hovered or focused">
            <ToastDemo />
          </Group>
          <Group label="Dialog: native <dialog>, showModal(); Tab stays inside (one stop per radio group); Escape, the close button or a click on the backdrop close it">
            <div className={s.line}>
              <DialogDemo />
              <DialogChoiceDemo />
            </div>
          </Group>
        </Sheet>

        <div className={s.block} id="k-table">
          <h2 className={s.h}>Sheet and Table</h2>
          <div className={s.grid2}>
            <Sheet as="div">
              <p className={s.sheetDemo}>Sheet: paper, 1 px rule, 10 px radius, no shadow.</p>
            </Sheet>
            <Sheet as="div" padded>
              <p className={s.sheetDemoPadded}>Sheet padded: 20 px inside.</p>
            </Sheet>
          </div>
          <div className={s.tableDemo}>
            <Table
              label="Entreprises (exemple)"
              head={
                <Table.Row>
                  <Table.Cell header="col">Entreprise</Table.Cell>
                  <Table.Cell header="col">Propriétaire</Table.Cell>
                  <Table.Cell header="col" align="end">
                    Sièges
                  </Table.Cell>
                  <Table.Cell header="col" align="end">
                    Actifs auj.
                  </Table.Cell>
                  <Table.Cell header="col">Statut</Table.Cell>
                </Table.Row>
              }
            >
              {COMPANIES.map((c) => (
                <Table.Row key={c.name} selected={c.selected}>
                  <Table.Cell header="row">
                    {c.name}
                    <span className={s.sub}>{c.site}</span>
                  </Table.Cell>
                  <Table.Cell>
                    {c.owner}
                    <span className={s.sub}>{c.email}</span>
                  </Table.Cell>
                  <Table.Cell align="end" className={`n ${s.strong}`}>
                    {c.seats}
                  </Table.Cell>
                  <Table.Cell align="end" className="n">
                    {c.active}
                  </Table.Cell>
                  <Table.Cell>
                    <CompanyStatusPill status={c.status} label={COMPANY.find(([st]) => st === c.status)![1]} />
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table>
          </div>
        </div>

        <Sheet className={s.block} padded aria-labelledby="k-icons">
          <h2 className={s.h} id="k-icons">
            Icon
          </h2>
          <ul className={s.iconGrid}>
            {ICONS.map((name) => (
              <li key={name}>
                <Icon name={name} />
                <code>{name}</code>
              </li>
            ))}
          </ul>
        </Sheet>
      </div>

      {/* ------------------------------------------------ the 404 and error pages */}
      <header className={s.cap}>
        <h1>Status pages</h1>
        <span>StatusPage as the 404 and the error page render it, in the request’s language</span>
      </header>
      <div className={s.pageFrame} id="status-404">
        <StatusPage
          code={t(locale, 'notFound.code')}
          title={t(locale, 'notFound.title')}
          body={t(locale, 'notFound.body')}
          footer={<LangSwitch locale={locale} />}
          actions={
            <Link className={buttonClass('primary')} href="/login">
              {t(locale, 'notFound.toLogin')}
            </Link>
          }
        />
      </div>
      {/* the error page has no safe trigger in production: this frame is how it is checked */}
      <div className={s.pageFrame} id="status-error">
        <StatusPage
          title={t(locale, 'errorPage.title')}
          body={t(locale, 'errorPage.body')}
          note={t(locale, 'errorPage.reference', { id: '3141592653' })}
          actions={
            <>
              <Button variant="primary">{t(locale, 'errorPage.retry')}</Button>
              <Link className={buttonClass('secondary')} href="/">
                {t(locale, 'errorPage.home')}
              </Link>
            </>
          }
        />
      </div>
    </div>
  );
}
