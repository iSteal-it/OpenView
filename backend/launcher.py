from __future__ import annotations

import ctypes
import json
import os
import shutil
import signal
import subprocess
import sys
import time
import urllib.request
import webbrowser
from pathlib import Path

from config import DATA_DIR, ROOT_DIR, load_config
from updater import RESTART_FLAG_FILE, apply_pending_update, record_dependency_hashes

try:
    import msvcrt
except ImportError:
    msvcrt = None  # type: ignore[assignment]

ROOT = ROOT_DIR
BACKEND_DIR = ROOT / "backend"
FRONTEND_DIR = ROOT / "frontend"
PID_FILE = DATA_DIR / ".running_pids.json"
VENV_PYTHON = BACKEND_DIR / ".venv" / "Scripts" / "python.exe"


def create_kill_on_close_job():
    """Create a Windows Job Object that terminates all assigned child trees when closed."""
    kernel32 = ctypes.windll.kernel32
    job = kernel32.CreateJobObjectW(None, None)
    if not job:
        return None

    class JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
        _fields_ = [
            ("PerProcessUserTimeLimit", ctypes.c_int64),
            ("PerJobUserTimeLimit", ctypes.c_int64),
            ("LimitFlags", ctypes.c_uint32),
            ("MinimumWorkingSetSize", ctypes.c_size_t),
            ("MaximumWorkingSetSize", ctypes.c_size_t),
            ("ActiveProcessLimit", ctypes.c_uint32),
            ("Affinity", ctypes.c_size_t),
            ("PriorityClass", ctypes.c_uint32),
            ("SchedulingClass", ctypes.c_uint32),
        ]

    class IO_COUNTERS(ctypes.Structure):
        _fields_ = [
            ("ReadOperationCount", ctypes.c_uint64),
            ("WriteOperationCount", ctypes.c_uint64),
            ("OtherOperationCount", ctypes.c_uint64),
            ("ReadTransferCount", ctypes.c_uint64),
            ("WriteTransferCount", ctypes.c_uint64),
            ("OtherTransferCount", ctypes.c_uint64),
        ]

    class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
        _fields_ = [
            ("BasicLimitInformation", JOBOBJECT_BASIC_LIMIT_INFORMATION),
            ("IoInfo", IO_COUNTERS),
            ("ProcessMemoryLimit", ctypes.c_size_t),
            ("JobMemoryLimit", ctypes.c_size_t),
            ("PeakProcessMemoryUsed", ctypes.c_size_t),
            ("PeakJobMemoryUsed", ctypes.c_size_t),
        ]

    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
    JobObjectExtendedLimitInformation = 9

    info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    kernel32.SetInformationJobObject(
        job,
        JobObjectExtendedLimitInformation,
        ctypes.byref(info),
        ctypes.sizeof(info),
    )
    return job


def assign_to_job(job, proc: subprocess.Popen) -> None:
    if job is not None and proc._handle:
        ctypes.windll.kernel32.AssignProcessToJobObject(job, int(proc._handle))


def wait_for_http(url: str, proc: subprocess.Popen | None = None, timeout_s: float = 30.0) -> bool:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if proc is not None and proc.poll() is not None:
            return False
        try:
            with urllib.request.urlopen(url, timeout=1.5) as resp:
                if resp.status < 500:
                    return True
        except Exception:
            time.sleep(0.35)
    return False


def kill_tree(proc: subprocess.Popen | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    try:
        subprocess.run(
            ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
    except Exception:
        try:
            proc.terminate()
        except Exception:
            pass


def resolve_npm_cmd(env: dict[str, str]) -> str | None:
    nodejs_dir = r"C:\Program Files\nodejs"
    if Path(nodejs_dir).is_dir() and nodejs_dir.lower() not in env.get("PATH", "").lower():
        env["PATH"] = f"{nodejs_dir};{env.get('PATH', '')}"

    candidate = Path(nodejs_dir) / "npm.cmd"
    if candidate.is_file():
        return str(candidate)
    return shutil.which("npm.cmd", path=env.get("PATH"))


def apply_update_and_sync_deps(python_exe: str, npm_cmd: str | None, env: dict[str, str]) -> None:
    try:
        result = apply_pending_update(ROOT)
    except Exception as exc:
        print(f"[RawCharting] Warning: could not apply pending update: {exc}")
        return

    if not result:
        return

    print(f"[RawCharting] Updated to v{result['updated_to']}!")
    if result.get("requirements_changed"):
        print("[RawCharting] Installing updated Python dependencies...")
        subprocess.run(
            [python_exe, "-m", "pip", "install", "-r", str(BACKEND_DIR / "requirements.txt")],
            cwd=str(ROOT),
            env=env,
            check=False,
        )

    if not result.get("has_prebuilt_dist") and npm_cmd and (FRONTEND_DIR / "node_modules").is_dir():
        if result.get("package_lock_changed"):
            print("[RawCharting] Installing updated frontend packages...")
            subprocess.run([npm_cmd, "install"], cwd=str(FRONTEND_DIR), env=env, check=False)
        print("[RawCharting] Rebuilding frontend bundle...")
        subprocess.run([npm_cmd, "run", "build"], cwd=str(FRONTEND_DIR), env=env, check=False)

    record_dependency_hashes(ROOT)


def wait_for_exit_or_restart(
    backend_proc: subprocess.Popen,
    frontend_proc: subprocess.Popen | None,
) -> bool:
    """Wait until user presses ENTER or backend exits. Returns True if a restart was requested."""
    if sys.stdin and sys.stdin.isatty() and msvcrt is not None:
        while True:
            if backend_proc.poll() is not None:
                return RESTART_FLAG_FILE.is_file()
            if frontend_proc is not None and frontend_proc.poll() is not None:
                return False
            if msvcrt.kbhit():
                ch = msvcrt.getwch()
                if ch in ("\r", "\n"):
                    return False
            time.sleep(0.25)

    while backend_proc.poll() is None and (frontend_proc is None or frontend_proc.poll() is None):
        time.sleep(0.4)
    return RESTART_FLAG_FILE.is_file()


def main() -> int:
    env = os.environ.copy()
    python_exe = str(VENV_PYTHON) if VENV_PYTHON.is_file() else sys.executable
    npm_cmd = resolve_npm_cmd(env)

    signal.signal(signal.SIGINT, lambda *_: sys.exit(0))
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    if hasattr(signal, "SIGBREAK"):
        signal.signal(signal.SIGBREAK, lambda *_: sys.exit(0))

    open_browser_on_start = env.get("RAWCHARTING_NO_BROWSER") != "1"

    while True:
        RESTART_FLAG_FILE.unlink(missing_ok=True)
        apply_update_and_sync_deps(python_exe, npm_cmd, env)

        cfg = load_config()
        host = str(cfg.get("backend_host") or "127.0.0.1")
        backend_port = int(cfg.get("backend_port") or 8765)
        frontend_port = int(cfg.get("frontend_port") or 5173)

        has_dist = (FRONTEND_DIR / "dist" / "index.html").is_file()
        has_vite_dev = bool(npm_cmd and (FRONTEND_DIR / "node_modules").is_dir())
        use_vite = has_vite_dev and (env.get("RAWCHARTING_STATIC") != "1")

        if not use_vite and not has_dist:
            print("ERROR: Frontend is not built and Node.js dependencies are missing.")
            print("Run setup.bat first (requires Node.js when installing from source).")
            if sys.stdin and sys.stdin.isatty():
                input("Press ENTER to close...")
            return 1

        job = create_kill_on_close_job()
        backend_proc: subprocess.Popen | None = None
        frontend_proc: subprocess.Popen | None = None

        def write_pids() -> None:
            DATA_DIR.mkdir(parents=True, exist_ok=True)
            PID_FILE.write_text(
                json.dumps({
                    "launcher_pid": os.getpid(),
                    "backend_pid": backend_proc.pid if backend_proc else None,
                    "frontend_pid": frontend_proc.pid if frontend_proc else None,
                }),
                encoding="utf-8",
            )

        def remove_pids() -> None:
            try:
                PID_FILE.unlink(missing_ok=True)
            except Exception:
                pass

        def cleanup() -> None:
            kill_tree(frontend_proc)
            kill_tree(backend_proc)
            if job:
                try:
                    ctypes.windll.kernel32.CloseHandle(job)
                except Exception:
                    pass
            remove_pids()

        restart_requested = False
        try:
            print(f"Starting RawCharting MT5 backend on http://{host}:{backend_port} ...")
            backend_proc = subprocess.Popen(
                [
                    python_exe,
                    "-m",
                    "uvicorn",
                    "main:app",
                    "--host",
                    host,
                    "--port",
                    str(backend_port),
                ],
                cwd=str(BACKEND_DIR),
                env=env,
            )
            assign_to_job(job, backend_proc)

            if use_vite and npm_cmd:
                print(f"Starting Vite frontend on http://{host}:{frontend_port} ...")
                frontend_proc = subprocess.Popen(
                    [npm_cmd, "run", "dev", "--", "--host", host, "--port", str(frontend_port)],
                    cwd=str(FRONTEND_DIR),
                    env=env,
                )
                assign_to_job(job, frontend_proc)

            write_pids()

            print("Waiting for servers to become ready...")
            backend_ready = wait_for_http(
                f"http://{host}:{backend_port}/api/status",
                proc=backend_proc,
                timeout_s=30.0,
            )
            if use_vite:
                frontend_ready = wait_for_http(
                    f"http://{host}:{frontend_port}/",
                    proc=frontend_proc,
                    timeout_s=30.0,
                )
                app_url = f"http://{host}:{frontend_port}"
            else:
                frontend_ready = backend_ready
                app_url = f"http://{host}:{backend_port}"

            if not (backend_ready and frontend_ready):
                print("ERROR: Backend or frontend failed to start.")
                if sys.stdin and sys.stdin.isatty():
                    input("Press ENTER to close...")
                return 1

            print(f"\nRawCharting is ready: {app_url}")
            if open_browser_on_start:
                webbrowser.open(app_url)
                open_browser_on_start = False
            print("Press ENTER (or close this window) to stop RawCharting cleanly.\n")

            restart_requested = wait_for_exit_or_restart(backend_proc, frontend_proc)
        finally:
            print("Stopping RawCharting servers..." if not restart_requested else "\nApplying update & restarting RawCharting...")
            cleanup()

        if restart_requested:
            continue
        break

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
