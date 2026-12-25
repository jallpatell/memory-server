variable "region" {
  description = "AWS region for deployment and data residency pinning"
  type        = string
  default     = "us-east-1"
}

variable "environment" {
  description = "Deployment environment (staging, production)"
  type        = string
  default     = "production"
}

variable "cluster_name" {
  description = "Logical cluster/service prefix"
  type        = string
  default     = "memory-server"
}

variable "k8s_namespace" {
  description = "Kubernetes namespace for the Helm release"
  type        = string
  default     = "memory-server"
}

variable "vpc_cidr" {
  description = "CIDR block for the dedicated VPC"
  type        = string
  default     = "10.42.0.0/16"
}

variable "db_instance_class" {
  description = "RDS PostgreSQL instance class"
  type        = string
  default     = "db.r6g.large"
}

variable "db_allocated_storage_gb" {
  description = "Initial RDS storage in GiB"
  type        = number
  default     = 100
}

variable "db_max_allocated_storage_gb" {
  description = "Max autoscaled RDS storage in GiB"
  type        = number
  default     = 1000
}

variable "db_backup_retention_days" {
  description = "PITR backup retention in days (must match erasure policy, default 30)"
  type        = number
  default     = 30
}

variable "helm_chart_path" {
  description = "Path to the memory-server Helm chart"
  type        = string
  default     = "../helm/memory-server"
}

variable "image_repository" {
  description = "Container image repository"
  type        = string
  default     = "ghcr.io/memory-server/memory-server"
}

variable "image_tag" {
  description = "Container image tag"
  type        = string
  default     = "1.0.0"
}

variable "api_replicas" {
  description = "Number of API replicas"
  type        = number
  default     = 2
}

variable "worker_replicas" {
  description = "Number of background worker replicas"
  type        = number
  default     = 2
}

variable "embedding_model" {
  description = "Embedding model identifier"
  type        = string
  default     = "text-embedding-3-small"
}

variable "embedding_dim" {
  description = "Vector embedding dimension (must match database meta.embedding_dim)"
  type        = number
  default     = 1536
}

variable "embedding_api_key" {
  description = "API key for embedding provider"
  type        = string
  sensitive   = true
  default     = ""
}

variable "llm_api_key" {
  description = "API key for fact-extraction LLM provider"
  type        = string
  sensitive   = true
  default     = ""
}

variable "pii_hmac_secret" {
  description = "HMAC secret for deterministic PII tokenization"
  type        = string
  sensitive   = true
  default     = ""
}
