"""News for what you trade: the US dollar, gold and the major US indices.

Two sources, both free and without an account:
  - the economic calendar (scheduled releases with their impact level: High / Medium / Low / Holiday) from
    Forex Factory's public weekly feed (nfs.faireconomy.media), this week and next;
  - headlines from FXStreet's news feed, kept only when they concern the dollar, gold or US indices. A headline
    has no official impact level, so one is estimated from what it is about (Fed, inflation, jobs... = high).

Fetched only when the News page asks, and cached so the sources are not asked too often.
"""

from __future__ import annotations

import html
import json
import re
import threading
import time
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime
from email.utils import parsedate_to_datetime

from app import tls

CALENDAR_FEEDS = {
    "this": "https://nfs.faireconomy.media/ff_calendar_thisweek.json",
    "next": "https://nfs.faireconomy.media/ff_calendar_nextweek.json",
}
HEADLINE_FEEDS = ["https://www.fxstreet.com/rss/news"]
CALENDAR_TTL = 30 * 60
NEXT_WEEK_TTL = 3 * 3600
HEADLINES_TTL = 5 * 60
MIN_GAP = 60  # never ask a source more than once a minute, even when you press refresh
USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) mt5-journal/1.0"
IMPACTS = ("High", "Medium", "Low", "Holiday")


def http_get(url: str, timeout: float = 15.0) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "*/*"})
    with urllib.request.urlopen(request, timeout=timeout, context=tls.context()) as response:
        return response.read()


# --- what a piece of news is about -----------------------------------------------------------------
ASSET_WORDS = {
    "Gold": [r"\bgold\b", r"\bxau", r"\bbullion\b", r"precious metal"],
    "USD": [r"\bus dollar\b", r"\busd\b", r"\bdxy\b", r"dollar index", r"\bgreenback\b", r"\bfed\b", r"\bfomc\b",
            r"federal reserve", r"\bpowell\b", r"\btreasur(y|ies)\b", r"\bus (cpi|pce|ppi|gdp|nfp|jobs|inflation|economy|data|yields?)\b",
            r"nonfarm|non-farm|payrolls", r"\bus\b.*\b(retail sales|jobless claims|ism|pmi)\b"],
    "Indices": [r"\bnasdaq\b", r"s&p ?500", r"\bs&p\b", r"\bdow\b", r"dow jones", r"wall street", r"\bus (stocks|equities)\b",
                r"\bustec\b", r"\bus ?100\b", r"\bus ?500\b", r"\bus ?30\b", r"\bspx\b", r"\bndx\b", r"stock market"],
}
HIGH_WORDS = [r"\bfomc\b", r"\bpowell\b", r"rate (decision|cut|hike)s?", r"interest rate", r"\bcpi\b", r"\bpce\b",
              r"nonfarm|non-farm|payrolls|\bnfp\b", r"jobs report", r"\bgdp\b", r"\brecession\b", r"\btariffs?\b",
              r"government shutdown", r"\bfed (decision|meeting|minutes|chair)\b", r"emergency", r"\bwar\b", r"\bcrash"]
MEDIUM_WORDS = [r"\bpmi\b", r"\bism\b", r"retail sales", r"jobless claims", r"\bppi\b", r"yields?\b", r"consumer (confidence|sentiment)",
                r"durable goods", r"housing|home sales|housing starts", r"\bjolts\b", r"\bfed('s)? \w+:", r"\bfed\b",
                r"record high|all-time high|plunge|surge|tumble|soar|slump|rall(y|ies)", r"\bopec\b", r"geopolitic"]


def _matches(text: str, patterns: list[str]) -> bool:
    return any(re.search(pattern, text) for pattern in patterns)


def assets_for(text: str) -> list[str]:
    text = text.lower()
    return [asset for asset, words in ASSET_WORDS.items() if _matches(text, words)]


def estimate_impact(text: str) -> str:
    text = text.lower()
    if _matches(text, HIGH_WORDS):
        return "High"
    if _matches(text, MEDIUM_WORDS):
        return "Medium"
    return "Low"


# A calendar release for a currency moves these (USD data moves the dollar, gold and US indices together).
CALENDAR_ASSETS = {
    "USD": ["USD", "Gold", "Indices"],
    "EUR": ["EURUSD"],
    "GBP": ["GBPUSD"],
    "JPY": ["USDJPY"],
    "CNY": ["Gold"],
}


def parse_calendar(raw: bytes) -> list[dict]:
    rows = json.loads(raw.decode("utf-8", "replace"))
    out = []
    for row in rows if isinstance(rows, list) else []:
        try:
            when = datetime.fromisoformat(str(row.get("date"))).timestamp()
        except (TypeError, ValueError):
            continue
        impact = row.get("impact") if row.get("impact") in IMPACTS else "Low"
        currency = str(row.get("country") or "").upper()
        title = html.unescape(str(row.get("title") or "")).strip()
        out.append({
            "id": f"{currency}-{int(when)}-{re.sub(r'[^a-z0-9]+', '-', title.lower())[:40]}",
            "time": when,
            "currency": currency,
            "title": title,
            "impact": impact,
            "forecast": str(row.get("forecast") or ""),
            "previous": str(row.get("previous") or ""),
            "actual": str(row.get("actual") or ""),
            "assets": CALENDAR_ASSETS.get(currency, []),
            "all_day": impact == "Holiday",
        })
    return out


def parse_rss(raw: bytes, source: str) -> list[dict]:
    root = ET.fromstring(raw)
    out = []
    for item in root.iter("item"):
        title = html.unescape((item.findtext("title") or "").strip())
        if not title:
            continue
        summary = re.sub(r"<[^>]+>", " ", html.unescape(item.findtext("description") or ""))
        summary = re.sub(r"\s+", " ", summary).strip()
        try:
            when = parsedate_to_datetime(item.findtext("pubDate") or "").timestamp()
        except (TypeError, ValueError):
            when = time.time()
        text = f"{title} {summary}"
        assets = assets_for(text)
        if not assets:
            continue  # not about the dollar, gold or US indices
        image = item.find("enclosure")
        out.append({
            "id": (item.findtext("guid") or item.findtext("link") or title)[:200],
            "time": when,
            "title": title,
            "summary": summary[:320],
            "link": (item.findtext("link") or "").strip(),
            "source": source,
            "assets": assets,
            "impact": estimate_impact(title) if estimate_impact(title) != "Low" else estimate_impact(text),
            "image": image.get("url") if image is not None else None,
        })
    return out


class NewsFeed:
    def __init__(self, fetch=http_get, clock=time.time):
        self.fetch = fetch
        self.clock = clock
        self._lock = threading.Lock()
        self._cache: dict[str, dict] = {}  # name -> {"at", "data", "error", "tried"}

    def _get(self, name: str, ttl: float, load, force: bool) -> tuple[list, str | None]:
        entry = self._cache.get(name)
        now = self.clock()
        fresh = entry and now - entry["at"] < ttl
        recently_tried = entry and now - entry.get("tried", 0) < MIN_GAP
        if entry and (fresh and not force or recently_tried):
            return entry["data"], entry.get("error")
        try:
            data = load()
            self._cache[name] = {"at": now, "tried": now, "data": data, "error": None}
            return data, None
        except Exception as error:  # noqa: BLE001 - show what we have and say what failed
            data = entry["data"] if entry else []
            message = str(getattr(error, "reason", None) or error)[:160]
            self._cache[name] = {"at": entry["at"] if entry else 0, "tried": now, "data": data, "error": message}
            return data, message

    def _calendar(self, force: bool, errors: list[str]) -> list[dict]:
        calendar: list[dict] = []
        for week, url in CALENDAR_FEEDS.items():
            rows, error = self._get(f"calendar-{week}", CALENDAR_TTL if week == "this" else NEXT_WEEK_TTL,
                                    lambda url=url: parse_calendar(self.fetch(url)), force)
            calendar += rows
            if error and week == "this":
                errors.append(f"Economic calendar: {error}")
        seen = set()
        return [r for r in sorted(calendar, key=lambda r: r["time"]) if not (r["id"] in seen or seen.add(r["id"]))]

    def calendar(self) -> list[dict]:
        """Just the economic calendar (for the news heads-up), from the same cache as the News page."""
        with self._lock:
            return self._calendar(False, [])

    def news(self, force: bool = False) -> dict:
        with self._lock:
            errors = []
            calendar = self._calendar(force, errors)
            headlines: list[dict] = []
            for url in HEADLINE_FEEDS:
                source = "FXStreet" if "fxstreet" in url else url.split("/")[2]
                rows, error = self._get(f"rss-{url}", HEADLINES_TTL, lambda url=url, source=source: parse_rss(self.fetch(url), source), force)
                headlines += rows
                if error:
                    errors.append(f"{source} headlines: {error}")
            seen = set()
            headlines = [h for h in sorted(headlines, key=lambda h: -h["time"]) if not (h["title"] in seen or seen.add(h["title"]))][:80]
            return {
                "calendar": calendar,
                "headlines": headlines,
                "fetched_at": max((e["at"] for e in self._cache.values()), default=0),
                "errors": errors,
                "sources": {"calendar": "Forex Factory", "headlines": "FXStreet"},
            }
