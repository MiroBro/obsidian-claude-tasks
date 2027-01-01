import codecs, os, shutil, subprocess, sys, threading, time

from winpty import PTY


def write_all(fd, data):
    while data:
        data = data[os.write(fd, data):]


def control_fd():
    try:
        os.fstat(3)
        return 3
    except OSError:
        return None


def end_process(pid):
    import ctypes
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.OpenProcess.restype = ctypes.c_void_p
    k32.TerminateProcess.argtypes = (ctypes.c_void_p, ctypes.c_uint)
    k32.CloseHandle.argtypes = (ctypes.c_void_p,)
    handle = k32.OpenProcess(0x0001, False, pid)
    if handle:
        k32.TerminateProcess(handle, 1)
        k32.CloseHandle(handle)


def main():
    cols, rows, argv = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3:]
    exe = shutil.which(argv[0]) or argv[0]
    pty = PTY(max(cols, 2), max(rows, 2))
    try:
        pty.spawn(exe, cmdline=" " + subprocess.list2cmdline(argv[1:]) if argv[1:] else None, cwd=os.getcwd())
    except Exception as e:
        write_all(1, f"pty-helper: cannot run {argv[0]}: {e}\r\n".encode())
        sys.exit(127)

    def hangup():
        end_process(pty.pid)
        os._exit(0)

    def pump_input():
        decoder = codecs.getincrementaldecoder("utf-8")("replace")
        while True:
            try:
                data = os.read(0, 65536)
            except OSError:
                data = b""
            if not data:
                hangup()
            text = decoder.decode(data)
            if text:
                try:
                    pty.write(text)
                except Exception:
                    pass

    def pump_control(fd):
        pending = b""
        while True:
            try:
                data = os.read(fd, 4096)
            except OSError:
                return
            if not data:
                return
            pending += data
            *lines, pending = pending.split(b"\n")
            for line in lines[-1:]:
                try:
                    c, r = (int(x) for x in line.split())
                    pty.set_size(max(c, 2), max(r, 2))
                except Exception:
                    pass

    threading.Thread(target=pump_input, daemon=True).start()
    ctrl = control_fd()
    if ctrl is not None:
        threading.Thread(target=pump_control, args=(ctrl,), daemon=True).start()

    while True:
        try:
            data = pty.read(blocking=True)
        except Exception:
            break
        if data:
            try:
                write_all(1, data.encode("utf-8", "replace"))
            except OSError:
                hangup()
        elif pty.iseof() or not pty.isalive():
            break
        else:
            time.sleep(0.01)
    for _ in range(50):
        if not pty.isalive():
            break
        time.sleep(0.02)
    code = pty.get_exitstatus()
    sys.stdout.flush()
    os._exit(code if isinstance(code, int) else 0)


if __name__ == "__main__":
    main()
