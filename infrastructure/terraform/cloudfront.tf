locals {
  frontend_https_origin = var.enable_runtime ? "https://${aws_cloudfront_distribution.frontend[0].domain_name}" : null
}

resource "aws_cloudfront_vpc_origin" "frontend" {
  count = var.enable_runtime ? 1 : 0

  vpc_origin_endpoint_config {
    name                   = "${var.project_name}-alb"
    arn                    = aws_lb.frontend[0].arn
    http_port              = 80
    https_port             = 443
    origin_protocol_policy = "http-only"

    # Required by the provider schema. The HTTP origin does not negotiate TLS.
    origin_ssl_protocols {
      items    = ["TLSv1.2"]
      quantity = 1
    }
  }

  depends_on = [
    aws_internet_gateway.main,
    aws_route_table_association.private_app,
    aws_lb_listener.frontend_http,
  ]
}

resource "aws_cloudfront_distribution" "frontend" {
  count = var.enable_runtime ? 1 : 0

  enabled             = true
  is_ipv6_enabled     = true
  comment             = "${var.project_name} academic demo"
  wait_for_deployment = true

  origin {
    domain_name = aws_lb.frontend[0].dns_name
    origin_id   = "frontend-alb"

    vpc_origin_config {
      vpc_origin_id = aws_cloudfront_vpc_origin.frontend[0].id
    }
  }

  default_cache_behavior {
    target_origin_id       = "frontend-alb"
    viewer_protocol_policy = "https-only"
    allowed_methods        = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods         = ["GET", "HEAD"]

    # AWS managed CachingDisabled and AllViewerAndCloudFrontHeaders-2022-06.
    cache_policy_id          = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"
    origin_request_policy_id = "33f36d7e-f396-46d9-90e0-52428a34d9dc"
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = true
  }
}
