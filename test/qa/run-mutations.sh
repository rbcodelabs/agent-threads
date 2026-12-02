#!/bin/bash
# QA #971 mutation check: apply one source revert at a time to a scratch copy (this job's checkout is throwaway), rebuild the harness, run the relevant specs.
# Always exits 0; results in qa-out/mutation/*.txt
mkdir -p qa-out/mutation
for m in ${MUTS:-M1 M2 M3 M4 M5 M6 M7 M8 M9 M10 M11 M12 M13}; do
  git checkout -q src styles.css
  python3 test/qa/mutate.py $m || { echo "mutation $m did not apply" > qa-out/mutation/$m.txt; continue; }
  node test/harness/esbuild.mjs >/dev/null 2>&1
  { echo "== UNIT"; npx vitest run test/unit/orchestrator-chip-model.test.ts test/unit/orchestrator-chip-dom.test.ts 2>&1 | grep -E "^\s+×|Tests " ;
    echo "== BROWSER"; QA_OUT=qa-out/mutation/shots-$m npx playwright test -c playwright.qa.config.ts browser/orchestrator-chip qa/functional qa/flip qa/bughunt qa/a11y --workers=2 2>&1 | grep -E "✘|passed|failed" | sed -E 's/\([0-9.]+m?s\)//' ; } > qa-out/mutation/$m.txt 2>&1
done
git checkout -q src styles.css
exit 0
