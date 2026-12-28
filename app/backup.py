"""Back up the journal's own data, and restore it (for example on a new PC).

A backup is a zip of what cannot be fetched again from MetaTrader: users and PINs, each user's settings, notes,
tags and ratings, notifications and their settings (Telegram included), portfolio, watchlist, risk limits,
Friday close-out, saved account history (archive) and the list of known terminals. Live snapshots, logs, sign-in
sessions and network status are left out: they rebuild themselves.

Restoring never overwrites anything while the journal runs. The backup is checked, the current data is saved to
data/backups/before-restore-<time>.zip, and the files wait in data/restore-pending/ until the journal next starts,
when they are put in place before anything opens them.

Once a day the running journal also saves a copy by itself in data/backups/auto-<date>.zip and keeps the newest 14.
Those leave out the screenshots, which would be repeated in every copy; the downloaded backup has them.
"""

from __future__ import annotations

import io
import json
import logging
import re
import shutil
import sqlite3
import tempfile
import threading
import time
import zipfile
from pathlib import Path

FORMAT = 1
TOP_FILES = (
    "users.json",
    "settings.json",
    "friday.json",
    "friday-state.json",
    "links.json",
    "known-terminals.json",
    "watchlist.json",
    "risk.json",
    "notify-seen.json",
    "alerts-state.json",
)
DATABASE = "journal.sqlite"
FOLDERS = ("settings", "archive")  # their *.json files
_SHOT = re.compile(r"^shots/[0-9a-f]{32}\.(?:png|jpg|webp)$")
_AUTO = re.compile(r"^auto-\d{8}\.zip$")
KEEP_DAILY = 14
_IN_FOLDER = re.compile(r"^(?:settings|archive)/[A-Za-z0-9@_-][A-Za-z0-9@._-]{0,119}\.json$")
MAX_TOTAL = 1024 * 1024 * 1024  # 1 GB unpacked
PENDING = "restore-pending"
READY = "READY"
LOCK_WAIT = 10  # seconds to wait for another program that is using a file


def allowed_name(name: str) -> bool:
    """Only the journal's own files, by name: nothing else can be written by a restore."""
    return name in TOP_FILES or name == DATABASE or bool(_IN_FOLDER.match(name) or _SHOT.match(name))


class BackupError(ValueError):
    pass


def _files(data: Path, shots: bool = True) -> list[tuple[str, Path]]:
    out = [(name, data / name) for name in TOP_FILES if (data / name).is_file()]
    for folder in FOLDERS:
        if (data / folder).is_dir():
            out += [(f"{folder}/{path.name}", path) for path in sorted((data / folder).glob("*.json")) if path.is_file()]
    if shots and (data / "shots").is_dir():
        out += [(f"shots/{path.name}", path) for path in sorted((data / "shots").iterdir()) if path.is_file()]
    return [(name, path) for name, path in out if allowed_name(name)]


def make(data: Path, shots: bool = True) -> bytes:
    """The zip, built in memory. The database is copied with SQLite's own backup, so it is consistent."""
    buffer = io.BytesIO()
    names = []
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        database = data / DATABASE
        if database.is_file():
            with tempfile.TemporaryDirectory() as folder:
                copy = Path(folder) / DATABASE
                source = sqlite3.connect(database)
                target = sqlite3.connect(copy)
                try:
                    source.backup(target)
                finally:
                    target.close()
                    source.close()
                archive.write(copy, DATABASE)
            names.append(DATABASE)
        for name, path in _files(data, shots):
            try:
                archive.writestr(name, path.read_bytes())
                names.append(name)
            except OSError:
                continue  # a file being replaced right now: the next backup has it
        manifest = {"app": "mt5-journal", "format": FORMAT, "created": time.time(), "files": names}
        archive.writestr("manifest.json", json.dumps(manifest, indent=1))
    return buffer.getvalue()


def check(blob: bytes) -> tuple[dict, dict[str, bytes]]:
    """Open and check a backup. Returns its manifest and files, or raises BackupError saying what is wrong."""
    try:
        archive = zipfile.ZipFile(io.BytesIO(blob))
    except zipfile.BadZipFile:
        raise BackupError("That file is not a Journal backup (not a zip file)") from None
    with archive:
        infos = archive.infolist()
        if sum(info.file_size for info in infos) > MAX_TOTAL:
            raise BackupError("That backup is too large")
        try:
            manifest = json.loads(archive.read("manifest.json"))
        except (KeyError, ValueError):
            raise BackupError("That file is not a Journal backup (no manifest)") from None
        if not isinstance(manifest, dict) or manifest.get("app") != "mt5-journal":
            raise BackupError("That file is not a Journal backup")
        if int(manifest.get("format") or 0) > FORMAT:
            raise BackupError("That backup was made by a newer version of the Journal")
        files = {}
        for info in infos:
            name = info.filename
            if name == "manifest.json" or info.is_dir():
                continue
            if not allowed_name(name):
                raise BackupError(f"Unexpected file in the backup: {name[:80]}")
            files[name] = archive.read(info)
    if "users.json" not in files:
        raise BackupError("That backup has no users, so nobody could sign in after restoring it")
    for name, content in files.items():
        if name.endswith(".json"):
            try:
                json.loads(content.decode("utf-8"))
            except (UnicodeDecodeError, ValueError):
                raise BackupError(f"{name} in the backup is damaged") from None
    if DATABASE in files:
        if not files[DATABASE].startswith(b"SQLite format 3\x00"):
            raise BackupError("The database in the backup is damaged")
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / DATABASE
            path.write_bytes(files[DATABASE])
            connection = sqlite3.connect(path)
            try:
                result = connection.execute("PRAGMA integrity_check").fetchone()
            except sqlite3.DatabaseError:
                result = None
            finally:
                connection.close()
            if not result or result[0] != "ok":
                raise BackupError("The database in the backup is damaged")
    return manifest, files


def stage(data: Path, blob: bytes, clock=time.time) -> dict:
    """Check a backup and get it ready to be restored at the next start. The current data is saved first."""
    manifest, files = check(blob)
    saved = data / "backups" / time.strftime("before-restore-%Y%m%d-%H%M%S.zip", time.localtime(clock()))
    saved.parent.mkdir(parents=True, exist_ok=True)
    saved.write_bytes(make(data))
    pending = data / PENDING
    if pending.exists():
        shutil.rmtree(pending)
    for name, content in files.items():
        target = pending / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)
    (pending / READY).write_text(json.dumps({"created": manifest.get("created"), "files": sorted(files)}), encoding="utf-8")
    return {"files": len(files), "created": manifest.get("created"), "saved": saved.name}


def pending(data: Path) -> dict | None:
    marker = data / PENDING / READY
    if not marker.is_file():
        return None
    try:
        return json.loads(marker.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def cancel(data: Path) -> None:
    if (data / PENDING).exists():
        shutil.rmtree(data / PENDING)


def _replace(path: Path, target: Path) -> None:
    """Swap a file in. Windows refuses while another program has the old one open, so try for a few seconds."""
    temp = target.with_name(target.name + ".restoring")
    shutil.copyfile(path, temp)
    deadline = time.monotonic() + LOCK_WAIT
    while True:
        try:
            temp.replace(target)
            return
        except PermissionError:
            if time.monotonic() >= deadline:
                temp.unlink(missing_ok=True)
                raise
            time.sleep(0.25)


def _restore_database(path: Path, target: Path) -> None:
    """Write the backup into the database through SQLite, which works even while something else has it open."""
    deadline = time.monotonic() + LOCK_WAIT

    def progress(status: int, remaining: int, total: int) -> None:
        if status in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED) and time.monotonic() >= deadline:
            raise TimeoutError("The database is in use by another program")

    source = sqlite3.connect(path)
    database = sqlite3.connect(target, timeout=1)
    try:
        source.backup(database, progress=progress)
        return
    except sqlite3.OperationalError:
        raise
    except sqlite3.DatabaseError:
        pass  # the current file is damaged: swap it for the backup below
    finally:
        database.close()
        source.close()
    for extra in ("-wal", "-shm", "-journal"):
        target.with_name(target.name + extra).unlink(missing_ok=True)
    _replace(path, target)


def apply_pending(data: Path) -> list[str]:
    """At start-up, before anything opens the data: put a staged backup in place."""
    folder = data / PENDING
    if not (folder / READY).is_file():
        return []
    done = []
    # The database goes first: it is the one that can be in use, and then nothing else has been changed yet.
    for path in sorted(folder.rglob("*"), key=lambda path: (path.name != DATABASE, path)):
        if not path.is_file() or path.name == READY:
            continue
        name = path.relative_to(folder).as_posix()
        if not allowed_name(name):
            continue
        target = data / name
        target.parent.mkdir(parents=True, exist_ok=True)
        if name == DATABASE:
            _restore_database(path, target)
        else:
            _replace(path, target)
        done.append(name)
    shutil.rmtree(folder)
    return done


def daily(data: Path, clock=time.time) -> Path | None:
    """Today's automatic copy, if there isn't one yet. Older ones beyond the newest 14 are removed."""
    folder = data / "backups"
    target = folder / time.strftime("auto-%Y%m%d.zip", time.localtime(clock()))
    if target.exists():
        return None
    folder.mkdir(parents=True, exist_ok=True)
    temp = target.with_suffix(".tmp")
    temp.write_bytes(make(data, shots=False))
    temp.replace(target)
    for old in _daily_files(data)[KEEP_DAILY:]:
        old.unlink(missing_ok=True)
    return target


def _daily_files(data: Path) -> list[Path]:
    folder = data / "backups"
    return sorted((path for path in folder.glob("auto-*.zip") if _AUTO.match(path.name)), reverse=True) if folder.is_dir() else []


def daily_status(data: Path) -> dict:
    files = _daily_files(data)
    return {"count": len(files), "last": files[0].stat().st_mtime if files else None}


def start_daily(data: Path) -> None:
    def loop() -> None:
        time.sleep(60)  # let the journal start first
        while True:
            try:
                daily(data)
            except Exception:  # noqa: BLE001 - tried again in an hour
                logging.getLogger("journal").exception("the daily backup could not be saved")
            time.sleep(3600)

    threading.Thread(target=loop, name="daily-backup", daemon=True).start()
