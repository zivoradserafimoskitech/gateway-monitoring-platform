-- Accounts: the organisation somebody acts in belongs to the session, their
-- role to the membership, and there is a role between operator and admin.
ALTER TABLE users ADD COLUMN must_change_password boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN last_sign_in_at timestamp NULL;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN acting_org_id bigint unsigned NULL;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN via_sso boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE sessions ADD COLUMN limited_to_org_id bigint unsigned NULL;
--> statement-breakpoint
ALTER TABLE orgs ADD COLUMN require_mfa boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE org_memberships MODIFY COLUMN role enum('admin','operator','viewer','engineer') NOT NULL DEFAULT 'viewer';
--> statement-breakpoint
ALTER TABLE org_invites MODIFY COLUMN role enum('admin','operator','viewer','engineer') NOT NULL DEFAULT 'viewer';
--> statement-breakpoint
ALTER TABLE oidc_providers MODIFY COLUMN default_role enum('admin','operator','viewer','engineer') NOT NULL DEFAULT 'viewer';
--> statement-breakpoint
CREATE TABLE password_resets (
  id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id bigint unsigned NOT NULL,
  token_hash varchar(64) NOT NULL,
  expires_at timestamp NOT NULL,
  used_at timestamp NULL,
  created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY password_reset_token_unique (token_hash),
  KEY password_reset_user_idx (user_id)
);
--> statement-breakpoint
-- The membership becomes the only answer to "as what". Until now users.role
-- was, and changing somebody's role on the Users screen changed only that.
INSERT INTO org_memberships (user_id, org_id, role)
  SELECT id, org_id, role FROM users WHERE org_id IS NOT NULL
  ON DUPLICATE KEY UPDATE role = VALUES(role);
--> statement-breakpoint
-- An operator could set up everything too, which from now on takes an engineer.
-- Nobody loses anything they could do; whoever should only operate is moved
-- back on the People screen. users.role keeps the old value on purpose: it is
-- what the previous version reads, during the update and after a rollback.
UPDATE org_memberships SET role = 'engineer' WHERE role = 'operator';
--> statement-breakpoint
UPDATE org_invites SET role = 'engineer' WHERE role = 'operator' AND accepted_at IS NULL;
--> statement-breakpoint
UPDATE oidc_providers SET default_role = 'engineer' WHERE default_role = 'operator';
--> statement-breakpoint
-- Changing one's password wrote both passwords, readable, into the audit log,
-- where every administrator of the organisation could see them. They are taken
-- out here; whoever's password was among them has to choose another.
UPDATE users SET must_change_password = true
  WHERE id IN (SELECT user_id FROM audit_log WHERE `procedure` = 'auth.changePassword' AND user_id IS NOT NULL);
--> statement-breakpoint
UPDATE audit_log SET summary = IF(summary LIKE 'FAILED%', 'FAILED', 'password changed')
  WHERE `procedure` = 'auth.changePassword';
--> statement-breakpoint
-- Device profiles: whose they are. NULL = the library that everybody uses.
ALTER TABLE device_profiles ADD COLUMN org_id bigint unsigned NULL;
--> statement-breakpoint
CREATE INDEX device_profiles_org_idx ON device_profiles (org_id);
--> statement-breakpoint
-- Devices polled directly over Modbus TCP all hung off one gateway that
-- belonged to nobody, so no organisation could add one. Each gets its own.
INSERT IGNORE INTO gateways (uid, name, model, transport, topic_prefix, status, org_id)
  SELECT CONCAT('direct-tcp-', m.org_id), MIN(g.name), 'TCP', 'tcp', '-', 'online', m.org_id
  FROM meters m JOIN gateways g ON g.id = m.gateway_id
  WHERE g.uid = 'direct-tcp' AND m.org_id IS NOT NULL
  GROUP BY m.org_id;
--> statement-breakpoint
UPDATE meters m
  JOIN gateways shared ON shared.id = m.gateway_id AND shared.uid = 'direct-tcp'
  JOIN gateways own ON own.org_id = m.org_id AND own.uid = CONCAT('direct-tcp-', m.org_id)
  SET m.gateway_id = own.id;
--> statement-breakpoint
-- With their history: an open alarm is recognised by its gateway as well.
UPDATE alarms a
  JOIN gateways shared ON shared.id = a.gateway_id AND shared.uid = 'direct-tcp'
  JOIN meters m ON m.id = a.meter_id
  SET a.gateway_id = m.gateway_id;
--> statement-breakpoint
UPDATE commands c
  JOIN gateways shared ON shared.id = c.gateway_id AND shared.uid = 'direct-tcp'
  JOIN meters m ON m.id = c.meter_id
  SET c.gateway_id = m.gateway_id;
--> statement-breakpoint
-- Somebody may have given the shared one to an organisation.
UPDATE gateways SET org_id = NULL WHERE uid = 'direct-tcp';
