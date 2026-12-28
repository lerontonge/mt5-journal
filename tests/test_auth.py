import pytest
from fastapi.testclient import TestClient

from app import auth
from app.auth import UserStore, AuthError


def test_setup_login_and_lockout(tmp_path):
    clock = [1000.0]
    store = UserStore(tmp_path, clock=lambda: clock[0])
    user, token = store.setup("LT", "1234")
    assert user["admin"] and store.user_for(token)["name"] == "LT"
    with pytest.raises(AuthError):
        store.setup("Other", "9999")
    assert "1234" not in (tmp_path / "users.json").read_text()
    for _ in range(4):
        with pytest.raises(AuthError) as err:
            store.login(user["id"], "0000")
        assert err.value.status == 401
    with pytest.raises(AuthError) as err:
        store.login(user["id"], "0000")
    assert err.value.status == 429
    with pytest.raises(AuthError):
        store.login(user["id"], "1234")  # still paused
    clock[0] += 31
    _, token2 = store.login(user["id"], "1234")
    assert store.user_for(token2)
    store.end_session(token2)
    assert store.user_for(token2) is None


def test_users_and_filtering(tmp_path):
    store = UserStore(tmp_path)
    admin, _ = store.setup("LT", "1234")
    bob = store.add("Bob", "5555", accounts=[111], portfolio=False)
    with pytest.raises(AuthError):
        store.add("bob", "5555")
    with pytest.raises(ValueError):
        store.add("Ann", "12")
    full = store.get(bob["id"])
    state = {
        "accounts": [{"login": 111}, {"login": 222}],
        "trades": [{"login": 111}, {"login": 222}],
        "terminals": [{"path": "a", "account": {"login": 111}}, {"path": "b", "account": None}],
        "known_terminals": {"a": "111", "b": "222"},
    }
    seen = auth.filter_state(state, full)
    assert [a["login"] for a in seen["accounts"]] == [111]
    assert [t["path"] for t in seen["terminals"]] == ["a"]
    assert seen["known_terminals"] == {"a": "111"}
    assert not auth.can_see_portfolio(full)
    with pytest.raises(AuthError):
        store.change(admin["id"], {"admin": False}, admin)
    with pytest.raises(AuthError):
        store.remove(admin["id"], admin)
    store.remove(bob["id"], admin)
    assert len(store.list()) == 1


def test_api_requires_sign_in(tmp_path, monkeypatch):
    import app.main as main
    monkeypatch.setattr(main, "users", UserStore(tmp_path))
    monkeypatch.setattr(main, "DATA", tmp_path)
    client = TestClient(main.app)
    assert client.get("/api/state").status_code == 401
    me = client.get("/api/auth/me").json()
    assert me["setup"] and me["user"] is None
    r = client.post("/api/auth/setup", json={"name": "LT", "pin": "2468"})
    assert r.status_code == 200
    assert client.get("/api/auth/me").json()["user"]["name"] == "LT"
    assert client.put("/api/settings", json={"values": {"journal-theme": "nord"}}).status_code == 200
    assert client.get("/api/settings").json()["values"]["journal-theme"] == "nord"
    r = client.post("/api/users", json={"name": "Kid", "pin": "1111", "accounts": [5], "portfolio": False})
    assert r.status_code == 200
    kid = r.json()
    assert client.put("/api/magics/abc", json={"name": "x"}).status_code == 400
    client.post("/api/auth/logout")
    assert client.get("/api/settings").status_code == 401
    assert client.post("/api/auth/login", json={"user_id": kid["id"], "pin": "1111"}).status_code == 200
    assert client.get("/api/settings").json()["values"] == {}
    assert client.get("/api/investments").status_code == 403
    assert client.get("/api/users").status_code == 403
    assert client.put("/api/magics/7", json={"name": "x"}).status_code == 403
