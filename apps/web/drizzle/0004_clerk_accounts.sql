-- Accounts and sign-in move to Clerk (Plan 3C). Web sessions are Clerk's now: only the desktop's
-- device keys stay, so the other kinds' rows go before the enum loses them.
DELETE FROM "sessions" WHERE "kind"::text <> 'device';--> statement-breakpoint
ALTER TABLE "sessions" ALTER COLUMN "kind" SET DATA TYPE text;--> statement-breakpoint
DROP TYPE "public"."session_kind";--> statement-breakpoint
CREATE TYPE "public"."session_kind" AS ENUM('device');--> statement-breakpoint
ALTER TABLE "sessions" ALTER COLUMN "kind" SET DATA TYPE "public"."session_kind" USING "kind"::"public"."session_kind";--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "clerk_user_id" text;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_clerk_user_id_unique" UNIQUE("clerk_user_id");--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "password_hash";