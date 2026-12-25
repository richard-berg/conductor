"""Trusted windowless bootstrap. An active supervisor drains on pointer change."""
from pathlib import Path
import hashlib, json, re, subprocess, sys

def run():
    home = Path(__file__).resolve().parent
    node = Path(sys.argv[1])
    if not node.is_absolute() or node.name.lower() != "node.exe":
        return 2
    while True:
        version = (home / "current.txt").read_text(encoding="utf-8").strip()
        if not re.fullmatch(r"[0-9]{8}-[0-9]{6}-[a-f0-9]{8}", version):
            return 3
        folder = home / "releases" / version
        manifest = json.loads((folder / "inventory.json").read_text(encoding="utf-8"))
        for name, expected in manifest.items():
            f = (folder / name).resolve()
            if not f.is_relative_to(folder) or hashlib.sha256(f.read_bytes()).hexdigest() != expected.lower():
                return 4
        result = subprocess.run([node, "src/supervisor.ts"], cwd=folder,
            creationflags=subprocess.CREATE_NO_WINDOW, stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if (home / "current.txt").read_text(encoding="utf-8").strip() == version:
            return result.returncode

if __name__ == "__main__":
    raise SystemExit(run())
