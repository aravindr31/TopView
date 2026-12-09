variable "alerting_profile_id" {
  type = string
}

variable "environment" {
  type = string
}

resource "dynatrace_http_monitor" "health" {
  name        = "payments-health-${var.environment}"
  enabled     = true
  frequency   = 15
  description = "Alerts via ${var.alerting_profile_id}"
}
