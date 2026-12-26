-- What the energy controller wants from each device, and what the device has
-- confirmed.
--
-- This lived in the memory of one process. After a restart or a failover in
-- the middle of a peak event nobody knew that a battery had been told to
-- discharge, so nobody told it to stop; a setpoint that failed to arrive was
-- taken for sent; and a device whose schedule ended, or was deleted, kept its
-- last setpoint for good.
CREATE TABLE IF NOT EXISTS ems_device_state (
  meter_id bigint unsigned NOT NULL,
  channel varchar(8) NOT NULL,
  target double NOT NULL,
  applied double NULL,
  source varchar(16) NOT NULL,
  ref varchar(80) NULL,
  reason varchar(255) NULL,
  blocked varchar(8) NULL,
  status varchar(8) NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  changed_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  sent_at timestamp NULL,
  next_retry_at timestamp NULL,
  updated_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (meter_id, channel)
);--> statement-breakpoint
-- Peak shaving had no lower limit of its own for the state of charge, and took
-- the source meter for a pure load meter. On the usual one, the grid meter,
-- the battery's own discharge lowers the reading.
ALTER TABLE ems_peak_shaving
  ADD COLUMN min_soc double NULL,
  ADD COLUMN source_includes_bess boolean NOT NULL DEFAULT true;--> statement-breakpoint
-- Which strategy sent a command (plan:<source>, peak:<id>, schedule:<id>, …);
-- NULL for what a person sent. The index finds the few that are still open.
ALTER TABLE commands
  ADD COLUMN origin varchar(80) NULL,
  ADD KEY commands_status_idx (status, created_at);
