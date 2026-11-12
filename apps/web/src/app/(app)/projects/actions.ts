'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { archiveProject, archiveTask, createProject, createTask } from '@/server/projects';
import { runAction, text, type ActionState } from '../action';

function done(res: { error?: string }): ActionState {
  return res.error !== undefined ? { error: res.error } : {};
}

export async function createProjectAction(form: FormData): Promise<ActionState> {
  const res = await runAction(
    async ({ db, viewer }) => {
      await createProject(db, viewer, text(form, 'name'));
      revalidatePath('/projects');
    },
    { validation: 'projects.error.name' },
  );
  return done(res);
}

/** Adding a task closes the add-task row again (the page is shown without ?addTask). */
export async function addTaskAction(form: FormData): Promise<ActionState> {
  const res = await runAction(
    async ({ db, viewer }) => {
      await createTask(db, viewer, text(form, 'projectId'), text(form, 'name'));
    },
    { validation: 'projects.error.name' },
  );
  if (res.error !== undefined) return { error: res.error };
  revalidatePath('/projects');
  redirect('/projects');
}

export async function archiveProjectAction(form: FormData): Promise<ActionState> {
  const res = await runAction(async ({ db, viewer, now }) => {
    await archiveProject(db, viewer, text(form, 'projectId'), now);
    revalidatePath('/projects');
  });
  return done(res);
}

export async function archiveTaskAction(form: FormData): Promise<ActionState> {
  const res = await runAction(async ({ db, viewer, now }) => {
    await archiveTask(db, viewer, text(form, 'taskId'), now);
    revalidatePath('/projects');
  });
  return done(res);
}
