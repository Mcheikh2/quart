'use client';

import { useState, useTransition } from 'react';
import { changeRoleAction } from './actions';
import ui from '../ui.module.css';
import s from './team.module.css';

/** Role of a person, saved as soon as it changes. A refused change is explained under the select. */
export function RoleSelect({
  membershipId,
  role,
  options,
  label,
}: {
  membershipId: string;
  role: string;
  options: Array<{ value: string; label: string }>;
  label: string;
}) {
  const [value, setValue] = useState(role);
  const [error, setError] = useState<string>();
  const [pending, start] = useTransition();
  // A change made elsewhere (another tab, a refresh) wins over what this select remembers.
  const [seen, setSeen] = useState(role);
  if (seen !== role) {
    setSeen(role);
    setValue(role);
  }
  return (
    <>
      <select
        className={`${ui.inp} ${ui.sm}`}
        aria-label={label}
        value={value}
        disabled={pending}
        onChange={(e) => {
          const next = e.target.value;
          setValue(next);
          setError(undefined);
          start(async () => {
            const res = await changeRoleAction(membershipId, next);
            if (res.error) {
              setValue(role);
              setError(res.error);
            }
          });
        }}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      {error ? (
        <span className={s.rowErr} role="alert">
          {error}
        </span>
      ) : null}
    </>
  );
}
