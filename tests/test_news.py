import json

from app import news

CAL = json.dumps([
    {"title": "CPI m/m", "country": "USD", "date": "2026-12-10T08:30:00-05:00", "impact": "High", "forecast": "0.3%", "previous": "0.2%"},
    {"title": "German ZEW", "country": "EUR", "date": "2026-12-09T05:00:00-05:00", "impact": "Medium", "forecast": "", "previous": "1.0"},
    {"title": "Bank Holiday", "country": "JPY", "date": "2026-12-08T00:00:00-05:00", "impact": "Holiday", "forecast": "", "previous": ""},
]).encode()
RSS = b"""<?xml version="1.0"?><rss><channel>
<item><title><![CDATA[Gold struggles below $3,800 as USD sticks to gains amid hawkish Fed, ahead of US CPI]]></title><link>https://x/1</link><guid>1</guid><pubDate>Thu, 10 Dec 2026 04:30:28 GMT</pubDate><description><![CDATA[<p>Gold price...</p>]]></description></item>
<item><title>Swiss National Bank's Tschudin: Growth momentum remains solid</title><link>https://x/2</link><guid>2</guid><pubDate>Thu, 10 Dec 2026 09:06:32 GMT</pubDate><description>SNB</description></item>
<item><title>Dow Jones futures dip ahead of US CPI report</title><link>https://x/3</link><guid>3</guid><pubDate>Thu, 10 Dec 2026 08:55:19 GMT</pubDate><description>Stocks</description></item>
<item><title>Nasdaq 100 edges higher as tech rallies</title><link>https://x/4</link><guid>4</guid><pubDate>Thu, 10 Dec 2026 07:00:00 GMT</pubDate><description>Tech</description></item>
</channel></rss>"""


def test_parse_and_tag():
    cal = news.parse_calendar(CAL)
    usd = [r for r in cal if r["currency"] == "USD"][0]
    assert usd["impact"] == "High" and usd["assets"] == ["USD", "Gold", "Indices"] and usd["forecast"] == "0.3%"
    assert [r for r in cal if r["currency"] == "JPY"][0]["all_day"]
    heads = news.parse_rss(RSS, "FXStreet")
    titles = [h["title"] for h in heads]
    assert "Swiss National Bank's Tschudin: Growth momentum remains solid" not in titles  # not about USD/gold/indices
    gold = heads[0]
    assert set(gold["assets"]) >= {"Gold", "USD"} and gold["impact"] == "High"
    assert heads[1]["assets"] == ["USD", "Indices"] and heads[1]["impact"] == "High"  # CPI
    assert heads[2]["impact"] == "Medium"  # rally


def test_cache_and_errors():
    calls = []
    now = [1000.0]

    def fetch(url):
        calls.append(url)
        if "fxstreet" in url:
            return RSS
        if "nextweek" in url:
            raise OSError("down")
        return CAL

    feed = news.NewsFeed(fetch=fetch, clock=lambda: now[0])
    first = feed.news()
    assert len(first["calendar"]) == 3 and len(first["headlines"]) == 3 and not first["errors"]  # next-week failure is quiet
    n = len(calls)
    feed.news()
    assert len(calls) == n  # cached
    feed.news(force=True)
    assert len(calls) == n  # refresh within a minute does not ask again
    now[0] += 61
    feed.news(force=True)
    assert len(calls) > n
