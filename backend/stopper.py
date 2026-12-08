from __future__ import annotations

import json
import os
import subprocess

import psutil

from config import DATA_DIR, ROOT_DIR, load_config

ROOT = ROOT_DIR
PID_FILE = DATA_DIR / ".running_pids.json"
RESTART_FLAG_FILE = DATA_DIR / "updates" / ".restart_requested"
_cfg = load_config()
PORTS = {int(_cfg.get("backend_port") or 8765), int(_cfg.get("frontend_port") or 5173), 8765, 5173}


def kill_pid_tree(pid: int) -> bool:
    if not pid or pid == os.getpid():
        return False
    if not psutil.pid_exists(pid):
        return False
    res = subprocess.run(
        ["taskkill", "/PID", str(pid), "/T", "/F"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    return res.returncode == 0


def main() -> int:
    stopped_any = False
    killed_pids: set[int] = set()
    RESTART_FLAG_FILE.unlink(missing_ok=True)

    if PID_FILE.exists():
        try:
            data = json.loads(PID_FILE.read_text(encoding="utf-8"))
        except Exception:
            data = {}
        for key in ("frontend_pid", "backend_pid", "launcher_pid"):
            pid = data.get(key)
            if isinstance(pid, int) and pid not in killed_pids:
                if kill_pid_tree(pid):
                    killed_pids.add(pid)
                    stopped_any = True
        try:
            PID_FILE.unlink(missing_ok=True)
        except Exception:
            pass

    # Fallback: stop any remaining processes listening on 8765 / 5173 or running launcher.py
    root_name = ROOT.name.lower()
    root_path = str(ROOT).lower()
    for proc in psutil.process_iter(["pid", "cmdline", "exe"]):
        try:
            pid = proc.info["pid"]
            if pid in killed_pids or pid == os.getpid():
                continue
            cmdline = " ".join(proc.info.get("cmdline") or []).lower()
            exe = (proc.info.get("exe") or "").lower()
            is_launcher = "launcher.py" in cmdline and (
                root_path in cmdline or root_name in cmdline or root_path in exe
            )
            is_app_port = False
            for conn in proc.net_connections(kind="inet"):
                if conn.laddr and conn.laddr.port in PORTS and conn.status == psutil.CONN_LISTEN:
                    is_app_port = True
                    break
            if is_launcher or is_app_port:
                if kill_pid_tree(pid):
                    killed_pids.add(pid)
                    stopped_any = True
        except (psutil.NoSuchProcess, psutil.AccessDenied, OSError):
            continue

    if stopped_any:
        print("RawCharting stopped cleanly.")
    else:
        print("RawCharting is not currently running.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
