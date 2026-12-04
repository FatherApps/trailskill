#!/bin/sh
# Tests .github/scripts/release-route.sh (no network, all data is synthetic).
# Usage: sh .github/scripts/release-route.test.sh   (from the repository root)
set -u

ROUTE=$(cd "$(dirname "$0")" && pwd)/release-route.sh
FP=0123456789abcdef0123456789abcdef01234567
OTHER=89abcdef0123456789abcdef0123456789abcdef
NL='
'

PASSED=0
FAILED=0

# check_raw <name> <expected route> <script arguments...>: the output must be exactly that line and the exit code 0.
check_raw() {
  name=$1 want=route=$2
  shift 2
  got=$(sh "$ROUTE" "$@" 2>/dev/null)
  code=$?
  if [ "$got" = "$want" ] && [ "$code" -eq 0 ]; then
    PASSED=$((PASSED + 1)); printf 'ok   %s\n' "$name"
  else
    FAILED=$((FAILED + 1)); printf 'FAIL %s: got "%s" (exit %s), want "%s"\n' "$name" "$got" "$code" "$want"
  fi
}

# check <name> <expected route> <the four route inputs...>: the tag is the newest release tag.
check() {
  name=$1 want=$2
  shift 2
  check_raw "$name" "$want" "$@" v1.2.3 v1.2.3
}

check 'same fingerprint, no backend change, API answered' update "$FP" "$FP" force_build=false true

check 'different fingerprint' build "$FP" "$OTHER" force_build=false true
check 'no previous record' build "$FP" '' force_build=false true
check 'empty current fingerprint' build '' "$FP" force_build=false true
check 'both fingerprints empty' build '' '' force_build=false true
check 'equal but not a hash' build null null force_build=false true
check 'recorded fingerprint with a second line' build "$FP" "$FP$NL$OTHER" force_build=false true
check 'two lines on both sides' build "$FP$NL$FP" "$FP$NL$FP" force_build=false true

check 'backend change' build "$FP" "$FP" force_build=true true
check 'empty backend output' build "$FP" "$FP" '' true
check 'strange backend output' build "$FP" "$FP" 'force_build=maybe' true
check 'backend output with an extra line' build "$FP" "$FP" "force_build=false${NL}force_build=true" true

check 'API did not answer' build "$FP" "$FP" force_build=false false
check 'empty API flag' build "$FP" "$FP" force_build=false ''
check 'strange API flag' build "$FP" "$FP" force_build=false yes

# An older tag must never take the update route: its older JavaScript would reach phones that have the newer release.
check_raw 'older tag that would update is blocked' blocked "$FP" "$FP" force_build=false true v1.2.2 v1.2.3
check_raw 'older minor tag that would update is blocked' blocked "$FP" "$FP" force_build=false true v1.1.9 v1.2.3
check_raw 'a tag that differs from the newest one is blocked (v1.9.0 against v1.10.0)' blocked "$FP" "$FP" force_build=false true v1.9.0 v1.10.0
check_raw 'newest tag still updates' update "$FP" "$FP" force_build=false true v1.10.0 v1.10.0
check_raw 'older tag with a different fingerprint builds as before' build "$FP" "$OTHER" force_build=false true v1.2.2 v1.2.3
check_raw 'older tag with a backend change builds as before' build "$FP" "$FP" force_build=true true v1.2.2 v1.2.3
check_raw 'older tag, API did not answer, builds' build "$FP" "$FP" force_build=false false v1.2.2 v1.2.3
check_raw 'no newest tag known' build "$FP" "$FP" force_build=false true v1.2.3 ''
check_raw 'no tag' build "$FP" "$FP" force_build=false true '' v1.2.3
check_raw 'tag is not a release tag' build "$FP" "$FP" force_build=false true v1.2.3+ota.1 v1.2.3+ota.1
check_raw 'newest is not a release tag' build "$FP" "$FP" force_build=false true v1.2.3 latest
check_raw 'two lines in the tag' build "$FP" "$FP" force_build=false true "v1.2.3${NL}v1.2.4" v1.2.3

check_raw 'no arguments' build
check_raw 'missing argument' build "$FP" "$FP" force_build=false true v1.2.3
check_raw 'extra argument' build "$FP" "$FP" force_build=false true v1.2.3 v1.2.3 extra

printf '%s passed, %s failed\n' "$PASSED" "$FAILED"
[ "$FAILED" -eq 0 ]
