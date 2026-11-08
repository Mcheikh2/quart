import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { t } from '@quart/shared';
import { getDb } from '@/server/db/client';
import { getRequestLocale } from '@/server/locale';
import { roleCan } from '@/server/permissions';
import { getCompanySchedule, getCompanySettings } from '@/server/settings';
import { requireWebViewer } from '@/server/web-session';
import { CURATED_ZONES } from '../../(auth)/signup/timezones';
import { SettingsForm } from './SettingsForm';
import { zoneGroups, zoneOptions } from './view';
import ui from '../ui.module.css';

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'nav.settings') };
}

/** Company settings: tracking, default schedule, time zone. Owners and admins only; others get a 404. */
export default async function SettingsPage() {
  const viewer = await requireWebViewer();
  if (!roleCan(viewer.role, 'settings.manage')) notFound();
  const { locale } = viewer;
  const db = await getDb();
  const [settings, schedule] = await Promise.all([
    getCompanySettings(db, viewer),
    getCompanySchedule(db, viewer),
  ]);
  const now = new Date();
  const zones = zoneOptions(
    zoneGroups(settings.timezone, Intl.supportedValuesOf('timeZone'), CURATED_ZONES),
    now,
  );

  return (
    <>
      <div className={ui.head}>
        <div>
          <h1 className={ui.title}>{t(locale, 'nav.settings')}</h1>
          <p className={ui.lede}>{t(locale, 'settings.lede')}</p>
        </div>
      </div>
      <SettingsForm
        locale={locale}
        zones={zones}
        nowIso={now.toISOString()}
        initial={{
          name: settings.name,
          timezone: settings.timezone,
          // A company that never set a schedule starts from the usual office week.
          weekdays: schedule?.weekdays ?? [1, 2, 3, 4, 5],
          startMinute: schedule?.startMinute ?? 540,
          endMinute: schedule?.endMinute ?? 1080,
          tracking: settings.tracking,
          retentionDays: settings.screenshotRetentionDays,
        }}
      />
    </>
  );
}
