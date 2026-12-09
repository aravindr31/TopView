resource "dynatrace_alerting" "payments" {
  name            = "Payments - ${local.tier}"
  management_zone = dynatrace_management_zone_v2.payments.legacy_id
  rules {
    rule {
      severity_level = "AVAILABILITY"
      delay_in_minutes = 0
      include_mode     = "NONE"
    }
  }
}

resource "dynatrace_alerting" "per_team" {
  for_each = local.teams
  name     = "${each.key} - ${local.tier}"
}

resource "dynatrace_slack_notification" "per_team" {
  for_each = local.teams
  name     = "Slack ${each.key}"
  active   = true
  profile  = dynatrace_alerting.per_team[each.key].id
  url      = var.slack_webhook_url
  channel  = each.value.channel
}

resource "dynatrace_slack_notification" "payments_oncall" {
  name    = "Payments on-call"
  active  = true
  profile = dynatrace_alerting.payments.id
  url     = var.slack_webhook_url
  channel = "#payments-oncall"
  depends_on = [dynatrace_slack_notification.per_team]
}

# Deliberately NOT wired to dynatrace_alerting.payments: this mention is only a comment
resource "dynatrace_email_notification" "digest" {
  name    = "Weekly digest (see dynatrace_alerting.payments)"
  active  = false
  subject = "Digest"
  body    = "No reference in this string: dynatrace_alerting.payments"
  profile = dynatrace_alerting.per_team["checkout"].id
}
