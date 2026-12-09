locals {
  runtime_backend_image = local.backend_enabled ? "${aws_ecr_repository.backend.repository_url}:${var.backend_image_tag}" : null
  runtime_images = {
    frontend     = var.enable_runtime ? "${aws_ecr_repository.frontend.repository_url}:${var.frontend_image_tag}" : null
    backend      = local.runtime_backend_image
    checker      = local.checker_enabled ? "${aws_ecr_repository.backend.repository_url}:${var.checker_image_tag}" : null
    email_worker = local.email_worker_enabled ? local.runtime_backend_image : null
  }
}

resource "aws_ecr_repository" "frontend" {
  name                 = "${var.project_name}-frontend"
  image_tag_mutability = "IMMUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }

  encryption_configuration {
    encryption_type = "AES256"
  }

  tags = {
    Name = "${var.project_name}-frontend"
  }
}

# Tagged releases stay available until an operator retires the tag.
resource "aws_ecr_lifecycle_policy" "frontend" {
  repository = aws_ecr_repository.frontend.name

  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Expire untagged images older than 30 days"
      selection = {
        tagStatus   = "untagged"
        countType   = "sinceImagePushed"
        countUnit   = "days"
        countNumber = 30
      }
      action = {
        type = "expire"
      }
    }]
  })
}
