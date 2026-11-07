'use client';

import Link from 'next/link';
import { useState } from 'react';
import { t, type Locale } from '@quart/shared';
import { ActionForm } from '../ActionForm';
import { plural } from '../plural';
import { saveTeamAction } from './actions';
import ui from '../ui.module.css';
import s from './team.module.css';

export interface Candidate {
  id: string;
  name: string;
  /** Employees can be members but not managers. */
  canManage: boolean;
}

/** The row of a team being edited: managers and members as chips, a select to add someone. */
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
    <ActionForm action={saveTeamAction} className={s.edit}>
      <input type="hidden" name="teamId" value={teamId} />
      {managers.map((id) => (
        <input key={`m-${id}`} type="hidden" name="managers" value={id} />
      ))}
      {members.map((id) => (
        <input key={`p-${id}`} type="hidden" name="members" value={id} />
      ))}
      <div className={s.cols}>
        <div className={s.who}>
          <b>{name}</b>
          <span>{plural(locale, members.length, 'team.teams.peopleOne', 'team.teams.peopleMany')}</span>
        </div>
        <Picker
          locale={locale}
          chosen={managers}
          options={people.filter((p) => p.canManage)}
          byId={byId}
          onChange={setManagers}
        />
        <Picker locale={locale} chosen={members} options={people} byId={byId} onChange={setMembers} />
        <div />
      </div>
      <div className={s.foot}>
        <button type="submit" className={ui.btn}>
          {t(locale, 'team.teams.save')}
        </button>
        <Link href="/team" className={`${ui.btn} ${ui.ghost}`}>
          {t(locale, 'common.cancel')}
        </Link>
        <p className={ui.hint}>{t(locale, 'team.teams.hint')}</p>
      </div>
    </ActionForm>
  );
}

function Picker({
  locale,
  chosen,
  options,
  byId,
  onChange,
}: {
  locale: Locale;
  chosen: string[];
  options: Candidate[];
  byId: Map<string, Candidate>;
  onChange: (ids: string[]) => void;
}) {
  const free = options.filter((o) => !chosen.includes(o.id));
  return (
    <div>
      {chosen.map((id) => {
        const label = byId.get(id)?.name ?? id;
        return (
          <span key={id} className={s.chip}>
            {label}
            <button
              type="button"
              aria-label={t(locale, 'team.teams.remove', { name: label })}
              onClick={() => onChange(chosen.filter((c) => c !== id))}
            >
              ×
            </button>
          </span>
        );
      })}
      {chosen.length > 0 ? <br /> : null}
      <select
        className={`${ui.inp} ${ui.sm} ${s.add}`}
        value=""
        aria-label={t(locale, 'team.teams.add')}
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
      </select>
    </div>
  );
}
