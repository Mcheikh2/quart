import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { IsoWeekday } from '@quart/shared';

/* ---------- enums ---------- */

export const ROLES = ['owner', 'admin', 'manager', 'employee'] as const;
/**
 * What the seller lets the company do. Read-only and suspended companies can't track. The trial
 * is no longer a status (migration 0002): it is the plan, so a company on trial is `active`.
 */
export const COMPANY_STATUSES = ['active', 'read_only', 'suspended'] as const;
/** What the company is on. `paid` and `billing_period` are only stored until billing (Plan 5). */
export const COMPANY_PLANS = ['trial', 'paid', 'free'] as const;
export const BILLING_PERIODS = ['monthly', 'yearly'] as const;
export const ENTRY_SOURCES = ['desktop', 'extension', 'manual'] as const;
export const MEMBERSHIP_STATUSES = ['active', 'deactivated'] as const;
export const SCHEDULE_SCOPES = ['company', 'team', 'member'] as const;
/**
 * `web` and `device` are customer sessions (the dashboard cookie, the desktop app's token);
 * `admin` is a seller's, behind its own cookie, and never opens the customer side (Plan 3).
 */
export const SESSION_KINDS = ['web', 'device', 'admin'] as const;
export const USAGE_KINDS = ['app', 'domain'] as const;
export const LOCALES = ['fr', 'en'] as const;
/**
 * Who closed a time entry: its own device or extension (`device`), the server because the
 * person started a timer elsewhere (`takeover`), or the server because the company's status
 * changed (`status`, Plan 3). Null for entries closed before the column existed.
 */
export const ENTRY_CLOSE_REASONS = ['device', 'takeover', 'status'] as const;

export type Role = (typeof ROLES)[number];
export type CompanyStatus = (typeof COMPANY_STATUSES)[number];
export type CompanyPlan = (typeof COMPANY_PLANS)[number];
export type BillingPeriod = (typeof BILLING_PERIODS)[number];
export type EntrySource = (typeof ENTRY_SOURCES)[number];
export type MembershipStatus = (typeof MEMBERSHIP_STATUSES)[number];
export type ScheduleScope = (typeof SCHEDULE_SCOPES)[number];
export type SessionKind = (typeof SESSION_KINDS)[number];
export type UsageKind = (typeof USAGE_KINDS)[number];
export type EntryCloseReason = (typeof ENTRY_CLOSE_REASONS)[number];

export const roleEnum = pgEnum('role', ROLES);
export const companyStatusEnum = pgEnum('company_status', COMPANY_STATUSES);
export const companyPlanEnum = pgEnum('company_plan', COMPANY_PLANS);
export const billingPeriodEnum = pgEnum('billing_period', BILLING_PERIODS);
export const entrySourceEnum = pgEnum('entry_source', ENTRY_SOURCES);
export const membershipStatusEnum = pgEnum('membership_status', MEMBERSHIP_STATUSES);
export const scheduleScopeEnum = pgEnum('schedule_scope', SCHEDULE_SCOPES);
export const sessionKindEnum = pgEnum('session_kind', SESSION_KINDS);
export const usageKindEnum = pgEnum('usage_kind', USAGE_KINDS);
export const localeEnum = pgEnum('locale', LOCALES);
export const entryCloseReasonEnum = pgEnum('entry_close_reason', ENTRY_CLOSE_REASONS);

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
    status: companyStatusEnum('status').notNull().default('active'),
    /** When the seller last changed `status`, whatever the change; null until then. */
    statusChangedAt: ts('status_changed_at'),
    /**
     * While read-only or suspended: when the company stopped being active, its first freeze (a
     * later switch between the two keeps it). Offline work ending by then still counts; anything
     * after it was done while tracking was already frozen. Null while active, and for a company
     * frozen before Plan 3 recorded the instant (nothing passes but stops).
     */
    frozenSince: ts('frozen_since'),
    plan: companyPlanEnum('plan').notNull().default('trial'),
    /**
     * Required on the trial plan (companies_trial_has_end), so anything that puts a company on
     * it sets or keeps a date. Set at sign-up; older trials were backfilled as created + 14 days
     * (migration 0002). Kept, unused, once the company leaves the trial plan.
     */
    trialEndsAt: ts('trial_ends_at'),
    /** The cap on active members plus pending invites. Null is unlimited (the trial's default). */
    seats: integer('seats'),
    /** Monthly or yearly, stored only until billing (Plan 5). */
    billingPeriod: billingPeriodEnum('billing_period'),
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
    check('companies_seats_positive', sql`${t.seats} is null or ${t.seats} >= 1`),
    // the free plan always has a seller-set number of seats
    check('companies_free_has_seats', sql`${t.plan} <> 'free' or ${t.seats} is not null`),
    // a trial always has an end date: the seller console sorts and extends by it
    check('companies_trial_has_end', sql`${t.plan} <> 'trial' or ${t.trialEndsAt} is not null`),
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
    /**
     * A super-admin's TOTP secret, AES-256-GCM under ADMIN_TOTP_KEY with the user id as
     * associated data: `iv.tag.ciphertext`, each base64url (server/admin/totp.ts). Set when setup
     * starts; it only counts once `totp_enabled_at` is set.
     */
    totpSecretEnc: text('totp_secret_enc'),
    totpEnabledAt: ts('totp_enabled_at'),
    /** The last 30-second step a code was accepted for; a code must be for a later one (no replay). */
    totpLastStep: bigint('totp_last_step', { mode: 'number' }),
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
  (t) => [
    index('memberships_company_id_idx').on(t.companyId),
    unique('memberships_id_company_id_key').on(t.id, t.companyId),
  ],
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
  (t) => [
    index('invites_company_id_idx').on(t.companyId),
    check('invites_email_lowercase', sql`${t.email} = lower(${t.email})`),
    uniqueIndex('invites_pending_company_email_idx')
      .on(t.companyId, t.email)
      .where(sql`${t.acceptedAt} is null`),
  ],
);

export const teams = pgTable(
  'teams',
  {
    id: id(),
    companyId: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    createdAt: createdAt(),
  },
  (t) => [unique('teams_id_company_id_key').on(t.id, t.companyId)],
);

export const teamMembers = pgTable(
  'team_members',
  {
    teamId: uuid('team_id').notNull(),
    membershipId: uuid('membership_id').notNull(),
    companyId: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'restrict' }),
  },
  (t) => [
    primaryKey({ columns: [t.teamId, t.membershipId] }),
    foreignKey({
      name: 'team_members_team_fk',
      columns: [t.teamId, t.companyId],
      foreignColumns: [teams.id, teams.companyId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'team_members_membership_fk',
      columns: [t.membershipId, t.companyId],
      foreignColumns: [memberships.id, memberships.companyId],
    }).onDelete('cascade'),
  ],
);

export const teamManagers = pgTable(
  'team_managers',
  {
    teamId: uuid('team_id').notNull(),
    membershipId: uuid('membership_id').notNull(),
    companyId: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'restrict' }),
  },
  (t) => [
    primaryKey({ columns: [t.teamId, t.membershipId] }),
    foreignKey({
      name: 'team_managers_team_fk',
      columns: [t.teamId, t.companyId],
      foreignColumns: [teams.id, teams.companyId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'team_managers_membership_fk',
      columns: [t.membershipId, t.companyId],
      foreignColumns: [memberships.id, memberships.companyId],
    }).onDelete('cascade'),
  ],
);

export const schedules = pgTable(
  'schedules',
  {
    id: id(),
    companyId: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'restrict' }),
    scope: scheduleScopeEnum('scope').notNull(),
    teamId: uuid('team_id'),
    membershipId: uuid('membership_id'),
    weekdays: integer('weekdays').array().$type<IsoWeekday[]>().notNull(),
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
        or (${t.scope} = 'team' and ${t.teamId} is not null and ${t.membershipId} is null)
        or (${t.scope} = 'member' and ${t.membershipId} is not null and ${t.teamId} is null)`,
    ),
    foreignKey({
      name: 'schedules_team_fk',
      columns: [t.teamId, t.companyId],
      foreignColumns: [teams.id, teams.companyId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'schedules_membership_fk',
      columns: [t.membershipId, t.companyId],
      foreignColumns: [memberships.id, memberships.companyId],
    }).onDelete('restrict'),
  ],
);

export const projects = pgTable(
  'projects',
  {
    id: id(),
    companyId: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    archivedAt: ts('archived_at'),
    createdAt: createdAt(),
  },
  (t) => [unique('projects_id_company_id_key').on(t.id, t.companyId)],
);

export const tasks = pgTable(
  'tasks',
  {
    id: id(),
    companyId: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'restrict' }),
    projectId: uuid('project_id').notNull(),
    name: text('name').notNull(),
    archivedAt: ts('archived_at'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('tasks_id_company_id_key').on(t.id, t.companyId),
    foreignKey({
      name: 'tasks_project_fk',
      columns: [t.projectId, t.companyId],
      foreignColumns: [projects.id, projects.companyId],
    }).onDelete('restrict'),
  ],
);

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
    /**
     * `admin` sessions only: when the seller's second step (a TOTP or recovery code) passed. Null
     * is a 10-minute challenge after the password, which opens nothing but the second step.
     */
    mfaVerifiedAt: ts('mfa_verified_at'),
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
    membershipId: uuid('membership_id').notNull(),
    projectId: uuid('project_id').notNull(),
    taskId: uuid('task_id'),
    startedAt: ts('started_at').notNull(),
    endedAt: ts('ended_at'),
    /** Why it was closed (ENTRY_CLOSE_REASONS); null while it runs, and for older rows. */
    closedReason: entryCloseReasonEnum('closed_reason'),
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
    unique('time_entries_id_company_id_key').on(t.id, t.companyId),
    foreignKey({
      name: 'time_entries_membership_fk',
      columns: [t.membershipId, t.companyId],
      foreignColumns: [memberships.id, memberships.companyId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'time_entries_project_fk',
      columns: [t.projectId, t.companyId],
      foreignColumns: [projects.id, projects.companyId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'time_entries_task_fk',
      columns: [t.taskId, t.companyId],
      foreignColumns: [tasks.id, tasks.companyId],
    }).onDelete('restrict'),
  ],
);

export const activityBlocks = pgTable(
  'activity_blocks',
  {
    id: id(),
    companyId: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'restrict' }),
    membershipId: uuid('membership_id').notNull(),
    timeEntryId: uuid('time_entry_id').notNull(),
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
    index('activity_blocks_time_entry_id_idx').on(t.timeEntryId),
    foreignKey({
      name: 'activity_blocks_membership_fk',
      columns: [t.membershipId, t.companyId],
      foreignColumns: [memberships.id, memberships.companyId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'activity_blocks_time_entry_fk',
      columns: [t.timeEntryId, t.companyId],
      foreignColumns: [timeEntries.id, timeEntries.companyId],
    }).onDelete('cascade'),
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
    membershipId: uuid('membership_id').notNull(),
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
    foreignKey({
      name: 'app_usage_membership_fk',
      columns: [t.membershipId, t.companyId],
      foreignColumns: [memberships.id, memberships.companyId],
    }).onDelete('restrict'),
  ],
);

export const screenshots = pgTable(
  'screenshots',
  {
    id: id(),
    companyId: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'restrict' }),
    membershipId: uuid('membership_id').notNull(),
    blockStart: ts('block_start').notNull(),
    takenAt: ts('taken_at').notNull(),
    storageKey: text('storage_key').notNull(),
    thumbKey: text('thumb_key').notNull(),
    blurred: boolean('blurred').notNull().default(false),
    deletedAt: ts('deleted_at'),
    createdAt: createdAt(),
  },
  (t) => [
    index('screenshots_membership_block_start_idx').on(t.membershipId, t.blockStart),
    foreignKey({
      name: 'screenshots_membership_fk',
      columns: [t.membershipId, t.companyId],
      foreignColumns: [memberships.id, memberships.companyId],
    }).onDelete('restrict'),
  ],
);

export const presence = pgTable(
  'presence',
  {
    membershipId: uuid('membership_id').primaryKey(),
    companyId: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'restrict' }),
    lastHeartbeatAt: ts('last_heartbeat_at').notNull(),
    platform: text('platform'),
  },
  (t) => [
    foreignKey({
      name: 'presence_membership_fk',
      columns: [t.membershipId, t.companyId],
      foreignColumns: [memberships.id, memberships.companyId],
    }).onDelete('restrict'),
  ],
);

/**
 * A super-admin's one-time recovery codes: sha256 of each code (they are random, 40 bits, so a
 * plain hash is enough), never the code itself. `used_at` is set when one is spent.
 */
export const adminRecoveryCodes = pgTable(
  'admin_recovery_codes',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull().unique(),
    usedAt: ts('used_at'),
    createdAt: createdAt(),
  },
  (t) => [index('admin_recovery_codes_user_id_idx').on(t.userId)],
);

export const auditLog = pgTable(
  'audit_log',
  {
    id: id(),
    // null for super-admin actions that are not tied to a company
    companyId: uuid('company_id').references(() => companies.id, { onDelete: 'restrict' }),
    // null for a failed seller sign-in with an address that is no seller's
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'restrict' }),
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    meta: jsonb('meta'),
    createdAt: createdAt(),
  },
  (t) => [
    // the seller sign-in lock counts recent failures for one address (server/admin/auth.ts)
    index('audit_log_admin_signin_failed_idx')
      .on(sql`(${t.meta} ->> 'email')`, t.createdAt)
      .where(sql`${t.action} = 'admin.signin_failed'`),
  ],
);

/* ---------- row types ---------- */

export type Company = typeof companies.$inferSelect;
export type User = typeof users.$inferSelect;
export type Membership = typeof memberships.$inferSelect;
export type Invite = typeof invites.$inferSelect;
export type Team = typeof teams.$inferSelect;
export type ScheduleRow = typeof schedules.$inferSelect;
export type TeamMember = typeof teamMembers.$inferSelect;
export type TeamManager = typeof teamManagers.$inferSelect;
export type Project = typeof projects.$inferSelect;
export type Task = typeof tasks.$inferSelect;
export type Session = typeof sessions.$inferSelect;
export type TimeEntry = typeof timeEntries.$inferSelect;
export type ActivityBlock = typeof activityBlocks.$inferSelect;
export type AppUsage = typeof appUsage.$inferSelect;
export type Screenshot = typeof screenshots.$inferSelect;
export type Presence = typeof presence.$inferSelect;
export type AuditLogEntry = typeof auditLog.$inferSelect;
export type AdminRecoveryCode = typeof adminRecoveryCodes.$inferSelect;
