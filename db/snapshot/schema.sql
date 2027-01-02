-- GENERATED from db/schema.ts by `npm run db:snapshot`. Do not edit.

CREATE TABLE `alarm_breach_state` (
	`rule_id` bigint unsigned NOT NULL,
	`meter_id` bigint unsigned NOT NULL,
	`breached` boolean NOT NULL DEFAULT false,
	`since` timestamp,
	`raised_at` timestamp,
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `alarm_breach_state_rule_id_meter_id_pk` PRIMARY KEY(`rule_id`,`meter_id`)
);

CREATE TABLE `alarm_notifications` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`alarm_id` bigint unsigned NOT NULL,
	`channel_id` bigint unsigned NOT NULL,
	`kind` enum('initial','escalation','resolved') NOT NULL DEFAULT 'initial',
	`status` enum('sent','failed','pending','skipped') NOT NULL,
	`attempts` int NOT NULL DEFAULT 0,
	`next_attempt_at` timestamp,
	`sent_at` timestamp,
	`error` varchar(500),
	`org_id` bigint unsigned,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `alarm_notifications_id` PRIMARY KEY(`id`),
	CONSTRAINT `alarm_notif_once_uniq` UNIQUE(`alarm_id`,`kind`,`channel_id`)
);

CREATE TABLE `alarm_rules` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`name` varchar(255) NOT NULL,
	`metric` varchar(64) NOT NULL,
	`operator` enum('gt','lt','stuck') NOT NULL,
	`threshold` double NOT NULL,
	`severity` enum('info','warning','critical') NOT NULL DEFAULT 'warning',
	`meter_id` bigint unsigned,
	`duration_sec` int NOT NULL DEFAULT 0,
	`enabled` boolean NOT NULL DEFAULT true,
	`org_id` bigint unsigned,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `alarm_rules_id` PRIMARY KEY(`id`)
);

CREATE TABLE `alarm_suppressions` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`scope` enum('rule','meter','site') NOT NULL,
	`ref_id` bigint unsigned NOT NULL,
	`starts_at` timestamp NOT NULL,
	`ends_at` timestamp NOT NULL,
	`reason` varchar(255) NOT NULL,
	`created_by` bigint unsigned,
	`org_id` bigint unsigned,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `alarm_suppressions_id` PRIMARY KEY(`id`)
);

CREATE TABLE `alarms` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`rule_id` bigint unsigned,
	`meter_id` bigint unsigned,
	`gateway_id` bigint unsigned,
	`metric` varchar(64) NOT NULL,
	`value` double,
	`threshold` double,
	`severity` enum('info','warning','critical') NOT NULL DEFAULT 'warning',
	`message` varchar(500) NOT NULL,
	`status` enum('active','acknowledged','resolved') NOT NULL DEFAULT 'active',
	`suppressed_reason` varchar(255),
	`triggered_at` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	`announced_at` timestamp,
	`acknowledged_at` timestamp(3),
	`acknowledged_by` bigint unsigned,
	`resolved_at` timestamp(3),
	`resolved_by` bigint unsigned,
	`active_dedup_key` varchar(100) GENERATED ALWAYS AS ((case when status in ('active','acknowledged') then concat(coalesce(rule_id,0), ':', coalesce(meter_id,0), ':', coalesce(gateway_id,0), ':', metric) else null end)) VIRTUAL,
	CONSTRAINT `alarms_id` PRIMARY KEY(`id`),
	CONSTRAINT `alarms_active_dedup_uniq` UNIQUE(`active_dedup_key`)
);

CREATE TABLE `api_keys` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`name` varchar(255) NOT NULL,
	`key_hash` varchar(64) NOT NULL,
	`prefix` varchar(16) NOT NULL,
	`role` enum('admin','operator','viewer') NOT NULL DEFAULT 'viewer',
	`created_by` bigint unsigned,
	`org_id` bigint unsigned,
	`last_used_at` timestamp,
	`revoked_at` timestamp,
	`expires_at` timestamp,
	`scopes` json,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `api_keys_id` PRIMARY KEY(`id`),
	CONSTRAINT `api_keys_hash_unique` UNIQUE(`key_hash`)
);

CREATE TABLE `api_rate_buckets` (
	`key_id` bigint unsigned NOT NULL,
	`scope` varchar(32) NOT NULL,
	`tokens` double NOT NULL,
	`updated_at` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	`version` int NOT NULL DEFAULT 0,
	CONSTRAINT `api_rate_buckets_key_id_scope_pk` PRIMARY KEY(`key_id`,`scope`)
);

CREATE TABLE `audit_log` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`user_id` bigint unsigned,
	`email` varchar(255),
	`procedure` varchar(128) NOT NULL,
	`summary` varchar(500),
	`org_id` bigint unsigned,
	`ip` varchar(45),
	`user_agent` varchar(255),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `audit_log_id` PRIMARY KEY(`id`)
);

CREATE TABLE `battery_capacity_estimates` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`meter_id` bigint unsigned NOT NULL,
	`started_at` timestamp NOT NULL,
	`ended_at` timestamp NOT NULL,
	`soc_start` double NOT NULL,
	`soc_end` double NOT NULL,
	`discharged_kwh` double NOT NULL,
	`estimated_kwh` double NOT NULL,
	`soh_pct` double,
	`org_id` bigint unsigned,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `battery_capacity_estimates_id` PRIMARY KEY(`id`)
);

CREATE TABLE `battery_economics` (
	`meter_id` bigint unsigned NOT NULL,
	`max_power_kw` double NOT NULL,
	`round_trip_efficiency` double NOT NULL DEFAULT 0.9,
	`min_soc_pct` double NOT NULL DEFAULT 20,
	`max_soc_pct` double NOT NULL DEFAULT 90,
	`cycle_cost` double NOT NULL DEFAULT 0,
	`optimizer_enabled` boolean NOT NULL DEFAULT false,
	`org_id` bigint unsigned,
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `battery_economics_meter_id` PRIMARY KEY(`meter_id`)
);

CREATE TABLE `battery_health` (
	`meter_id` bigint unsigned NOT NULL,
	`nameplate_kwh` double,
	`efc` double NOT NULL DEFAULT 0,
	`throughput_discharged_kwh` double NOT NULL DEFAULT 0,
	`throughput_charged_kwh` double NOT NULL DEFAULT 0,
	`soh_pct` double,
	`soh_samples` int NOT NULL DEFAULT 0,
	`last_estimate_at` timestamp,
	`last_ts` timestamp,
	`last_soc_pct` double,
	`last_power_kw` double,
	`window_soc_start` double,
	`window_kwh` double,
	`window_started_at` timestamp,
	`org_id` bigint unsigned,
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `battery_health_meter_id` PRIMARY KEY(`meter_id`)
);

CREATE TABLE `c30_requests` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`gateway_id` bigint unsigned NOT NULL,
	`inflight_gateway` bigint unsigned,
	`meter_id` bigint unsigned,
	`kind` varchar(8) NOT NULL,
	`priority` tinyint NOT NULL,
	`batch` varchar(32),
	`slave` smallint NOT NULL,
	`fc` smallint NOT NULL,
	`start` int NOT NULL,
	`quantity` int NOT NULL,
	`frame` varchar(520) NOT NULL,
	`response` varchar(520),
	`status` varchar(8) NOT NULL,
	`error` varchar(255),
	`command_id` bigint unsigned,
	`created_at` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	`send_by` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	`sent_at` timestamp(3),
	`answer_by` timestamp(3),
	`done_at` timestamp(3),
	CONSTRAINT `c30_requests_id` PRIMARY KEY(`id`),
	CONSTRAINT `c30_requests_inflight_unique` UNIQUE(`inflight_gateway`)
);

CREATE TABLE `commands` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`gateway_id` bigint unsigned NOT NULL,
	`meter_id` bigint unsigned,
	`org_id` bigint unsigned,
	`kind` varchar(64) NOT NULL,
	`payload_hex` varchar(2048) NOT NULL,
	`topic` varchar(255) NOT NULL,
	`status` enum('sent','ok','failed') NOT NULL DEFAULT 'sent',
	`created_at` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	`user_id` bigint unsigned,
	`control_key` varchar(64),
	`control_value` double,
	`result` varchar(500),
	`req_slave` int,
	`req_fc` int,
	`req_start` int,
	`req_quantity` int,
	`responded_at` timestamp(3),
	`origin` varchar(80),
	`automatic` boolean NOT NULL DEFAULT false,
	`reason` varchar(255),
	CONSTRAINT `commands_id` PRIMARY KEY(`id`)
);

CREATE TABLE `commissioning_signoffs` (
	`site_id` bigint unsigned NOT NULL,
	`signed_by_name` varchar(255) NOT NULL,
	`recorded_by` bigint unsigned,
	`note` varchar(1000),
	`steps_snapshot` json,
	`signed_at` timestamp NOT NULL DEFAULT (now()),
	`org_id` bigint unsigned,
	CONSTRAINT `commissioning_signoffs_site_id` PRIMARY KEY(`site_id`)
);

CREATE TABLE `curtailment_assets` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`site_id` bigint unsigned NOT NULL,
	`meter_id` bigint unsigned NOT NULL,
	`priority` int NOT NULL DEFAULT 100,
	`rated_kw` double NOT NULL,
	`enabled` boolean NOT NULL DEFAULT true,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `curtailment_assets_id` PRIMARY KEY(`id`),
	CONSTRAINT `curtail_asset_site_meter_unique` UNIQUE(`site_id`,`meter_id`)
);

CREATE TABLE `data_exports` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`org_id` bigint unsigned NOT NULL,
	`requested_by` bigint unsigned,
	`status` enum('pending','running','ready','failed','expired') NOT NULL DEFAULT 'pending',
	`include_telemetry` boolean NOT NULL DEFAULT false,
	`range_from` timestamp,
	`range_to` timestamp,
	`file_path` varchar(500),
	`size_bytes` bigint unsigned,
	`row_counts` json,
	`download_token` varchar(64),
	`token_expires_at` timestamp,
	`error` varchar(500),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`started_at` timestamp,
	`completed_at` timestamp,
	`expires_at` timestamp,
	CONSTRAINT `data_exports_id` PRIMARY KEY(`id`)
);

CREATE TABLE `device_faults` (
	`meter_id` bigint unsigned NOT NULL,
	`metric` varchar(64) NOT NULL,
	`since` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `device_faults_meter_id_metric_pk` PRIMARY KEY(`meter_id`,`metric`)
);

CREATE TABLE `device_profiles` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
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
	`derived` json,
	`states` json,
	`controllable` json,
	`verification_status` enum('draft','bench_verified','field_verified') NOT NULL DEFAULT 'draft',
	`verified_by` bigint unsigned,
	`verified_at` timestamp,
	`verified_notes` text,
	`source_document` varchar(500),
	`allow_unverified_control` boolean NOT NULL DEFAULT false,
	`watchdog` json,
	`discharge_positive` boolean,
	`org_id` bigint unsigned,
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `device_profiles_id` PRIMARY KEY(`id`),
	CONSTRAINT `device_profiles_model_unique` UNIQUE(`model`)
);

CREATE TABLE `device_registrations` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`uid` varchar(64) NOT NULL,
	`org_id` bigint unsigned NOT NULL,
	`site_id` bigint unsigned,
	`note` varchar(255),
	`created_by` bigint unsigned,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`claimed_at` timestamp,
	`gateway_id` bigint unsigned,
	CONSTRAINT `device_registrations_id` PRIMARY KEY(`id`),
	CONSTRAINT `device_reg_uid_unique` UNIQUE(`uid`)
);

CREATE TABLE `device_values` (
	`meter_id` bigint unsigned NOT NULL,
	`readings` json NOT NULL,
	`rejected` json,
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `device_values_meter_id` PRIMARY KEY(`meter_id`)
);

CREATE TABLE `ems_device_state` (
	`meter_id` bigint unsigned NOT NULL,
	`channel` varchar(8) NOT NULL,
	`target` double NOT NULL,
	`applied` double,
	`source` varchar(16) NOT NULL,
	`ref` varchar(80),
	`reason` varchar(255),
	`blocked` varchar(8),
	`status` varchar(8) NOT NULL,
	`attempts` int NOT NULL DEFAULT 0,
	`changed_at` timestamp NOT NULL DEFAULT (now()),
	`sent_at` timestamp,
	`next_retry_at` timestamp,
	`updated_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `ems_device_state_meter_id_channel_pk` PRIMARY KEY(`meter_id`,`channel`)
);

CREATE TABLE `ems_peak_shaving` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`site_id` bigint unsigned,
	`source_meter_id` bigint unsigned NOT NULL,
	`bess_meter_id` bigint unsigned NOT NULL,
	`threshold_kw` double NOT NULL,
	`hysteresis_kw` double NOT NULL DEFAULT 0,
	`max_discharge_kw` double NOT NULL,
	`min_soc` double,
	`source_includes_bess` boolean NOT NULL DEFAULT true,
	`enabled` boolean NOT NULL DEFAULT true,
	`org_id` bigint unsigned,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `ems_peak_shaving_id` PRIMARY KEY(`id`)
);

CREATE TABLE `ems_plans` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`meter_id` bigint unsigned NOT NULL,
	`org_id` bigint unsigned NOT NULL,
	`source` varchar(64) NOT NULL DEFAULT 'unknown',
	`valid_from` timestamp NOT NULL,
	`valid_to` timestamp NOT NULL,
	`setpoints` json NOT NULL,
	`min_soc` double,
	`max_soc` double,
	`status` varchar(16) NOT NULL DEFAULT 'active',
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `ems_plans_id` PRIMARY KEY(`id`)
);

CREATE TABLE `ems_schedules` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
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
	CONSTRAINT `ems_schedules_id` PRIMARY KEY(`id`)
);

CREATE TABLE `firmware_releases` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`model` varchar(128) NOT NULL,
	`version` varchar(64) NOT NULL,
	`url` varchar(1000) NOT NULL,
	`sha256` varchar(64),
	`notes` varchar(1000),
	`org_id` bigint unsigned,
	`created_by` bigint unsigned,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `firmware_releases_id` PRIMARY KEY(`id`),
	CONSTRAINT `firmware_model_version_unique` UNIQUE(`model`,`version`)
);

CREATE TABLE `gateways` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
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
	`clock_ahead_sec` int,
	`last_problem` json,
	`org_id` bigint unsigned,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `gateways_id` PRIMARY KEY(`id`),
	CONSTRAINT `gateways_uid_unique` UNIQUE(`uid`)
);

CREATE TABLE `grid_limits` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`site_id` bigint unsigned NOT NULL,
	`pcc_meter_id` bigint unsigned NOT NULL,
	`max_import_kw` double,
	`max_export_kw` double,
	`deadband_kw` double NOT NULL DEFAULT 5,
	`max_step_kw` double NOT NULL DEFAULT 25,
	`curtail_kw` double NOT NULL DEFAULT 0,
	`enabled` boolean NOT NULL DEFAULT true,
	`org_id` bigint unsigned,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `grid_limits_id` PRIMARY KEY(`id`),
	CONSTRAINT `grid_limits_site_unique` UNIQUE(`site_id`)
);

CREATE TABLE `leader_leases` (
	`name` varchar(64) NOT NULL,
	`holder` varchar(128) NOT NULL,
	`expires_at` timestamp NOT NULL,
	CONSTRAINT `leader_leases_name` PRIMARY KEY(`name`)
);

CREATE TABLE `login_attempts` (
	`attempt_key` varchar(160) NOT NULL,
	`failures` json NOT NULL,
	`locked_until` timestamp,
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `login_attempts_attempt_key` PRIMARY KEY(`attempt_key`)
);

CREATE TABLE `maintenance_windows` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`site_id` bigint unsigned,
	`starts_at` timestamp NOT NULL,
	`ends_at` timestamp NOT NULL,
	`note` varchar(500),
	`org_id` bigint unsigned,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `maintenance_windows_id` PRIMARY KEY(`id`)
);

CREATE TABLE `meters` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`gateway_id` bigint unsigned NOT NULL,
	`site_id` bigint unsigned,
	`part_of_id` bigint unsigned,
	`name` varchar(255) NOT NULL,
	`model` varchar(128) NOT NULL,
	`control_locked_at` timestamp,
	`control_locked_by` bigint unsigned,
	`control_lock_reason` varchar(255),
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
	`self_reported_at` timestamp,
	`org_id` bigint unsigned,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `meters_id` PRIMARY KEY(`id`),
	CONSTRAINT `meters_gw_addr_unique` UNIQUE(`gateway_id`,`modbus_address`)
);

CREATE TABLE `mfa_backup_codes` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`code_hash` varchar(64) NOT NULL,
	`used_at` timestamp,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `mfa_backup_codes_id` PRIMARY KEY(`id`)
);

CREATE TABLE `mfa_pending` (
	`token` varchar(64) NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`attempts` int NOT NULL DEFAULT 0,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `mfa_pending_token` PRIMARY KEY(`token`)
);

CREATE TABLE `notification_channels` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`name` varchar(255) NOT NULL,
	`type` enum('webhook','telegram','email') NOT NULL,
	`target` varchar(1000) NOT NULL,
	`escalation` int NOT NULL DEFAULT 0,
	`enabled` int NOT NULL DEFAULT 1,
	`language` varchar(5) NOT NULL DEFAULT 'en',
	`org_id` bigint unsigned,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `notification_channels_id` PRIMARY KEY(`id`)
);

CREATE TABLE `oidc_logins` (
	`state` varchar(64) NOT NULL,
	`provider_id` bigint unsigned NOT NULL,
	`nonce` varchar(64) NOT NULL,
	`code_verifier` varchar(128) NOT NULL,
	`redirect_to` varchar(500),
	`expires_at` timestamp NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `oidc_logins_state` PRIMARY KEY(`state`)
);

CREATE TABLE `oidc_providers` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`name` varchar(255) NOT NULL,
	`issuer` varchar(500) NOT NULL,
	`client_id` varchar(255) NOT NULL,
	`client_secret_enc` varchar(1000),
	`authorization_endpoint` varchar(500) NOT NULL,
	`token_endpoint` varchar(500) NOT NULL,
	`jwks_uri` varchar(500) NOT NULL,
	`scopes` varchar(255) NOT NULL DEFAULT 'openid email profile',
	`allowed_domains` json,
	`auto_provision` boolean NOT NULL DEFAULT false,
	`default_role` enum('admin','operator','viewer','engineer') NOT NULL DEFAULT 'viewer',
	`enabled` boolean NOT NULL DEFAULT false,
	`org_id` bigint unsigned,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `oidc_providers_id` PRIMARY KEY(`id`)
);

CREATE TABLE `on_call_shifts` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`channel_id` bigint unsigned NOT NULL,
	`day_of_week_mask` int NOT NULL DEFAULT 127,
	`start_min` int NOT NULL DEFAULT 0,
	`end_min` int NOT NULL DEFAULT 0,
	`timezone` varchar(64) NOT NULL DEFAULT 'UTC',
	`enabled` boolean NOT NULL DEFAULT true,
	`org_id` bigint unsigned,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `on_call_shifts_id` PRIMARY KEY(`id`)
);

CREATE TABLE `org_invites` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`org_id` bigint unsigned NOT NULL,
	`email` varchar(255) NOT NULL,
	`role` enum('admin','operator','viewer','engineer') NOT NULL DEFAULT 'viewer',
	`token_hash` varchar(64) NOT NULL,
	`invited_by` bigint unsigned,
	`expires_at` timestamp NOT NULL,
	`accepted_at` timestamp,
	`accepted_user_id` bigint unsigned,
	`revoked_at` timestamp,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `org_invites_id` PRIMARY KEY(`id`),
	CONSTRAINT `org_invite_token_unique` UNIQUE(`token_hash`)
);

CREATE TABLE `org_memberships` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`org_id` bigint unsigned NOT NULL,
	`role` enum('admin','operator','viewer','engineer') NOT NULL DEFAULT 'viewer',
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `org_memberships_id` PRIMARY KEY(`id`),
	CONSTRAINT `org_membership_unique` UNIQUE(`user_id`,`org_id`)
);

CREATE TABLE `orgs` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`name` varchar(255) NOT NULL,
	`telemetry_raw_days` int,
	`require_mfa` boolean NOT NULL DEFAULT false,
	`deletion_requested_at` timestamp,
	`deletion_requested_by` bigint unsigned,
	`deletion_scheduled_for` timestamp,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `orgs_id` PRIMARY KEY(`id`),
	CONSTRAINT `orgs_name_unique` UNIQUE(`name`)
);

CREATE TABLE `ota_jobs` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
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
	CONSTRAINT `ota_jobs_id` PRIMARY KEY(`id`)
);

CREATE TABLE `ota_rollout_targets` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`rollout_id` bigint unsigned NOT NULL,
	`gateway_id` bigint unsigned NOT NULL,
	`batch_index` int NOT NULL,
	`status` enum('pending','sent','ack','failed') NOT NULL DEFAULT 'pending',
	`job_id` bigint unsigned,
	`error` varchar(500),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `ota_rollout_targets_id` PRIMARY KEY(`id`),
	CONSTRAINT `ota_rollout_target_unique` UNIQUE(`rollout_id`,`gateway_id`)
);

CREATE TABLE `ota_rollouts` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`release_id` bigint unsigned NOT NULL,
	`name` varchar(255) NOT NULL,
	`canary_count` int NOT NULL DEFAULT 1,
	`batch_size` int NOT NULL DEFAULT 10,
	`failure_threshold_pct` int NOT NULL DEFAULT 10,
	`status` enum('draft','running','paused','halted','completed') NOT NULL DEFAULT 'draft',
	`halt_reason` varchar(500),
	`created_by` bigint unsigned,
	`org_id` bigint unsigned,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`started_at` timestamp,
	`finished_at` timestamp,
	CONSTRAINT `ota_rollouts_id` PRIMARY KEY(`id`)
);

CREATE TABLE `password_resets` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`token_hash` varchar(64) NOT NULL,
	`expires_at` timestamp NOT NULL,
	`used_at` timestamp,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `password_resets_id` PRIMARY KEY(`id`),
	CONSTRAINT `password_reset_token_unique` UNIQUE(`token_hash`)
);

CREATE TABLE `replica_heartbeats` (
	`holder` varchar(128) NOT NULL,
	`component` varchar(32) NOT NULL,
	`ok` boolean NOT NULL,
	`detail` varchar(500),
	`updated_at` timestamp NOT NULL,
	CONSTRAINT `replica_heartbeats_holder_component_pk` PRIMARY KEY(`holder`,`component`)
);

CREATE TABLE `report_schedules` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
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
	`reported_until` varchar(10),
	`last_error` varchar(500),
	`timezone` varchar(64),
	`language` varchar(5) NOT NULL DEFAULT 'en',
	CONSTRAINT `report_schedules_id` PRIMARY KEY(`id`)
);

CREATE TABLE `sessions` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`token_hash` varchar(64) NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`acting_org_id` bigint unsigned,
	`via_sso` boolean NOT NULL DEFAULT false,
	`limited_to_org_id` bigint unsigned,
	`expires_at` timestamp NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `sessions_id` PRIMARY KEY(`id`),
	CONSTRAINT `sessions_token_unique` UNIQUE(`token_hash`)
);

CREATE TABLE `sites` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`name` varchar(255) NOT NULL,
	`address` varchar(500),
	`timezone` varchar(64) NOT NULL DEFAULT 'UTC',
	`org_id` bigint unsigned,
	`grid_meter_id` bigint unsigned,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `sites_id` PRIMARY KEY(`id`)
);

CREATE TABLE `state_changes` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`meter_id` bigint unsigned NOT NULL,
	`metric` varchar(64) NOT NULL,
	`at` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	`was` double NOT NULL,
	`value` double NOT NULL,
	`too_many` boolean NOT NULL DEFAULT false,
	CONSTRAINT `state_changes_id` PRIMARY KEY(`id`)
);

CREATE TABLE `tariff_periods` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`tariff_id` bigint unsigned NOT NULL,
	`label` varchar(64),
	`day_of_week_mask` int NOT NULL DEFAULT 127,
	`start_min` int NOT NULL DEFAULT 0,
	`end_min` int NOT NULL DEFAULT 0,
	`import_price` double NOT NULL,
	`export_price` double,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `tariff_periods_id` PRIMARY KEY(`id`)
);

CREATE TABLE `tariff_prices` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`tariff_id` bigint unsigned NOT NULL,
	`hour_start` timestamp NOT NULL,
	`import_price` double NOT NULL,
	`export_price` double,
	`source` varchar(64) NOT NULL DEFAULT 'manual',
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `tariff_prices_id` PRIMARY KEY(`id`),
	CONSTRAINT `tariff_price_hour_unique` UNIQUE(`tariff_id`,`hour_start`)
);

CREATE TABLE `tariffs` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`name` varchar(255) NOT NULL,
	`site_id` bigint unsigned,
	`currency` varchar(8) NOT NULL DEFAULT 'EUR',
	`timezone` varchar(64) NOT NULL DEFAULT 'UTC',
	`enabled` boolean NOT NULL DEFAULT true,
	`org_id` bigint unsigned,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `tariffs_id` PRIMARY KEY(`id`)
);

CREATE TABLE `telemetry` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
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
	CONSTRAINT `telemetry_id` PRIMARY KEY(`id`)
);

CREATE TABLE `telemetry_hourly` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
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
	`avg_voltage_l1` double,
	`avg_current_l1` double,
	`avg_frequency_hz` double,
	`avg_battery_power_kw` double,
	`avg_irradiance_wm2` double,
	CONSTRAINT `telemetry_hourly_id` PRIMARY KEY(`id`),
	CONSTRAINT `telemetry_hourly_meter_hour_idx` UNIQUE(`meter_id`,`hour_start`)
);

CREATE TABLE `telemetry_late` (
	`meter_id` bigint unsigned NOT NULL,
	`start_at` timestamp NOT NULL,
	`times` int NOT NULL DEFAULT 1,
	CONSTRAINT `telemetry_late_meter_id_start_at_pk` PRIMARY KEY(`meter_id`,`start_at`)
);

CREATE TABLE `telemetry_progress` (
	`id` tinyint NOT NULL DEFAULT 1,
	`done_from` timestamp,
	`done_to` timestamp NOT NULL,
	CONSTRAINT `telemetry_progress_id` PRIMARY KEY(`id`)
);

CREATE TABLE `telemetry_summaries` (
	`meter_id` bigint unsigned NOT NULL,
	`start_at` timestamp NOT NULL,
	`counters` json NOT NULL,
	`stats` json NOT NULL,
	`minutes` smallint NOT NULL DEFAULT 15,
	`samples` int NOT NULL,
	CONSTRAINT `telemetry_summaries_meter_id_start_at_pk` PRIMARY KEY(`meter_id`,`start_at`)
);

CREATE TABLE `users` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`email` varchar(255) NOT NULL,
	`name` varchar(255) NOT NULL,
	`password_hash` varchar(255) NOT NULL,
	`must_change_password` boolean NOT NULL DEFAULT false,
	`role` enum('admin','operator','viewer') NOT NULL DEFAULT 'viewer',
	`disabled` int NOT NULL DEFAULT 0,
	`org_id` bigint unsigned,
	`is_superadmin` boolean NOT NULL DEFAULT false,
	`totp_secret_enc` varchar(255),
	`totp_enabled` tinyint NOT NULL DEFAULT 0,
	`totp_last_step` bigint,
	`last_sign_in_at` timestamp,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `users_id` PRIMARY KEY(`id`),
	CONSTRAINT `users_email_unique` UNIQUE(`email`)
);

CREATE TABLE `webhook_deliveries` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`subscription_id` bigint unsigned NOT NULL,
	`event` varchar(64) NOT NULL,
	`payload` json NOT NULL,
	`status` enum('pending','delivered','dead') NOT NULL DEFAULT 'pending',
	`attempts` int NOT NULL DEFAULT 0,
	`next_attempt_at` timestamp NOT NULL DEFAULT (now()),
	`response_status` int,
	`last_error` varchar(500),
	`delivered_at` timestamp,
	`org_id` bigint unsigned,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `webhook_deliveries_id` PRIMARY KEY(`id`)
);

CREATE TABLE `webhook_subscriptions` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`name` varchar(255) NOT NULL,
	`url` varchar(1000) NOT NULL,
	`secret` varchar(128) NOT NULL,
	`events` json NOT NULL,
	`enabled` boolean NOT NULL DEFAULT true,
	`consecutive_failures` int NOT NULL DEFAULT 0,
	`last_success_at` timestamp,
	`last_error_at` timestamp,
	`last_error` varchar(500),
	`org_id` bigint unsigned,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `webhook_subscriptions_id` PRIMARY KEY(`id`)
);

CREATE INDEX `alarm_notif_alarm_idx` ON `alarm_notifications` (`alarm_id`);
CREATE INDEX `alarm_notif_due_idx` ON `alarm_notifications` (`status`,`next_attempt_at`);
CREATE INDEX `alarm_notif_channel_idx` ON `alarm_notifications` (`channel_id`,`status`);
CREATE INDEX `alarm_notif_org_idx` ON `alarm_notifications` (`org_id`);
CREATE INDEX `alarm_rules_org_idx` ON `alarm_rules` (`org_id`);
CREATE INDEX `alarm_supp_scope_idx` ON `alarm_suppressions` (`scope`,`ref_id`);
CREATE INDEX `alarm_supp_org_idx` ON `alarm_suppressions` (`org_id`);
CREATE INDEX `alarms_status_idx` ON `alarms` (`status`);
CREATE INDEX `alarms_meter_idx` ON `alarms` (`meter_id`);
CREATE INDEX `alarms_gateway_idx` ON `alarms` (`gateway_id`);
CREATE INDEX `alarms_triggered_idx` ON `alarms` (`triggered_at`);
CREATE INDEX `alarms_acknowledged_idx` ON `alarms` (`acknowledged_at`);
CREATE INDEX `alarms_resolved_idx` ON `alarms` (`resolved_at`);
CREATE INDEX `api_keys_org_idx` ON `api_keys` (`org_id`);
CREATE INDEX `audit_created_idx` ON `audit_log` (`created_at`);
CREATE INDEX `audit_org_idx` ON `audit_log` (`org_id`);
CREATE INDEX `battery_cap_meter_idx` ON `battery_capacity_estimates` (`meter_id`);
CREATE INDEX `battery_cap_org_idx` ON `battery_capacity_estimates` (`org_id`);
CREATE INDEX `battery_econ_org_idx` ON `battery_economics` (`org_id`);
CREATE INDEX `battery_health_org_idx` ON `battery_health` (`org_id`);
CREATE INDEX `c30_requests_next_idx` ON `c30_requests` (`gateway_id`,`status`,`priority`,`id`);
CREATE INDEX `c30_requests_status_idx` ON `c30_requests` (`status`,`created_at`);
CREATE INDEX `c30_requests_batch_idx` ON `c30_requests` (`batch`);
CREATE INDEX `c30_requests_meter_idx` ON `c30_requests` (`meter_id`,`id`);
CREATE INDEX `commands_gateway_idx` ON `commands` (`gateway_id`);
CREATE INDEX `commands_meter_idx` ON `commands` (`meter_id`);
CREATE INDEX `commands_status_idx` ON `commands` (`status`,`created_at`);
CREATE INDEX `commands_created_idx` ON `commands` (`created_at`);
CREATE INDEX `commands_log_idx` ON `commands` (`automatic`,`created_at`);
CREATE INDEX `commands_org_log_idx` ON `commands` (`org_id`,`automatic`,`created_at`);
CREATE INDEX `commands_meter_log_idx` ON `commands` (`meter_id`,`automatic`,`created_at`);
CREATE INDEX `commissioning_signoff_org_idx` ON `commissioning_signoffs` (`org_id`);
CREATE INDEX `curtail_asset_site_idx` ON `curtailment_assets` (`site_id`);
CREATE INDEX `data_exports_org_idx` ON `data_exports` (`org_id`);
CREATE INDEX `data_exports_status_idx` ON `data_exports` (`status`);
CREATE INDEX `device_profiles_org_idx` ON `device_profiles` (`org_id`);
CREATE INDEX `device_reg_org_idx` ON `device_registrations` (`org_id`);
CREATE INDEX `ems_peak_source_idx` ON `ems_peak_shaving` (`source_meter_id`);
CREATE INDEX `ems_peak_bess_idx` ON `ems_peak_shaving` (`bess_meter_id`);
CREATE INDEX `ems_peak_site_idx` ON `ems_peak_shaving` (`site_id`);
CREATE INDEX `ems_peak_org_idx` ON `ems_peak_shaving` (`org_id`);
CREATE INDEX `ems_plans_meter_idx` ON `ems_plans` (`meter_id`,`status`,`valid_from`);
CREATE INDEX `ems_plans_org_idx` ON `ems_plans` (`org_id`);
CREATE INDEX `ems_plans_created_idx` ON `ems_plans` (`created_at`);
CREATE INDEX `ems_sched_meter_idx` ON `ems_schedules` (`meter_id`);
CREATE INDEX `ems_sched_org_idx` ON `ems_schedules` (`org_id`);
CREATE INDEX `firmware_org_idx` ON `firmware_releases` (`org_id`);
CREATE INDEX `gateways_site_idx` ON `gateways` (`site_id`);
CREATE INDEX `gateways_org_idx` ON `gateways` (`org_id`);
CREATE INDEX `grid_limits_org_idx` ON `grid_limits` (`org_id`);
CREATE INDEX `login_attempts_updated_idx` ON `login_attempts` (`updated_at`);
CREATE INDEX `maint_site_idx` ON `maintenance_windows` (`site_id`);
CREATE INDEX `maint_org_idx` ON `maintenance_windows` (`org_id`);
CREATE INDEX `meters_gateway_idx` ON `meters` (`gateway_id`);
CREATE INDEX `meters_site_idx` ON `meters` (`site_id`);
CREATE INDEX `meters_org_idx` ON `meters` (`org_id`);
CREATE INDEX `mfa_backup_user_idx` ON `mfa_backup_codes` (`user_id`);
CREATE INDEX `mfa_pending_created_idx` ON `mfa_pending` (`created_at`);
CREATE INDEX `channels_enabled_idx` ON `notification_channels` (`enabled`);
CREATE INDEX `channels_org_idx` ON `notification_channels` (`org_id`);
CREATE INDEX `oidc_logins_expiry_idx` ON `oidc_logins` (`expires_at`);
CREATE INDEX `oidc_providers_org_idx` ON `oidc_providers` (`org_id`);
CREATE INDEX `on_call_channel_idx` ON `on_call_shifts` (`channel_id`);
CREATE INDEX `on_call_org_idx` ON `on_call_shifts` (`org_id`);
CREATE INDEX `org_invite_org_idx` ON `org_invites` (`org_id`);
CREATE INDEX `org_invite_email_idx` ON `org_invites` (`email`);
CREATE INDEX `org_membership_user_idx` ON `org_memberships` (`user_id`);
CREATE INDEX `org_membership_org_idx` ON `org_memberships` (`org_id`);
CREATE INDEX `ota_jobs_gateway_idx` ON `ota_jobs` (`gateway_id`);
CREATE INDEX `ota_jobs_org_idx` ON `ota_jobs` (`org_id`);
CREATE INDEX `ota_rollout_target_rollout_idx` ON `ota_rollout_targets` (`rollout_id`);
CREATE INDEX `ota_rollouts_org_idx` ON `ota_rollouts` (`org_id`);
CREATE INDEX `ota_rollouts_status_idx` ON `ota_rollouts` (`status`);
CREATE INDEX `password_reset_user_idx` ON `password_resets` (`user_id`);
CREATE INDEX `report_sched_site_idx` ON `report_schedules` (`site_id`);
CREATE INDEX `report_sched_org_idx` ON `report_schedules` (`org_id`);
CREATE INDEX `sessions_user_idx` ON `sessions` (`user_id`);
CREATE INDEX `sites_org_idx` ON `sites` (`org_id`);
CREATE INDEX `state_changes_meter_idx` ON `state_changes` (`meter_id`,`at`);
CREATE INDEX `state_changes_at_idx` ON `state_changes` (`at`);
CREATE INDEX `tariff_periods_tariff_idx` ON `tariff_periods` (`tariff_id`);
CREATE INDEX `tariffs_org_idx` ON `tariffs` (`org_id`);
CREATE INDEX `tariffs_site_idx` ON `tariffs` (`site_id`);
CREATE INDEX `telemetry_meter_ts_idx` ON `telemetry` (`meter_id`,`ts`);
CREATE INDEX `users_org_idx` ON `users` (`org_id`);
CREATE INDEX `webhook_deliv_due_idx` ON `webhook_deliveries` (`status`,`next_attempt_at`);
CREATE INDEX `webhook_deliv_sub_idx` ON `webhook_deliveries` (`subscription_id`);
CREATE INDEX `webhook_deliv_org_idx` ON `webhook_deliveries` (`org_id`);
CREATE INDEX `webhook_subs_org_idx` ON `webhook_subscriptions` (`org_id`);
