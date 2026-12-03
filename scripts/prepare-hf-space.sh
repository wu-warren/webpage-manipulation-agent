#!/usr/bin/env bash
# Builds a Hugging Face Space checkout from the committed tree (HEAD) — never from your working
# directory, so .env and untracked files cannot leak. Usage:
#   scripts/prepare-hf-space.sh <hf-username>/<space-name> [dest-dir]
set -euo pipefail
SPACE="${1:?usage: $0 <hf-username>/<space-name> [dest-dir]}"
DEST="${2:-../hf-space-$(basename "$SPACE")}"
ROOT="$(git rev-parse --show-toplevel)"
if [ -e "$DEST/.git" ]; then
  echo "Updating existing Space checkout at $DEST"
else
  git clone "https://huggingface.co/spaces/$SPACE" "$DEST"
fi
# Replace Space contents with HEAD (keep the Space's .git)
find "$DEST" -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +
git -C "$ROOT" archive --format=tar HEAD | tar -x -C "$DEST"
# Spaces read config from README frontmatter.
cat "$ROOT/deploy/hf-space/space-header.md" "$ROOT/README.md" > "$DEST/README.md"
# Space repos reject large binaries; nothing here should need LFS.
echo "Prepared $DEST from $(git -C "$ROOT" rev-parse --short HEAD). Next:"
echo "  cd $DEST && git add -A && git commit -m 'Deploy' && git push"
