# Standalone rules avoid circular dependencies between groups.
# Terraform removes AWS's default allow-all egress on group creation.

resource "aws_security_group" "alb" {
  # Keep the existing group ID. AWS treats its description as immutable.
  name        = "${var.project_name}-alb-sg"
  description = "Public HTTP and HTTPS entry point"
  vpc_id      = aws_vpc.main.id
  tags = {
    Name = "${var.project_name}-alb-sg"
    Tier = "alb"
  }
}

resource "aws_security_group" "frontend" {
  name        = "${var.project_name}-frontend-sg"
  description = "Frontend ECS tasks"
  vpc_id      = aws_vpc.main.id
  tags = {
    Name = "${var.project_name}-frontend-sg"
    Tier = "frontend"
  }
}

resource "aws_security_group" "backend" {
  name        = "${var.project_name}-backend-sg"
  description = "Backend ECS tasks"
  vpc_id      = aws_vpc.main.id
  tags = {
    Name = "${var.project_name}-backend-sg"
    Tier = "backend"
  }
}

resource "aws_security_group" "database" {
  name        = "${var.project_name}-database-sg"
  description = "MySQL database"
  vpc_id      = aws_vpc.main.id
  tags = {
    Name = "${var.project_name}-database-sg"
    Tier = "database"
  }
}

resource "aws_security_group" "checker" {
  count = local.checker_enabled ? 1 : 0

  name        = "${local.checker_name}-sg"
  description = "Checker ECS tasks"
  vpc_id      = aws_vpc.main.id

  tags = {
    Name = "${local.checker_name}-sg"
    Tier = "checker"
  }
}

data "aws_security_group" "cloudfront_vpc_origin" {
  count = var.enable_runtime ? 1 : 0

  name   = "CloudFront-VPCOrigins-Service-SG"
  vpc_id = aws_vpc.main.id

  # AWS creates this group during VPC-origin provisioning. Wait for the
  # distribution to deploy before looking up the group, as in AWS's CDK example.
  depends_on = [aws_cloudfront_distribution.frontend]
}

resource "aws_vpc_security_group_ingress_rule" "alb_from_cloudfront" {
  count = var.enable_runtime ? 1 : 0

  security_group_id            = aws_security_group.alb.id
  description                  = "HTTP from CloudFront VPC origins in this VPC"
  ip_protocol                  = "tcp"
  from_port                    = 80
  to_port                      = 80
  referenced_security_group_id = data.aws_security_group.cloudfront_vpc_origin[0].id

  depends_on = [aws_lb_listener_rule.block_ingestion, aws_lb_listener_rule.block_bearer]
}

resource "aws_vpc_security_group_egress_rule" "alb_to_frontend" {
  security_group_id            = aws_security_group.alb.id
  description                  = "Frontend requests and health checks"
  ip_protocol                  = "tcp"
  from_port                    = 80
  to_port                      = 80
  referenced_security_group_id = aws_security_group.frontend.id
  tags = {
    Name = "${var.project_name}-alb-to-frontend"
  }
}

resource "aws_vpc_security_group_ingress_rule" "frontend_from_alb" {
  security_group_id            = aws_security_group.frontend.id
  description                  = "HTTP only from ALB"
  ip_protocol                  = "tcp"
  from_port                    = 80
  to_port                      = 80
  referenced_security_group_id = aws_security_group.alb.id
  tags = {
    Name = "${var.project_name}-frontend-from-alb"
  }
}

resource "aws_vpc_security_group_egress_rule" "frontend_to_backend" {
  security_group_id            = aws_security_group.frontend.id
  description                  = "Future backend API communication"
  ip_protocol                  = "tcp"
  from_port                    = 3000
  to_port                      = 3000
  referenced_security_group_id = aws_security_group.backend.id
  tags = {
    Name = "${var.project_name}-frontend-to-backend"
  }
}

resource "aws_vpc_security_group_ingress_rule" "backend_from_frontend" {
  security_group_id            = aws_security_group.backend.id
  description                  = "API requests only from frontend"
  ip_protocol                  = "tcp"
  from_port                    = 3000
  to_port                      = 3000
  referenced_security_group_id = aws_security_group.frontend.id
  tags = {
    Name = "${var.project_name}-backend-from-frontend"
  }
}

resource "aws_vpc_security_group_egress_rule" "backend_to_database" {
  security_group_id            = aws_security_group.backend.id
  description                  = "Backend MySQL connections"
  ip_protocol                  = "tcp"
  from_port                    = 3306
  to_port                      = 3306
  referenced_security_group_id = aws_security_group.database.id
  tags = {
    Name = "${var.project_name}-backend-to-database"
  }
}

resource "aws_vpc_security_group_ingress_rule" "database_from_backend" {
  security_group_id            = aws_security_group.database.id
  description                  = "MySQL only from backend"
  ip_protocol                  = "tcp"
  from_port                    = 3306
  to_port                      = 3306
  referenced_security_group_id = aws_security_group.backend.id
  tags = {
    Name = "${var.project_name}-database-from-backend"
  }
}

# Public AWS endpoints have changing IPs: these rules allow any IPv4 HTTPS destination.
# Private tasks still need NAT or appropriate VPC endpoints and routes; security
# groups alone do not provide connectivity. ECR pulls also need S3 image layers.
# When endpoints are added, restrict HTTPS to endpoint groups and the S3 prefix list.

resource "aws_vpc_security_group_egress_rule" "frontend_https" {
  security_group_id = aws_security_group.frontend.id
  description       = "HTTPS for ECR image pulls and CloudWatch logging"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0"
  tags = {
    Name = "${var.project_name}-frontend-https"
  }
}

resource "aws_vpc_security_group_egress_rule" "backend_https" {
  security_group_id = aws_security_group.backend.id
  description       = "HTTPS for ECR image pulls and CloudWatch logging"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0"
  tags = {
    Name = "${var.project_name}-backend-https"
  }
}

resource "aws_vpc_security_group_egress_rule" "checker_https" {
  count = local.checker_enabled ? 1 : 0

  security_group_id = aws_security_group.checker[0].id
  description       = "HTTPS for Banner, ECR, Secrets Manager, and CloudWatch Logs"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_egress_rule" "checker_to_backend" {
  count = local.checker_enabled ? 1 : 0

  security_group_id            = aws_security_group.checker[0].id
  description                  = "Private checker ingestion API"
  ip_protocol                  = "tcp"
  from_port                    = local.checker_ingest_port
  to_port                      = local.checker_ingest_port
  referenced_security_group_id = aws_security_group.backend.id
}

resource "aws_vpc_security_group_ingress_rule" "backend_from_checker" {
  count = local.checker_enabled ? 1 : 0

  security_group_id            = aws_security_group.backend.id
  description                  = "Ingestion requests from checker tasks"
  ip_protocol                  = "tcp"
  from_port                    = local.checker_ingest_port
  to_port                      = local.checker_ingest_port
  referenced_security_group_id = aws_security_group.checker[0].id
}

resource "aws_security_group" "email_worker" {
  count = local.email_worker_enabled ? 1 : 0

  name        = "${local.email_worker_name}-sg"
  description = "Email worker ECS tasks"
  vpc_id      = aws_vpc.main.id
}

resource "aws_vpc_security_group_egress_rule" "email_worker_to_database" {
  count = local.email_worker_enabled ? 1 : 0

  security_group_id            = aws_security_group.email_worker[0].id
  description                  = "Email worker MariaDB connections"
  ip_protocol                  = "tcp"
  from_port                    = 3306
  to_port                      = 3306
  referenced_security_group_id = aws_security_group.database.id
}

resource "aws_vpc_security_group_ingress_rule" "database_from_email_worker" {
  count = local.email_worker_enabled ? 1 : 0

  security_group_id            = aws_security_group.database.id
  description                  = "MariaDB from email worker tasks"
  ip_protocol                  = "tcp"
  from_port                    = 3306
  to_port                      = 3306
  referenced_security_group_id = aws_security_group.email_worker[0].id
}

resource "aws_vpc_security_group_egress_rule" "email_worker_smtp" {
  count = local.email_worker_enabled ? 1 : 0

  # The regional SES endpoint resolves to changing public IPv4 addresses.
  security_group_id = aws_security_group.email_worker[0].id
  description       = "SES SMTP submission via NAT"
  ip_protocol       = "tcp"
  from_port         = 587
  to_port           = 587
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_egress_rule" "email_worker_https" {
  count = local.email_worker_enabled ? 1 : 0

  security_group_id = aws_security_group.email_worker[0].id
  description       = "HTTPS for ECR, S3 image layers, Secrets Manager, and CloudWatch Logs"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_egress_rule" "backend_to_email_worker" {
  count = local.email_worker_enabled ? 1 : 0

  security_group_id            = aws_security_group.backend.id
  description                  = "Private email worker health check"
  ip_protocol                  = "tcp"
  from_port                    = local.email_worker_health_port
  to_port                      = local.email_worker_health_port
  referenced_security_group_id = aws_security_group.email_worker[0].id
}

resource "aws_vpc_security_group_ingress_rule" "email_worker_from_backend" {
  count = local.email_worker_enabled ? 1 : 0

  security_group_id            = aws_security_group.email_worker[0].id
  description                  = "Health requests from backend tasks"
  ip_protocol                  = "tcp"
  from_port                    = local.email_worker_health_port
  to_port                      = local.email_worker_health_port
  referenced_security_group_id = aws_security_group.backend.id
}

# Database has no outbound rules; replies to permitted connections are stateful.
