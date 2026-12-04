#!/bin/sh
# Chooses how a release tag is delivered: an OTA update or a new Play build (#1505). Called by .github/workflows/release.yml.
# No network: the workflow reads the inputs and passes them in.
# Tests: sh .github/scripts/release-route.test.sh
#
# Usage: sh .github/scripts/release-route.sh <current fingerprint> <recorded fingerprint> <backend check output> <api ok> <tag> <newest tag>
#   current    Android fingerprint of the tag
#   recorded   fingerprint of the last build uploaded to Play; empty when there is none
#   backend    stdout of check-backend-release.sh
#   api ok     "true" only when the GitHub API answered
#   tag        the release tag being delivered
#   newest     the highest vX.Y.Z tag of the repository (sort -V)
# Prints one line on stdout: route=update, route=build or route=blocked. Always exits 0.
# Fails closed: route=update only when the three conditions hold and the tag is the newest release; anything else builds.
# route=blocked is the one exception: everything says update, but the tag is older than the newest release, and its older
# JavaScript would reach phones that already have the newer one. The workflow turns it red and delivers nothing.
# The reason goes to stderr.
set -u

NL='
'

build() {
  echo "release-route: $1; building" >&2
  echo "route=build"
  exit 0
}

# vX.Y.Z on one line, nothing else.
release_tag() {
  case $1 in
    *"$NL"*) return 1 ;;
  esac
  printf '%s\n' "$1" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$'
}

[ "$#" -eq 6 ] || build "expected 6 arguments, got $#"
[ "$4" = true ] || build "the GitHub API did not answer"
[ "$3" = force_build=false ] || build "the backend check did not say force_build=false"
case $1 in
  '' | *[!0-9a-f]*) build "the current fingerprint is not a hash" ;;
esac
[ "$1" = "$2" ] || build "the fingerprint differs from the last recorded build, or there is no record"
release_tag "$5" || build "the tag is not a release tag"
release_tag "$6" || build "the newest release tag is unknown"

if [ "$5" != "$6" ]; then
  echo "release-route: $5 is not the newest release tag ($6); an OTA update would send older JavaScript to current phones" >&2
  echo "route=blocked"
  exit 0
fi

echo "release-route: same fingerprint as the last recorded build and no backend change" >&2
echo "route=update"
