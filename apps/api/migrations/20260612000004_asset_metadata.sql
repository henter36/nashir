ALTER TABLE products ADD CONSTRAINT products_workspace_product_unique
  UNIQUE (workspace_id, product_id);

CREATE TABLE assets (
  id text PRIMARY KEY,
  workspace_id text NOT NULL CHECK (char_length(btrim(workspace_id)) > 0),
  product_id text,
  linked_name_snapshot text,
  name text NOT NULL CHECK (char_length(btrim(name)) > 0),
  type text NOT NULL CHECK (type IN ('image', 'video', 'document', 'audio', 'other')),
  url text CHECK (url IS NULL OR url ~* '^https?://[^/?#@[:space:]]+([/?#]|$)'),
  preview_url text CHECK (preview_url IS NULL OR preview_url ~* '^https?://[^/?#@[:space:]]+([/?#]|$)'),
  rights_status text NOT NULL DEFAULT 'needs_review' CHECK (rights_status IN ('needs_review', 'unknown')),
  -- The repository supplies the contract default; direct writes must declare the category.
  usage_rights text NOT NULL CHECK (usage_rights IN ('owned', 'licensed', 'user_generated', 'unknown')),
  source text,
  quality text,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, product_id) REFERENCES products (workspace_id, product_id) ON DELETE RESTRICT,
  CHECK ((product_id IS NULL) = (linked_name_snapshot IS NULL))
);

CREATE INDEX assets_workspace_updated_idx ON assets (workspace_id, updated_at DESC, id DESC);
CREATE INDEX assets_workspace_product_idx ON assets (workspace_id, product_id);

CREATE TRIGGER update_assets_updated_at
  BEFORE UPDATE ON assets
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
