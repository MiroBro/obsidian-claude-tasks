import os, sys, time


def main():
    try:
        sys.stdin.buffer.read()
    except (OSError, AttributeError):
        pass
    state = os.environ.get("TSK_STATE_FILE")
    if not state or len(sys.argv) < 2:
        return
    tmp = f"{state}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(f"{sys.argv[1]} {time.time_ns()}")
    os.replace(tmp, state)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        pass
