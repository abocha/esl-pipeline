variable "ECR_REGISTRY" {}
variable "RELEASE_SHA" {}
variable "RELEASE_TAG" {}
variable "GITHUB_SERVER_URL" {}
variable "GITHUB_REPOSITORY" {}

variable "REUSE_BATCH_FRONTEND" {
  default = "false"
}
variable "REUSE_TELEGRAM_OPS_BOT" {
  default = "false"
}

target "release" {
  matrix = {
    image = concat(
      ["batch-backend"],
      REUSE_BATCH_FRONTEND == "true" ? [] : ["batch-frontend"],
      REUSE_TELEGRAM_OPS_BOT == "true" ? [] : ["telegram-ops-bot"],
    )
  }
  name       = image
  context    = "."
  dockerfile = "packages/${image}/Dockerfile"
  platforms  = ["linux/amd64"]
  pull       = true
  attest     = ["type=provenance,disabled=true", "type=sbom,disabled=true"]
  cache-from = ["type=gha,scope=${image}"]
  tags = [
    "${ECR_REGISTRY}/esl-pipeline/${image}:${RELEASE_SHA}",
    "${ECR_REGISTRY}/esl-pipeline/${image}:${RELEASE_TAG}",
  ]
  labels = {
    "org.opencontainers.image.revision" = RELEASE_SHA
    "org.opencontainers.image.version"  = RELEASE_TAG
    "org.opencontainers.image.source"   = "${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}"
  }
}
