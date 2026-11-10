import type { Metadata } from 'next';
import Link from 'next/link';
import { Fragment, type ReactNode } from 'react';
import { notFound } from 'next/navigation';
import { t, type Locale } from '@quart/shared';
import { Button, buttonClass } from '@/components/Button';
import { Field } from '@/components/Field';
import { Icon } from '@/components/Icon';
import { Table } from '@/components/Table';
import { cx } from '@/components/cx';
import { getDb } from '@/server/db/client';
import type { Role } from '@/server/db/schema';
import { listPendingInvites } from '@/server/invites';
import { listDeactivationDates, listMembers } from '@/server/members';
import { getRequestLocale } from '@/server/locale';
import { roleCan } from '@/server/permissions';
import { listTeams } from '@/server/teams';
import { requireWebViewer } from '@/server/web-session';
import { ActionForm } from '../ActionForm';
import { plural, pluralKey } from '../plural';
import { rich } from '../today/rich';
import { initials } from '../today/view';
import { createTeamAction, deactivateAction } from './actions';
import { InvitePanel, InviteProvider, ResendButton } from './InvitePanel';
import { RoleSelect } from './RoleSelect';
import { TeamEditor } from './TeamEditor';
import ui from '../ui.module.css';
import s from './team.module.css';

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'nav.team') };
}

const RANK: Record<Role, number> = { owner: 0, admin: 1, manager: 2, employee: 3 };
const NBSP = '\u00a0';

/** "12 novembre", with a no-break space so the day never wraps away from the month. */
function dayMonth(locale: Locale, at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat(locale === 'fr' ? 'fr-FR' : 'en-GB', {
    day: 'numeric',
    month: 'long',
    timeZone,
  })
    .format(at)
    .replace(' ', NBSP);
}

/** The round initials in front of a name. Someone with no account yet gets a dashed ring. */
function Avatar({ text, pending = false }: { text: string; pending?: boolean }) {
  return (
    <span className={s.avatar} data-pending={pending ? 'true' : undefined} aria-hidden="true">
      {text}
    </span>
  );
}

/** A person's name over a second line (the address, or why there is none). */
function Who({ avatar, name, sub, tag }: { avatar: ReactNode; name: string; sub: string; tag?: string }) {
  return (
    <span className={s.who}>
      {avatar}
      <span className={s.id}>
        <span className={s.name}>
          {name}
          {tag ? <span className={s.you}>{tag}</span> : null}
        </span>
        <span className={s.sub}>{sub}</span>
      </span>
    </span>
  );
}

/**
 * Team: people and roles, invitations, and teams. Owners and admins only (people.manage); anyone
 * else gets a 404. Deactivating asks for confirmation on the same page (?deactivate=...), with no
 * client script involved; editing a team is ?edit=....
 */
export default async function TeamPage({
  searchParams,
}: {
  searchParams: Promise<{ deactivate?: string; edit?: string }>;
}) {
  const viewer = await requireWebViewer();
  if (!roleCan(viewer.role, 'people.manage')) notFound();
  const { locale } = viewer;
  const { deactivate, edit } = await searchParams;
  const db = await getDb();
  const now = new Date();

  const [members, pending, teams, deactivatedOn] = await Promise.all([
    listMembers(db, viewer),
    listPendingInvites(db, viewer, now),
    listTeams(db, viewer),
    listDeactivationDates(db, viewer),
  ]);
  const active = members
    .filter((m) => m.status === 'active')
    .sort((a, b) => RANK[a.role] - RANK[b.role] || a.name.localeCompare(b.name));
  const gone = members.filter((m) => m.status === 'deactivated');
  const viewerIsOwner = viewer.role === 'owner';

  const counts = [
    { n: active.length, one: 'team.lede.activeOne', many: 'team.lede.activeMany' },
    { n: pending.length, one: 'team.lede.pendingOne', many: 'team.lede.pendingMany' },
    { n: gone.length, one: 'team.lede.deactivatedOne', many: 'team.lede.deactivatedMany' },
  ] as const;
  const roleOptions = (viewerIsOwner ? (['owner', 'admin', 'manager', 'employee'] as const) : (['admin', 'manager', 'employee'] as const)).map(
    (r) => ({ value: r, label: t(locale, `role.${r}`) }),
  );
  const people = active.map((m) => ({
    id: m.membershipId,
    name: m.name,
    canManage: m.role !== 'employee',
  }));

  return (
    <>
      <div className={ui.head}>
        <div>
          <h1 className={ui.title}>{t(locale, 'nav.team')}</h1>
          <ul className={ui.sum}>
            {counts
              .filter((c, i) => i === 0 || c.n > 0)
              .map((c) => (
                <li key={c.one}>
                  {rich(t(locale, pluralKey(locale, c.n, c.one, c.many)), {
                    count: <b className={ui.num}>{c.n}</b>,
                  })}
                </li>
              ))}
          </ul>
        </div>
      </div>

      <InviteProvider>
        <div className={cx(ui.body, ui.bodyWide)}>
          <div className={ui.main}>
            <Table
              label={t(locale, 'team.people')}
              className={s.people}
              head={
                <Table.Row>
                  <Table.Cell header="col">{t(locale, 'team.col.person')}</Table.Cell>
                  <Table.Cell header="col" className={s.colRole}>
                    {t(locale, 'team.col.role')}
                  </Table.Cell>
                  <Table.Cell header="col" className={s.colTeams}>
                    {t(locale, 'team.col.teams')}
                  </Table.Cell>
                  <Table.Cell header="col" className={s.colStatus}>
                    {t(locale, 'team.col.status')}
                  </Table.Cell>
                  <Table.Cell className={s.colAct} />
                </Table.Row>
              }
            >
              {active.map((m) => {
                const self = m.membershipId === viewer.membershipId;
                const editableRole = !self && (m.role !== 'owner' || viewerIsOwner);
                const canDeactivate = editableRole;
                const confirming = canDeactivate && deactivate === m.membershipId;
                const title = t(locale, 'team.confirm.title', { name: m.name });
                return (
                  <Fragment key={m.membershipId}>
                    <Table.Row data-confirming={confirming ? 'true' : undefined} className={s.row}>
                      <Table.Cell header="row">
                        <Who
                          avatar={<Avatar text={initials(m.name)} />}
                          name={m.name}
                          sub={m.email}
                          tag={self ? t(locale, 'team.you') : undefined}
                        />
                      </Table.Cell>
                      <Table.Cell>
                        {editableRole ? (
                          <RoleSelect
                            membershipId={m.membershipId}
                            role={m.role}
                            options={roleOptions}
                            label={t(locale, 'team.roleFor', { name: m.name })}
                          />
                        ) : (
                          <span className={s.plain}>{t(locale, `role.${m.role}`)}</span>
                        )}
                      </Table.Cell>
                      <Table.Cell className={cx(s.teamsCell, m.teams.length === 0 && ui.muted)}>
                        {m.teams.length === 0 ? t(locale, 'team.noTeam') : m.teams.join(', ')}
                      </Table.Cell>
                      <Table.Cell>
                        <span className={s.status}>
                          <Icon name="check" />
                          {t(locale, 'team.status.active')}
                        </span>
                      </Table.Cell>
                      <Table.Cell align="end">
                        {canDeactivate ? (
                          <Link
                            href={`/team?deactivate=${m.membershipId}`}
                            className={cx(buttonClass('ghost', 'sm'), s.rowAction)}
                            scroll={false}
                          >
                            {t(locale, 'team.deactivate')}
                          </Link>
                        ) : null}
                      </Table.Cell>
                    </Table.Row>
                    {confirming ? (
                      <Table.Row className={s.confirmRow}>
                        <Table.Cell colSpan={5}>
                          <div className={s.confirm} role="group" aria-label={title}>
                            <ActionForm action={deactivateAction}>
                              <input type="hidden" name="membershipId" value={m.membershipId} />
                              <p>
                                <b>{title}</b> {t(locale, 'team.confirm.body')}
                              </p>
                              <div className={s.acts}>
                                <Button type="submit" variant="danger" size="sm" icon="no-entry">
                                  {t(locale, 'team.confirm.submit')}
                                </Button>
                                <Link href="/team" className={buttonClass('secondary', 'sm')} scroll={false}>
                                  {t(locale, 'common.cancel')}
                                </Link>
                              </div>
                            </ActionForm>
                          </div>
                        </Table.Cell>
                      </Table.Row>
                    ) : null}
                  </Fragment>
                );
              })}

              {pending.map((inv) => (
                <Table.Row key={inv.id} className={s.row}>
                  <Table.Cell header="row">
                    <Who
                      avatar={<Avatar text={initials(inv.email)} pending />}
                      name={inv.email}
                      sub={t(locale, 'team.noAccount')}
                    />
                  </Table.Cell>
                  <Table.Cell>
                    <span className={s.plain}>{t(locale, `role.${inv.role}`)}</span>
                  </Table.Cell>
                  <Table.Cell className={ui.muted}>–</Table.Cell>
                  <Table.Cell>
                    <span className={s.status}>
                      <Icon name="mail" />
                      {t(locale, 'team.status.pending')}
                    </span>
                    <span className={s.statusSub}>
                      {t(locale, 'team.status.expires', {
                        date: dayMonth(locale, inv.expiresAt, viewer.timezone),
                      })}
                    </span>
                  </Table.Cell>
                  <Table.Cell align="end">
                    <ResendButton
                      inviteId={inv.id}
                      label={t(locale, 'team.newLink')}
                      title={t(locale, 'team.newLinkTitle')}
                    />
                  </Table.Cell>
                </Table.Row>
              ))}

              {gone.map((m) => {
                const when = deactivatedOn.get(m.membershipId);
                return (
                  <Table.Row key={m.membershipId} className={s.row} data-off="true">
                    <Table.Cell header="row">
                      <Who avatar={<Avatar text={initials(m.name)} />} name={m.name} sub={m.email} />
                    </Table.Cell>
                    <Table.Cell>
                      <span className={s.plain}>{t(locale, `role.${m.role}`)}</span>
                    </Table.Cell>
                    <Table.Cell className={s.teamsCell}>
                      {m.teams.length > 0 ? m.teams.join(', ') : '–'}
                    </Table.Cell>
                    <Table.Cell>
                      <span className={s.status}>
                        <Icon name="no-entry" />
                        {t(locale, 'team.status.deactivated')}
                      </span>
                      {when ? (
                        <span className={s.statusSub}>
                          {t(locale, 'team.status.deactivatedOn', {
                            date: dayMonth(locale, when, viewer.timezone),
                          })}
                        </span>
                      ) : null}
                    </Table.Cell>
                    <Table.Cell />
                  </Table.Row>
                );
              })}
            </Table>

            <div className={ui.tableHead}>
              <h2>{t(locale, 'team.teams.title')}</h2>
              <span>{plural(locale, teams.length, 'team.teams.countOne', 'team.teams.countMany')}</span>
            </div>
            <Table
              label={t(locale, 'team.teams.title')}
              className={s.teams}
              head={
                teams.length > 0 ? (
                  <Table.Row>
                    <Table.Cell header="col" className={s.colTeam}>
                      {t(locale, 'team.teams.col.team')}
                    </Table.Cell>
                    <Table.Cell header="col" className={s.colManagers}>
                      {t(locale, 'team.teams.col.managers')}
                    </Table.Cell>
                    <Table.Cell header="col">{t(locale, 'team.teams.col.members')}</Table.Cell>
                    <Table.Cell className={s.colAct} />
                  </Table.Row>
                ) : undefined
              }
            >
              {teams.length === 0 ? (
                <Table.Row>
                  <Table.Cell colSpan={4} className={ui.muted}>
                    {t(locale, 'team.teams.empty')}
                  </Table.Cell>
                </Table.Row>
              ) : null}
              {teams.map((team) =>
                edit === team.id ? (
                  <TeamEditor
                    key={team.id}
                    locale={locale}
                    teamId={team.id}
                    name={team.name}
                    people={people}
                    initialManagers={team.managers.map((p) => p.membershipId)}
                    initialMembers={team.members.map((p) => p.membershipId)}
                  />
                ) : (
                  <Table.Row key={team.id} className={s.row}>
                    <Table.Cell header="row">
                      <span className={s.name}>{team.name}</span>
                      <span className={s.sub}>
                        {plural(locale, team.members.length, 'team.teams.peopleOne', 'team.teams.peopleMany')}
                      </span>
                    </Table.Cell>
                    <Table.Cell className={team.managers.length === 0 ? ui.muted : undefined}>
                      {team.managers.length === 0
                        ? t(locale, 'team.teams.noManager')
                        : team.managers.map((p) => p.name).join(', ')}
                    </Table.Cell>
                    <Table.Cell className={s.members}>{team.members.map((p) => p.name).join(', ')}</Table.Cell>
                    <Table.Cell align="end">
                      <Link
                        href={`/team?edit=${team.id}`}
                        className={cx(buttonClass('ghost', 'sm'), s.rowAction)}
                        scroll={false}
                      >
                        {t(locale, 'team.teams.edit')}
                      </Link>
                    </Table.Cell>
                  </Table.Row>
                ),
              )}
              <Table.Row className={s.footRow}>
                <Table.Cell colSpan={4}>
                  <ActionForm action={createTeamAction} className={s.newTeam}>
                    <Field
                      className={s.newTeamName}
                      name="name"
                      label={t(locale, 'team.teams.newName')}
                      labelHidden
                      placeholder={t(locale, 'team.teams.newName')}
                      maxLength={120}
                      autoComplete="off"
                    />
                    <Button type="submit" icon="plus">
                      {t(locale, 'team.teams.create')}
                    </Button>
                  </ActionForm>
                </Table.Cell>
              </Table.Row>
            </Table>
          </div>

          <aside className={ui.side}>
            <InvitePanel locale={locale} />
          </aside>
        </div>
      </InviteProvider>
    </>
  );
}
