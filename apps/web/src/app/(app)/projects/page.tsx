import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { t } from '@quart/shared';
import { getDb } from '@/server/db/client';
import { getRequestLocale } from '@/server/locale';
import { roleCan } from '@/server/permissions';
import { listProjectsForManagement } from '@/server/projects';
import { requireWebViewer } from '@/server/web-session';
import { ActionForm } from '../ActionForm';
import { plural } from '../plural';
import {
  addTaskAction,
  archiveProjectAction,
  archiveTaskAction,
  createProjectAction,
} from './actions';
import ui from '../ui.module.css';
import s from './projects.module.css';

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'nav.projects') };
}

/**
 * Projects and their tasks. Managers, admins and owners (projects.manage); anyone else gets a 404.
 * Adding a task is ?addTask=<project id>, so the add row works without client script.
 */
export default async function ProjectsPage({
  searchParams,
}: {
  searchParams: Promise<{ addTask?: string }>;
}) {
  const viewer = await requireWebViewer();
  if (!roleCan(viewer.role, 'projects.manage')) notFound();
  const { locale } = viewer;
  const { addTask } = await searchParams;
  const all = await listProjectsForManagement(await getDb(), viewer);
  const active = all.filter((p) => !p.archived);
  const archived = all.filter((p) => p.archived);
  const taskTotal = active.reduce((n, p) => n + p.tasks.length, 0);

  const lede =
    active.length === 0
      ? t(locale, 'projects.ledeEmpty')
      : t(locale, 'projects.lede', {
          projects: plural(locale, active.length, 'projects.activeOne', 'projects.activeMany'),
          tasks: plural(locale, taskTotal, 'projects.tasksOne', 'projects.tasksMany'),
        });

  return (
    <>
      <div className={ui.head}>
        <div>
          <h1 className={ui.title}>{t(locale, 'nav.projects')}</h1>
          <p className={ui.lede}>{lede}</p>
        </div>
      </div>

      <div className={ui.body}>
        <div>
          {active.length > 0 ? (
            <div className={ui.sheet}>
              {active.map((p) => {
                const adding = addTask === p.id;
                return (
                  <section className={s.proj} key={p.id} aria-label={p.name}>
                    <div className={s.projHead}>
                      <b>{p.name}</b>
                      <span className={s.count}>
                        {p.tasks.length === 0
                          ? t(locale, 'projects.taskCount.none')
                          : plural(
                              locale,
                              p.tasks.length,
                              'projects.taskCount.one',
                              'projects.taskCount.many',
                            )}
                      </span>
                      <span className={s.acts}>
                        <Link
                          href={`/projects?addTask=${p.id}`}
                          className={adding ? `${ui.quiet} ${ui.quietOn}` : ui.quiet}
                          scroll={false}
                        >
                          {t(locale, 'projects.addTask')}
                        </Link>
                        <ActionForm action={archiveProjectAction}>
                          <input type="hidden" name="projectId" value={p.id} />
                          <button
                            type="submit"
                            className={ui.quiet}
                            aria-label={t(locale, 'projects.archiveProjectNamed', { name: p.name })}
                          >
                            {t(locale, 'projects.archiveProject')}
                          </button>
                        </ActionForm>
                      </span>
                    </div>
                    {p.tasks.length > 0 || adding ? (
                      <ul className={s.tasks}>
                        {p.tasks.map((task) => (
                          <li key={task.id}>
                            <span className={s.taskName}>{task.name}</span>
                            <ActionForm action={archiveTaskAction} className={s.taskArchive}>
                              <input type="hidden" name="taskId" value={task.id} />
                              <button
                                type="submit"
                                className={ui.quiet}
                                aria-label={t(locale, 'projects.archiveTaskNamed', { name: task.name })}
                              >
                                {t(locale, 'projects.archiveTask')}
                              </button>
                            </ActionForm>
                          </li>
                        ))}
                        {adding ? (
                          <li className={s.add}>
                            <ActionForm action={addTaskAction} className={s.addForm}>
                              <input type="hidden" name="projectId" value={p.id} />
                              <input
                                className={`${ui.inp} ${ui.sm}`}
                                name="name"
                                aria-label={t(locale, 'projects.taskName')}
                                placeholder={t(locale, 'projects.taskName')}
                                maxLength={120}
                                autoFocus
                              />
                              <button type="submit" className={ui.btn}>
                                {t(locale, 'projects.addTaskSubmit')}
                              </button>
                              <Link href="/projects" className={`${ui.btn} ${ui.ghost}`} scroll={false}>
                                {t(locale, 'common.cancel')}
                              </Link>
                            </ActionForm>
                          </li>
                        ) : null}
                      </ul>
                    ) : null}
                  </section>
                );
              })}
            </div>
          ) : null}

          {archived.length > 0 ? (
            <details className={s.archived}>
              <summary>
                <b>{t(locale, 'projects.archived', { count: archived.length })}</b>
                <span>{t(locale, 'projects.archivedNote')}</span>
              </summary>
              <ul className={s.archivedList}>
                {archived.map((p) => (
                  <li key={p.id}>{p.name}</li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>

        <aside>
          <h2 className={ui.h4}>{t(locale, 'projects.createTitle')}</h2>
          <div className={ui.panel}>
            <ActionForm action={createProjectAction}>
              <div className={ui.field}>
                <label className={ui.lbl} htmlFor="project-name">
                  {t(locale, 'projects.nameLabel')}
                </label>
                <input
                  id="project-name"
                  name="name"
                  className={ui.inp}
                  placeholder={t(locale, 'projects.namePlaceholder')}
                  maxLength={120}
                  autoComplete="off"
                />
              </div>
              <button type="submit" className={`${ui.btn} ${ui.lg} ${ui.block}`}>
                {t(locale, 'projects.create')}
              </button>
            </ActionForm>
            <p className={ui.hint} style={{ marginTop: 10 }}>
              {t(locale, 'projects.createHint')}
            </p>
          </div>
        </aside>
      </div>
    </>
  );
}
