#!/usr/bin/env bash
# Shell fixture for the bash toolchain runner (goal §8, §15 "Python and shell
# fixtures"). Exits 0 when the arithmetic holds.
set -euo pipefail
expected="${1:-4}"
actual="$((2 + 2))"
if [ "$actual" = "$expected" ]; then
  echo "shell fixture: ${actual} == ${expected}"
  exit 0
fi
echo "shell fixture mismatch: ${actual} != ${expected}" >&2
exit 1
