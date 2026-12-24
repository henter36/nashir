-- StoreProfile only; use the accepted text workspace identity from the
-- existing Product infrastructure. No production workspace FK is invented.
CREATE TABLE store_profiles (
  id text PRIMARY KEY,
  workspace_id text NOT NULL UNIQUE CHECK (char_length(workspace_id) > 0),
  store_name text NOT NULL CHECK (char_length(btrim(store_name)) > 0),
  store_url text,
  brand_summary text,
  target_market_summary text,
  default_language text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
