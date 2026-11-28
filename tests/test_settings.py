import json

import pytest

from app.settings import SettingsStore


def test_settings_round_trip_and_survive_a_restart(tmp_path):
    path = tmp_path / "settings.json"
    store = SettingsStore(path)
    assert store.get()["values"] == {}
    store.update({"journal-theme": "amoled", "journal-hidden": json.dumps(["balance"])})
    again = SettingsStore(path).get()
    assert again["values"] == {"journal-theme": "amoled", "journal-hidden": '["balance"]'} and again["updated_at"] > 0


def test_null_removes_a_setting(tmp_path):
    store = SettingsStore(tmp_path / "s.json")
    store.update({"journal-font": "sora"})
    assert store.update({"journal-font": None})["values"] == {}


@pytest.mark.parametrize("bad", [{"theme": "x"}, {"journal-": "x"}, {"journal-THEME": "x"}, {"journal-theme": 5}, {"journal-theme": "x" * 5000}])
def test_bad_settings_are_refused(tmp_path, bad):
    store = SettingsStore(tmp_path / "s.json")
    with pytest.raises(ValueError):
        store.update(bad)
    assert store.get()["values"] == {}


def test_a_broken_file_reads_as_empty(tmp_path):
    path = tmp_path / "s.json"
    path.write_text("{not json")
    assert SettingsStore(path).get()["values"] == {}
