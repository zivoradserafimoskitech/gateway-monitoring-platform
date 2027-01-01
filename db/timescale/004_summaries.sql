-- A quarter of an hour of one device in one row, kept for good, written by the
-- application (api/telemetry/upkeep.ts): the same for this store and for MySQL.
-- Reports, charts and interfaces are made from these.
--
-- The continuous aggregates of 001 to 003 are no longer read. They held the
-- energy of meters only, and lost what a device sent in parts. They are kept
-- for a return to the version before.
create table if not exists telemetry_summaries (
  meter_id  bigint not null,
  start_at  timestamptz not null,
  counters  jsonb not null,
  stats     jsonb not null,
  -- 60 for hours that were summarised before there were quarters
  minutes   smallint not null default 15,
  samples   integer not null,
  primary key (meter_id, start_at)
);

select create_hypertable('telemetry_summaries', 'start_at',
  chunk_time_interval => interval '30 days', if_not_exists => true);

alter table telemetry_summaries set (
  timescaledb.compress,
  timescaledb.compress_segmentby = 'meter_id',
  timescaledb.compress_orderby = 'start_at desc'
);

select add_compression_policy('telemetry_summaries', compress_after => interval '60 days', if_not_exists => true);

-- What there is of the past. Hours for which there are still samples are
-- replaced by quarters afterwards, by the application.
insert into telemetry_summaries (meter_id, start_at, counters, stats, minutes, samples)
select meter_id, hour_start,
  jsonb_strip_nulls(jsonb_build_object(
    'energyImportKwh', case when energy_import_first is not null and energy_import_last is not null then
      jsonb_build_array(jsonb_build_array(0, energy_import_first), jsonb_build_array(3599, energy_import_last)) end,
    'energyExportKwh', case when energy_export_first is not null and energy_export_last is not null then
      jsonb_build_array(jsonb_build_array(0, energy_export_first), jsonb_build_array(3599, energy_export_last)) end)),
  jsonb_strip_nulls(jsonb_build_object(
    'activePowerKw', case when avg_power_kw is not null then jsonb_build_array(avg_power_kw, null, max_power_kw) end,
    'demandKw', case when demand_samples > 0 then jsonb_build_array(max_demand_kw, null, max_demand_kw) end,
    'powerFactor', case when avg_power_factor is not null then jsonb_build_array(avg_power_factor, null, null) end,
    'voltageL1', case when avg_voltage_l1 is not null then jsonb_build_array(avg_voltage_l1, null, null) end,
    'currentL1', case when avg_current_l1 is not null then jsonb_build_array(avg_current_l1, null, null) end,
    'frequencyHz', case when avg_frequency_hz is not null then jsonb_build_array(avg_frequency_hz, null, null) end,
    'batteryPowerKw', case when avg_battery_power_kw is not null then jsonb_build_array(avg_battery_power_kw, null, null) end,
    'irradianceWm2', case when avg_irradiance_wm2 is not null then jsonb_build_array(avg_irradiance_wm2, null, null) end)),
  60, samples
from telemetry_hourly
on conflict do nothing;

-- Quarters that got samples after they may have been summarised.
create table if not exists telemetry_late (
  meter_id  bigint not null,
  start_at  timestamptz not null,
  -- how often: a note that came again in the meantime is not done yet
  times     integer not null default 1,
  primary key (meter_id, start_at)
);

-- How far the samples are summarised: one row.
create table if not exists telemetry_progress (
  id         smallint primary key default 1,
  done_from  timestamptz,
  done_to    timestamptz not null
);

-- What each device reported last, metric by metric. Rewritten all the time, so
-- there is room left for a new version of each row next to the old one.
create table if not exists device_values (
  meter_id    bigint primary key,
  readings    jsonb not null,
  updated_at  timestamptz not null default now()
) with (fillfactor = 50);

-- An organisation can keep its samples for longer than others do; the policy
-- dropped everybody's after 90 days. The application deletes them now, once
-- they are summarised.
select remove_retention_policy('telemetry', if_exists => true);
