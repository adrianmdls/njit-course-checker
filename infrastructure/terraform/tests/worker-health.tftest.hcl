mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = { names = ["us-east-1a", "us-east-1b"] }
  }

  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
}

variables {
  enable_runtime    = true
  enable_email      = true
  backend_image_tag = "backend-fixture"
}

run "current_worker_probe" {
  command = plan

  assert {
    condition     = local.email_worker_probe_url == "http://127.0.0.1:3001/live"
    error_message = "New releases must use the independent liveness endpoint by default."
  }
}

run "historical_worker_probe" {
  command = plan

  variables {
    backend_image_tag        = "m3-email"
    email_worker_health_path = "/health"
  }

  assert {
    condition     = local.email_worker_probe_url == "http://127.0.0.1:3001/health"
    error_message = "The legacy image must be able to retain its original health endpoint."
  }
}

run "invalid_worker_probe" {
  command = plan

  variables {
    email_worker_health_path = "/health?override=true"
  }

  expect_failures = [var.email_worker_health_path]
}
