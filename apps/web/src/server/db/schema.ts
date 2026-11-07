import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/* ---------- enums ---------- */

export const ROLES = ['owner', 'admin', 'manager', 'employee'] as const;
export const COMPANY_STATUSES = ['trial', 'active', 'read_only', 'suspended'] as const;
export const ENTRY_SOURCES = ['desktop', 'extension', 'manual'] as const;
export const MEMBERSHIP_STATUSES = ['active', 'deactivated'] as const;
export const SCHEDULE_SCOPES = ['company', 'team', 'member'] as const;
export const SESSION_KINDS = ['web', 'device'] as const;
export const USAGE_KINDS = ['app', 'domain'] as const;
export const LOCALES = ['fr', 'en'] as const;

export type Role = (typeof ROLES)[number];
export type CompanyStatus = (typeof COMPANY_STATUSES)[number];
export type EntrySource = (typeof ENTRY_SOURCES)[number];
export type MembershipStatus = (typeof MEMBERSHIP_STATUSES)[number];
export type ScheduleScope = (typeof SCHEDULE_SCOPES)[number];
export type SessionKind = (typeof SESSION_KINDS)[number];
export type UsageKind = (typeof USAGE_KINDS)[number];

export const roleEnum = pgEnum('role', ROLES);
export const companyStatusEnum = pgEnum('company_status', COMPANY_STATUSES);
export const entrySourceEnum = pgEnum('entry_source', ENTRY_SOURCES);
export const membershipStatusEnum = pgEnum('membership_status', MEMBERSHIP_STATUSES);
export const scheduleScopeEnum = pgEnum('schedule_scope', SCHEDULE_SCOPES);
export const sessionKindEnum = pgEnum('session_kind', SESSION_KINDS);
export const usageKindEnum = pgEnum('usage_kind', USAGE_KINDS);
export const localeEnum = pgEnum('locale', LOCALES);

/* ---------- helpers ---------- */

const id = () => uuid('id').primaryKey().default(sql`gen_random_uuid()`);
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const ts = (name: string) => timestamp(name, { withTimezone: true });

/* ---------- tables ---------- */

export const companies = pgTable(
  'companies',
  {
    id: id(),
    name: text('name').notNull(),
    timezone: text('timezone').notNull().default('Europe/Paris'),
    status: companyStatusEnum('status').notNull().default('trial'),
    trialEndsAt: ts('trial_ends_at'),
    screenshotsPer10Min: integer('screenshots_per_10_min').notNull().default(1),
    blurScreenshots: boolean('blur_screenshots').notNull().default(false),
    idleMinutes: integer('idle_minutes').notNull().default(5),
    trackWindowTitles: boolean('track_window_titles').notNull().default(false),
    trackFullUrls: boolean('track_full_urls').notNull().default(false),
    screenshotRetentionDays: integer('screenshot_retention_days').notNull().default(183),
    createdAt: createdAt(),
  },
  (t) => [
    check('companies_screenshots_per_10_min_range', sql`${t.screenshotsPer10Min} between 0 and 3`),
    check('companies_idle_minutes_range', sql`${t.idleMinutes} between 1 and 60`),
    check(
      'companies_screenshot_retention_days_range',
      sql`${t.screenshotRetentionDays} between 7 and 730`,
    ),
  ],
);

export const users = pgTable(
  'users',
  {
    id: id(),
    email: text('email').notNull().unique(),
    passwordHash: text('password_hash').notNull(),
    name: text('name').notNull(),
    locale: localeEnum('locale').notNull().default('fr'),
    timezone: text('timezone'),
    isSuperAdmin: boolean('is_super_admin').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [check('users_email_lowercase', sql`${t.email} = lower(${t.email})`)],
);

export const memberships = pgTable(
  'memberships',
  {
    id: id(),
    companyId: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'restrict' }),
    // unique: v1 allows exactly one company per person
    userId: uuid('user_id')
      .notNull()
      .unique()
      .references(() => users.id, { onDelete: 'restrict' }),
    role: roleEnum('role').notNull(),
    status: membershipStatusEnum('status').notNull().default('active'),
    createdAt: createdAt(),
  },
  (t) => [index('memberships_company_id_idx').on(t.companyId)],
);

export const invites = pgTable(
  'invites',
  {
    id: id(),
    companyId: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'restrict' }),
    email: text('email').notNull(),
    role: roleEnum('role').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    invitedByUserId: uuid('invited_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    expiresAt: ts('expires_at').notNull(),
    acceptedAt: ts('accepted_at'),
    createdAt: createdAt(),
  },
  (t) => [index('invites_company_id_idx').on(t.companyId)],
);

export const teams = pgTable('teams', {
  id: id(),
  companyId: uuid('company_id')
    .notNull()
    .references(() => companies.id, { onDelete: 'restrict' }),
  name: text('name').notNull(),
  createdAt: createdAt(),
});

export const teamMembers = pgTable(
  'team_members',
  {
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    membershipId: uuid('membership_id')
      .notNull()
      .references(() => memberships.id, { onDelete: 'cascade' }),
    companyId: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'restrict' }),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.membershipId] })],
);

export const teamManagers = pgTable(
  'team_managers',
  {
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    membershipId: uuid('membership_id')
      .notNull()
      .references(() => memberships.id, { onDelete: 'cascade' }),
    companyId: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'restrict' }),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.membershipId] })],
);

export const schedules = pgTable(
  'schedules',
  {
    id: id(),
    companyId: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'restrict' }),
    scope: scheduleScopeEnum('scope').notNull(),
    teamId: uuid('team_id').references(() => teams.id, { onDelete: 'restrict' }),
    membershipId: uuid('membership_id').references(() => memberships.id, { onDelete: 'restrict' }),
    weekdays: integer('weekdays').array().notNull(),
    startMinute: integer('start_minute').notNull(),
    endMinute: integer('end_minute').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check('schedules_start_minute_range', sql`${t.startMinute} between 0 and 1439`),
    check('schedules_end_minute_range', sql`${t.endMinute} between 0 and 1439`),
    check(
      'schedules_weekdays_valid',
      sql`cardinality(${t.weekdays}) > 0 and ${t.weekdays} <@ array[1,2,3,4,5,6,7]`,
    ),
    check(
      'schedules_scope_target',
      sql`(${t.scope} = 'company' and ${t.teamId} is null and ${t.membershipId} is null)
        or (${t.scope} = 'team' and ${t.teamId} is not null)
        or (${t.scope} = 'member' and ${t.membershipId} is not null)`,
    ),
  ],
);

export const projects = pgTable('projects', {
  id: id(),
  companyId: uuid('company_id')
    .notNull()
    .references(() => companies.id, { onDelete: 'restrict' }),
  name: text('name').notNull(),
  archivedAt: ts('archived_at'),
  createdAt: createdAt(),
});

export const tasks = pgTable('tasks', {
  id: id(),
  companyId: uuid('company_id')
    .notNull()
    .references(() => companies.id, { onDelete: 'restrict' }),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'restrict' }),
  name: text('name').notNull(),
  archivedAt: ts('archived_at'),
  createdAt: createdAt(),
});

export const sessions = pgTable(
  'sessions',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    tokenHash: text('token_hash').notNull().unique(),
    kind: sessionKindEnum('kind').notNull(),
    deviceName: text('device_name'),
    platform: text('platform'),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
    expiresAt: ts('expires_at').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('sessions_user_id_idx').on(t.userId)],
);

export const timeEntries = pgTable(
  'time_entries',
  {
    id: id(),
    companyId: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'restrict' }),
    membershipId: uuid('membership_id')
      .notNull()
      .references(() => memberships.id, { onDelete: 'restrict' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'restrict' }),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'restrict' }),
    startedAt: ts('started_at').notNull(),
    endedAt: ts('ended_at'),
    source: entrySourceEnum('source').notNull(),
    workDay: date('work_day', { mode: 'string' }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    // only one running timer per person
    uniqueIndex('time_entries_one_running_idx')
      .on(t.membershipId)
      .where(sql`${t.endedAt} is null`),
    index('time_entries_membership_work_day_idx').on(t.membershipId, t.workDay),
    check('time_entries_end_after_start', sql`${t.endedAt} is null or ${t.endedAt} > ${t.startedAt}`),
  ],
);

export const activityBlocks = pgTable(
  'activity_blocks',
  {
    id: id(),
    companyId: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'restrict' }),
    membershipId: uuid('membership_id')
      .notNull()
      .references(() => memberships.id, { onDelete: 'restrict' }),
    timeEntryId: uuid('time_entry_id')
      .notNull()
      .references(() => timeEntries.id, { onDelete: 'cascade' }),
    blockStart: ts('block_start').notNull(),
    workDay: date('work_day', { mode: 'string' }).notNull(),
    trackedSeconds: integer('tracked_seconds').notNull(),
    activeSeconds: integer('active_seconds').notNull(),
    keyboardSeconds: integer('keyboard_seconds').notNull(),
    mouseSeconds: integer('mouse_seconds').notNull(),
    idleSeconds: integer('idle_seconds').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('activity_blocks_membership_block_start_idx').on(t.membershipId, t.blockStart),
    index('activity_blocks_membership_work_day_idx').on(t.membershipId, t.workDay),
    check(
      'activity_blocks_seconds_range',
      sql`${t.activeSeconds} >= 0 and ${t.keyboardSeconds} >= 0 and ${t.mouseSeconds} >= 0 and ${t.idleSeconds} >= 0
        and ${t.activeSeconds} <= ${t.trackedSeconds} and ${t.keyboardSeconds} <= ${t.trackedSeconds}
        and ${t.mouseSeconds} <= ${t.trackedSeconds} and ${t.idleSeconds} <= ${t.trackedSeconds}
        and ${t.trackedSeconds} <= 600`,
    ),
  ],
);

export const appUsage = pgTable(
  'app_usage',
  {
    id: id(),
    companyId: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'restrict' }),
    membershipId: uuid('membership_id')
      .notNull()
      .references(() => memberships.id, { onDelete: 'restrict' }),
    blockStart: ts('block_start').notNull(),
    kind: usageKindEnum('kind').notNull(),
    name: text('name').notNull(),
    title: text('title'),
    seconds: integer('seconds').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('app_usage_membership_block_start_idx').on(t.membershipId, t.blockStart),
    check('app_usage_seconds_nonnegative', sql`${t.seconds} >= 0`),
  ],
);

export const screenshots = pgTable(
  'screenshots',
  {
    id: id(),
    companyId: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'restrict' }),
    membershipId: uuid('membership_id')
      .notNull()
      .references(() => memberships.id, { onDelete: 'restrict' }),
    blockStart: ts('block_start').notNull(),
    takenAt: ts('taken_at').notNull(),
    storageKey: text('storage_key').notNull(),
    thumbKey: text('thumb_key').notNull(),
    blurred: boolean('blurred').notNull().default(false),
    deletedAt: ts('deleted_at'),
    createdAt: createdAt(),
  },
  (t) => [index('screenshots_membership_block_start_idx').on(t.membershipId, t.blockStart)],
);

export const presence = pgTable('presence', {
  membershipId: uuid('membership_id')
    .primaryKey()
    .references(() => memberships.id, { onDelete: 'restrict' }),
  companyId: uuid('company_id')
    .notNull()
    .references(() => companies.id, { onDelete: 'restrict' }),
  lastHeartbeatAt: ts('last_heartbeat_at').notNull(),
  platform: text('platform'),
});

export const auditLog = pgTable('audit_log', {
  id: id(),
  // null for super-admin actions that are not tied to a company
  companyId: uuid('company_id').references(() => companies.id, { onDelete: 'restrict' }),
  actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'restrict' }),
  action: text('action').notNull(),
  targetType: text('target_type'),
  targetId: text('target_id'),
  meta: jsonb('meta'),
  createdAt: createdAt(),
});

/* ---------- row types ---------- */

export type Company = typeof companies.$inferSelect;
export type User = typeof users.$inferSelect;
export type Membership = typeof memberships.$inferSelect;
export type Invite = typeof invites.$inferSelect;
export type Team = typeof teams.$inferSelect;
export type Schedule = typeof schedules.$inferSelect;
export type Project = typeof projects.$inferSelect;
export type Task = typeof tasks.$inferSelect;
export type Session = typeof sessions.$inferSelect;
export type TimeEntry = typeof timeEntries.$inferSelect;
export type ActivityBlock = typeof activityBlocks.$inferSelect;
export type AppUsage = typeof appUsage.$inferSelect;
export type Screenshot = typeof screenshots.$inferSelect;
export type Presence = typeof presence.$inferSelect;
export type AuditLogEntry = typeof auditLog.$inferSelect;
