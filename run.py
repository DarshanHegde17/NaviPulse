"""Single-command launcher for NaviPulse (Backend API + No-Cache Frontend Server)."""

from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import importlib.util
import json
import os
import socket
import subprocess
import sys
import threading
import time
import urllib.request

ROOT_DIR = Path(__file__).resolve().parent
BACKEND_DIR = ROOT_DIR / "smart-route-finder" / "backend"
FRONTEND_DIR = ROOT_DIR / "smart-route-finder" / "frontend"
BACKEND_PORT = 5050
FRONTEND_PORT = 8000
MONGO_PORT = 27017


class NoCacheHandler(SimpleHTTPRequestHandler):
    """Serve frontend static files with no-store headers so updates apply immediately."""

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        super().end_headers()

    def log_message(self, format, *args):
        # Suppress noisy per-asset HTTP logs while keeping terminal readable.
        if args and str(args[1]).startswith(("4", "5")):
            super().log_message(format, *args)


def is_port_open(host: str, port: int, timeout: float = 0.6) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(timeout)
        return sock.connect_ex((host, port)) == 0


NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def is_navipulse_backend_healthy(timeout_s: float = 1.5) -> bool:
    try:
        with NO_PROXY_OPENER.open(f"http://127.0.0.1:{BACKEND_PORT}/api/health", timeout=timeout_s) as resp:
            if resp.status != 200:
                return False
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
            return data.get("service") == "Smart Route Finder API"
    except Exception:
        return False


def wait_for_health(url: str, timeout_s: float = 12.0) -> bool:
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            with NO_PROXY_OPENER.open(url, timeout=1.5) as resp:
                if resp.status == 200:
                    return True
        except Exception:
            time.sleep(0.35)
    return False


def ensure_dependencies(force_install: bool = False) -> None:
    missing = [pkg for pkg in ("flask", "flask_cors", "pymongo", "requests") if importlib.util.find_spec(pkg) is None]
    if not force_install and not missing:
        return

    req_file = BACKEND_DIR / "requirements.txt"
    print(f"[*] Installing backend dependencies from {req_file}...")
    subprocess.check_call([sys.executable, "-m", "pip", "install", "-r", str(req_file)])


def terminate_process_tree(proc: subprocess.Popen | None) -> None:
    if not proc or proc.poll() is not None:
        return
    if os.name == "nt":
        subprocess.run(
            ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    else:
        proc.terminate()
        try:
            proc.wait(timeout=4)
        except subprocess.TimeoutExpired:
            proc.kill()


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(line_buffering=True)
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(line_buffering=True)

    force_install = "--install" in sys.argv[1:]
    ensure_dependencies(force_install=force_install)

    print("\n==================================================")
    print("  NaviPulse Full Project Launcher")
    print("==================================================")

    if is_port_open("127.0.0.1", MONGO_PORT):
        print(f"[OK] MongoDB detected on 127.0.0.1:{MONGO_PORT}")
    else:
        print(f"[WARN] MongoDB not detected on 127.0.0.1:{MONGO_PORT}. Start `mongod` if auth/history is needed.")

    backend_proc: subprocess.Popen | None = None
    if is_navipulse_backend_healthy():
        print(f"[OK] Backend API already running at http://127.0.0.1:{BACKEND_PORT}")
    elif is_port_open("127.0.0.1", BACKEND_PORT):
        print(f"[ERR] Port {BACKEND_PORT} is occupied by another service (not NaviPulse).")
        print("      Stop that process on port 5000 and run `python d:\\NaviPulse\\run.py` again.")
        return 1
    else:
        print(f"[*] Starting Backend API (http://127.0.0.1:{BACKEND_PORT})...")
        backend_proc = subprocess.Popen([sys.executable, "app.py"], cwd=str(BACKEND_DIR))
        if wait_for_health(f"http://127.0.0.1:{BACKEND_PORT}/api/health"):
            print(f"[OK] Backend API healthy at http://127.0.0.1:{BACKEND_PORT}")
        else:
            print("[WARN] Backend API is still starting; check terminal output above if requests fail.")

    httpd: ThreadingHTTPServer | None = None
    if is_port_open("127.0.0.1", FRONTEND_PORT):
        print(f"[OK] Frontend server already running at http://localhost:{FRONTEND_PORT}")
    else:
        handler = partial(NoCacheHandler, directory=str(FRONTEND_DIR))
        httpd = ThreadingHTTPServer(("0.0.0.0", FRONTEND_PORT), handler)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        print(f"[OK] Frontend server running at http://localhost:{FRONTEND_PORT}")

    print("\nOpen in Browser:")
    print(f"  Home Page          : http://localhost:{FRONTEND_PORT}/index.html")
    print(f"  Dashboard          : http://localhost:{FRONTEND_PORT}/pages/dashboard.html")
    print(f"  Bengaluru EV & Fuel: http://localhost:{FRONTEND_PORT}/pages/bengaluru-map.html")
    print(f"  Traffic Updates    : http://localhost:{FRONTEND_PORT}/pages/traffic.html")
    print(f"  Live Flights       : http://localhost:{FRONTEND_PORT}/pages/live-tracking.html")
    print(f"  Live Trains        : http://localhost:{FRONTEND_PORT}/pages/train-tracking.html")
    print(f"  Command Center     : http://localhost:{FRONTEND_PORT}/pages/command-center.html")
    print("\nPress Ctrl+C to stop.\n")

    try:
        while True:
            if backend_proc is not None and backend_proc.poll() is not None:
                print(f"[ERR] Backend exited with code {backend_proc.returncode}")
                return backend_proc.returncode or 1
            time.sleep(0.5)
    except KeyboardInterrupt:
        print("\n[*] Stopping NaviPulse...")
        return 0
    finally:
        if httpd is not None:
            httpd.shutdown()
            httpd.server_close()
        terminate_process_tree(backend_proc)


if __name__ == "__main__":
    raise SystemExit(main())
