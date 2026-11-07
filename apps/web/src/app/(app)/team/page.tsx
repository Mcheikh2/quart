import type { Metadata } from 'next';
import Link from 'next/link';
import { Fragment } from 'react';
import { notFound } from 'next/navigation';
import { t, type Locale } from '@quart/shared';
import { getDb } from '@/server/db/client';
import type { Role } from '@/server/db/schema';
import { listPendingInvites } from '@/server/invites';
import { listDeactivationDates, listMembers } from '@/server/members';
import { getRequestLocale } from '@/server/locale';
import { roleCan } from '@/server/permissions';
import { listTeams } from '@/server/teams';
import { requireWebViewer } from '@/server/web-session';
import { ActionForm } from '../ActionForm';
import { plural } from '../plural';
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

/** "12 novembre", with a no-break space so the day never wraps away from the month. */
function dayMonth(locale: Locale, at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat(locale === 'fr' ? 'fr-FR' : 'en-GB', {
    day: 'numeric',
    month: 'long',
    timeZone,
  })
    .format(at)
    .replace(' ', ' ');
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

  const ledeParts = [
    plural(locale, active.length, 'team.lede.activeOne', 'team.lede.activeMany'),
    ...(pending.length > 0
      ? [plural(locale, pending.length, 'team.lede.pendingOne', 'team.lede.pendingMany')]
      : []),
    ...(gone.length > 0
      ? [plural(locale, gone.length, 'team.lede.deactivatedOne', 'team.lede.deactivatedMany')]
      : []),
  ];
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
          <p className={ui.lede}>{ledeParts.join(', ')}.</p>
        </div>
      </div>

      <InviteProvider>
        <div className={ui.body}>
          <div>
            <div className={ui.sheet}>
              <div className={`${s.tr} ${s.th}`}>
                <div>{t(locale, 'team.col.person')}</div>
                <div>{t(locale, 'team.col.role')}</div>
                <div>{t(locale, 'team.col.teams')}</div>
                <div>{t(locale, 'team.col.status')}</div>
                <div />
              </div>

              {active.map((m) => {
                const self = m.membershipId === viewer.membershipId;
                const editableRole = !self && (m.role !== 'owner' || viewerIsOwner);
                const canDeactivate = editableRole;
                const confirming = canDeactivate && deactivate === m.membershipId;
                return (
                  <Fragment key={m.membershipId}>
                    <div className={confirming ? `${s.tr} ${s.confirming}` : s.tr}>
                      <div className={s.who}>
                        <b>
                          {m.name}
                          {self ? <em className={s.you}>{t(locale, 'team.you')}</em> : null}
                        </b>
                        <span>{m.email}</span>
                      </div>
                      <div className={editableRole ? undefined : s.plain}>
                        {editableRole ? (
                          <RoleSelect
                            membershipId={m.membershipId}
                            role={m.role}
                            options={roleOptions}
                            label={t(locale, 'team.roleFor', { name: m.name })}
                          />
                        ) : (
                          t(locale, `role.${m.role}`)
                        )}
                      </div>
                      <div className={m.teams.length === 0 ? ui.muted : undefined}>
                        {m.teams.length === 0 ? t(locale, 'team.noTeam') : m.teams.join(', ')}
                      </div>
                      <div className={s.st}>{t(locale, 'team.status.active')}</div>
                      <div className={s.act}>
                        {canDeactivate ? (
                          <Link
                            href={`/team?deactivate=${m.membershipId}`}
                            className={confirming ? `${ui.quiet} ${ui.quietOn}` : ui.quiet}
                            scroll={false}
                          >
                            {t(locale, 'team.deactivate')}
                          </Link>
                        ) : null}
                      </div>
                    </div>
                    {confirming ? (
                      <div className={s.confirm} role="group" aria-label={t(locale, 'team.confirm.title', { name: m.name })}>
                        <ActionForm action={deactivateAction}>
                          <input type="hidden" name="membershipId" value={m.membershipId} />
                          <p>
                            <b>{t(locale, 'team.confirm.title', { name: m.name })}</b>{' '}
                            {t(locale, 'team.confirm.body')}
                          </p>
                          <div className={s.acts}>
                            <button type="submit" className={ui.btn}>
                              {t(locale, 'team.confirm.submit')}
                            </button>
                            <Link href="/team" className={`${ui.btn} ${ui.ghost}`} scroll={false}>
                              {t(locale, 'common.cancel')}
                            </Link>
                          </div>
                        </ActionForm>
                      </div>
                    ) : null}
                  </Fragment>
                );
              })}

              {pending.map((inv) => (
                <div className={s.tr} key={inv.id}>
                  <div className={s.who}>
                    <b>{inv.email}</b>
                    <span>{t(locale, 'team.noAccount')}</span>
                  </div>
                  <div className={s.plain}>{t(locale, `role.${inv.role}`)}</div>
                  <div className={ui.muted}>–</div>
                  <div className={`${s.st} ${s.pending}`}>
                    {t(locale, 'team.status.pending')}
                    <small>
                      {t(locale, 'team.status.expires', {
                        date: dayMonth(locale, inv.expiresAt, viewer.timezone),
                      })}
                    </small>
                  </div>
                  <div className={s.act}>
                    <ResendButton
                      inviteId={inv.id}
                      label={t(locale, 'team.newLink')}
                      title={t(locale, 'team.newLinkTitle')}
                    />
                  </div>
                </div>
              ))}

              {gone.map((m) => {
                const when = deactivatedOn.get(m.membershipId);
                return (
                  <div className={`${s.tr} ${s.off}`} key={m.membershipId}>
                    <div className={s.who}>
                      <b>{m.name}</b>
                      <span>{m.email}</span>
                    </div>
                    <div className={s.plain}>{t(locale, `role.${m.role}`)}</div>
                    <div>{m.teams.length > 0 ? m.teams.join(', ') : '–'}</div>
                    <div className={s.st}>
                      {t(locale, 'team.status.deactivated')}
                      {when ? (
                        <small>
                          {t(locale, 'team.status.deactivatedOn', {
                            date: dayMonth(locale, when, viewer.timezone),
                          })}
                        </small>
                      ) : null}
                    </div>
                    <div />
                  </div>
                );
              })}
            </div>

            <div className={ui.h4row}>
              <h2 className={ui.h4}>{t(locale, 'team.teams.title')}</h2>
              <span>
                {plural(locale, teams.length, 'team.teams.countOne', 'team.teams.countMany')}
              </span>
            </div>
            <div className={`${ui.sheet} ${s.teams}`}>
              {teams.length > 0 ? (
                <div className={`${s.tr} ${s.th}`}>
                  <div>{t(locale, 'team.teams.col.team')}</div>
                  <div>{t(locale, 'team.teams.col.managers')}</div>
                  <div>{t(locale, 'team.teams.col.members')}</div>
                  <div />
                </div>
              ) : (
                <p className={s.empty}>{t(locale, 'team.teams.empty')}</p>
              )}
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
                  <div className={s.tr} key={team.id}>
                    <div className={s.who}>
                      <b>{team.name}</b>
                      <span>
                        {plural(
                          locale,
                          team.members.length,
                          'team.teams.peopleOne',
                          'team.teams.peopleMany',
                        )}
                      </span>
                    </div>
                    <div className={team.managers.length === 0 ? ui.muted : undefined}>
                      {team.managers.length === 0
                        ? t(locale, 'team.teams.noManager')
                        : team.managers.map((p) => p.name).join(', ')}
                    </div>
                    <div>{team.members.map((p) => p.name).join(', ')}</div>
                    <div className={s.act}>
                      <Link href={`/team?edit=${team.id}`} className={ui.quiet} scroll={false}>
                        {t(locale, 'team.teams.edit')}
                      </Link>
                    </div>
                  </div>
                ),
              )}
              <div className={s.newteam}>
                <ActionForm action={createTeamAction}>
                  <input
                    className={`${ui.inp} ${ui.sm}`}
                    name="name"
                    aria-label={t(locale, 'team.teams.newName')}
                    placeholder={t(locale, 'team.teams.newName')}
                    maxLength={120}
                  />
                  <button type="submit" className={`${ui.btn} ${ui.ghost}`}>
                    {t(locale, 'team.teams.create')}
                  </button>
                </ActionForm>
              </div>
            </div>
          </div>

          <aside>
            <h2 className={ui.h4}>{t(locale, 'team.invite.title')}</h2>
            <InvitePanel locale={locale} />
          </aside>
        </div>
      </InviteProvider>
    </>
  );
}

