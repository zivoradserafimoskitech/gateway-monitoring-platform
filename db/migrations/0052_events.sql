-- The states of devices, each time one changed: from `at` on it was `value`,
-- and before that `was`. `too_many`: after this one, nothing more was put down
-- about that state on that day (api/events/states.ts).
CREATE TABLE IF NOT EXISTS state_changes (
  id bigint unsigned AUTO_INCREMENT NOT NULL,
  meter_id bigint unsigned NOT NULL,
  metric varchar(64) NOT NULL,
  at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  was double NOT NULL,
  value double NOT NULL,
  too_many boolean NOT NULL DEFAULT false,
  CONSTRAINT state_changes_id PRIMARY KEY (id)
);
--> statement-breakpoint
CREATE INDEX state_changes_meter_idx ON state_changes (meter_id, at);
--> statement-breakpoint
CREATE INDEX state_changes_at_idx ON state_changes (at);
--> statement-breakpoint
-- Alarms and commands stand in one order with them. Whole seconds, and rounded
-- ones at that, could put an alarm before what it was about.
ALTER TABLE alarms
  MODIFY COLUMN triggered_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  MODIFY COLUMN acknowledged_at timestamp(3) NULL,
  MODIFY COLUMN resolved_at timestamp(3) NULL;
--> statement-breakpoint
ALTER TABLE commands
  MODIFY COLUMN created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  MODIFY COLUMN responded_at timestamp(3) NULL;
--> statement-breakpoint
-- Whose device it was: a command is kept when its device is deleted.
ALTER TABLE commands ADD COLUMN org_id bigint unsigned NULL;
--> statement-breakpoint
UPDATE commands c JOIN meters m ON m.id = c.meter_id SET c.org_id = m.org_id WHERE c.org_id IS NULL;
--> statement-breakpoint
UPDATE commands c JOIN gateways g ON g.id = c.gateway_id SET c.org_id = g.org_id WHERE c.org_id IS NULL;
--> statement-breakpoint
-- Of the platform's own accord, and not because somebody asked for it. Which
-- strategy it was went at the beginning of the result, before 0043.
ALTER TABLE commands ADD COLUMN automatic boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE commands SET automatic = true WHERE kind = 'control' AND user_id IS NULL;
--> statement-breakpoint
UPDATE commands SET origin = SUBSTRING_INDEX(result, ' ', 1)
  WHERE automatic = true AND origin IS NULL AND result REGEXP '^(stop|grid|peak|plan|schedule|release)(:[^ ]*)? ' AND LOCATE(' ', result) <= 81;
--> statement-breakpoint
UPDATE commands SET result = SUBSTRING(result, CHAR_LENGTH(origin) + 2)
  WHERE kind = 'control' AND origin IS NOT NULL AND LEFT(result, CHAR_LENGTH(origin) + 1) = CONCAT(origin, ' ');
--> statement-breakpoint
-- What somebody said about it when they gave it.
ALTER TABLE commands ADD COLUMN reason varchar(255) NULL;
--> statement-breakpoint
CREATE INDEX alarms_triggered_idx ON alarms (triggered_at);
--> statement-breakpoint
CREATE INDEX alarms_acknowledged_idx ON alarms (acknowledged_at);
--> statement-breakpoint
CREATE INDEX alarms_resolved_idx ON alarms (resolved_at);
--> statement-breakpoint
CREATE INDEX commands_created_idx ON commands (created_at);
--> statement-breakpoint
-- Those of the platform are many, those of people few: each is a list of its own.
CREATE INDEX commands_log_idx ON commands (automatic, created_at);
--> statement-breakpoint
CREATE INDEX commands_org_log_idx ON commands (org_id, automatic, created_at);
--> statement-breakpoint
CREATE INDEX commands_meter_log_idx ON commands (meter_id, automatic, created_at);
--> statement-breakpoint
-- A new plan every quarter of an hour: the old ones are deleted by this.
CREATE INDEX ems_plans_created_idx ON ems_plans (created_at);
