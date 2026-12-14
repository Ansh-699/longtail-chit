#!/usr/bin/env bash
# Retest a verified main build when only the emulator check failed.
set -euo pipefail
[[ "$APK_RUN" =~ ^[0-9]+$ ]]
base="repos/$GITHUB_REPOSITORY/actions/runs/$APK_RUN"
run="$(gh api "$base")"
jq -e --arg repo "$GITHUB_REPOSITORY" '
  .path == ".github/workflows/practice-apk.yml" and
  .head_repository.full_name == $repo and .head_branch == "main" and
  .status == "completed" and (.conclusion == "success" or .conclusion == "failure")' <<<"$run" >/dev/null
# The build job alone: the job that checks the journey on chain says nothing about the APK.
gh api "$base/jobs" | jq -e '
  [.jobs[] | select(.name == "practice") | .steps[]] as $steps |
  any($steps[]; .name == "Verify package, signature and embedded JavaScript" and .conclusion == "success") and
  any($steps[]; .name == "Run actions/upload-artifact@v4" and .conclusion == "success") and
  all($steps[]; .conclusion == "success" or .conclusion == "skipped" or
      (.name == "Run the installed APK through a devnet table and two cold restarts" and .conclusion == "failure"))' >/dev/null
sha="$(jq -er .head_sha <<<"$run")"
git merge-base --is-ancestor "$sha" "$GITHUB_SHA"
git diff --exit-code --quiet "$sha" "$GITHUB_SHA" -- mobile clients/chit package.json .github/workflows/practice-apk.yml || {
  echo 'The app, client or build configuration changed. Build a fresh APK.'
  exit 1
}
archive="$(gh api "$base/artifacts" --jq '.artifacts[] | select(.name == "chit-devnet-arm64" and .expired == false)')"
id="$(jq -er '.id | numbers' <<<"$archive")"
digest="$(jq -er '.digest | select(test("^sha256:[0-9a-f]{64}$"))' <<<"$archive")"
gh api "repos/$GITHUB_REPOSITORY/actions/artifacts/$id/zip" > "$RUNNER_TEMP/chit.zip"
echo "${digest#sha256:}  $RUNNER_TEMP/chit.zip" | sha256sum -c -
unzip -p "$RUNNER_TEMP/chit.zip" chit-devnet-arm64.apk > "$GITHUB_WORKSPACE/chit-devnet-arm64.apk"
sha256sum "$GITHUB_WORKSPACE/chit-devnet-arm64.apk"
