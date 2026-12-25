terraform {
  required_version = ">= 1.5.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.40"
    }
    helm = {
      source  = "hashicorp/helm"
      version = "~> 2.13"
    }
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "~> 2.29"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}

provider "aws" {
  region = var.region

  default_tags {
    tags = {
      Project     = "memory-server"
      Environment = var.environment
      DataRegion  = var.region
      ManagedBy   = "terraform"
    }
  }
}

locals {
  name_prefix = "${var.cluster_name}-${var.environment}"
}

data "aws_availability_zones" "available" {
  state = "available"
}

# -----------------------------------------------------------------------------
# KMS Key for RDS, S3 Exports, and Kubernetes Secrets (enforces residency)
# -----------------------------------------------------------------------------
resource "aws_kms_key" "memory" {
  description             = "KMS key for ${local.name_prefix} database, exports, and secrets"
  deletion_window_in_days = 30
  enable_key_rotation     = true
}

resource "aws_kms_alias" "memory" {
  name          = "alias/${local.name_prefix}"
  target_key_id = aws_kms_key.memory.key_id
}

# -----------------------------------------------------------------------------
# Networking (VPC + Private DB/App Subnets)
# -----------------------------------------------------------------------------
resource "aws_vpc" "main" {
  cidr_block           = var.vpc_cidr
  enable_dns_hostnames = true
  enable_dns_support   = true

  tags = {
    Name = "${local.name_prefix}-vpc"
  }
}

resource "aws_subnet" "private" {
  count             = 2
  vpc_id            = aws_vpc.main.id
  cidr_block        = cidrsubnet(var.vpc_cidr, 4, count.index)
  availability_zone = data.aws_availability_zones.available.names[count.index]

  tags = {
    Name = "${local.name_prefix}-private-${count.index}"
  }
}

resource "aws_db_subnet_group" "postgres" {
  name       = "${local.name_prefix}-db-subnets"
  subnet_ids = aws_subnet.private[*].id
}

resource "aws_security_group" "postgres" {
  name        = "${local.name_prefix}-postgres-sg"
  description = "Allow PostgreSQL access only from Memory Server VPC CIDR"
  vpc_id      = aws_vpc.main.id

  ingress {
    description = "PostgreSQL from VPC"
    from_port   = 5432
    to_port     = 5432
    protocol    = "tcp"
    cidr_blocks = [var.vpc_cidr]
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# -----------------------------------------------------------------------------
# Managed PostgreSQL 17 with PITR (30-day backup retention) + pgvector
# -----------------------------------------------------------------------------
resource "random_password" "db" {
  length           = 32
  special          = true
  override_special = "!#$%&*()-_=+[]{}<>:?"
}

resource "aws_db_instance" "postgres" {
  identifier                  = "${local.name_prefix}-pg"
  engine                      = "postgres"
  engine_version              = "17.2"
  instance_class              = var.db_instance_class
  allocated_storage           = var.db_allocated_storage_gb
  max_allocated_storage       = var.db_max_allocated_storage_gb
  storage_type                = "gp3"
  storage_encrypted           = true
  kms_key_id                  = aws_kms_key.memory.arn
  db_name                     = "memory"
  username                    = "memory_admin"
  password                    = random_password.db.result
  db_subnet_group_name        = aws_db_subnet_group.postgres.name
  vpc_security_group_ids      = [aws_security_group.postgres.id]
  multi_az                    = var.environment == "production"
  backup_retention_period     = var.db_backup_retention_days
  backup_window               = "03:00-04:00"
  maintenance_window          = "sun:04:30-sun:05:30"
  copy_tags_to_snapshot       = true
  deletion_protection         = var.environment == "production"
  skip_final_snapshot         = var.environment != "production"
  final_snapshot_identifier   = var.environment == "production" ? "${local.name_prefix}-final" : null
  enabled_cloudwatch_logs_exports = ["postgresql", "upgrade"]
}

# -----------------------------------------------------------------------------
# S3 Bucket for Tenant Exports (C2) with 30-day expiry & KMS encryption
# -----------------------------------------------------------------------------
resource "aws_s3_bucket" "exports" {
  bucket_prefix = "${local.name_prefix}-exports-"
  force_destroy = var.environment != "production"
}

resource "aws_s3_bucket_server_side_encryption_configuration" "exports" {
  bucket = aws_s3_bucket.exports.id
  rule {
    apply_server_side_encryption_by_default {
      kms_master_key_id = aws_kms_key.memory.arn
      sse_algorithm     = "aws:kms"
    }
  }
}

resource "aws_s3_bucket_public_access_block" "exports" {
  bucket                  = aws_s3_bucket.exports.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_acls    = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_lifecycle_configuration" "exports" {
  bucket = aws_s3_bucket.exports.id
  rule {
    id     = "expire-exports-30d"
    status = "Enabled"
    expiration {
      days = 30
    }
  }
}

# -----------------------------------------------------------------------------
# Kubernetes Namespace, Secrets & Helm Release
# -----------------------------------------------------------------------------
resource "kubernetes_namespace" "memory" {
  metadata {
    name = var.k8s_namespace
  }
}

resource "kubernetes_secret" "memory" {
  metadata {
    name      = "${local.name_prefix}-secrets"
    namespace = kubernetes_namespace.memory.metadata[0].name
  }

  data = {
    DATABASE_URL      = "postgres://memory_admin:${urlencode(random_password.db.result)}@${aws_db_instance.postgres.endpoint}/memory?sslmode=require"
    EMBEDDING_API_KEY = var.embedding_api_key
    LLM_API_KEY       = var.llm_api_key
    PII_HMAC_SECRET   = var.pii_hmac_secret
  }

  type = "Opaque"
}

resource "helm_release" "memory_server" {
  name       = "memory-server"
  chart      = var.helm_chart_path
  namespace  = kubernetes_namespace.memory.metadata[0].name
  wait       = true
  timeout    = 300

  set {
    name  = "image.repository"
    value = var.image_repository
  }

  set {
    name  = "image.tag"
    value = var.image_tag
  }

  set {
    name  = "existingSecret"
    value = kubernetes_secret.memory.metadata[0].name
  }

  set {
    name  = "api.replicaCount"
    value = var.api_replicas
  }

  set {
    name  = "worker.replicaCount"
    value = var.worker_replicas
  }

  set {
    name  = "env.EMBEDDING_MODEL"
    value = var.embedding_model
  }

  set {
    name  = "env.EMBEDDING_DIM"
    value = tostring(var.embedding_dim)
  }

  set {
    name  = "env.DATA_RESIDENCY_REGION"
    value = var.region
  }
}
