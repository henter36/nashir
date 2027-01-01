-- Metadata-only foundation. A verified provider integration and its evidence
-- transitions require later authorization and must explicitly evolve this gate.
CREATE DOMAIN connection_metadata_status AS text
  DEFAULT 'not_connected' CHECK (VALUE = 'not_connected');

CREATE TABLE data_sources (
  id text PRIMARY KEY CHECK (char_length(btrim(id)) > 0),
  workspace_id text NOT NULL CHECK (char_length(btrim(workspace_id)) > 0),
  type text NOT NULL CHECK (char_length(btrim(type)) > 0),
  provider text NOT NULL CHECK (char_length(btrim(provider)) > 0),
  display_name text NOT NULL CHECK (char_length(btrim(display_name)) > 0),
  connection_status connection_metadata_status NOT NULL,
  last_sync_status text CHECK (last_sync_status IS NULL),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id)
);

CREATE TABLE channel_connections (
  id text PRIMARY KEY CHECK (char_length(btrim(id)) > 0),
  workspace_id text NOT NULL CHECK (char_length(btrim(workspace_id)) > 0),
  data_source_id text,
  provider text NOT NULL CHECK (char_length(btrim(provider)) > 0),
  channel_type text NOT NULL CHECK (char_length(btrim(channel_type)) > 0),
  display_name text NOT NULL CHECK (char_length(btrim(display_name)) > 0),
  connection_status connection_metadata_status NOT NULL,
  capability_summary text CHECK (capability_summary IS NULL),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, data_source_id)
    REFERENCES data_sources (workspace_id, id) ON DELETE RESTRICT
);

CREATE INDEX data_sources_workspace_updated_idx ON data_sources (workspace_id, updated_at DESC, id DESC);
CREATE INDEX channel_connections_workspace_updated_idx ON channel_connections (workspace_id, updated_at DESC, id DESC);
CREATE INDEX channel_connections_workspace_source_idx ON channel_connections (workspace_id, data_source_id);

CREATE TRIGGER update_data_sources_updated_at
  BEFORE UPDATE ON data_sources
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_channel_connections_updated_at
  BEFORE UPDATE ON channel_connections
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
