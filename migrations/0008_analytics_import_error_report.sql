ALTER TABLE analytics_import_batches
  ADD COLUMN error_report jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD CONSTRAINT analytics_import_batches_error_report_array CHECK(jsonb_typeof(error_report)='array');
