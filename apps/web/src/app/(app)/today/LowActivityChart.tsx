import { formatPercent, t, type Locale } from '@quart/shared';
import { isLowActivity } from './view';
import s from './today.module.css';

const width = (ratio: number) => `${Math.round(Math.min(1, Math.max(0, ratio)) * 100)}%`;

/**
 * A low-activity item's two bars: the person's activity over the last LOW_ACTIVITY_WINDOW_MINUTES
 * against the team's average, vermillon when low as in the activity column. The sentence above
 * already says both numbers, so the drawing is hidden from screen readers.
 */
export function LowActivityChart({
  locale,
  name,
  activity,
  teamActivity,
}: {
  locale: Locale;
  name: string;
  activity: number;
  teamActivity: number;
}) {
  const bars = [
    { key: 'person', label: name.trim().split(/\s+/)[0] || name, value: activity },
    { key: 'team', label: t(locale, 'today.chart.team'), value: teamActivity },
  ];
  return (
    <div className={s.chart} data-chart aria-hidden="true">
      {bars.map((bar) => (
        <div key={bar.key} className={s.chartRow}>
          <span className={s.chartLabel}>{bar.label}</span>
          <span className={s.chartTrack}>
            <i
              data-bar={bar.key}
              data-low={isLowActivity(bar.value) ? 'true' : undefined}
              style={{ width: width(bar.value) }}
            />
          </span>
          <span className={s.chartValue}>{formatPercent(locale, bar.value)}</span>
        </div>
      ))}
    </div>
  );
}
