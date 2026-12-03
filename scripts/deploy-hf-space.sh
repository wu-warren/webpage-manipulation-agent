#!/usr/bin/env bash
# Deploy the committed tree (HEAD) to a Hugging Face Docker Space. Uses `git archive`, so .env and
# untracked files can never be uploaded. Used by .github/workflows/deploy-hf-space.yml and by hand:
#   scripts/deploy-hf-space.sh <owner>/<space>        (needs `hf auth login` or HF_TOKEN with write access)
set -euo pipefail
SPACE="${1:?usage: $0 <owner>/<space>}"
ROOT="$(git rev-parse --show-toplevel)"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
git -C "$ROOT" archive --format=tar HEAD | tar -x -C "$STAGE"
# Spaces read their config (sdk: docker, app_port) from README frontmatter.
cat "$ROOT/deploy/hf-space/space-header.md" "$ROOT/README.md" > "$STAGE/README.md"
REV="$(git -C "$ROOT" rev-parse --short HEAD)"
# --delete "*": remove files from the Space that no longer exist in the repo (mirror HEAD).
hf upload "$SPACE" "$STAGE" . --repo-type space --delete "*" --commit-message "Deploy ${REV}"
echo "Deployed ${REV} to https://huggingface.co/spaces/${SPACE}"
