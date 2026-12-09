resource "dynatrace_json_dashboard" "overview" {
  contents = <<-EOT
  {
    "metadata": { "configurationVersions": [6], "clusterVersion": "1.0" },
    "dashboardMetadata": {
      "name": "Payments overview (${var.environment})",
      "dashboardFilter": { "managementZone": { "id": "${dynatrace_management_zone_v2.payments.legacy_id}" } }
    },
    "tiles": [ { "name": "Web app", "entityId": "${data.dynatrace_application.web.id}" } ]
  }
  EOT
}
