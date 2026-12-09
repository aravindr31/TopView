terraform {
  required_providers {
    dynatrace = {
      source  = "dynatrace-oss/dynatrace"
      version = "~> 1.70"
    }
  }
}

provider "dynatrace" {
  dt_env_url   = var.dt_env_url
  dt_api_token = var.dt_api_token
}

locals {
  teams = {
    payments = { channel = "#payments-alerts" }
    checkout = { channel = "#checkout-alerts" }
  }
  tier = "${var.environment}-observability"
}

data "dynatrace_application" "web" {
  name = "Payments Web"
}

resource "dynatrace_management_zone_v2" "payments" {
  name = "Payments (${var.environment})"
  rules {
    rule {
      type    = "ME"
      enabled = true
      attribute_rule {
        entity_type = "SERVICE"
        conditions {
          condition {
            key      = "SERVICE_TAGS"
            operator = "EQUALS"
            tag      = "team:payments"
          }
        }
      }
    }
  }
}

module "synthetic" {
  source              = "./modules/synthetic"
  alerting_profile_id = dynatrace_alerting.payments.id
  environment         = var.environment
}

output "alerting_profile_id" {
  value = dynatrace_alerting.payments.id
}
