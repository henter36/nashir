-- StoreStrategicPlan version storage. Additive target; no existing data backfill.
-- A composite FK makes cross-workspace StoreProfile references impossible.
ALTER TABLE store_profiles ADD CONSTRAINT store_profiles_workspace_store_unique
  UNIQUE (workspace_id, id);

CREATE TABLE store_strategic_plans (
  id text PRIMARY KEY CHECK (char_length(btrim(id)) > 0),
  workspace_id text NOT NULL,
  store_id text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'ready_for_review', 'approved', 'archived')),
  generated_at timestamptz NOT NULL,
  readiness_stage text,
  identity_strength text,
  product_clarity text,
  asset_readiness text,
  channel_readiness text,
  risk_level text,
  audience_strategy jsonb NOT NULL,
  channel_strategy jsonb NOT NULL,
  messaging_strategy jsonb NOT NULL,
  product_priorities jsonb NOT NULL,
  asset_gaps jsonb NOT NULL,
  campaign_suggestions jsonb NOT NULL,
  plan_30_60_90 jsonb NOT NULL,
  risks jsonb NOT NULL,
  next_action text,
  confidence jsonb NOT NULL,
  limitations jsonb NOT NULL,
  source_summary jsonb NOT NULL,
  evidence_snapshot jsonb NOT NULL,
  created_by text NOT NULL CHECK (char_length(btrim(created_by)) > 0),
  approved_by text,
  approved_at timestamptz,
  self_approved boolean,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT store_strategic_plans_store_scope
    FOREIGN KEY (workspace_id, store_id)
    REFERENCES store_profiles (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT store_strategic_plans_version_unique
    UNIQUE (workspace_id, store_id, version),
  CONSTRAINT store_strategic_plans_output_arrays CHECK (
    'array' = ALL (ARRAY[
      jsonb_typeof(audience_strategy), jsonb_typeof(messaging_strategy),
      jsonb_typeof(product_priorities), jsonb_typeof(asset_gaps),
      jsonb_typeof(campaign_suggestions), jsonb_typeof(risks),
      jsonb_typeof(confidence), jsonb_typeof(limitations), jsonb_typeof(source_summary)
    ])
  ),
  CONSTRAINT store_strategic_plans_output_objects CHECK (
    'object' = ALL (ARRAY[
      jsonb_typeof(channel_strategy), jsonb_typeof(plan_30_60_90),
      jsonb_typeof(evidence_snapshot)
    ])
  ),
  CONSTRAINT store_strategic_plans_approval_metadata CHECK (
    (status IN ('draft', 'ready_for_review', 'archived')
      AND approved_by IS NULL AND approved_at IS NULL AND self_approved IS NULL)
    OR
    (status IN ('approved', 'archived')
      AND approved_by IS NOT NULL AND char_length(btrim(approved_by)) > 0
      AND approved_at IS NOT NULL AND approved_at >= generated_at
      AND self_approved IS NOT NULL AND self_approved = (created_by = approved_by))
  )
);

-- The current slice creates drafts only. Protect captured output and evidence
-- against accidental UPDATEs at storage level; future authorized transitions
-- may change only lifecycle and approval metadata, never the version snapshot.
CREATE FUNCTION enforce_store_strategic_plan_version() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'Strategy versions must start as drafts' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF (to_jsonb(NEW) - ARRAY['status', 'approved_by', 'approved_at', 'self_approved', 'updated_at'])
    IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['status', 'approved_by', 'approved_at', 'self_approved', 'updated_at']) THEN
    RAISE EXCEPTION 'Strategy version snapshot is immutable' USING ERRCODE = '23514';
  END IF;

  IF NOT (
    (OLD.status = 'draft' AND NEW.status = 'ready_for_review')
    OR (OLD.status = 'ready_for_review' AND NEW.status = 'approved')
  ) THEN
    RAISE EXCEPTION 'Invalid strategy lifecycle transition' USING ERRCODE = '23514';
  END IF;
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER protect_store_strategic_plan_version
  BEFORE INSERT OR UPDATE ON store_strategic_plans
  FOR EACH ROW EXECUTE FUNCTION enforce_store_strategic_plan_version();
