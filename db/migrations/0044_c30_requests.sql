-- Every request to a device behind a transparent (C30) gateway.
--
-- The answer to a Modbus RTU read does not say which registers it holds, so it
-- can only be understood next to its request. The requests were kept in the
-- memory of the process that sent them, while the answers are shared out
-- between all replicas: with two running, half of the setpoints were reported
-- as failed although the device had carried them out.
--
-- inflight_gateway is set while the request waits for its answer. It is unique
-- because the RS-485 bus behind a gateway carries one request at a time.
CREATE TABLE IF NOT EXISTS c30_requests (
  id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  gateway_id bigint unsigned NOT NULL,
  inflight_gateway bigint unsigned NULL,
  meter_id bigint unsigned NULL,
  kind varchar(8) NOT NULL,
  priority tinyint NOT NULL,
  batch varchar(32) NULL,
  slave smallint NOT NULL,
  fc smallint NOT NULL,
  start int NOT NULL,
  quantity int NOT NULL,
  frame varchar(520) NOT NULL,
  response varchar(520) NULL,
  status varchar(8) NOT NULL,
  error varchar(255) NULL,
  command_id bigint unsigned NULL,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  send_by timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  sent_at timestamp(3) NULL,
  answer_by timestamp(3) NULL,
  done_at timestamp(3) NULL,
  UNIQUE KEY c30_requests_inflight_unique (inflight_gateway),
  KEY c30_requests_next_idx (gateway_id, status, priority, id),
  KEY c30_requests_status_idx (status, created_at),
  KEY c30_requests_batch_idx (batch),
  KEY c30_requests_meter_idx (meter_id, id)
);--> statement-breakpoint
-- When the device last sent something nobody had asked for. A module that reads
-- its bus by itself is not polled as well.
ALTER TABLE meters
  ADD COLUMN self_reported_at timestamp NULL;
