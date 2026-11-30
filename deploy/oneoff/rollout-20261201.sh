#!/usr/bin/env bash
# Rollout of 2026-12-01: Persian music first, crawl no longer counted as
# listener interest, song graph on every server, analyzers on bl-store.
# Usage: bash deploy/oneoff/rollout-20261201.sh
set -uo pipefail
cd "$(dirname "$0")/../.."
echo "== Germany (home)"; ssh bl-de 'bash /usr/local/bin/update-worker.sh' 2>&1 | tail -2
for h in bl-us bl-tr; do echo "== $h"; ssh "$h" "bash -s" < deploy/update-worker.sh 2>&1 | tail -2; done
echo "== Istanbul"; bash deploy/deploy-istanbul.sh 2>&1 | tail -2
echo "== waiting for home to come up"; sleep 60
echo "== crawl-made interest jobs back to the crawl"
ssh bl-de 'docker exec -i music-bot node --input-type=module' < deploy/oneoff/demote-crawl-interest.mjs
echo "== analyzers on bl-store"; bash deploy/analyzer/install-store.sh
