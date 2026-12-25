"""Windowless Windows Task Scheduler entry point. Run with pythonw -I -S."""

from pathlib import Path
import subprocess
import sys


def main() -> int:
    node = Path(sys.argv[1])
    if not node.is_absolute() or node.name.lower() != "node.exe":
        return 2
    # Wait so IgnoreNew and the execution deadline cover the whole cycle.
    result = subprocess.run(
        [node, "src/main.ts", "cycle"],
        cwd=Path(__file__).resolve().parents[1],
        creationflags=subprocess.CREATE_NO_WINDOW,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return result.returncode


if __name__ == "__main__":
    raise SystemExit(main())
