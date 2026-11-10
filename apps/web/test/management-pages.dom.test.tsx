// @vitest-environment jsdom
/**
 * The Team and Projects pages themselves, rendered in a DOM (jsdom) from the server components
 * with their data stubbed: the names their tables carry, and the row actions they draw.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { t } from '@quart/shared';

// A plain anchor; Next's own props (scroll, prefetch) are not attributes.
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode } & Record<string, unknown>) => (
    <a href={href} {...Object.fromEntries(Object.entries(rest).filter(([k]) => k !== 'scroll' && k !== 'prefetch'))}>
      {children}
    </a>
  ),
}));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('notFound');
  },
}));

const data = vi.hoisted(() => ({
  viewer: {
    userId: 'u-me',
    name: 'Malek Chebbi',
    locale: 'fr' as 'fr' | 'en',
    timezone: 'Africa/Tunis',
    isSuperAdmin: false,
    membershipId: 'me',
    companyId: 'c1',
    role: 'owner' as const,
    companyStatus: 'active' as const,
    companyStatusChangedAt: null,
  },
}));
vi.mock('@/server/web-session', () => ({ requireWebViewer: async () => data.viewer }));
vi.mock('@/server/db/client', () => ({ getDb: async () => ({}) }));
vi.mock('@/server/locale', () => ({ getRequestLocale: async () => data.viewer.locale }));
vi.mock('@/server/permissions', () => ({ roleCan: () => true }));
vi.mock('@/server/members', () => ({
  listMembers: async () => [
    { membershipId: 'me', name: 'Malek Chebbi', email: 'owner@demo.quart', role: 'owner', status: 'active', teams: [] },
    { membershipId: 'sara', name: 'Sara Mansour', email: 'sara@demo.quart', role: 'employee', status: 'active', teams: ['Support'] },
  ],
  listDeactivationDates: async () => new Map(),
}));
vi.mock('@/server/invites', () => ({ listPendingInvites: async () => [] }));
vi.mock('@/server/teams', () => ({
  listTeams: async () => [
    { id: 't1', name: 'Support', managers: [], members: [{ membershipId: 'sara', name: 'Sara Mansour' }] },
  ],
}));
vi.mock('@/server/projects', () => ({
  listProjectsForManagement: async () => [
    { id: 'p1', name: 'Clients', archived: false, archivedTaskCount: 0, tasks: [{ id: 'k1', name: 'Maquettes' }] },
    { id: 'p2', name: 'Audit SEO', archived: false, archivedTaskCount: 0, tasks: [] },
    { id: 'p3', name: 'Refonte 2025', archived: true, archivedTaskCount: 0, tasks: [] },
  ],
}));
vi.mock('@/app/(app)/team/actions', () => ({
  inviteAction: vi.fn(),
  reissueInviteAction: vi.fn(),
  changeRoleAction: vi.fn(),
  saveTeamAction: vi.fn(),
  deactivateAction: vi.fn(),
  createTeamAction: vi.fn(),
}));
vi.mock('@/app/(app)/projects/actions', () => ({
  createProjectAction: vi.fn(),
  addTaskAction: vi.fn(),
  archiveProjectAction: vi.fn(),
  archiveTaskAction: vi.fn(),
}));

import TeamPage from '@/app/(app)/team/page';
import ProjectsPage from '@/app/(app)/projects/page';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

async function mountPage(page: Promise<ReactNode>) {
  const node = await page;
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

beforeEach(() => {
  data.viewer.locale = 'fr';
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

const captions = () => [...document.querySelectorAll('caption')].map((c) => c.textContent);

describe('the Team page', () => {
  it('names its two tables apart: the people, then the teams', async () => {
    await mountPage(TeamPage({ searchParams: Promise.resolve({}) }));
    expect(captions()).toEqual(['Personnes', t('fr', 'team.teams.title')]);
    act(() => root?.unmount());
    root = null;
    document.body.innerHTML = '';

    data.viewer.locale = 'en';
    await mountPage(TeamPage({ searchParams: Promise.resolve({}) }));
    expect(captions()).toEqual(['People', 'Teams']);
  });

  it("draws the invite panel's role switch compact, as the mockup does", async () => {
    await mountPage(TeamPage({ searchParams: Promise.resolve({}) }));
    const group = document.querySelector('[role="radiogroup"][aria-label="Rôle"]')!;
    expect(group).not.toBeNull();
    expect(group.getAttribute('data-full')).toBeNull();
    // nor stretched by the column it sits in (jsdom lays nothing out: read the rule)
    const css = readFileSync(join(__dirname, '../src/app/(app)/team/team.module.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    expect(css).toMatch(/\.group\s*\{[^}]*align-items:\s*flex-start/);
  });
});

describe('the Projects page', () => {
  it('keeps vermillon for confirmations: no row draws a danger button', async () => {
    await mountPage(ProjectsPage({ searchParams: Promise.resolve({ addTask: 'p1' }) }));
    expect(document.querySelectorAll('[data-variant="danger"]')).toHaveLength(0);
    // archiving a project is a quiet row action with its icon, as archiving a task is
    const archive = [...document.querySelectorAll('button')].filter((b) =>
      b.getAttribute('aria-label')?.startsWith(t('fr', 'projects.archiveProject')),
    );
    expect(archive.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Archiver le projet Clients',
      'Archiver le projet Audit SEO',
    ]);
    for (const b of archive) {
      expect(b.dataset.variant).toBe('ghost');
      expect(b.dataset.size).toBe('sm');
      expect(b.querySelector('svg[data-icon="archive"]')).not.toBeNull();
    }
  });
});
