"""Reaching the journal from your other devices through Tailscale and NetBird.

- Tailscale: `tailscale serve` publishes the journal at https://<this-pc>.<tailnet>.ts.net (HTTPS, only your
  tailnet can reach it). It is set up once, only if this PC's Tailscale isn't already serving something else.
- NetBird: NetBird has no "serve", so the journal also listens on this PC's NetBird address (port 8765), reachable
  as http://<this-pc>.<netbird domain>:8765 by your NetBird peers only. NetBird opens its own interface in the
  Windows firewall; WireGuard encrypts the traffic.

Checked every minute, so it works even if a VPN connects after the journal starts. The links found are written
to data/network.json and shown in Settings.
"""

from __future__ import annotations

import ipaddress
import json
import logging
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

log = logging.getLogger("journal.network")
PORT = 8765
CHECK_EVERY = 60
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

_info: dict = {"tailscale": None, "netbird": None, "checked_at": None}
_links_path: Path | None = None


def extra_links(path: Path | None) -> list[dict]:
    """Links you add yourself in data/links.json, e.g. a NetBird reverse-proxy address:
    [{"label": "NetBird HTTPS", "url": "https://journal.example.netbird.services/"}]"""
    if path is None:
        return []
    try:
        rows = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    out = []
    for row in rows if isinstance(rows, list) else []:
        if isinstance(row, dict) and str(row.get("url", "")).startswith(("https://", "http://")):
            out.append({"label": str(row.get("label") or "Link")[:40], "url": str(row["url"])[:300]})
    return out


def info() -> dict:
    result = json.loads(json.dumps(_info))
    result["links"] = extra_links(_links_path)
    return result


def _exe(name: str, *fallbacks: str) -> str | None:
    found = shutil.which(name)
    if found:
        return found
    return next((path for path in fallbacks if Path(path).exists()), None)


def _run(args: list[str], timeout: float = 20) -> tuple[int, str]:
    try:
        done = subprocess.run(args, capture_output=True, text=True, timeout=timeout, creationflags=NO_WINDOW)
        return done.returncode, (done.stdout or "") + (done.stderr or "")
    except (OSError, subprocess.SubprocessError) as error:
        return -1, str(error)


def _json(args: list[str]) -> dict | None:
    code, out = _run(args)
    if code != 0:
        return None
    try:
        start = out.index("{")
        return json.loads(out[start:])
    except ValueError:
        return None


# --- Tailscale ---------------------------------------------------------------------------------
def serves_journal(serve: dict | None) -> bool:
    """Does this `tailscale serve status --json` already point at the journal?"""
    text = json.dumps(serve or {})
    return f"127.0.0.1:{PORT}" in text or f"localhost:{PORT}" in text


def https_443_taken(serve: dict | None) -> bool:
    for host, web in ((serve or {}).get("Web") or {}).items():
        if host.endswith(":443") and (web or {}).get("Handlers"):
            return True
    return bool(((serve or {}).get("TCP") or {}).get("443"))


def check_tailscale() -> dict | None:
    exe = _exe("tailscale", r"C:\Program Files\Tailscale\tailscale.exe")
    if not exe:
        return None
    status = _json([exe, "status", "--json"])
    if not status or status.get("BackendState") != "Running":
        return {"connected": False, "url": None, "note": "Tailscale is not connected on this PC"}
    me = status.get("Self") or {}
    name = (me.get("DNSName") or "").rstrip(".")
    result = {"connected": True, "name": name, "ip": (me.get("TailscaleIPs") or [None])[0], "url": None, "note": ""}
    serve = _json([exe, "serve", "status", "--json"])
    if not serves_journal(serve):
        if https_443_taken(serve):
            result["note"] = "Tailscale Serve is already used for something else on this PC"
            return result
        code, out = _run([exe, "serve", "--bg", f"http://127.0.0.1:{PORT}"], timeout=60)
        if code != 0:
            result["note"] = "Could not turn on Tailscale Serve: " + out.strip().splitlines()[-1][:200] if out.strip() else "Could not turn on Tailscale Serve"
            return result
        log.info("tailscale serve turned on for the journal")
    if name:
        result["url"] = f"https://{name}/"
    return result


# --- NetBird -----------------------------------------------------------------------------------
def netbird_address(status: dict | None) -> str | None:
    raw = (status or {}).get("netbirdIp") or (status or {}).get("netbird_ip") or ""
    try:
        return str(ipaddress.ip_interface(raw).ip) if raw else None
    except ValueError:
        return None


class Listener:
    """A second web server for the journal, on the NetBird address only."""

    def __init__(self, app):
        self.app = app
        self.host: str | None = None
        self.server = None
        self.thread: threading.Thread | None = None

    def ensure(self, host: str | None) -> bool:
        if host == self.host and self.thread and self.thread.is_alive():
            return True
        self.stop()
        if not host:
            return False
        import uvicorn

        config = uvicorn.Config(self.app, host=host, port=PORT, log_level="warning", lifespan="off")
        server = uvicorn.Server(config)
        server.install_signal_handlers = lambda: None  # older uvicorn: only the main thread may set them
        thread = threading.Thread(target=server.run, name=f"journal-netbird-{host}", daemon=True)
        thread.start()
        for _ in range(50):
            if server.started or not thread.is_alive():
                break
            time.sleep(0.1)
        if not server.started:
            log.warning("could not listen on the NetBird address %s:%s", host, PORT)
            return False
        self.host, self.server, self.thread = host, server, thread
        log.info("journal listening on NetBird address %s:%s", host, PORT)
        return True

    def stop(self) -> None:
        if self.server is not None:
            self.server.should_exit = True
        if self.thread is not None:
            self.thread.join(timeout=5)
        self.host = self.server = self.thread = None


def check_netbird(listener: Listener) -> dict | None:
    exe = _exe("netbird", r"C:\Program Files\NetBird\netbird.exe", r"C:\Program Files\Netbird\netbird.exe")
    if not exe:
        return None
    status = _json([exe, "status", "--json"])
    host = netbird_address(status)
    if not host:
        listener.ensure(None)
        return {"connected": False, "url": None, "note": "NetBird is not connected on this PC"}
    fqdn = ((status or {}).get("fqdn") or "").rstrip(".")
    listening = listener.ensure(host)
    return {
        "connected": True,
        "name": fqdn,
        "ip": host,
        "url": f"http://{fqdn or host}:{PORT}/" if listening else None,
        "ip_url": f"http://{host}:{PORT}/" if listening else None,
        "note": "" if listening else f"Port {PORT} on the NetBird address is in use",
    }


def start(app, data_dir: Path) -> threading.Thread | None:
    global _links_path
    _links_path = data_dir / "links.json"
    if sys.platform != "win32":
        return None
    listener = Listener(app)

    def loop() -> None:
        while True:
            try:
                _info["tailscale"] = check_tailscale()
            except Exception:  # noqa: BLE001
                log.exception("tailscale check failed")
            try:
                _info["netbird"] = check_netbird(listener)
            except Exception:  # noqa: BLE001
                log.exception("netbird check failed")
            _info["checked_at"] = time.time()
            try:
                (data_dir / "network.json").write_text(json.dumps(_info, indent=1), encoding="utf-8")
            except OSError:
                pass
            time.sleep(CHECK_EVERY)

    thread = threading.Thread(target=loop, name="journal-network", daemon=True)
    thread.start()
    return thread
