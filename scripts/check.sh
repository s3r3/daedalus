#!/usr/bin/env bash
set -euo pipefail

echo "=== Typecheck / Build ==="
npm run build --workspaces

echo "=== Dependency check (CLI + Web depend on the same @daedalus/core) ==="
# cli imports the published name @s3r3/core; server/web use the @daedalus/core alias.
grep -q '"@s3r3/core"' cli/package.json || { echo "FAIL: cli missing @s3r3/core"; exit 1; }
for p in server daedalus-web; do
  grep -q '"@daedalus/core"' "$p/package.json" || { echo "FAIL: $p missing @daedalus/core"; exit 1; }
done
test -L node_modules/@daedalus/core || test -d node_modules/@daedalus/core
echo "core workspace link: $(readlink -f node_modules/@daedalus/core)"
echo "core dependency: OK"

echo "=== Scope check (no agent / tool / LLM logic in interfaces) ==="
if grep -rEl "AgentLoop|OpenAICompatProvider|ToolRegistry" cli/src server/src daedalus-web/src; then
  echo "FAIL: agent logic found outside core"; exit 1
fi
echo "scope: OK (zero agent/tool/LLM logic in cli/server/web)"

echo "=== Lint (web eslint, zero warnings) ==="
(cd daedalus-web && npx eslint . --max-warnings 0)

echo "=== Unit Tests ==="
for p in core cli server daedalus-web; do
  echo "--- $p ---"
  (cd "$p" && ../node_modules/.bin/vitest run)
done

echo "=== Evaluation suites (held-out validators must discriminate) ==="
node --experimental-strip-types evaluation/runners/run-evaluation.ts --validate-suite
node --experimental-strip-types evaluation/runners/mutation-check.ts
node --experimental-strip-types evaluation/runners/protocol-check.ts

echo "✓ check passed: all 4 packages build, share one core, and pass tests"
