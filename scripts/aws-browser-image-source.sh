#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "usage: $0 <merged-40-character-git-sha> <output-directory>" >&2
  exit 2
fi

revision="$1"
output_dir="$2"
if [[ ! "$revision" =~ ^[a-f0-9]{40}$ ]]; then
  echo "source revision must be a full lowercase Git SHA" >&2
  exit 2
fi

repo_root="$(git rev-parse --show-toplevel)"
git -C "$repo_root" cat-file -e "$revision^{commit}"
git -C "$repo_root" fetch --quiet origin main
if ! git -C "$repo_root" merge-base --is-ancestor "$revision" origin/main; then
  echo "source revision is not merged into origin/main" >&2
  exit 2
fi

mkdir -p "$output_dir"
output_dir="$(cd "$output_dir" && pwd)"
temporary_archive="$(mktemp "$output_dir/.openapply-browser-source.XXXXXXXX.zip")"
trap 'rm -f "$temporary_archive"' EXIT

# git archive includes only committed files. SOURCE_REVISION is a build-time
# assertion; the full archive SHA-256 is the actual source-byte pin.
git -C "$repo_root" archive --format=zip \
  "--add-virtual-file=SOURCE_REVISION:$revision" \
  --output="$temporary_archive" "$revision"
archive_sha="$(shasum -a 256 "$temporary_archive" | awk '{print $1}')"
archive_name="source-$revision-$archive_sha.zip"
if [[ -e "$output_dir/$archive_name" ]]; then
  echo "archive already exists: $output_dir/$archive_name" >&2
  exit 1
fi
mv "$temporary_archive" "$output_dir/$archive_name"
trap - EXIT

echo "source_revision=$revision"
echo "source_sha256=$archive_sha"
echo "source_key=browser-image/$archive_name"
echo "archive=$output_dir/$archive_name"
