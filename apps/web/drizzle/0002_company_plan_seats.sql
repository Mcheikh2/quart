CREATE TYPE "public"."billing_period" AS ENUM('monthly', 'yearly');--> statement-breakpoint
CREATE TYPE "public"."company_plan" AS ENUM('trial', 'paid', 'free');--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "status_changed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "plan" "company_plan" DEFAULT 'trial' NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "seats" integer;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "billing_period" "billing_period";--> statement-breakpoint
-- Hand-placed data steps, before the enum swap below (which would refuse a 'trial' row). Old 'active' meant "no longer on trial", which only a hand edit could set: it becomes the paid plan, which needs no seats.
UPDATE "companies" SET "plan" = 'paid' WHERE "status" = 'active';--> statement-breakpoint
-- The trial moves from the status to the plan (already 'trial' from the column default).
UPDATE "companies" SET "status" = 'active' WHERE "status" = 'trial';--> statement-breakpoint
-- Trials without an end: created + 14 days of 24 h, as signUpCompany counts them ('14 days' would follow the session's time zone across a DST change).
UPDATE "companies" SET "trial_ends_at" = "created_at" + 14 * interval '24 hours' WHERE "trial_ends_at" IS NULL AND "plan" = 'trial';--> statement-breakpoint
-- drizzle-kit's swap that drops 'trial' from company_status: the default goes to text before DROP TYPE and is set again on the new type.
ALTER TABLE "companies" ALTER COLUMN "status" SET DATA TYPE text;--> statement-breakpoint
ALTER TABLE "companies" ALTER COLUMN "status" SET DEFAULT 'active'::text;--> statement-breakpoint
DROP TYPE "public"."company_status";--> statement-breakpoint
CREATE TYPE "public"."company_status" AS ENUM('active', 'read_only', 'suspended');--> statement-breakpoint
ALTER TABLE "companies" ALTER COLUMN "status" SET DEFAULT 'active'::"public"."company_status";--> statement-breakpoint
ALTER TABLE "companies" ALTER COLUMN "status" SET DATA TYPE "public"."company_status" USING "status"::"public"."company_status";--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_seats_positive" CHECK ("companies"."seats" is null or "companies"."seats" >= 1);--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_free_has_seats" CHECK ("companies"."plan" <> 'free' or "companies"."seats" is not null);--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_trial_has_end" CHECK ("companies"."plan" <> 'trial' or "companies"."trial_ends_at" is not null);
