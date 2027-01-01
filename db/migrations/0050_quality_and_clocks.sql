-- Why a device has no value of a metric although it answered.
ALTER TABLE device_values ADD COLUMN rejected json NULL;
--> statement-breakpoint
-- By how much the clock of a gateway is ahead, and its last message that could
-- not be used.
ALTER TABLE gateways ADD COLUMN clock_ahead_sec int NULL;
--> statement-breakpoint
ALTER TABLE gateways ADD COLUMN last_problem json NULL;
