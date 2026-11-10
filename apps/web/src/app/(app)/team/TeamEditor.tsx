'use client';

import Link from 'next/link';
import { useId, useState } from 'react';
import { t, type Locale } from '@quart/shared';
import { Button, buttonClass } from '@/components/Button';
import { Icon } from '@/components/Icon';
import { Select } from '@/components/Select';
import { Table } from '@/components/Table';
import { ActionForm } from '../ActionForm';
import { plural } from '../plural';
import { saveTeamAction } from './actions';
import s from './team.module.css';

export interface Candidate {
  id: string;
  name: string;
  /** Employees can be members but not managers. */
  canManage: boolean;
}

/**
 * The teams table's row for a team being edited, across the table: its managers and members as
 * tags, a select under each to add someone, then save or cancel.
 */
export function TeamEditor({
  locale,
  teamId,
  name,
  people,
  initialManagers,
  initialMembers,
}: {
  locale: Locale;
  teamId: string;
  name: string;
  people: Candidate[];
  initialManagers: string[];
  initialMembers: string[];
}) {
  const [managers, setManagers] = useState(initialManagers);
  const [members, setMembers] = useState(initialMembers);
  const byId = new Map(people.map((p) => [p.id, p]));

  return (
    <Table.Row className={s.editRow}>
      <Table.Cell colSpan={4}>
        <ActionForm action={saveTeamAction} className={s.edit}>
          <input type="hidden" name="teamId" value={teamId} />
          {managers.map((id) => (
            <input key={`m-${id}`} type="hidden" name="managers" value={id} />
          ))}
          {members.map((id) => (
            <input key={`p-${id}`} type="hidden" name="members" value={id} />
          ))}
          <div className={s.editHead}>
            <span className={s.name}>{name}</span>
            <span className={s.sub}>
              {plural(locale, members.length, 'team.teams.peopleOne', 'team.teams.peopleMany')}
            </span>
          </div>
          <div className={s.editCols}>
            <Picker
              locale={locale}
              label={t(locale, 'team.teams.col.managers')}
              chosen={managers}
              options={people.filter((p) => p.canManage)}
              byId={byId}
              onChange={setManagers}
            />
            <Picker
              locale={locale}
              label={t(locale, 'team.teams.col.members')}
              chosen={members}
              options={people}
              byId={byId}
              onChange={setMembers}
            />
          </div>
          <div className={s.editFoot}>
            <Button type="submit" variant="primary" size="sm">
              {t(locale, 'team.teams.save')}
            </Button>
            <Link href="/team" className={buttonClass('secondary', 'sm')}>
              {t(locale, 'common.cancel')}
            </Link>
            <p className={s.editHint}>{t(locale, 'team.teams.hint')}</p>
          </div>
        </ActionForm>
      </Table.Cell>
    </Table.Row>
  );
}

function Picker({
  locale,
  label,
  chosen,
  options,
  byId,
  onChange,
}: {
  locale: Locale;
  label: string;
  chosen: string[];
  options: Candidate[];
  byId: Map<string, Candidate>;
  onChange: (ids: string[]) => void;
}) {
  const labelId = useId();
  const free = options.filter((o) => !chosen.includes(o.id));
  return (
    <div className={s.pick} role="group" aria-labelledby={labelId}>
      <span className={s.pickLabel} id={labelId}>
        {label}
      </span>
      {chosen.length > 0 ? (
        <ul className={s.chips}>
          {chosen.map((id) => {
            const name = byId.get(id)?.name ?? id;
            return (
              <li key={id} className={s.chip}>
                {name}
                <button
                  type="button"
                  aria-label={t(locale, 'team.teams.remove', { name })}
                  onClick={() => onChange(chosen.filter((c) => c !== id))}
                >
                  <Icon name="x" />
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      <Select
        className={s.add}
        aria-label={t(locale, 'team.teams.add')}
        value=""
        disabled={free.length === 0}
        onChange={(e) => {
          if (e.target.value) onChange([...chosen, e.target.value]);
        }}
      >
        <option value="">{t(locale, 'team.teams.add')}</option>
        {free.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
      </Select>
    </div>
  );
}
