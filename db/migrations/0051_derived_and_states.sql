-- What a profile works out from its registers, and what the numbers of states
-- mean. NULL: nobody has said anything about it yet.
ALTER TABLE device_profiles ADD COLUMN derived json NULL;
--> statement-breakpoint
ALTER TABLE device_profiles ADD COLUMN states json NULL;
--> statement-breakpoint
-- The faults in which devices are: one row for each, as long as it lasts.
CREATE TABLE IF NOT EXISTS device_faults (
  meter_id bigint unsigned NOT NULL,
  metric varchar(64) NOT NULL,
  since timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT device_faults_meter_id_metric_pk PRIMARY KEY (meter_id, metric)
);
