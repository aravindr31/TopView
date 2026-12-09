resource "dynatrace_metric_events" "payments_error_rate" {
  summary = "Payments error rate"
  enabled = true
  event_template {
    title       = "High error rate"
    description = "Error rate above threshold"
    event_type  = "ERROR"
  }
  query_definition {
    type            = "METRIC_KEY"
    metric_key      = "builtin:service.errors.total.rate"
    aggregation     = "AVG"
    management_zone = dynatrace_management_zone_v2.payments.legacy_id
  }
}

resource "dynatrace_service_anomalies_v2" "payments" {
  scope = "environment"
  failure_rate {
    enabled = true
  }
}
