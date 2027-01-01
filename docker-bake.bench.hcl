variable "OUT_DIR" {
  default = "."
}
variable "REVISION" {
  default = "experiment"
}
variable "VERSION" {
  default = "v25.26.2"
}
group "default" {
  targets = ["backend", "frontend"]
}
target "common" {
  context = "."
  platforms = ["linux/amd64"]
  pull = true
  labels = {
    "org.opencontainers.image.revision" = REVISION
    "org.opencontainers.image.version" = VERSION
    "org.opencontainers.image.source" = "https://github.com/abocha/esl-pipeline"
  }
}
target "backend" {
  inherits = ["common"]
  dockerfile = "packages/batch-backend/Dockerfile"
  tags = ["esl-bake-bench:backend-bake"]
  output = ["type=docker,dest=${OUT_DIR}/bake-backend.tar"]
}
target "frontend" {
  inherits = ["common"]
  dockerfile = "packages/batch-frontend/Dockerfile"
  tags = ["esl-bake-bench:frontend-bake"]
  output = ["type=docker,dest=${OUT_DIR}/bake-frontend.tar"]
}
