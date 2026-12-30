#!/usr/bin/env bash
# Release gate: wait until the ci workflow passed on this exact commit (pushed to main).
# usage: scripts/wait-ci.sh <sha>   env: GH_TOKEN, REPO (owner/name), WAIT_MIN (default 90), POLL_S (60)
#
# A tag is often pushed right after its commit, while main's CI still runs (macOS on GitHub's
# runners can wait 15 minutes for a runner, and the macos-retry workflow reruns such a run up
# to 3 times). So this waits:
#   - CI passed (any attempt)                                   -> ok
#   - CI failed for real (a job other than a runner-less macOS) -> fail now
#   - macOS got no runner and a retry is still coming (< 4)     -> keep waiting
#   - no CI run for the commit after 10 minutes                 -> fail (tag not on main?)
set -euo pipefail
sha=${1:?usage: wait-ci.sh <sha>}
: "${REPO:?REPO=owner/name}"
wait_min=${WAIT_MIN:-90}; poll=${POLL_S:-60}
deadline=$(( $(date +%s) + wait_min * 60 )); none_until=$(( $(date +%s) + 600 ))
while :; do
  # Any ci run on the commit, newest first: a run restarted with `gh workflow run ci.yml` (after
  # macOS starved 4 times) has the workflow_dispatch event, and a push-only filter kept seeing
  # the old failed one.
  run=$(gh api "repos/$REPO/actions/workflows/ci.yml/runs?head_sha=$sha&per_page=20" \
    -q '.workflow_runs[] | "\(.created_at) \(.id) \(.status) \(.conclusion) \(.run_attempt)"' | sort | tail -1)
  if [ -z "$run" ]; then
    [ "$(date +%s)" -lt "$none_until" ] || { echo "::error::no ci run for $sha (is the tagged commit on main?)"; exit 1; }
    echo "no ci run for $sha yet"
  else
    read -r _ id status conclusion attempt <<<"$run"
    echo "ci run $id attempt $attempt: $status ${conclusion:-}"
    if [ "$status" = completed ]; then
      [ "$conclusion" = success ] && { echo "ci passed on $sha"; exit 0; }
      real=$(gh api "repos/$REPO/actions/runs/$id/jobs?per_page=50" -q '[.jobs[] | select(.conclusion != "success" and .conclusion != "skipped" and .conclusion != null) | select((.name == "macos" and .conclusion == "cancelled" and ((.steps // []) | length) == 0) | not) | .name] | join(", ")')
      if [ -n "$real" ]; then
        [ "$conclusion" = cancelled ] && echo "::error::ci on $sha was cancelled (a newer push to main replaces it): rerun ci on this commit, or tag the newer one"
        echo "::error::ci did not pass on $sha: $real (https://github.com/$REPO/actions/runs/$id)"; exit 1
      fi
      if [ "$attempt" -ge 4 ]; then echo "::error::ci on $sha: macOS got no runner in 4 attempts; rerun ci, then the release"; exit 1; fi
      echo "macOS got no runner; waiting for macos-retry's rerun"
    fi
  fi
  [ "$(date +%s)" -lt "$deadline" ] || { echo "::error::ci on $sha not green after $wait_min minutes"; exit 1; }
  sleep "$poll"
done
