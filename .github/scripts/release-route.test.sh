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

# check <name> <expected route> <script arguments...>: the output must be exactly that line and the exit code 0.
check() {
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

check 'no arguments' build
check 'missing argument' build "$FP" "$FP" force_build=false
check 'extra argument' build "$FP" "$FP" force_build=false true extra

printf '%s passed, %s failed\n' "$PASSED" "$FAILED"
[ "$FAILED" -eq 0 ]
