#!/usr/bin/env bash
# Local checks for the independent crate. Does not require Docker or credentials.
set -euo pipefail
cd "$(dirname "$0")/.."
for file in cloud tests/*.sh tools/*.sh; do bash -n "$file"; done
cargo fmt --check
cargo test --locked
cargo test --locked --all-features
cargo run --quiet --locked --bin ninoid-cloud -- schema | python3 tools/check_contract.py
python3 - <<'PY'
import ast
from pathlib import Path
for f in [*Path("tools").glob("*.py"),*Path("tests").glob("*.py"),*Path("examples").glob("*.py")]:
    ast.parse(f.read_text(),filename=str(f))
PY
python3 tools/summarize.py | cmp - evidence/summary.json
PYTHONDONTWRITEBYTECODE=1 python3 tools/policies.py | cmp - evidence/policies.json
PYTHONDONTWRITEBYTECODE=1 python3 tools/products.py | cmp - evidence/products.json
if command -v node >/dev/null; then
  for script in web/*.js tests/*.mjs; do node --check "$script"; done
fi
echo "Rust tests and evidence checks passed"
