"""Apply or verify explicit removals only inside a disposable Linux guest."""
import os
import stat
import sys

operation, *paths = sys.argv[1:]
if operation not in {"remove", "absent"} or not paths:
    sys.exit("Expected an operation and paths")

directory = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
for path in paths:
    *parts, name = path.split("/")
    if any(part in {"", ".", ".."} for part in [*parts, name]):
        sys.exit("Unsafe removal path")
    parent = os.open(".", directory)
    try:
        try:
            for part in parts:
                child = os.open(part, directory, dir_fd=parent)
                os.close(parent)
                parent = child
            entry = os.stat(name, dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError:
            if operation == "absent":
                continue
            raise
        if operation != "remove" or not stat.S_ISREG(entry.st_mode) or entry.st_nlink != 1:
            sys.exit("Unexpected removal target")
        os.unlink(name, dir_fd=parent)
    finally:
        os.close(parent)
print("verified", len(paths))
