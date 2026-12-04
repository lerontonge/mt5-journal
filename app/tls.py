"""HTTPS that trusts the same certificates as Windows (and your browser).

Python normally checks web certificates against its own list. On networks that inspect HTTPS traffic (common
at work, or with some antivirus), the certificate comes from a local authority that Windows trusts but that
Python's list doesn't know, and every request fails with "self-signed certificate in certificate chain".
`truststore` makes Python ask Windows to verify certificates instead, exactly as the browser does. It is used
from the truststore package if installed, else from the copy bundled inside pip; without either, Python's
normal checks apply. Verification is never switched off.
"""

from __future__ import annotations

import importlib
import ssl
import threading

_lock = threading.Lock()
_context: ssl.SSLContext | None = None


def context() -> ssl.SSLContext:
    global _context
    with _lock:
        if _context is None:
            _context = _build()
        return _context


def _build() -> ssl.SSLContext:
    for name in ("truststore", "pip._vendor.truststore"):
        try:
            module = importlib.import_module(name)
            return module.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        except Exception:  # noqa: BLE001 - try the next way
            continue
    return ssl.create_default_context()


def source() -> str:
    """Which certificate check is in use (shown in errors to help explain them)."""
    ctx = context()
    return "Windows certificates" if type(ctx).__module__.endswith("truststore._api") or "truststore" in type(ctx).__module__ else "Python certificates"
