#!/usr/bin/env bash
# Builds the container images of the four deployables with the .NET SDK (no Dockerfile)
# and loads them into the local container runtime, always tagged `local`.
#
# The images are built for the host's architecture: `--os linux` without `--arch`
# keeps the architecture of the SDK running the script.
#
# Usage: k8s/build-images.sh
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

projects=(
  "src/CardPlatform.Ledger.Api/CardPlatform.Ledger.Api.csproj"
  "src/CardPlatform.Authorization.Api/CardPlatform.Authorization.Api.csproj"
  "src/CardPlatform.Fraud.Worker/CardPlatform.Fraud.Worker.csproj"
  "src/CardPlatform.Settlement.Job/CardPlatform.Settlement.Job.csproj"
)

for project in "${projects[@]}"; do
  echo "==> Publishing the container image of ${project}"
  dotnet publish "${repo_root}/${project}" \
    --os linux \
    --configuration Release \
    -p:ContainerImageTag=local \
    /t:PublishContainer
done
