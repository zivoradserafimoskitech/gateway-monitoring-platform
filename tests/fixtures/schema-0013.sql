-- The schema as of migration 0013, reconstructed from db/migrations/meta/0013_snapshot.json.
-- Every installation older than the snapshot started here; tests/db-setup.test.ts
-- applies db/migrations/*.sql on top and expects db/schema.ts.
CREATE TABLE `alarm_notifications` (
  `id` serial AUTO_INCREMENT NOT NULL,
  `alarm_id` bigint unsigned NOT NULL,
  `channel_id` bigint unsigned NOT NULL,
  `kind` enum('initial','escalation') NOT NULL DEFAULT 'initial',
  `status` enum('sent','failed') NOT NULL,
  `error` varchar(500),
  `created_at` timestamp NOT NULL DEFAULT (now()),
  PRIMARY KEY(`id`)
);
CREATE INDEX `alarm_notif_alarm_idx` ON `alarm_notifications` (`alarm_id`);
CREATE INDEX `alarm_notif_kind_idx` ON `alarm_notifications` (`alarm_id`,`kind`,`channel_id`);
CREATE TABLE `alarm_rules` (
  `id` serial AUTO_INCREMENT NOT NULL,
  `name` varchar(255) NOT NULL,
  `metric` varchar(64) NOT NULL,
  `operator` enum('gt','lt') NOT NULL,
  `threshold` double NOT NULL,
  `severity` enum('info','warning','critical') NOT NULL DEFAULT 'warning',
  `meter_id` bigint unsigned,
  `enabled` boolean NOT NULL DEFAULT true,
  `org_id` bigint unsigned,
  `created_at` timestamp NOT NULL DEFAULT (now()),
  PRIMARY KEY(`id`)
);
CREATE INDEX `alarm_rules_org_idx` ON `alarm_rules` (`org_id`);
CREATE TABLE `alarms` (
  `id` serial AUTO_INCREMENT NOT NULL,
  `rule_id` bigint unsigned,
  `meter_id` bigint unsigned,
  `gateway_id` bigint unsigned,
  `metric` varchar(64) NOT NULL,
  `value` double,
  `threshold` double,
  `severity` enum('info','warning','critical') NOT NULL DEFAULT 'warning',
  `message` varchar(500) NOT NULL,
  `status` enum('active','acknowledged','resolved') NOT NULL DEFAULT 'active',
  `triggered_at` timestamp NOT NULL DEFAULT (now()),
  `acknowledged_at` timestamp,
  `resolved_at` timestamp,
  `active_dedup_key` varchar(100) GENERATED ALWAYS AS (case when status in ('active','acknowledged') then concat(coalesce(rule_id,0), ':', coalesce(meter_id,0), ':', coalesce(gateway_id,0), ':', metric) else null end) VIRTUAL,
  PRIMARY KEY(`id`)
);
CREATE INDEX `alarms_status_idx` ON `alarms` (`status`);
CREATE INDEX `alarms_meter_idx` ON `alarms` (`meter_id`);
CREATE UNIQUE INDEX `alarms_active_dedup_uniq` ON `alarms` (`active_dedup_key`);
CREATE TABLE `api_keys` (
  `id` serial AUTO_INCREMENT NOT NULL,
  `name` varchar(255) NOT NULL,
  `key_hash` varchar(64) NOT NULL,
  `prefix` varchar(16) NOT NULL,
  `role` enum('admin','operator','viewer') NOT NULL DEFAULT 'viewer',
  `created_by` bigint unsigned,
  `org_id` bigint unsigned,
  `last_used_at` timestamp,
  `revoked_at` timestamp,
  `created_at` timestamp NOT NULL DEFAULT (now()),
  PRIMARY KEY(`id`)
);
CREATE UNIQUE INDEX `api_keys_hash_unique` ON `api_keys` (`key_hash`);
CREATE INDEX `api_keys_org_idx` ON `api_keys` (`org_id`);
CREATE TABLE `audit_log` (
  `id` serial AUTO_INCREMENT NOT NULL,
  `user_id` bigint unsigned,
  `email` varchar(255),
  `procedure` varchar(128) NOT NULL,
  `summary` varchar(500),
  `created_at` timestamp NOT NULL DEFAULT (now()),
  PRIMARY KEY(`id`)
);
CREATE INDEX `audit_created_idx` ON `audit_log` (`created_at`);
CREATE TABLE `commands` (
  `id` serial AUTO_INCREMENT NOT NULL,
  `gateway_id` bigint unsigned NOT NULL,
  `meter_id` bigint unsigned,
  `kind` varchar(64) NOT NULL,
  `payload_hex` varchar(2048) NOT NULL,
  `topic` varchar(255) NOT NULL,
  `status` enum('sent','ok','failed') NOT NULL DEFAULT 'sent',
  `created_at` timestamp NOT NULL DEFAULT (now()),
  `user_id` bigint unsigned,
  `control_key` varchar(64),
  `control_value` double,
  `result` varchar(500),
  PRIMARY KEY(`id`)
);
CREATE INDEX `commands_gateway_idx` ON `commands` (`gateway_id`);
CREATE INDEX `commands_meter_idx` ON `commands` (`meter_id`);
CREATE TABLE `device_profiles` (
  `id` serial AUTO_INCREMENT NOT NULL,
  `model` varchar(128) NOT NULL,
  `label` varchar(255) NOT NULL,
  `brand` varchar(64),
  `device_type` varchar(32) NOT NULL DEFAULT 'meter',
  `protocol` varchar(16) NOT NULL DEFAULT 'rtu',
  `source` varchar(32) NOT NULL DEFAULT 'template',
  `source_url` varchar(500),
  `notes` text,
  `register_map` json NOT NULL,
  `fault_codes` json,
  `controllable` json,
  `updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
  `created_at` timestamp NOT NULL DEFAULT (now()),
  PRIMARY KEY(`id`)
);
CREATE UNIQUE INDEX `device_profiles_model_unique` ON `device_profiles` (`model`);
CREATE TABLE `ems_peak_shaving` (
  `id` serial AUTO_INCREMENT NOT NULL,
  `site_id` bigint unsigned,
  `source_meter_id` bigint unsigned NOT NULL,
  `bess_meter_id` bigint unsigned NOT NULL,
  `threshold_kw` double NOT NULL,
  `hysteresis_kw` double NOT NULL DEFAULT 0,
  `max_discharge_kw` double NOT NULL,
  `enabled` boolean NOT NULL DEFAULT true,
  `org_id` bigint unsigned,
  `created_at` timestamp NOT NULL DEFAULT (now()),
  PRIMARY KEY(`id`)
);
CREATE INDEX `ems_peak_source_idx` ON `ems_peak_shaving` (`source_meter_id`);
CREATE INDEX `ems_peak_bess_idx` ON `ems_peak_shaving` (`bess_meter_id`);
CREATE INDEX `ems_peak_site_idx` ON `ems_peak_shaving` (`site_id`);
CREATE INDEX `ems_peak_org_idx` ON `ems_peak_shaving` (`org_id`);
CREATE TABLE `ems_plans` (
  `id` serial AUTO_INCREMENT NOT NULL,
  `meter_id` bigint unsigned NOT NULL,
  `org_id` bigint unsigned NOT NULL,
  `source` varchar(64) NOT NULL DEFAULT 'unknown',
  `valid_from` timestamp NOT NULL,
  `valid_to` timestamp NOT NULL,
  `setpoints` json NOT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'active',
  `created_at` timestamp NOT NULL DEFAULT (now()),
  PRIMARY KEY(`id`)
);
CREATE INDEX `ems_plans_meter_idx` ON `ems_plans` (`meter_id`,`status`,`valid_from`);
CREATE INDEX `ems_plans_org_idx` ON `ems_plans` (`org_id`);
CREATE TABLE `ems_schedules` (
  `id` serial AUTO_INCREMENT NOT NULL,
  `meter_id` bigint unsigned NOT NULL,
  `name` varchar(255) NOT NULL,
  `day_of_week_mask` int NOT NULL,
  `start_min` int NOT NULL,
  `end_min` int NOT NULL,
  `mode` enum('charge','discharge','idle') NOT NULL,
  `target_kw` double,
  `target_soc` double,
  `enabled` boolean NOT NULL DEFAULT true,
  `created_by` bigint unsigned,
  `org_id` bigint unsigned,
  `created_at` timestamp NOT NULL DEFAULT (now()),
  PRIMARY KEY(`id`)
);
CREATE INDEX `ems_sched_meter_idx` ON `ems_schedules` (`meter_id`);
CREATE INDEX `ems_sched_org_idx` ON `ems_schedules` (`org_id`);
CREATE TABLE `gateways` (
  `id` serial AUTO_INCREMENT NOT NULL,
  `uid` varchar(64) NOT NULL,
  `name` varchar(255) NOT NULL,
  `model` varchar(16) NOT NULL,
  `transport` varchar(16) NOT NULL,
  `site_id` bigint unsigned,
  `topic_prefix` varchar(255) NOT NULL,
  `status` enum('online','offline') NOT NULL DEFAULT 'offline',
  `last_seen_at` timestamp,
  `rssi` int,
  `firmware` varchar(64),
  `firmware_version` text,
  `config_version` int NOT NULL DEFAULT 1,
  `org_id` bigint unsigned,
  `created_at` timestamp NOT NULL DEFAULT (now()),
  PRIMARY KEY(`id`)
);
CREATE UNIQUE INDEX `gateways_uid_unique` ON `gateways` (`uid`);
CREATE INDEX `gateways_site_idx` ON `gateways` (`site_id`);
CREATE INDEX `gateways_org_idx` ON `gateways` (`org_id`);
CREATE TABLE `maintenance_windows` (
  `id` serial AUTO_INCREMENT NOT NULL,
  `site_id` bigint unsigned,
  `starts_at` timestamp NOT NULL,
  `ends_at` timestamp NOT NULL,
  `note` varchar(500),
  `created_at` timestamp NOT NULL DEFAULT (now()),
  PRIMARY KEY(`id`)
);
CREATE INDEX `maint_site_idx` ON `maintenance_windows` (`site_id`);
CREATE TABLE `meters` (
  `id` serial AUTO_INCREMENT NOT NULL,
  `gateway_id` bigint unsigned NOT NULL,
  `site_id` bigint unsigned,
  `name` varchar(255) NOT NULL,
  `model` varchar(128) NOT NULL,
  `device_type` varchar(32) NOT NULL DEFAULT 'meter',
  `brand` varchar(64),
  `phases` enum('single','three') NOT NULL DEFAULT 'three',
  `modbus_address` int NOT NULL,
  `channel` int NOT NULL DEFAULT 1,
  `host` varchar(255),
  `port` int,
  `unit_id` int,
  `poll_interval_sec` int NOT NULL DEFAULT 60,
  `status` enum('online','offline') NOT NULL DEFAULT 'offline',
  `last_seen_at` timestamp,
  `org_id` bigint unsigned,
  `created_at` timestamp NOT NULL DEFAULT (now()),
  PRIMARY KEY(`id`)
);
CREATE INDEX `meters_gateway_idx` ON `meters` (`gateway_id`);
CREATE INDEX `meters_site_idx` ON `meters` (`site_id`);
CREATE INDEX `meters_org_idx` ON `meters` (`org_id`);
CREATE UNIQUE INDEX `meters_gw_addr_unique` ON `meters` (`gateway_id`,`modbus_address`);
CREATE TABLE `notification_channels` (
  `id` serial AUTO_INCREMENT NOT NULL,
  `name` varchar(255) NOT NULL,
  `type` enum('webhook','telegram','email') NOT NULL,
  `target` varchar(1000) NOT NULL,
  `escalation` int NOT NULL DEFAULT 0,
  `enabled` int NOT NULL DEFAULT 1,
  `created_at` timestamp NOT NULL DEFAULT (now()),
  PRIMARY KEY(`id`)
);
CREATE INDEX `channels_enabled_idx` ON `notification_channels` (`enabled`);
CREATE TABLE `orgs` (
  `id` serial AUTO_INCREMENT NOT NULL,
  `name` varchar(255) NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT (now()),
  PRIMARY KEY(`id`)
);
CREATE UNIQUE INDEX `orgs_name_unique` ON `orgs` (`name`);
CREATE TABLE `ota_jobs` (
  `id` serial AUTO_INCREMENT NOT NULL,
  `gateway_id` bigint unsigned NOT NULL,
  `type` enum('firmware','config') NOT NULL,
  `payload` json NOT NULL,
  `status` enum('pending','sent','ack','failed') NOT NULL DEFAULT 'pending',
  `attempts` int NOT NULL DEFAULT 0,
  `created_by` bigint unsigned,
  `org_id` bigint unsigned,
  `created_at` timestamp NOT NULL DEFAULT (now()),
  `sent_at` timestamp,
  `ack_at` timestamp,
  `error` text,
  PRIMARY KEY(`id`)
);
CREATE INDEX `ota_jobs_gateway_idx` ON `ota_jobs` (`gateway_id`);
CREATE INDEX `ota_jobs_org_idx` ON `ota_jobs` (`org_id`);
CREATE TABLE `report_schedules` (
  `id` serial AUTO_INCREMENT NOT NULL,
  `site_id` bigint unsigned,
  `name` varchar(255) NOT NULL,
  `frequency` enum('daily','weekly','monthly') NOT NULL,
  `format` enum('xlsx','pdf') NOT NULL,
  `recipients` json NOT NULL,
  `hour_local` int NOT NULL,
  `enabled` boolean NOT NULL DEFAULT true,
  `last_run_at` timestamp,
  `created_by` bigint unsigned,
  `org_id` bigint unsigned,
  `created_at` timestamp NOT NULL DEFAULT (now()),
  PRIMARY KEY(`id`)
);
CREATE INDEX `report_sched_site_idx` ON `report_schedules` (`site_id`);
CREATE INDEX `report_sched_org_idx` ON `report_schedules` (`org_id`);
CREATE TABLE `sessions` (
  `id` serial AUTO_INCREMENT NOT NULL,
  `token_hash` varchar(64) NOT NULL,
  `user_id` bigint unsigned NOT NULL,
  `expires_at` timestamp NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT (now()),
  PRIMARY KEY(`id`)
);
CREATE UNIQUE INDEX `sessions_token_unique` ON `sessions` (`token_hash`);
CREATE INDEX `sessions_user_idx` ON `sessions` (`user_id`);
CREATE TABLE `sites` (
  `id` serial AUTO_INCREMENT NOT NULL,
  `name` varchar(255) NOT NULL,
  `address` varchar(500),
  `timezone` varchar(64) NOT NULL DEFAULT 'UTC',
  `org_id` bigint unsigned,
  `created_at` timestamp NOT NULL DEFAULT (now()),
  PRIMARY KEY(`id`)
);
CREATE INDEX `sites_org_idx` ON `sites` (`org_id`);
CREATE TABLE `telemetry` (
  `id` serial AUTO_INCREMENT NOT NULL,
  `meter_id` bigint unsigned NOT NULL,
  `ts` timestamp NOT NULL DEFAULT (now()),
  `voltage_l1` double,
  `voltage_l2` double,
  `voltage_l3` double,
  `current_l1` double,
  `current_l2` double,
  `current_l3` double,
  `active_power_kw` double,
  `reactive_power_kvar` double,
  `apparent_power_kva` double,
  `power_factor` double,
  `frequency_hz` double,
  `energy_import_kwh` double,
  `energy_export_kwh` double,
  `demand_kw` double,
  `values_json` json,
  `raw` json,
  PRIMARY KEY(`id`)
);
CREATE INDEX `telemetry_meter_ts_idx` ON `telemetry` (`meter_id`,`ts`);
CREATE TABLE `telemetry_hourly` (
  `id` serial AUTO_INCREMENT NOT NULL,
  `meter_id` bigint unsigned NOT NULL,
  `hour_start` timestamp NOT NULL,
  `samples` int NOT NULL,
  `avg_power_kw` double,
  `max_power_kw` double,
  `max_demand_kw` double,
  `demand_samples` int NOT NULL DEFAULT 0,
  `avg_power_factor` double,
  `energy_import_delta_kwh` double,
  `energy_export_delta_kwh` double,
  `energy_import_first` double,
  `energy_import_last` double,
  `energy_export_first` double,
  `energy_export_last` double,
  `counter_reset` int NOT NULL DEFAULT 0,
  PRIMARY KEY(`id`)
);
CREATE UNIQUE INDEX `telemetry_hourly_meter_hour_idx` ON `telemetry_hourly` (`meter_id`,`hour_start`);
CREATE TABLE `users` (
  `id` serial AUTO_INCREMENT NOT NULL,
  `email` varchar(255) NOT NULL,
  `name` varchar(255) NOT NULL,
  `password_hash` varchar(255) NOT NULL,
  `role` enum('admin','operator','viewer') NOT NULL DEFAULT 'viewer',
  `disabled` int NOT NULL DEFAULT 0,
  `org_id` bigint unsigned,
  `is_superadmin` boolean NOT NULL DEFAULT false,
  `created_at` timestamp NOT NULL DEFAULT (now()),
  PRIMARY KEY(`id`)
);
CREATE UNIQUE INDEX `users_email_unique` ON `users` (`email`);
CREATE INDEX `users_org_idx` ON `users` (`org_id`);
