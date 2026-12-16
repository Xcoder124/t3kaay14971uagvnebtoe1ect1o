#!/bin/sh
set -eu
cd "$(dirname "$0")"
tmp=$(mktemp -d)
node --test ./*.test.mjs ./engine/*.test.mjs
python3 -B -m unittest
node verify.mjs snapshot/runs snapshot/day "$tmp/verified.json"
cmp verified.json "$tmp/verified.json"
node compare.mjs > "$tmp/comparison.json"
cmp comparison.json "$tmp/comparison.json"
python3 -B budget.py plan.json > "$tmp/forecast.json"
cmp forecast.json "$tmp/forecast.json"
node --check google.mjs
python3 -B spark.py plan.json account.json > "$tmp/spark-report.json"
cmp spark-report.json "$tmp/spark-report.json"
echo "Four reference outputs reproduced"
