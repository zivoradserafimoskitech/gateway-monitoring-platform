-- Alarms: who acted, and whether anybody has been told.
ALTER TABLE alarms ADD COLUMN announced_at timestamp NULL;
--> statement-breakpoint
ALTER TABLE alarms ADD COLUMN acknowledged_by bigint unsigned NULL;
--> statement-breakpoint
ALTER TABLE alarms ADD COLUMN resolved_by bigint unsigned NULL;
--> statement-breakpoint
-- What is open now has been told about, or silenced, by the version before.
UPDATE alarms SET announced_at = triggered_at WHERE status <> 'resolved';
--> statement-breakpoint
ALTER TABLE notification_channels ADD COLUMN language varchar(5) NOT NULL DEFAULT 'en';
--> statement-breakpoint
-- Messages about alarms become a queue: what a channel does not take is tried
-- again, by whichever replica gets there first.
ALTER TABLE alarm_notifications MODIFY COLUMN status enum('sent','failed','pending','skipped') NOT NULL;
--> statement-breakpoint
ALTER TABLE alarm_notifications ADD COLUMN attempts int NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE alarm_notifications ADD COLUMN next_attempt_at timestamp NULL;
--> statement-breakpoint
ALTER TABLE alarm_notifications ADD COLUMN sent_at timestamp NULL;
--> statement-breakpoint
-- Two replicas could record the same message twice. The one that went out stays.
DELETE a FROM alarm_notifications a
  JOIN alarm_notifications b ON b.alarm_id = a.alarm_id AND b.kind = a.kind AND b.channel_id = a.channel_id
  WHERE (b.status = 'sent' AND a.status = 'failed') OR (b.status = a.status AND b.id < a.id);
--> statement-breakpoint
CREATE UNIQUE INDEX alarm_notif_once_uniq ON alarm_notifications (alarm_id, kind, channel_id);
--> statement-breakpoint
DROP INDEX alarm_notif_kind_idx ON alarm_notifications;
--> statement-breakpoint
CREATE INDEX alarm_notif_due_idx ON alarm_notifications (status, next_attempt_at);
--> statement-breakpoint
CREATE INDEX alarm_notif_channel_idx ON alarm_notifications (channel_id, status);
--> statement-breakpoint
-- A window, a suppression or a shift belongs to whoever owns what it is for.
-- Those made by a platform administrator carried the organisation that person
-- happens to be a member of.
UPDATE maintenance_windows w JOIN sites s ON s.id = w.site_id SET w.org_id = s.org_id;
--> statement-breakpoint
UPDATE alarm_suppressions x JOIN meters m ON x.scope = 'meter' AND m.id = x.ref_id SET x.org_id = m.org_id;
--> statement-breakpoint
UPDATE alarm_suppressions x JOIN sites s ON x.scope = 'site' AND s.id = x.ref_id SET x.org_id = s.org_id;
--> statement-breakpoint
UPDATE alarm_suppressions x JOIN alarm_rules r ON x.scope = 'rule' AND r.id = x.ref_id SET x.org_id = r.org_id WHERE r.org_id IS NOT NULL;
--> statement-breakpoint
DELETE x FROM alarm_suppressions x LEFT JOIN alarm_rules r ON r.id = x.ref_id WHERE x.scope = 'rule' AND r.id IS NULL;
--> statement-breakpoint
UPDATE on_call_shifts s JOIN notification_channels c ON c.id = s.channel_id SET s.org_id = c.org_id;
--> statement-breakpoint
DELETE s FROM on_call_shifts s LEFT JOIN notification_channels c ON c.id = s.channel_id WHERE c.id IS NULL;
--> statement-breakpoint
-- A gateway that stops reporting raises its alarm without a rule. Rules about
-- it could be made, and never did anything.
DELETE FROM alarm_rules WHERE metric = 'gatewayOffline';
--> statement-breakpoint
-- Alarms of rules that have been deleted or switched off would stay open for good.
UPDATE alarms a LEFT JOIN alarm_rules r ON r.id = a.rule_id
  SET a.status = 'resolved', a.resolved_at = CURRENT_TIMESTAMP
  WHERE a.rule_id IS NOT NULL AND a.status <> 'resolved' AND (r.id IS NULL OR r.enabled = 0);
--> statement-breakpoint
DELETE b FROM alarm_breach_state b LEFT JOIN alarm_rules r ON r.id = b.rule_id
  WHERE b.breached = 0 OR r.id IS NULL OR r.enabled = 0;
