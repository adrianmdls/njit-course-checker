mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = { names = ["us-east-1a", "us-east-1b"] }
  }

  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
}

run "frontend_retention" {
  command = plan

  assert {
    condition     = aws_ecr_repository.frontend.image_tag_mutability == "IMMUTABLE"
    error_message = "An existing frontend release tag must not be overwritten."
  }

  assert {
    condition = alltrue([
      length(jsondecode(aws_ecr_lifecycle_policy.frontend.policy).rules) == 1,
      jsondecode(aws_ecr_lifecycle_policy.frontend.policy).rules[0].selection.tagStatus == "untagged",
      jsondecode(aws_ecr_lifecycle_policy.frontend.policy).rules[0].selection.countType == "sinceImagePushed",
      jsondecode(aws_ecr_lifecycle_policy.frontend.policy).rules[0].selection.countUnit == "days",
      jsondecode(aws_ecr_lifecycle_policy.frontend.policy).rules[0].selection.countNumber == 30,
      jsondecode(aws_ecr_lifecycle_policy.frontend.policy).rules[0].action.type == "expire",
    ])
    error_message = "The frontend lifecycle policy must only expire untagged images older than 30 days."
  }
}
