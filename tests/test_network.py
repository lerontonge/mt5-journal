import urllib.request

from fastapi import FastAPI

from app import network


def test_parsing():
    assert network.netbird_address({"netbirdIp": "100.92.3.4/16"}) == "100.92.3.4"
    assert network.netbird_address({}) is None
    assert network.netbird_address({"netbirdIp": "junk"}) is None
    serve = {"Web": {"pc.tail1.ts.net:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:8765"}}}}}
    assert network.serves_journal(serve) and network.https_443_taken(serve)
    other = {"Web": {"pc.tail1.ts.net:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3000"}}}}}
    assert not network.serves_journal(other) and network.https_443_taken(other)
    assert not network.https_443_taken({}) and not network.serves_journal(None)


def test_listener(monkeypatch):
    monkeypatch.setattr(network, "PORT", 8799)
    app = FastAPI()
    app.get("/ping")(lambda: {"ok": True})
    listener = network.Listener(app)
    assert listener.ensure("127.0.0.1")
    assert urllib.request.urlopen("http://127.0.0.1:8799/ping").read() == b'{"ok":true}'
    assert listener.ensure("127.0.0.1")  # already running: nothing changes
    listener.ensure(None)
    assert listener.thread is None


def test_extra_links(tmp_path):
    path = tmp_path / "links.json"
    assert network.extra_links(path) == []
    path.write_text('[{"label": "NetBird HTTPS", "url": "https://journal.eu1.netbird.services/"}, {"url": "javascript:alert(1)"}]')
    assert network.extra_links(path) == [{"label": "NetBird HTTPS", "url": "https://journal.eu1.netbird.services/"}]
