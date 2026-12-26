-- What each app replica last saw of its own ingestion, so that the platform
-- watchdog can judge the installation instead of one process.
--
-- Every replica used to raise and resolve the same alarm from its own state:
-- with the broker connection down on one of two, the alarm was raised and
-- cleared once a minute, paging somebody each time.
CREATE TABLE IF NOT EXISTS replica_heartbeats (
  holder varchar(128) NOT NULL,
  component varchar(32) NOT NULL,
  ok boolean NOT NULL,
  detail varchar(500) NULL,
  updated_at timestamp NOT NULL,
  PRIMARY KEY (holder, component)
);
