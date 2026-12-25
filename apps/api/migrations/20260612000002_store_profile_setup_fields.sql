-- Add only the approved nullable StoreProfile setup fields. Existing rows
-- remain unknown; no demo defaults or changes to prior migrations.
ALTER TABLE store_profiles
  ADD COLUMN store_type text,
  ADD COLUMN activity text,
  ADD COLUMN business_category text,
  ADD COLUMN market_scope text,
  ADD COLUMN market_location text,
  ADD COLUMN sales_channels jsonb,
  ADD COLUMN primary_sales_channel text,
  ADD COLUMN preferred_channels jsonb,
  ADD COLUMN target_audience jsonb,
  ADD COLUMN audience_location text,
  ADD COLUMN brand_tone jsonb,
  ADD COLUMN use_words text,
  ADD COLUMN avoid_words text,
  ADD COLUMN policy_answers jsonb,
  ADD COLUMN delivery_speed text,
  ADD COLUMN returns_policy text,
  ADD CONSTRAINT store_profile_sales_channel_consistency CHECK (
    CASE
      WHEN sales_channels IS NULL THEN primary_sales_channel IS NULL
      WHEN jsonb_typeof(sales_channels) <> 'array' THEN false
      WHEN jsonb_array_length(sales_channels) = 1 THEN
        primary_sales_channel IS NOT NULL AND
        sales_channels @> jsonb_build_array(jsonb_build_object('channel', primary_sales_channel))
      ELSE primary_sales_channel IS NULL OR
        sales_channels @> jsonb_build_array(jsonb_build_object('channel', primary_sales_channel))
    END
  ),
  ADD CONSTRAINT store_profile_setup_json_types CHECK (
    (preferred_channels IS NULL OR jsonb_typeof(preferred_channels) = 'array') AND
    (target_audience IS NULL OR jsonb_typeof(target_audience) = 'object') AND
    (brand_tone IS NULL OR jsonb_typeof(brand_tone) = 'array') AND
    (policy_answers IS NULL OR jsonb_typeof(policy_answers) = 'object')
  );
