locals {
  email_worker_name        = "${var.project_name}-email-worker"
  email_worker_enabled     = local.backend_enabled && var.enable_email
  email_worker_health_port = 3001
  email_worker_probe_url   = "http://127.0.0.1:${local.email_worker_health_port}${var.email_worker_health_path}"
}

# Populate these persistent entries outside Terraform before enabling email.
resource "aws_secretsmanager_secret" "email_smtp" {
  name        = "${var.project_name}/email/smtp"
  description = "Regional SES SMTP credentials and verified sender address"
}

resource "aws_secretsmanager_secret" "email_token_key" {
  name        = "${var.project_name}/email/token-key"
  description = "Verification token encryption key shared by the backend and email worker"
}

resource "aws_service_discovery_service" "email_worker" {
  count = local.email_worker_enabled ? 1 : 0

  name = "email-worker"

  dns_config {
    namespace_id   = aws_service_discovery_private_dns_namespace.backend[0].id
    routing_policy = "MULTIVALUE"

    dns_records {
      type = "A"
      ttl  = 10
    }
  }

  health_check_custom_config {}

  lifecycle {
    # Cloud Map returns a fixed value for this deprecated field.
    ignore_changes = [health_check_custom_config[0].failure_threshold]
  }
}

resource "aws_ecs_task_definition" "email_worker" {
  count = local.email_worker_enabled ? 1 : 0

  family                   = local.email_worker_name
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "256"
  memory                   = "512"
  execution_role_arn       = aws_iam_role.email_worker_execution[0].arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([{
    name        = "email-worker"
    image       = "${aws_ecr_repository.backend.repository_url}:${var.backend_image_tag}"
    user        = "node"
    command     = ["node", "src/email-worker.js"]
    essential   = true
    stopTimeout = 75
    portMappings = [{
      containerPort = local.email_worker_health_port
      hostPort      = local.email_worker_health_port
      protocol      = "tcp"
    }]
    environment = [
      { name = "APP_ENV", value = "production" },
      { name = "APP_ORIGIN", value = local.frontend_https_origin },
      { name = "EMAIL_ENABLED", value = "true" },
      { name = "EMAIL_WORKER_HEALTH_HOST", value = "0.0.0.0" },
      { name = "EMAIL_WORKER_HEALTH_PORT", value = tostring(local.email_worker_health_port) },
      { name = "SMTP_HOST", value = "email-smtp.us-east-1.amazonaws.com" },
      { name = "SMTP_PORT", value = "587" },
      { name = "SMTP_TLS_MODE", value = "starttls" },
      { name = "SMTP_SEND_INTERVAL_MS", value = "1000" },
      { name = "DB_HOST", value = aws_db_instance.database.address },
      { name = "DB_PORT", value = tostring(aws_db_instance.database.port) },
      { name = "DB_NAME", value = aws_db_instance.database.db_name },
      { name = "DB_TLS_CA_FILE", value = "/app/rds-ca.pem" },
    ]
    secrets = [
      { name = "DB_USER", valueFrom = "${aws_secretsmanager_secret.database_email_worker.arn}:username::" },
      { name = "DB_PASSWORD", valueFrom = "${aws_secretsmanager_secret.database_email_worker.arn}:password::" },
      { name = "EMAIL_FROM", valueFrom = "${aws_secretsmanager_secret.email_smtp.arn}:from::" },
      { name = "SMTP_USER", valueFrom = "${aws_secretsmanager_secret.email_smtp.arn}:username::" },
      { name = "SMTP_PASSWORD", valueFrom = "${aws_secretsmanager_secret.email_smtp.arn}:password::" },
      { name = "EMAIL_TOKEN_ENCRYPTION_KEY", valueFrom = aws_secretsmanager_secret.email_token_key.arn },
    ]
    healthCheck = {
      command     = ["CMD", "node", "-e", "fetch('${local.email_worker_probe_url}', { signal: AbortSignal.timeout(8000), redirect: 'error' }).then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
      interval    = 30
      timeout     = 10
      retries     = 3
      startPeriod = 60
    }
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.email_worker[0].name
        awslogs-region        = aws_cloudwatch_log_group.email_worker[0].region
        awslogs-stream-prefix = "ecs"
      }
    }
  }])

  depends_on = [aws_iam_role_policy.email_worker_execution]
}

resource "aws_ecs_service" "email_worker" {
  count = local.email_worker_enabled ? 1 : 0

  name                          = local.email_worker_name
  cluster                       = aws_ecs_cluster.main[0].id
  task_definition               = aws_ecs_task_definition.email_worker[0].arn
  desired_count                 = 1
  launch_type                   = "FARGATE"
  platform_version              = "1.4.0"
  availability_zone_rebalancing = "DISABLED"

  # Stop the old worker so it can release the database advisory lock.
  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100
  wait_for_steady_state              = true

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = aws_subnet.private_app[*].id
    security_groups  = [aws_security_group.email_worker[0].id]
    assign_public_ip = false
  }

  service_registries {
    registry_arn = aws_service_discovery_service.email_worker[0].arn
  }

  depends_on = [
    aws_route_table_association.public,
    aws_route_table_association.private_app,
    aws_route_table_association.private_db,
    aws_route.private_app_default,
    aws_vpc_security_group_egress_rule.email_worker_to_database,
    aws_vpc_security_group_ingress_rule.database_from_email_worker,
    aws_vpc_security_group_egress_rule.email_worker_smtp,
    aws_vpc_security_group_egress_rule.email_worker_https,
  ]
}
