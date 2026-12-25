output "vpc_id" {
  description = "Provisioned VPC ID"
  value       = aws_vpc.main.id
}

output "postgres_endpoint" {
  description = "RDS PostgreSQL endpoint"
  value       = aws_db_instance.postgres.endpoint
}

output "kms_key_arn" {
  description = "KMS key ARN protecting RDS, S3 exports, and secrets"
  value       = aws_kms_key.memory.arn
}

output "exports_bucket_name" {
  description = "S3 bucket name for tenant JSONL exports"
  value       = aws_s3_bucket.exports.id
}

output "helm_release_name" {
  description = "Deployed Helm release name"
  value       = helm_release.memory_server.name
}

output "data_residency_region" {
  description = "Pinned AWS region for all stateful resources"
  value       = var.region
}
