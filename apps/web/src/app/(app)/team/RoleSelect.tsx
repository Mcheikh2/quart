'use client';

import { useId, useState, useTransition } from 'react';
import { Select } from '@/components/Select';
import { FormError } from '../ActionForm';
import { changeRoleAction } from './actions';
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
  const errorId = `${useId()}-error`;
  // A change made elsewhere (another tab, a refresh) wins over what this select remembers.
  const [seen, setSeen] = useState(role);
  if (seen !== role) {
    setSeen(role);
    setValue(role);
  }
  return (
    <>
      <Select
        className={s.roleSelect}
        aria-label={label}
        options={options}
        value={value}
        disabled={pending}
        aria-describedby={error ? errorId : undefined}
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
      />
      {error ? <FormError id={errorId}>{error}</FormError> : null}
    </>
  );
}
