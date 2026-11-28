"""Display settings shared by every device that opens the journal (theme, font, hidden amounts, currency...).

The page keeps them in each browser's localStorage under "journal-..." keys; the journal stores a copy here so
a change made on one device shows up on the others.
"""

from __future__ import annotations

import json
import re
import threading
import time
from pathlib import Path

KEY = re.compile(r"^journal-[a-z0-9-]{1,48}$")
MAX_VALUE = 4000


class SettingsStore:
    def __init__(self, path: Path):
        self.path = path
        self._lock = threading.Lock()

    def _read(self) -> dict:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("values"), dict):
                return data
        except (OSError, ValueError):
            pass
        return {"values": {}, "updated_at": 0}

    def get(self) -> dict:
        with self._lock:
            return self._read()

    def update(self, values: dict) -> dict:
        """Set keys to string values; a null value removes the key. Unknown-looking keys are refused."""
        for key, value in values.items():
            if not KEY.match(str(key)):
                raise ValueError(f"Not a setting: {key}")
            if value is not None and (not isinstance(value, str) or len(value) > MAX_VALUE):
                raise ValueError(f"Bad value for {key}")
        with self._lock:
            data = self._read()
            for key, value in values.items():
                if value is None:
                    data["values"].pop(key, None)
                else:
                    data["values"][key] = value
            data["updated_at"] = time.time()
            self.path.parent.mkdir(parents=True, exist_ok=True)
            temp = self.path.with_suffix(".tmp")
            temp.write_text(json.dumps(data, indent=1, sort_keys=True), encoding="utf-8")
            temp.replace(self.path)
            return data
