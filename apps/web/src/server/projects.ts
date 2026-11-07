import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type { Viewer } from '@/server/auth/viewer';
import { audit } from '@/server/audit';
import type { Db } from '@/server/db/client';
import { projects, tasks } from '@/server/db/schema';
import { AppError } from '@/server/errors';
import { assertCan } from '@/server/permissions';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cleanName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > 120) throw new AppError('validation', 422);
  return trimmed;
}

/** A malformed id is not_found, not a Postgres error. */
function assertUuid(id: string): void {
  if (!UUID.test(id)) throw new AppError('not_found', 404);
}

/** Project of the viewer's company, or not_found. Runs in the caller's transaction. */
async function loadProject(tx: Db, viewer: Viewer, projectId: string) {
  assertUuid(projectId);
  const [row] = await tx
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.companyId, viewer.companyId)));
  if (!row) throw new AppError('not_found', 404);
  return row;
}

/** Serialises name checks within a company so concurrent writes cannot both pass. */
async function lockCompany(tx: Db, viewer: Viewer) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'projects:' + viewer.companyId}))`);
}

async function assertProjectNameFree(tx: Db, viewer: Viewer, name: string, exceptId?: string) {
  const rows = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.companyId, viewer.companyId),
        isNull(projects.archivedAt),
        sql`lower(${projects.name}) = lower(${name})`,
      ),
    );
  if (rows.some((r) => r.id !== exceptId)) throw new AppError('validation', 422);
}

export async function createProject(
  db: Db,
  viewer: Viewer,
  name: string,
): Promise<{ projectId: string }> {
  await assertCan(db, viewer, 'projects.manage');
  const clean = cleanName(name);
  return db.transaction(async (tx) => {
    await lockCompany(tx, viewer);
    await assertProjectNameFree(tx, viewer, clean);
    const [row] = await tx
      .insert(projects)
      .values({ companyId: viewer.companyId, name: clean })
      .returning({ id: projects.id });
    await audit(tx, {
      companyId: viewer.companyId,
      actorUserId: viewer.userId,
      action: 'project.created',
      targetType: 'project',
      targetId: row!.id,
      meta: { name: clean },
    });
    return { projectId: row!.id };
  });
}

export async function renameProject(
  db: Db,
  viewer: Viewer,
  projectId: string,
  name: string,
): Promise<void> {
  await assertCan(db, viewer, 'projects.manage');
  const clean = cleanName(name);
  await db.transaction(async (tx) => {
    await lockCompany(tx, viewer);
    const project = await loadProject(tx, viewer, projectId);
    if (project.archivedAt) throw new AppError('validation', 422);
    await assertProjectNameFree(tx, viewer, clean, project.id);
    if (project.name === clean) return;
    await tx.update(projects).set({ name: clean }).where(eq(projects.id, project.id));
    await audit(tx, {
      companyId: viewer.companyId,
      actorUserId: viewer.userId,
      action: 'project.renamed',
      targetType: 'project',
      targetId: project.id,
      meta: { from: project.name, to: clean },
    });
  });
}

/** Archiving a project hides its tasks from tracking too. Archiving twice is a no-op. */
export async function archiveProject(
  db: Db,
  viewer: Viewer,
  projectId: string,
  now: Date,
): Promise<void> {
  await assertCan(db, viewer, 'projects.manage');
  await db.transaction(async (tx) => {
    const project = await loadProject(tx, viewer, projectId);
    if (project.archivedAt) return;
    await tx.update(projects).set({ archivedAt: now }).where(eq(projects.id, project.id));
    await audit(tx, {
      companyId: viewer.companyId,
      actorUserId: viewer.userId,
      action: 'project.archived',
      targetType: 'project',
      targetId: project.id,
    });
  });
}

export async function createTask(
  db: Db,
  viewer: Viewer,
  projectId: string,
  name: string,
): Promise<{ taskId: string }> {
  await assertCan(db, viewer, 'projects.manage');
  const clean = cleanName(name);
  return db.transaction(async (tx) => {
    await lockCompany(tx, viewer);
    const project = await loadProject(tx, viewer, projectId);
    if (project.archivedAt) throw new AppError('validation', 422);
    const dup = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.companyId, viewer.companyId),
          eq(tasks.projectId, project.id),
          isNull(tasks.archivedAt),
          sql`lower(${tasks.name}) = lower(${clean})`,
        ),
      );
    if (dup.length > 0) throw new AppError('validation', 422);
    const [row] = await tx
      .insert(tasks)
      .values({ companyId: viewer.companyId, projectId: project.id, name: clean })
      .returning({ id: tasks.id });
    await audit(tx, {
      companyId: viewer.companyId,
      actorUserId: viewer.userId,
      action: 'task.created',
      targetType: 'task',
      targetId: row!.id,
      meta: { projectId: project.id, name: clean },
    });
    return { taskId: row!.id };
  });
}

export async function archiveTask(
  db: Db,
  viewer: Viewer,
  taskId: string,
  now: Date,
): Promise<void> {
  await assertCan(db, viewer, 'projects.manage');
  assertUuid(taskId);
  await db.transaction(async (tx) => {
    const [task] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.companyId, viewer.companyId)));
    if (!task) throw new AppError('not_found', 404);
    if (task.archivedAt) return;
    await tx.update(tasks).set({ archivedAt: now }).where(eq(tasks.id, task.id));
    await audit(tx, {
      companyId: viewer.companyId,
      actorUserId: viewer.userId,
      action: 'task.archived',
      targetType: 'task',
      targetId: task.id,
    });
  });
}

/** One join query; active projects and their active tasks, sorted by name then id. */
export async function listProjectsForTracking(
  db: Db,
  viewer: Viewer,
): Promise<Array<{ id: string; name: string; tasks: Array<{ id: string; name: string }> }>> {
  const rows = await db
    .select({
      projectId: projects.id,
      projectName: projects.name,
      taskId: tasks.id,
      taskName: tasks.name,
    })
    .from(projects)
    .leftJoin(
      tasks,
      and(
        eq(tasks.projectId, projects.id),
        eq(tasks.companyId, projects.companyId),
        isNull(tasks.archivedAt),
      ),
    )
    .where(and(eq(projects.companyId, viewer.companyId), isNull(projects.archivedAt)))
    .orderBy(asc(projects.name), asc(projects.id), asc(tasks.name), asc(tasks.id));
  const out: Array<{ id: string; name: string; tasks: Array<{ id: string; name: string }> }> = [];
  for (const r of rows) {
    let p = out[out.length - 1];
    if (!p || p.id !== r.projectId) {
      p = { id: r.projectId, name: r.projectName, tasks: [] };
      out.push(p);
    }
    if (r.taskId) p.tasks.push({ id: r.taskId, name: r.taskName! });
  }
  return out;
}

export interface ManagedProject {
  id: string;
  name: string;
  archived: boolean;
  tasks: Array<{ id: string; name: string }>;
  /** Tasks archived but still shown nowhere; only their count matters on the page. */
  archivedTaskCount: number;
}

/** Projects for the management page: active first (by name), then archived. Requires projects.manage. */
export async function listProjectsForManagement(db: Db, viewer: Viewer): Promise<ManagedProject[]> {
  await assertCan(db, viewer, 'projects.manage');
  const rows = await db
    .select({
      projectId: projects.id,
      projectName: projects.name,
      projectArchivedAt: projects.archivedAt,
      taskId: tasks.id,
      taskName: tasks.name,
      taskArchivedAt: tasks.archivedAt,
    })
    .from(projects)
    .leftJoin(tasks, and(eq(tasks.projectId, projects.id), eq(tasks.companyId, projects.companyId)))
    .where(eq(projects.companyId, viewer.companyId))
    .orderBy(asc(projects.name), asc(projects.id), asc(tasks.name), asc(tasks.id));
  const out: ManagedProject[] = [];
  for (const r of rows) {
    let p = out[out.length - 1];
    if (!p || p.id !== r.projectId) {
      p = {
        id: r.projectId,
        name: r.projectName,
        archived: r.projectArchivedAt !== null,
        tasks: [],
        archivedTaskCount: 0,
      };
      out.push(p);
    }
    if (r.taskId) {
      if (r.taskArchivedAt) p.archivedTaskCount += 1;
      else p.tasks.push({ id: r.taskId, name: r.taskName! });
    }
  }
  return [...out.filter((p) => !p.archived), ...out.filter((p) => p.archived)];
}
