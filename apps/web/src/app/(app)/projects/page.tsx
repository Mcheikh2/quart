import type { Metadata } from 'next';
import Link from 'next/link';
import { Fragment } from 'react';
import { notFound } from 'next/navigation';
import { t } from '@quart/shared';
import { Button, buttonClass } from '@/components/Button';
import { Field } from '@/components/Field';
import { Icon } from '@/components/Icon';
import { Sheet } from '@/components/Sheet';
import { Table } from '@/components/Table';
import { cx } from '@/components/cx';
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
 *
 * One table: a 56 px row per project (its name, its task count, add a task, archive it), then a
 * shorter row per task, hung from the project by a ruler tick.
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
        <div className={ui.main}>
          {active.length > 0 ? (
            <Table label={t(locale, 'nav.projects')} className={s.table}>
              {active.map((p) => {
                const adding = addTask === p.id;
                return (
                  <Fragment key={p.id}>
                    <Table.Row className={s.project} data-open={p.tasks.length > 0 || adding ? 'true' : undefined}>
                      <Table.Cell header="row">
                        <span className={s.projectName}>{p.name}</span>
                        <span className={s.count}>
                          {p.tasks.length === 0
                            ? t(locale, 'projects.taskCount.none')
                            : plural(locale, p.tasks.length, 'projects.taskCount.one', 'projects.taskCount.many')}
                        </span>
                      </Table.Cell>
                      <Table.Cell align="end" className={s.acts}>
                        <span className={s.actsIn}>
                          <Link
                            href={`/projects?addTask=${p.id}`}
                            className={cx(buttonClass('ghost', 'sm'), adding && s.on)}
                            scroll={false}
                          >
                            <Icon name="plus" />
                            {t(locale, 'projects.addTask')}
                          </Link>
                          <ActionForm action={archiveProjectAction} className={s.inline}>
                            <input type="hidden" name="projectId" value={p.id} />
                            <Button
                              type="submit"
                              variant="ghost"
                              size="sm"
                              icon="archive"
                              className={s.quiet}
                              aria-label={t(locale, 'projects.archiveProjectNamed', { name: p.name })}
                            >
                              {t(locale, 'projects.archiveProject')}
                            </Button>
                          </ActionForm>
                        </span>
                      </Table.Cell>
                    </Table.Row>
                    {p.tasks.map((task, i) => (
                      <Table.Row
                        key={task.id}
                        className={s.task}
                        data-last={i === p.tasks.length - 1 && !adding ? 'true' : undefined}
                      >
                        <Table.Cell>
                          <span className={s.taskName}>{task.name}</span>
                        </Table.Cell>
                        <Table.Cell align="end">
                          <ActionForm action={archiveTaskAction} className={s.taskArchive}>
                            <input type="hidden" name="taskId" value={task.id} />
                            <Button
                              type="submit"
                              variant="ghost"
                              size="sm"
                              icon="archive"
                              className={s.quiet}
                              aria-label={t(locale, 'projects.archiveTaskNamed', { name: task.name })}
                            >
                              {t(locale, 'projects.archiveTask')}
                            </Button>
                          </ActionForm>
                        </Table.Cell>
                      </Table.Row>
                    ))}
                    {adding ? (
                      <Table.Row className={cx(s.task, s.adding)} data-last="true">
                        <Table.Cell colSpan={2}>
                          <div className={s.addRow}>
                            <ActionForm action={addTaskAction} className={s.addForm}>
                              <input type="hidden" name="projectId" value={p.id} />
                              <Field
                                className={s.addName}
                                name="name"
                                label={t(locale, 'projects.taskName')}
                                labelHidden
                                placeholder={t(locale, 'projects.taskName')}
                                maxLength={120}
                                autoComplete="off"
                                autoFocus
                              />
                              <Button type="submit" variant="primary">
                                {t(locale, 'projects.addTaskSubmit')}
                              </Button>
                              <Link href="/projects" className={buttonClass('secondary')} scroll={false}>
                                {t(locale, 'common.cancel')}
                              </Link>
                            </ActionForm>
                          </div>
                        </Table.Cell>
                      </Table.Row>
                    ) : null}
                  </Fragment>
                );
              })}
            </Table>
          ) : null}

          {archived.length > 0 ? (
            <details className={s.archived}>
              <summary>
                <Icon name="chevron-right" className={s.chevron} />
                <b>{t(locale, 'projects.archived', { count: archived.length })}</b>
                <span>{t(locale, 'projects.archivedNote')}</span>
              </summary>
              <ul className={s.archivedList}>
                {archived.map((p) => (
                  <li key={p.id}>
                    <Icon name="archive" />
                    {p.name}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>

        <aside className={ui.side}>
          <Sheet aria-labelledby="create-title">
            <header className={ui.sheetHead}>
              <h2 className={ui.sheetTitle} id="create-title">
                {t(locale, 'projects.createTitle')}
              </h2>
            </header>
            <ActionForm action={createProjectAction} className={ui.pad}>
              <Field
                id="project-name"
                name="name"
                label={t(locale, 'projects.nameLabel')}
                placeholder={t(locale, 'projects.namePlaceholder')}
                hint={t(locale, 'projects.createHint')}
                maxLength={120}
                autoComplete="off"
              />
              <Button type="submit" variant="primary" className={s.create}>
                {t(locale, 'projects.create')}
              </Button>
            </ActionForm>
          </Sheet>
        </aside>
      </div>
    </>
  );
}
