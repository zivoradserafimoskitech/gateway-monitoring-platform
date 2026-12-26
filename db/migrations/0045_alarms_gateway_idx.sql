-- "Has this gateway's silence been reported?" is asked every half a minute.
CREATE INDEX alarms_gateway_idx ON alarms (gateway_id);
