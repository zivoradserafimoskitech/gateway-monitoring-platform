-- A quarter of an hour of one device in one row, kept for good. Reports, charts
-- and interfaces are made from these; they used to be made from hours, which
-- held the energy of meters only.
CREATE TABLE telemetry_summaries (
  meter_id bigint unsigned NOT NULL,
  start_at timestamp NOT NULL,
  counters json NOT NULL,
  stats json NOT NULL,
  minutes smallint NOT NULL DEFAULT 15,
  samples int NOT NULL,
  PRIMARY KEY (meter_id, start_at)
);
--> statement-breakpoint
-- What there is of the past. Hours for which there are still samples are
-- replaced by quarters afterwards, by the application (api/telemetry/upkeep.ts).
-- IGNORE: those that are there already, when this file was broken off and runs again.
INSERT IGNORE INTO telemetry_summaries (meter_id, start_at, counters, stats, minutes, samples)
SELECT meter_id, hour_start,
  CONCAT('{', CONCAT_WS(',',
    IF(energy_import_first IS NULL OR energy_import_last IS NULL, NULL,
      CONCAT('"energyImportKwh":[[0,', energy_import_first, '],[3599,', energy_import_last, ']]')),
    IF(energy_export_first IS NULL OR energy_export_last IS NULL, NULL,
      CONCAT('"energyExportKwh":[[0,', energy_export_first, '],[3599,', energy_export_last, ']]'))), '}'),
  CONCAT('{', CONCAT_WS(',',
    IF(avg_power_kw IS NULL, NULL, CONCAT('"activePowerKw":[', avg_power_kw, ',null,', IFNULL(max_power_kw, 'null'), ']')),
    IF(demand_samples = 0 OR max_demand_kw IS NULL, NULL, CONCAT('"demandKw":[', max_demand_kw, ',null,', max_demand_kw, ']')),
    IF(avg_power_factor IS NULL, NULL, CONCAT('"powerFactor":[', avg_power_factor, ',null,null]')),
    IF(avg_voltage_l1 IS NULL, NULL, CONCAT('"voltageL1":[', avg_voltage_l1, ',null,null]')),
    IF(avg_current_l1 IS NULL, NULL, CONCAT('"currentL1":[', avg_current_l1, ',null,null]')),
    IF(avg_frequency_hz IS NULL, NULL, CONCAT('"frequencyHz":[', avg_frequency_hz, ',null,null]')),
    IF(avg_battery_power_kw IS NULL, NULL, CONCAT('"batteryPowerKw":[', avg_battery_power_kw, ',null,null]')),
    IF(avg_irradiance_wm2 IS NULL, NULL, CONCAT('"irradianceWm2":[', avg_irradiance_wm2, ',null,null]'))), '}'),
  60, samples
FROM telemetry_hourly;
--> statement-breakpoint
-- Quarters that got samples after they may have been summarised.
CREATE TABLE telemetry_late (
  meter_id bigint unsigned NOT NULL,
  start_at timestamp NOT NULL,
  times int NOT NULL DEFAULT 1,
  PRIMARY KEY (meter_id, start_at)
);
--> statement-breakpoint
-- How far the samples are summarised: one row.
CREATE TABLE telemetry_progress (
  id tinyint NOT NULL DEFAULT 1,
  done_from timestamp NULL,
  done_to timestamp NOT NULL,
  PRIMARY KEY (id)
);
--> statement-breakpoint
-- What each device reported last, metric by metric.
CREATE TABLE device_values (
  meter_id bigint unsigned NOT NULL,
  readings json NOT NULL,
  updated_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (meter_id)
);
--> statement-breakpoint
-- The meter at the grid connection of a site. Where a power limit is set, it
-- names one already.
ALTER TABLE sites ADD COLUMN grid_meter_id bigint unsigned NULL;
--> statement-breakpoint
UPDATE sites s JOIN grid_limits g ON g.site_id = s.id SET s.grid_meter_id = g.pcc_meter_id;
--> statement-breakpoint
-- Batteries whose strings report as devices of their own were counted twice.
ALTER TABLE meters ADD COLUMN part_of_id bigint unsigned NULL;
--> statement-breakpoint
UPDATE meters part
  JOIN (SELECT gateway_id, MIN(id) AS id FROM meters WHERE model LIKE 'esmu-bams-stack%' GROUP BY gateway_id HAVING COUNT(*) = 1) stack
    ON stack.gateway_id = part.gateway_id
  JOIN meters whole ON whole.id = stack.id AND COALESCE(whole.host, '') = COALESCE(part.host, '') AND COALESCE(whole.port, 0) = COALESCE(part.port, 0)
  SET part.part_of_id = whole.id
WHERE part.model LIKE 'esmu-bams-string%';
