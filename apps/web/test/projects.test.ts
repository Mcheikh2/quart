import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeDb, type Db } from '@/server/db/client';
import { auditLog } from '@/server/db/schema';
import {
  archiveProject,
  archiveTask,
  createProject,
  createTask,
  listProjectsForTracking,
  renameProject,
} from '@/server/projects';
import { createTestDb } from './helpers/db';
import { insertCompany, insertMembership, insertUser, viewerFor } from './helpers/factories';

describe('projects and tasks', () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(() => closeDb(db));

  async function world() {
    const company = await insertCompany(db);
    const mk = async (role: 'owner' | 'admin' | 'manager' | 'employee', cid = company.id) =>
      viewerFor(await insertMembership(db, cid, (await insertUser(db)).id, role));
    const manager = await mk('manager');
    const employee = await mk('employee');
    const other = await insertCompany(db);
    const otherManager = await mk('manager', other.id);
    return { manager, employee, otherManager };
  }
  const now = new Date('2026-11-07T10:00:00Z');
  const code = (p: Promise<unknown>) =>
    p.then(
      () => 'ok',
      (e) => e.code,
    );

  it('manager creates project', async () => {
    const { manager } = await world();
    const { projectId } = await createProject(db, manager, '  Website ');
    const list = await listProjectsForTracking(db, manager);
    expect(list).toEqual([{ id: projectId, name: 'Website', tasks: [] }]);
    const rows = await db.select().from(auditLog).where(eq(auditLog.action, 'project.created'));
    expect(rows).toHaveLength(1);
  });

  it('employee cannot create', async () => {
    const { employee, manager } = await world();
    expect(await code(createProject(db, employee, 'X'))).toBe('forbidden');
    const { projectId } = await createProject(db, manager, 'P');
    expect(await code(createTask(db, employee, projectId, 'T'))).toBe('forbidden');
    expect(await code(renameProject(db, employee, projectId, 'Q'))).toBe('forbidden');
    expect(await code(archiveProject(db, employee, projectId, now))).toBe('forbidden');
  });

  it('archived project hidden from tracking list', async () => {
    const { manager, employee } = await world();
    const { projectId } = await createProject(db, manager, 'P');
    await createTask(db, manager, projectId, 'T');
    await archiveProject(db, manager, projectId, now);
    await archiveProject(db, manager, projectId, new Date('2026-11-08T10:00:00Z'));
    expect(await listProjectsForTracking(db, employee)).toEqual([]);
    expect(await code(createTask(db, manager, projectId, 'T2'))).toBe('validation');
    const rows = await db.select().from(auditLog).where(eq(auditLog.action, 'project.archived'));
    expect(rows).toHaveLength(1);
  });

  it('archived task hidden, tasks sorted by name', async () => {
    const { manager } = await world();
    const { projectId } = await createProject(db, manager, 'P');
    const { taskId: b } = await createTask(db, manager, projectId, 'b');
    const { taskId: a } = await createTask(db, manager, projectId, 'A');
    const { taskId: c } = await createTask(db, manager, projectId, 'c');
    await archiveTask(db, manager, c, now);
    const list = await listProjectsForTracking(db, manager);
    expect(list[0]!.tasks.map((t) => t.id)).toEqual([a, b]);
  });

  it('cross-company project id is not_found', async () => {
    const { manager, otherManager } = await world();
    const { projectId } = await createProject(db, otherManager, 'Theirs');
    const { taskId } = await createTask(db, otherManager, projectId, 'T');
    expect(await code(renameProject(db, manager, projectId, 'x'))).toBe('not_found');
    expect(await code(archiveProject(db, manager, projectId, now))).toBe('not_found');
    expect(await code(createTask(db, manager, projectId, 'x'))).toBe('not_found');
    expect(await code(archiveTask(db, manager, taskId, now))).toBe('not_found');
    expect(await code(archiveTask(db, manager, 'not-a-uuid', now))).toBe('not_found');
    expect(await listProjectsForTracking(db, manager)).toEqual([]);
  });

  it('empty company returns []', async () => {
    const { manager } = await world();
    expect(await listProjectsForTracking(db, manager)).toEqual([]);
  });

  it('validates names and rejects active duplicates', async () => {
    const { manager, otherManager } = await world();
    expect(await code(createProject(db, manager, '   '))).toBe('validation');
    expect(await code(createProject(db, manager, 'x'.repeat(121)))).toBe('validation');
    await createProject(db, manager, 'x'.repeat(120));
    const { projectId } = await createProject(db, manager, 'Alpha');
    expect(await code(createProject(db, manager, 'alpha'))).toBe('validation');
    expect(await code(createProject(db, otherManager, 'alpha'))).toBe('ok');
    const { projectId: p2 } = await createProject(db, manager, 'Beta');
    expect(await code(renameProject(db, manager, p2, 'ALPHA'))).toBe('validation');
    expect(await code(renameProject(db, manager, projectId, 'ALPHA'))).toBe('ok');
    await createTask(db, manager, projectId, 'Task');
    expect(await code(createTask(db, manager, projectId, ' task '))).toBe('validation');
    expect(await code(createTask(db, manager, p2, 'task'))).toBe('ok');
    // archived names are free again
    await archiveProject(db, manager, p2, now);
    expect(await code(createProject(db, manager, 'beta'))).toBe('ok');
    const renamed = await db.select().from(auditLog).where(eq(auditLog.action, 'project.renamed'));
    expect(renamed[0]!.meta).toEqual({ from: 'Alpha', to: 'ALPHA' });
  });
});
