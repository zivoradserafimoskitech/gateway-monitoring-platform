-- Up to which day, not included, a schedule has reported. It used to be found
-- from the time of the last run, so that a daily report came every other day.
ALTER TABLE report_schedules ADD COLUMN reported_until varchar(10) NULL;
--> statement-breakpoint
-- Why the last attempt failed; null when it did not.
ALTER TABLE report_schedules ADD COLUMN last_error varchar(500) NULL;
--> statement-breakpoint
-- For "all sites", which have no time zone of their own.
ALTER TABLE report_schedules ADD COLUMN timezone varchar(64) NULL;
--> statement-breakpoint
ALTER TABLE report_schedules ADD COLUMN language varchar(5) NOT NULL DEFAULT 'en';
