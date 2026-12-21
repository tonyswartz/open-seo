CREATE TABLE "google_integration_health" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"integration" text NOT NULL,
	"provider_id" text NOT NULL,
	"connected_by_user_id" text NOT NULL,
	"account_id" text,
	"last_successful_refresh_at" text,
	"last_refresh_error_at" text,
	"last_refresh_error_class" text,
	"last_refresh_error_code" text,
	"last_refresh_error_suberror" text,
	"last_refresh_error_message" text,
	"consecutive_refresh_failures" integer DEFAULT 0 NOT NULL,
	"created_at" text DEFAULT to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') NOT NULL,
	"updated_at" text DEFAULT to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') NOT NULL
);
--> statement-breakpoint
ALTER TABLE "google_integration_health" ADD CONSTRAINT "google_integration_health_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "google_integration_health_project_integration_idx" ON "google_integration_health" USING btree ("project_id","integration");--> statement-breakpoint
CREATE INDEX "google_integration_health_integration_failures_idx" ON "google_integration_health" USING btree ("integration","consecutive_refresh_failures","updated_at");