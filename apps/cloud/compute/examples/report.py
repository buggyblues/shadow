"""Run with python3 -B report.py from the computer terminal."""
from pathlib import Path

files = sorted(item for item in Path(".").rglob("*") if item.is_file() and not item.is_symlink())
print(f"{len(files)} files, {sum(item.stat().st_size for item in files)} bytes")
for item in files:
    print(f"{item.stat().st_size:8d}  {item}")
