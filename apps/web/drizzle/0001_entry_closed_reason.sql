CREATE TYPE "public"."entry_close_reason" AS ENUM('device', 'takeover', 'status');--> statement-breakpoint
ALTER TABLE "time_entries" ADD COLUMN "closed_reason" "entry_close_reason";