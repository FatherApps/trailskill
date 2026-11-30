#!/bin/sh
# Chooses how a release tag is delivered: an OTA update or a new Play build (#1505). Called by .github/workflows/release.yml.
# No network: the workflow reads the inputs and passes them in.
# Tests: sh .github/scripts/release-route.test.sh
#
# Usage: sh .github/scripts/release-route.sh <current fingerprint> <recorded fingerprint> <backend check output> <api ok>
#   current    Android fingerprint of the tag
#   recorded   fingerprint of the last build uploaded to Play; empty when there is none
#   backend    stdout of check-backend-release.sh
#   api ok     "true" only when the GitHub API answered
# Prints one line on stdout: route=update or route=build. Always exits 0.
# Fails closed: route=update only when the three conditions hold; anything else builds. The reason goes to stderr.
set -u

build() {
  echo "release-route: $1; building" >&2
  echo "route=build"
  exit 0
}

[ "$#" -eq 4 ] || build "expected 4 arguments, got $#"
[ "$4" = true ] || build "the GitHub API did not answer"
[ "$3" = force_build=false ] || build "the backend check did not say force_build=false"
case $1 in
  '' | *[!0-9a-f]*) build "the current fingerprint is not a hash" ;;
esac
[ "$1" = "$2" ] || build "the fingerprint differs from the last recorded build, or there is no record"

echo "release-route: same fingerprint as the last recorded build and no backend change" >&2
echo "route=update"
