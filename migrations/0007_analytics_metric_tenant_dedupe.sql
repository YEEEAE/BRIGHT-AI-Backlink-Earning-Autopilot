-- P06 follow-up: include tenant_id in the metric idempotency constraint so
-- scopedStore's mandatory tenant conflict key matches PostgreSQL exactly.
ALTER TABLE analytics_metrics
  DROP CONSTRAINT analytics_metrics_import_batch_id_metric_name_reporting_dat_key;
ALTER TABLE analytics_metrics
  ADD CONSTRAINT analytics_metrics_tenant_batch_metric_dims_uniq
  UNIQUE (tenant_id, import_batch_id, metric_name, reporting_date, dimensions);
