#!/usr/bin/env bash
# Runs every test. Unit tests: node --test. E2E: each tests/e2e/*.mjs is a standalone script that exits non-zero on failure.
cd "$(dirname "$0")/.." || exit 1
fail=0
if ls tests/unit/*.test.mjs >/dev/null 2>&1; then node --test tests/unit/*.test.mjs || fail=1; fi
for f in tests/e2e/*.mjs; do [ -e "$f" ] || continue; echo "== $f"; node "$f" || fail=1; done
[ $fail -eq 0 ] && echo "ALL TESTS PASSED" || echo "SOME TESTS FAILED"
exit $fail
