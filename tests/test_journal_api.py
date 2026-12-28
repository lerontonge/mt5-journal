import sqlite3

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from app import backup
from app.journal_api import make_router
from app.shots import ShotStore
from app.store import HISTORY_KEEP, JournalStore

PNG = b"\x89PNG\r\n\x1a\n" + b"x" * 40
ADMIN = {"id": "u1", "name": "A", "admin": True, "accounts": None}
BOB = {"id": "u2", "name": "Bob", "admin": False, "accounts": [2]}


@pytest.fixture
def world(tmp_path):
    store = JournalStore(tmp_path / "journal.sqlite")
    shots = ShotStore(tmp_path / "journal.sqlite", tmp_path / "shots")
    app = FastAPI()
    who = {"user": ADMIN}

    @app.middleware("http")
    async def sign_in(request: Request, call_next):
        request.state.user = who["user"]
        return await call_next(request)

    app.include_router(make_router(store, shots))
    return TestClient(app), who, store, tmp_path


def test_an_older_database_gains_the_new_fields_and_keeps_its_notes(tmp_path):
    path = tmp_path / "journal.sqlite"
    old = sqlite3.connect(path)
    old.execute("CREATE TABLE notes (trade_key TEXT PRIMARY KEY, note TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]', rating INTEGER, updated_at TEXT NOT NULL)")
    old.execute("INSERT INTO notes VALUES ('1:5', 'kept', '[\"news\"]', 4, 'then')")
    old.commit()
    old.close()
    JournalStore(path)
    note = JournalStore(path).all_notes()["1:5"]
    assert (note["note"], note["tags"], note["rating"], note["setup"], note["mistakes"]) == ("kept", ["news"], 4, "", [])


def test_a_page_that_does_not_know_setups_leaves_them_alone(world):
    client, *_ = world
    client.put("/api/notes/1/5", json={"note": "a", "setup": " Break  out ", "mistakes": ["Late", "Late"]})
    saved = client.put("/api/notes/1/5", json={"note": "b", "tags": ["News "], "rating": 3}).json()
    assert saved["setup"] == "Break out" and saved["mistakes"] == ["Late"] and saved["tags"] == ["news"]
    assert client.put("/api/notes/1/5", json={"note": "b", "setup": "", "mistakes": []}).json()["setup"] == ""


def test_history_keeps_earlier_versions_and_skips_saves_that_change_nothing(world):
    client, *_ = world
    for note in ("one", "two", "two", "three"):
        client.put("/api/notes/1/5", json={"note": note})
    versions = client.get("/api/notes/1/5/history").json()["versions"]
    assert [version["note"] for version in versions] == ["two", "one"]
    for number in range(HISTORY_KEEP + 5):
        client.put("/api/notes/1/5", json={"note": str(number)})
    assert len(client.get("/api/notes/1/5/history").json()["versions"]) == HISTORY_KEEP


def test_bulk_adds_without_replacing_what_is_there(world):
    client, _, store, _ = world
    client.put("/api/notes/1/5", json={"note": "mine", "tags": ["news"], "rating": 2, "mistakes": ["Late"]})
    saved = client.post("/api/notes/bulk", json={"keys": ["1:5", "1:6"], "tags": ["asia"], "setup": "Fade", "mistakes": ["Size"]}).json()["saved"]
    assert saved["1:5"]["note"] == "mine" and saved["1:5"]["tags"] == ["news", "asia"] and saved["1:5"]["rating"] == 2
    assert saved["1:5"]["mistakes"] == ["Late", "Size"] and saved["1:6"]["setup"] == "Fade"
    assert client.post("/api/notes/bulk", json={"keys": ["1:5"]}).status_code == 400
    assert client.post("/api/notes/bulk", json={"keys": ["nope"], "rating": 3}).status_code == 400
    # one trade with too many tags stops all of them
    client.put("/api/notes/1/7", json={"tags": [f"t{n}" for n in range(12)]})
    assert client.post("/api/notes/bulk", json={"keys": ["1:6", "1:7"], "tags": ["extra"]}).status_code == 400
    assert store.all_notes()["1:6"]["tags"] == ["asia"]


def test_only_your_own_accounts_and_days(world):
    client, who, *_ = world
    name = client.post("/api/shots/1/5", content=PNG).json()["shots"][0]
    client.put("/api/days/2026-12-01", json={"plan": "private"})
    who["user"] = BOB
    assert client.put("/api/notes/1/5", json={"note": "x"}).status_code == 403
    assert client.get("/api/notes/1/5/history").status_code == 403
    assert client.post("/api/notes/bulk", json={"keys": ["2:1", "1:5"], "rating": 3}).status_code == 403
    assert client.post("/api/shots/1/5", content=PNG).status_code == 403
    assert client.get(f"/api/shots/{name}").status_code == 404 and client.delete(f"/api/shots/{name}").status_code == 404
    assert client.get("/api/days").json()["days"] == {}
    assert client.post("/api/choices", json={"kind": "setup", "name": "x"}).status_code == 403


def test_screenshots_are_checked_served_and_removed(world):
    client, _, _, root = world
    name = client.post("/api/shots/1/5", content=PNG).json()["shots"][0]
    answer = client.get(f"/api/shots/{name}")
    assert answer.content == PNG and answer.headers["content-type"] == "image/png"
    assert client.post("/api/shots/1/5", content=b"<svg onload=alert(1)>").status_code == 400
    assert client.post("/api/shots/1/5", content=PNG + b"x" * 10 * 1024 * 1024).status_code == 400
    assert client.get("/api/shots/..%2Fjournal.sqlite").status_code in (404, 405)
    assert client.delete(f"/api/shots/{name}").json()["shots"] == [] and not (root / "shots" / name).exists()


def test_daily_notes_and_choices(world):
    client, *_ = world
    client.put("/api/days/2026-12-01", json={"plan": "wait for London", "review": ""})
    assert client.get("/api/days").json()["days"]["2026-12-01"]["plan"] == "wait for London"
    client.put("/api/days/2026-12-01", json={"plan": " ", "review": ""})
    assert client.get("/api/days").json()["days"] == {}
    assert client.put("/api/days/2026-13-01", json={"plan": "x"}).status_code == 400
    lists = client.post("/api/choices", json={"kind": "setup", "name": " London  break "}).json()["choices"]
    assert lists["setup"] == ["London break"] and lists["mistake"]
    assert client.post("/api/choices/remove", json={"kind": "setup", "name": "London break"}).json()["choices"]["setup"] == []


def test_backups_hold_screenshots_and_a_copy_is_kept_each_day(world):
    client, _, _, data = world
    (data / "users.json").write_text('{"users": []}')
    name = client.post("/api/shots/1/5", content=PNG).json()["shots"][0]
    assert f"shots/{name}" in backup.check(backup.make(data))[1]
    day = 86400
    for number in range(16):
        assert backup.daily(data, clock=lambda: 1_797_000_000 + number * day)
    assert backup.daily(data, clock=lambda: 1_797_000_000 + 15 * day) is None
    assert backup.daily_status(data)["count"] == 14
    newest = sorted((data / "backups").glob("auto-*.zip"))[-1]
    files = backup.check(newest.read_bytes())[1]
    assert "journal.sqlite" in files and not any(file.startswith("shots/") for file in files)
