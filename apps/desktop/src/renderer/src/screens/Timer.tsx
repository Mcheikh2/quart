import { useEffect, useRef, useState } from 'react'
import { t } from '@quart/shared'
import type { AppView, BridgeErrorCode } from '../../../shared/bridge'
import { Icon, type IconName } from '../components/Icon'
import k from '../components/kit.module.css'
import { Picker, type PickerOption } from '../components/Picker'
import { cx, useFocusTrap } from '../hooks'
import { deleteSheetModel, statsModel, timerModel } from '../view'
import { Notices } from './Notices'
import s from './Timer.module.css'
import { quart } from '../runtime'

type Selection = { projectId: string; taskId: string | null }

const sameId = (a: string | null, b: string | null) => (a ?? '').toLowerCase() === (b ?? '').toLowerCase()

/** The selection, if its project (and task) still exist; a vanished task becomes "No task". */
function valid(sel: Selection | null, view: AppView): Selection | null {
  if (!sel) return null
  const project = view.projects.find((p) => sameId(p.id, sel.projectId))
  if (!project) return null
  const task = sel.taskId === null ? null : (project.tasks.find((k) => sameId(k.id, sel.taskId)) ?? null)
  return { projectId: project.id, taskId: task ? task.id : null }
}

const DELETE_ICON: Partial<Record<BridgeErrorCode, IconName>> = { offline: 'cloudOff', sync_pending: 'sync' }

/** The timer window: status strip, notices, project and task, the timer, today's totals, the last screenshot. */
export function Timer({ view, now, tz }: { view: AppView; now: Date; tz: string }) {
  const locale = view.locale
  const m = timerModel(view, locale, now, tz)
  const stats = statsModel(view, locale)
  const running = view.timer.status === 'running'

  const [picked, setPicked] = useState<Selection | null>(() => valid(view.lastSelection, view))
  // Stopping leaves the project and task that just ran in the pickers.
  useEffect(() => {
    if (!running && view.lastSelection) setPicked(valid(view.lastSelection, view))
  }, [running])

  const selection: Selection | null =
    view.timer.status === 'running' ? { projectId: view.timer.projectId, taskId: view.timer.taskId } : valid(picked, view)
  const project = selection ? view.projects.find((p) => sameId(p.id, selection.projectId)) : undefined

  const [busy, setBusy] = useState(false)
  const act = async (fn: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    try {
      await fn()
    } catch {
      // A refused start shows as a notice (signed out, account busy, read-only).
    } finally {
      setBusy(false)
    }
  }

  const pickProject = (id: string | null) => {
    if (id === null) return
    if (running) void act(() => quart().switchTo(id, null))
    else setPicked({ projectId: id, taskId: null })
  }
  const pickTask = (id: string | null) => {
    if (!selection) return
    if (running) void act(() => quart().switchTo(selection.projectId, id))
    else setPicked({ projectId: selection.projectId, taskId: id })
  }

  const projectOptions: PickerOption[] = view.projects.map((p) => ({ id: p.id, label: p.name }))
  const taskOptions: PickerOption[] = [
    { id: null, label: t(locale, 'desktop.timer.noTask') },
    ...(project?.tasks.map((task) => ({ id: task.id, label: task.name })) ?? []),
  ]

  /* the last screenshot */
  const shot = view.lastShot
  const [thumb, setThumb] = useState<{ id: string; url: string } | null>(null)
  useEffect(() => {
    if (!shot) return
    let live = true
    quart().shotThumb(shot.id).then(
      (url) => live && url && setThumb({ id: shot.id, url }),
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [shot?.id])
  const thumbUrl = thumb && shot && thumb.id === shot.id ? thumb.url : null

  const [confirming, setConfirming] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [delError, setDelError] = useState<{ code?: BridgeErrorCode; text: string } | null>(null)
  useEffect(() => setDelError(null), [shot?.id])

  const askDelete = () => {
    setDelError(null)
    if (!view.online) return setDelError({ code: 'offline', text: t(locale, 'desktop.error.deleteOffline') })
    if (view.pending > 0) return setDelError({ code: 'sync_pending', text: t(locale, 'desktop.error.deleteSyncPending') })
    setConfirming(true)
  }
  const confirmDelete = async () => {
    if (!shot || deleting) return
    setDeleting(true)
    try {
      const r = await quart().deleteScreenshot(shot.id)
      if (!r.ok) setDelError({ code: r.code, text: r.error })
    } catch {
      setDelError({ code: 'generic', text: t(locale, 'auth.generic') })
    } finally {
      setDeleting(false)
      setConfirming(false)
    }
  }

  const startButton = running ? (
    <button type="button" className={cx(k.btn, k.ink, k.lg, k.full)} disabled={busy} onClick={() => void act(() => quart().stop())}>
      <Icon name="stop" />
      {t(locale, 'desktop.timer.stop')}
    </button>
  ) : m.canStart && selection ? (
    <button
      type="button"
      className={cx(k.btn, k.pri, k.lg, k.full)}
      disabled={busy}
      onClick={() => void act(() => quart().start(selection.projectId, selection.taskId))}
    >
      <Icon name="play" />
      {t(locale, 'desktop.timer.start')}
    </button>
  ) : (
    <button type="button" className={cx(k.btn, k.lg, k.full, k.dis)} disabled>
      <Icon name="play" />
      {t(locale, 'desktop.timer.start')}
    </button>
  )

  const shotState = m.shot?.state
  return (
    <>
      <div className={running ? s.live : s.off}>
        <i className={cx(k.g, running ? k.work : k.stop)} aria-hidden="true" />
        {m.strip.label}
        <span className={s.detail}>{m.strip.detail}</span>
      </div>
      <Notices view={view} />
      <div className={cx(s.body, view.notices.length > 0 && s.withNotices)}>
        {m.showPickers && (
          <>
            <label className={k.lbl} htmlFor="project">
              {t(locale, 'desktop.timer.project')}
            </label>
            <Picker
              id="project"
              className={s.select}
              label={t(locale, 'desktop.timer.project')}
              value={selection?.projectId ?? null}
              options={projectOptions}
              placeholder={t(locale, view.projects.length > 0 ? 'desktop.timer.pickProject' : 'desktop.timer.noProjects')}
              filterLabel={t(locale, 'desktop.timer.filterProjects')}
              noMatch={t(locale, 'desktop.timer.noMatch')}
              disabled={busy || view.projects.length === 0}
              onPick={pickProject}
            />
            <label className={k.lbl} htmlFor="task">
              {t(locale, 'desktop.timer.task')}
            </label>
            <Picker
              id="task"
              className={s.select}
              label={t(locale, 'desktop.timer.task')}
              value={selection?.taskId ?? null}
              options={taskOptions}
              placeholder={t(locale, 'desktop.timer.noTask')}
              filterLabel={t(locale, 'desktop.timer.filterTasks')}
              noMatch={t(locale, 'desktop.timer.noMatch')}
              disabled={busy || !selection}
              onPick={pickTask}
            />
          </>
        )}
        <div className={cx(s.timer, !running && s.zero, !m.showPickers && s.noPickers)} role="timer">
          {m.timer}
        </div>
        <div className={s.since}>{m.since ?? ' '}</div>
        {startButton}
        <div className={s.stats}>
          <div>
            <span>{t(locale, 'desktop.timer.today')}</span>
            <b>{stats.today}</b>
          </div>
          <div>
            <span>{t(locale, 'desktop.timer.week')}</span>
            <b>{stats.week}</b>
          </div>
          <div title={stats.activityRatio === null ? t(locale, 'desktop.timer.activityNone') : undefined}>
            <span>{t(locale, 'desktop.timer.activity')}</span>
            <b className={cx(stats.activityRatio === null && s.na)}>{stats.activity}</b>
            <span className={s.meter} aria-hidden="true">
              <i style={{ width: `${Math.round((stats.activityRatio ?? 0) * 100)}%` }} />
            </span>
          </div>
        </div>
        {m.shot && (
          <div className={s.shot}>
            <div className={cx(s.thumb, !thumbUrl && s.empty)}>
              {thumbUrl && <img src={thumbUrl} alt={t(locale, 'desktop.shot.thumbAlt')} />}
            </div>
            <div>
              <b>{t(locale, 'desktop.shot.last')}</b>
              <span className={s.shotMeta}>{m.shot.meta}</span>
              {shotState === 'delete' && (
                <button type="button" className={cx(k.btn, s.del)} onClick={askDelete}>
                  <Icon name="trash" />
                  {m.shot.text}
                </button>
              )}
              {shotState === 'waiting' && (
                <span className={s.wait}>
                  <Icon name="clock" />
                  {m.shot.text}
                </span>
              )}
              {shotState === 'unavailable' && (
                <span className={s.wait}>
                  <Icon name="lock" />
                  {m.shot.text}
                </span>
              )}
              {delError && (
                <p className={s.err} role="alert">
                  <Icon name={(delError.code && DELETE_ICON[delError.code]) || 'alert'} />
                  {delError.text}
                </p>
              )}
            </div>
          </div>
        )}
      </div>
      {confirming && shot && (
        <DeleteSheet
          view={view}
          now={now}
          tz={tz}
          busy={deleting}
          onCancel={() => setConfirming(false)}
          onConfirm={() => void confirmDelete()}
        />
      )}
    </>
  )
}

/** "Delete this screenshot?": the same sheet as the idle prompt; the bar shows the 10 minutes that go. */
function DeleteSheet({
  view,
  now,
  tz,
  busy,
  onCancel,
  onConfirm,
}: {
  view: AppView
  now: Date
  tz: string
  busy: boolean
  onCancel(): void
  onConfirm(): void
}) {
  const sheet = useRef<HTMLDivElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  useFocusTrap(sheet, cancel)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onCancel])
  const shot = view.lastShot
  if (!shot) return null
  const locale = view.locale
  const m = deleteSheetModel(shot, locale, now, tz)
  const pct = (x: number) => `${(x * 100).toFixed(2)}%`
  return (
    <>
      <div className={k.dim} onMouseDown={onCancel} />
      <div ref={sheet} className={k.sheet} role="dialog" aria-modal="true" aria-labelledby="del-title" aria-describedby="del-body">
        <span className={k.badge}>
          <Icon name="image" />
          {m.badge}
        </span>
        <h3 id="del-title">{m.title}</h3>
        <p id="del-body">{m.body}</p>
        <div className={k.tlbar} aria-hidden="true">
          <i className={k.work} style={{ left: 0, width: pct(m.cut.left) }} />
          <i className={k.cut} style={{ left: pct(m.cut.left), width: pct(m.cut.width) }} />
          {m.after.width > 0 && <i className={k.work} style={{ left: pct(m.after.left), width: pct(m.after.width) }} />}
        </div>
        <div className={k.axis} aria-hidden="true">
          <span style={{ left: 0 }}>{m.axis.from}</span>
          <span style={{ left: pct(m.cut.left), transform: 'translateX(-50%)' }}>{m.axis.start}</span>
          <span style={{ left: pct(m.after.left), transform: 'translateX(-50%)' }}>{m.axis.end}</span>
        </div>
        <button type="button" className={cx(k.btn, k.dng, k.lg, k.full)} disabled={busy} aria-busy={busy} onClick={onConfirm}>
          <Icon name="trash" />
          {m.confirm}
        </button>
        <button ref={cancel} type="button" className={cx(k.btn, k.sec, k.lg, k.full)} onClick={onCancel}>
          {t(locale, 'common.cancel')}
        </button>
      </div>
    </>
  )
}
