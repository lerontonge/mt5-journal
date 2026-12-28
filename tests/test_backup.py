import io
import json
import sqlite3
import zipfile

import pytest

from app import backup
from app.export import xlsx
from app.store import JournalStore


def make_data(root):
    data = root / "data"
    (data / "settings").mkdir(parents=True)
    (data / "archive").mkdir()
    (data / "snaps").mkdir()
    (data / "users.json").write_text(json.dumps({"users": [{"id": "u1", "name": "LT"}]}))
    (data / "sessions.json").write_text(json.dumps({"secret-token": {"user": "u1"}}))
    (data / "risk.json").write_text(json.dumps({"accounts": {"1": {"daily_loss": 500}}}))
    (data / "settings" / "u1.json").write_text(json.dumps({"theme": "nord"}))
    (data / "archive" / "75099404@Exness-MT5Real12.json").write_text(json.dumps({"deals": [1, 2, 3]}))
    (data / "snaps" / "abc.json").write_text("{}")
    (data / "diag.txt").write_text("not data")
    store = JournalStore(data / "journal.sqlite")
    store.upsert("1:5", "good entry", ["breakout"], 4)
    return data


def test_backup_has_the_journal_data_and_nothing_else(tmp_path):
    data = make_data(tmp_path)
    blob = backup.make(data)
    names = set(zipfile.ZipFile(io.BytesIO(blob)).namelist())
    assert names == {
        "manifest.json", "journal.sqlite", "users.json", "risk.json",
        "settings/u1.json", "archive/75099404@Exness-MT5Real12.json",
    }  # no sign-in sessions, live snapshots or stray files
    manifest, files = backup.check(blob)
    assert manifest["app"] == "mt5-journal" and "journal.sqlite" in files


def test_restore_waits_for_the_next_start_and_saves_the_current_data(tmp_path):
    data = make_data(tmp_path)
    blob = backup.make(data)
    # things change after the backup
    (data / "risk.json").write_text(json.dumps({"accounts": {}}))
    JournalStore(data / "journal.sqlite").upsert("1:6", "later", [], None)
    result = backup.stage(data, blob, clock=lambda: 1_797_000_000)
    assert result["files"] == 5
    assert backup.pending(data)["files"]
    assert json.loads((data / "risk.json").read_text()) == {"accounts": {}}  # nothing replaced yet
    saved = data / "backups" / result["saved"]
    assert saved.is_file() and "journal.sqlite" in zipfile.ZipFile(saved).namelist()
    done = backup.apply_pending(data)
    assert set(done) == {"journal.sqlite", "users.json", "risk.json", "settings/u1.json", "archive/75099404@Exness-MT5Real12.json"}
    assert backup.pending(data) is None and not (data / backup.PENDING).exists()
    assert json.loads((data / "risk.json").read_text()) == {"accounts": {"1": {"daily_loss": 500}}}
    notes = JournalStore(data / "journal.sqlite").all_notes()
    assert set(notes) == {"1:5"} and notes["1:5"]["tags"] == ["breakout"]
    assert (data / "sessions.json").is_file()  # sign-ins kept
    assert backup.apply_pending(data) == []  # only once
    # the safety copy restores the later state
    backup.stage(data, saved.read_bytes())
    backup.apply_pending(data)
    assert set(JournalStore(data / "journal.sqlite").all_notes()) == {"1:5", "1:6"}


def test_restore_works_while_another_program_has_the_database_open(tmp_path):
    data = make_data(tmp_path)
    blob = backup.make(data)
    other = sqlite3.connect(data / "journal.sqlite")
    other.execute("INSERT INTO notes (trade_key, note, updated_at) VALUES ('1:6', 'later', '')")
    other.commit()
    backup.stage(data, blob)
    assert "journal.sqlite" in backup.apply_pending(data)
    assert other.execute("SELECT trade_key FROM notes").fetchall() == [("1:5",)]
    other.close()


def test_restore_gives_up_cleanly_when_the_database_stays_locked(tmp_path, monkeypatch):
    monkeypatch.setattr(backup, "LOCK_WAIT", 0.5)
    data = make_data(tmp_path)
    blob = backup.make(data)
    (data / "risk.json").write_text("{}")
    backup.stage(data, blob)
    other = sqlite3.connect(data / "journal.sqlite")
    other.execute("BEGIN EXCLUSIVE")
    with pytest.raises((TimeoutError, sqlite3.OperationalError)):
        backup.apply_pending(data)
    assert (data / "risk.json").read_text() == "{}" and backup.pending(data)  # nothing changed, still waiting
    other.rollback()
    assert len(backup.apply_pending(data)) == 5  # works at the next start
    other.close()


def test_restore_replaces_a_damaged_database(tmp_path):
    data = make_data(tmp_path)
    blob = backup.make(data)
    fresh = tmp_path / "new"
    fresh.mkdir()
    backup.stage(fresh, blob)
    (fresh / "journal.sqlite").write_bytes(b"not a database" * 100)
    backup.apply_pending(fresh)
    assert set(JournalStore(fresh / "journal.sqlite").all_notes()) == {"1:5"}


def zipped(files):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name, content in files.items():
            archive.writestr(name, content)
    return buffer.getvalue()


MANIFEST = json.dumps({"app": "mt5-journal", "format": 1})


@pytest.mark.parametrize(
    "blob, message",
    [
        (b"hello", "not a zip"),
        (zipped({"users.json": "{}"}), "no manifest"),
        (zipped({"manifest.json": json.dumps({"app": "other"}), "users.json": "{}"}), "not a Journal backup"),
        (zipped({"manifest.json": json.dumps({"app": "mt5-journal", "format": 9}), "users.json": "{}"}), "newer version"),
        (zipped({"manifest.json": MANIFEST, "risk.json": "{}"}), "no users"),
        (zipped({"manifest.json": MANIFEST, "users.json": "{}", "../evil.json": "{}"}), "Unexpected file"),
        (zipped({"manifest.json": MANIFEST, "users.json": "{}", "sessions.json": "{}"}), "Unexpected file"),
        (zipped({"manifest.json": MANIFEST, "users.json": "{}", "settings/../../x.json": "{}"}), "Unexpected file"),
        (zipped({"manifest.json": MANIFEST, "users.json": "{}", "app/main.py": "x"}), "Unexpected file"),
        (zipped({"manifest.json": MANIFEST, "users.json": "{broken"}), "damaged"),
        (zipped({"manifest.json": MANIFEST, "users.json": "{}", "journal.sqlite": "not sqlite"}), "damaged"),
    ],
)
def test_bad_backups_are_refused(tmp_path, blob, message):
    data = make_data(tmp_path)
    with pytest.raises(backup.BackupError, match=message):
        backup.stage(data, blob)
    assert backup.pending(data) is None
    assert not (data / "backups").exists()  # nothing written


def test_cancel(tmp_path):
    data = make_data(tmp_path)
    backup.stage(data, backup.make(data))
    backup.cancel(data)
    assert backup.pending(data) is None and backup.apply_pending(data) == []


def test_xlsx_keeps_numbers_and_text(tmp_path):
    openpyxl = pytest.importorskip("openpyxl")
    path = tmp_path / "t.xlsx"
    path.write_bytes(xlsx(["Ticket", "Net", "Note"], [[1, -12.5, "=1+1"], [2, None, "a & <b>"], [3, 4, True]]))
    sheet = openpyxl.load_workbook(path).active
    assert [list(row) for row in sheet.iter_rows(values_only=True)] == [
        ["Ticket", "Net", "Note"], [1, -12.5, "=1+1"], [2, None, "a & <b>"], [3, 4, "Yes"],
    ]
    assert sheet.freeze_panes == "A2" and sheet.auto_filter.ref == "A1:C4"
