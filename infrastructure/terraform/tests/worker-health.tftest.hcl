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

run "runtime_images_known_before_cloudfront" {
  command = plan

  variables {
    frontend_image_tag = "frontend-fixture"
    checker_image_tag  = "checker-fixture"
    checker_terms      = ["202710"]
  }

  override_resource {
    target          = aws_ecr_repository.frontend
    override_during = plan
    values          = { repository_url = "123456789012.dkr.ecr.us-east-1.amazonaws.com/fixture-frontend" }
  }

  override_resource {
    target          = aws_ecr_repository.backend
    override_during = plan
    values          = { repository_url = "123456789012.dkr.ecr.us-east-1.amazonaws.com/fixture-backend" }
  }

  assert {
    condition = alltrue([
      output.runtime_images.frontend == "123456789012.dkr.ecr.us-east-1.amazonaws.com/fixture-frontend:frontend-fixture",
      output.runtime_images.backend == "123456789012.dkr.ecr.us-east-1.amazonaws.com/fixture-backend:backend-fixture",
      output.runtime_images.checker == "123456789012.dkr.ecr.us-east-1.amazonaws.com/fixture-backend:checker-fixture",
      output.runtime_images.email_worker == output.runtime_images.backend,
    ])
    error_message = "Every ECS service image must be known before its full task definition is known."
  }
}
