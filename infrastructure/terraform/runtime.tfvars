
enable_runtime           = true
enable_email             = true
email_worker_health_path = "/health"
frontend_image_tag       = "m3"
backend_image_tag        = "m3-email"
checker_image_tag        = "m3-checker"
db_initializer_image_tag = "m3-db-init"
checker_terms            = ["202695", "202710"]
rds_apply_immediately    = false
