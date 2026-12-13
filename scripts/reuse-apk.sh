#!/usr/bin/env bash
# Only accept the practice workflow's own successful main builds. A test
# script can change independently of the app and its pinned rollup library.
set -euo pipefail
[[ "$APK_RUN" =~ ^[0-9]+$ ]]
base="repos/$GITHUB_REPOSITORY/actions/runs/$APK_RUN"
run="$(gh api "$base")"
jq -e --arg repo "$GITHUB_REPOSITORY" '
  .path == ".github/workflows/practice-apk.yml" and
  .head_repository.full_name == $repo and .head_branch == "main" and
  .status == "completed" and .conclusion == "success"' <<<"$run" >/dev/null
sha="$(jq -er .head_sha <<<"$run")"
git merge-base --is-ancestor "$sha" "$GITHUB_SHA"
git diff --exit-code --quiet "$sha" "$GITHUB_SHA" -- mobile clients/chit || {
  echo 'The app or client changed. Build a fresh APK.'
  exit 1
}
kit="$(git show "$sha:.github/workflows/practice-apk.yml" | grep -E '^[[:space:]]+ref: [a-f0-9]{40}$')"
test -n "$kit"
test "$kit" = "$(grep -E '^[[:space:]]+ref: [a-f0-9]{40}$' .github/workflows/practice-apk.yml)"
archive="$(gh api "$base/artifacts" --jq '.artifacts[] | select(.name == "chit-practice-arm64" and .expired == false)')"
id="$(jq -er '.id | numbers' <<<"$archive")"
digest="$(jq -er '.digest | select(test("^sha256:[0-9a-f]{64}$"))' <<<"$archive")"
gh api "repos/$GITHUB_REPOSITORY/actions/artifacts/$id/zip" > "$RUNNER_TEMP/chit.zip"
echo "${digest#sha256:}  $RUNNER_TEMP/chit.zip" | sha256sum -c -
unzip -p "$RUNNER_TEMP/chit.zip" chit-practice-arm64.apk > "$GITHUB_WORKSPACE/chit-practice-arm64.apk"
sha256sum "$GITHUB_WORKSPACE/chit-practice-arm64.apk"
