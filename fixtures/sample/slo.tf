resource "dynatrace_slo_v2" "payments_availability" {
  name              = "Payments availability"
  enabled           = true
  evaluation_type   = "AGGREGATE"
  evaluation_window = "-1w"
  metric_expression = "(100)*(builtin:service.errors.server.successCount:splitBy())/(builtin:service.requestCount.server:splitBy())"
  target_success    = 99.9
  target_warning    = 99.95
  filter            = "type(\"SERVICE\"),mzId(${dynatrace_management_zone_v2.payments.legacy_id})"
}
