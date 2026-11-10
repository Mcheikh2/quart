import type { BoardStatus } from '@/server/board';
import type { IconName } from './Icon';
import { Pill, type PillTone } from './Pill';

/** A person's status as a shape and a tint (spec §3.4). */
export const PERSON_PILL: Record<BoardStatus, { icon: IconName; tone: PillTone }> = {
  working: { icon: 'dot', tone: 'work' },
  not_started: { icon: 'half', tone: 'idle' },
  late: { icon: 'triangle', tone: 'late' },
  off: { icon: 'slash-circle', tone: 'off' },
  stopped: { icon: 'square', tone: 'stop' },
};

/** A person's status: its shape and the given (translated) label. */
export function StatusPill({ status, label }: { status: BoardStatus; label: string }) {
  return <Pill {...PERSON_PILL[status]} label={label} />;
}
