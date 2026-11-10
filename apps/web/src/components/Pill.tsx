import { Icon, type IconName } from './Icon';
import s from './Pill.module.css';

/** The status tints of @quart/ui-tokens (`--pill-<tone>-bg` / `--pill-<tone>-fg`). */
export type PillTone = 'work' | 'idle' | 'late' | 'off' | 'stop' | 'trial' | 'active' | 'ro' | 'susp';

/**
 * A squared status tag: an icon shape plus a label, never colour alone. StatusPill and
 * CompanyStatusPill pick the icon and tone from the status; use those for people and companies.
 */
export function Pill({ tone, icon, label }: { tone: PillTone; icon: IconName; label: string }) {
  return (
    <span className={s.pill} data-tone={tone}>
      <Icon name={icon} />
      {label}
    </span>
  );
}
