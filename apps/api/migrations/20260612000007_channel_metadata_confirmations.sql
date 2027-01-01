-- Local metadata confirmation evidence only. Store fingerprints, never raw
-- provider credentials or independently asserted human identity.
CREATE TABLE channel_metadata_confirmations (
  id uuid PRIMARY KEY,
  workspace_id text NOT NULL CHECK (char_length(btrim(workspace_id)) > 0),
  actor_id text NOT NULL CHECK (char_length(btrim(actor_id)) > 0),
  membership_role text NOT NULL CHECK (membership_role IN ('owner','admin')),
  action text NOT NULL CHECK (action IN ('create','remove')),
  intent_fingerprint text NOT NULL CHECK (intent_fingerprint ~ '^[a-f0-9]{64}$'),
  target_id text,
  target_version integer CHECK (target_version > 0),
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  consumed_resource_id text,
  CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '10 minutes'),
  CHECK ((action='create' AND target_id IS NULL AND target_version IS NULL)
      OR (action='remove' AND target_id IS NOT NULL AND target_version IS NOT NULL)),
  CHECK ((consumed_at IS NULL AND consumed_resource_id IS NULL)
      OR (consumed_at IS NOT NULL AND consumed_resource_id IS NOT NULL
          AND consumed_at >= issued_at AND consumed_at < expires_at))
);
CREATE INDEX channel_metadata_confirmation_scope_idx
  ON channel_metadata_confirmations (workspace_id, actor_id, id);
