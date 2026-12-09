variable "environment" {
  type    = string
  default = "prod"
}

variable "dt_env_url" {
  type = string
}

variable "dt_api_token" {
  type      = string
  sensitive = true
}

variable "slack_webhook_url" {
  type      = string
  sensitive = true
}
