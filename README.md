# Trading Journal

A private trading journal for the MetaTrader 5 terminals on your Windows PC. It reads your accounts, positions and full deal history straight from the terminals, adds your own notes, tags and ratings, and shows everything as a fast web page you can open on the PC or your phone. It also tracks investments made outside MetaTrader (shares, ETFs, crypto) next to your trading balance.

Nothing leaves your computer except the price lookups for your investments. Passwords are never stored: each terminal just needs to be installed and logged in.

## Features

### Dashboard
- Equity up front with its last 30 days as money or a percentage (deposits and withdrawals excluded), and cards for balance, floating P/L, closed profit and open trades, with a switch for All accounts or a single account number.
- Compare Accounts: each account's last 30 days next to each other (return, balance, closed today, win rate, drawdown), best return first. Tap one to open it. Live and demo accounts are never in the same list.
- **Server status** pill: online, slow or offline, the Journal's uptime, and how many terminals are live.
- Month **calendar** of daily closed profit, with today outlined. Click a day to list its trades.
- Daily profit bars, a cumulative profit line, and results by symbol.
- **Review** for a day, last week, last month, 90 days, past year or any custom range: growth and drawdown chart, gain (deposits excluded), drawdown, profit factor and Myfxbook-style trade statistics.
- **Market sessions:** Asia (Tokyo), London and New York, plus Gold, NASDAQ and the S&P 500, open or closed now and shown in your timezone.
- USD / XCD switch (fixed 2.70 XCD = 1 USD) and an eye button that hides amounts.

### Trades
- Every round-trip trade, filterable by date range and status (open or closed), with entry, exit, size, costs and net result.
- Notes, tags and a 1–5 rating for each trade, saved in `data/journal.sqlite`. While tagging, the tags you've used before are offered as chips.
- **Stop-loss and take-profit stay on closed trades:** the last levels the trade had, and the first ones it was opened with.
- **Initial risk** is what the first stop would have lost, before costs. The **R-multiple** is the net result divided by that risk (+2R earned twice what was risked). A trade that had no stop when it opened, or whose first stop isn't known, shows a dash.
- **Quick filters:** No note, Unrated, Wins, Losses, Bot and Manual. They work together (*Losses* + *No note*), and with the range, status, tag and search.
- **Filter by tag** (or *Untagged*), and **export** the list as shown to **CSV** or **Excel** (.xlsx, with a frozen header and filters). The export has the stops, targets, initial risk, R-multiple and bot name too.
- **Setups and mistakes:** pick them per trade from lists you keep in Settings; Insights compares each one's profit and win rate.
- **Screenshots:** paste, drop or choose PNG, JPEG or WebP images (10 MB each, 12 per trade).
- **Note templates:** buttons under the note add questions to answer. Write your own in Settings.
- **Nothing typed gets lost:** notes save with Save or Ctrl+S, and by themselves when you pick another trade or leave the page. The newest 20 earlier versions are under *Earlier versions*.
- **Select** adds tags, a rating, a setup or a mistake to many trades at once. Column headings sort the list, and filters and order are remembered on each device. *Copy link* gives an address that opens one trade.
- **Review Queue:** closed trades still missing a note, a tag or a rating, newest first. Tap one to open it, then *Next to review* saves it and opens the next. The counts under it show all of them in the trade list.
- **Day Journal:** a plan and a review for each day, private to each user. A dot in the Dashboard calendar marks days that have one.
- Press `?` for the keyboard shortcuts.

### Watchlist
- Live prices from your terminals for the symbols you trade plus any you add, with change, spread and day range. The refresh rate is adjustable.
- Tap a symbol to see your trades in it.

### Portfolio
- Record buys and sells of anything bought outside MetaTrader (shares, ETFs, funds, crypto) on any platform. Positions use the average-cost method, including fees.
- Prices are looked up online **only when you open the page** or press *Refresh prices*, never on a timer:
  - Stocks, ETFs and funds: Yahoo Finance, then Nasdaq.
  - Crypto: Binance, then Coinbase, then Yahoo Finance.
  - A price must be in the holding's currency to be used. If every source fails, the last price is kept and the page says why.
- Each holding can be set to a manual price, or looked up under a different ticker (for example, a holding named ANTHROPIC priced as `ANT`).
- **Cash** is tracked per currency: a sale adds what you received and a buy uses it first. Anything a buy needs beyond that counts as new money, so cash never goes below zero. After a deposit or withdrawal, press *Set balance* on the Cash row to enter what you really have. Cash is in Net Worth and the chart, never in cost or profit.
- **Net Worth** = investments + cash + MetaTrader trading balance. Also shown: unrealized and realized profit, cost, a value-over-time chart, per-currency tabs and a list of all transactions.

### Insights
- Covers **all time, a day, last week, last month, 90 days, the past year or custom dates**. Every card follows the period.
- **Profit / Loss by Bot:** each bot's total, and under it the result on each account. A bot goes by its name in Settings → Bot Names, or else the bot its order comments point to, so one that uses several magic numbers is added up as one. Manual trades have their own row.
- **Risk and R-multiples:** average and total R, average win and loss in R, average initial risk, how results spread from below −1R to above 2R, and R by symbol and by bot.
- Profit by weekday, trading session and time of day.
- Long vs short, overall and per symbol.
- **Hold time:** winners vs losers, and results by holding period.
- **Streaks:** longest win and loss runs, and how the trade right after a loss performs.
- Results by **lot size** and by **trades per day**.
- **Edge by symbol:** win rate, average win and loss, expectancy, profit factor.
- **Costs:** commission and swap as a share of gross profit.
- **Best and worst trades:** click one to open it in the trade log.
- A short warning appears when a pattern stands out, such as holding losers much longer than winners.
- **By tag** and **by rating:** your own tags (breakout, news, mistake…) and star ratings, compared by profit and win rate.

### Demo accounts
- Demo accounts have their **own dashboard**: when there is one, a **Live / Demo** switch appears at the top. Demo shows the same pages (Dashboard, Trades, Watchlist, Insights) for demo accounts only.
- They are never part of a live figure: not in *All accounts*, charts, Insights, exports, the Portfolio's net worth, the total balance in notifications, or the daily and weekly reports.
- Closed-trade notifications and risk alerts for a demo account say *Demo*.
- The Journal opens on Live. MetaTrader itself says whether an account is a demo; until one has logged in, a terminal in a folder with "demo" in its name counts as demo.

### Weekend pause for your bots
- MetaTrader closes on **Friday 4:50 PM New York time** and reopens on **Sunday 6:00 PM on this PC's own clock**. US daylight saving is handled automatically for the Friday time.
- Only the terminals it closed are reopened, with their charts, bots and AutoTrading setting as you left them.
- A terminal in a folder with "demo" in its name (such as `MetaTrader 5_Demo_1`) is left out of the weekend pause and the Friday close-out.
- Open positions stay open at the broker over the weekend. Close them yourself first if you don't want to hold them.
- If a terminal that was live before is offline while the market is open, the header turns red: *MetaTrader offline: 12345678*.
- Activity is logged to `data/logs/mt5-weekend.log`.

### Data that stays
- While a terminal is connected, each account's details and full deal history are saved to `data/archive/`.
- When the terminals are closed (weekends, restarts), the Journal shows that saved copy and says when it was saved.
- History only grows: older trades are kept even after MetaTrader stops reporting them.

### Users and PIN
- The Journal opens to a **PIN screen**. The first time, you create your account (name and a 4–8 digit PIN); that account is the admin.
- A greeting after signing in: *Good morning*, *Good afternoon* or *Good evening*, with your name.
- **Several users:** the admin adds people in Settings and chooses which trading accounts each one sees, and whether they see the Portfolio. Each person has their own display settings.
- **Auto-lock** after a chosen time without use (5 minutes to 4 hours, or never). Five wrong PINs in a row pause sign-in, for longer each time.

### Notifications
- A notification each time a **closed trade** changes your balance: the symbol, the result and your new total balance. Several trades closing together on one account arrive as one.
- A **bell** at the top lists them, with an unread count. Tap one to open the trade.
- **Pop-ups on this device** while the Journal is open (needs HTTPS on phones, such as Tailscale Serve).
- **Phone push** through the free [ntfy](https://ntfy.sh) app, even when the Journal is closed. Settings gives you a private topic to subscribe to, and a test button.
- **Telegram** messages from your own bot: create one with @BotFather, paste its token in Settings → Notifications, press Start in the bot, then Connect. The token stays on this PC.

### Risk alerts
- Set a **daily loss limit** (in the account's currency) and a **drawdown today limit** (% below the balance at midnight) per account in Settings → Risk Alerts (admins).
- *Today* = trades closed since midnight on this PC + the open trades' current result. *Drawdown today* = how far the balance is below what it was at the last midnight (this PC's clock), from closed trades only, so it starts from zero every day. Deposits and withdrawals don't count as gains or losses.
- A warning at **80%** of a limit and another when it is **reached**, through the bell, pop-ups, ntfy and Telegram. The daily one comes at most once per level per day; the drawdown one also comes again after it has recovered below half the limit. Nothing is closed: these are alerts only.
- A **Risk Today** card on Trades, below the list, shows each account against its limits with wavy progress bars.

### Reports and news heads-up
- **Daily report** (Monday–Friday), at midnight unless you choose another time. Before noon it covers the day before, from midnight to midnight; from noon on, the day so far. Monday's includes the weekend.
- **Weekly report** on Fridays, at its own time (6 PM unless you choose another).
- Both give the result, trades and win rate, best and worst trade, bots vs manual, open trades and balance. On **Telegram** every message is a few short lines led by an emoji: reports show the result, best and worst trade, balance before and after, deposits, open trades and one line per account; closed-trade messages show which bot it was (its name in Settings → Bot Names, or else the bot its order comment points to), the trade, how it ended, the balance and the day so far.
- Brokers stamp trades with their own server time. The Journal measures each broker's difference from live prices (`data/broker-clock.json`) so a trade lands in the right day.
- **News heads-up** 5 to 60 minutes before each high-impact release, for the currencies you pick (USD by default).
- Each kind is switched on or off per user in Settings → Notifications, and goes wherever your notifications go (Telegram included).

### Backup and restore
- Settings → Backup & Restore (admins): **Download** a .zip of everything MetaTrader can't give back (users and PINs, settings, notes, tags and screenshots, stops and bot names, notifications and Telegram, portfolio, watchlist, risk limits, saved history).
- **Restore** checks the file first and saves your current data to `data/backups/` before anything changes. The restore finishes the next time the Journal starts: double-click `restart-journal.bat`.
- On a new PC: install the Journal, start it once, restore the backup, then run `restart-journal.bat`.

### News
- A **News** page for what you trade: the US dollar, gold and the US indices.
- **Economic calendar** for this week and next (Forex Factory), with each release's **impact level** (High / Medium / Low, plus bank holidays), forecast and previous figures, and which of your markets it moves. A banner counts down to the next high-impact US release.
- **Headlines** (FXStreet) about the dollar, gold or the indices, each with an **estimated impact** (Fed, inflation, jobs and rate news count as high).
- Filter by impact, by currency (USD, EUR, GBP, JPY, CNY) and by market. On phones the calendar and headlines are two tabs.
- Fetched only while the page is open, and cached so the sources aren't asked too often.

### Friday close-out
- Off until you switch it on (Settings → Friday Close-out, admins only). Every Friday at the time you pick (default 4:40 PM New York, ten minutes before the weekend pause closes MetaTrader), for every account:
  1. every **pending order is deleted**;
  2. every open trade **in profit** (profit + swap) is **closed**;
  3. trades **in a loss stay open** and appear on Dashboard with **Close** / **Keep open** buttons; nothing is closed at a loss without your OK.
- From **4:45 PM New York** until MetaTrader closes at 4:50 PM, any **pending order** still there or newly placed is deleted as well. You are notified if one can't be deleted.
- You get a notification (bell, Telegram or ntfy) with what was done. Each run and each decision is logged in `data/logs/friday.log`.
- MetaTrader only accepts these orders while its **Algo Trading** button is on. If the Journal wasn't running at the chosen time, it still runs until 5:00 PM New York.

### Kill switch
- On the Trades page (admins only): **Stop all accounts…**, or **Stop…** next to one account. In the Demo view it covers the demo accounts, never both at once.
- Two options:
  - **Pause trading:** deletes every pending order and switches **Algo Trading** off in every connected terminal of the account. Open positions stay open.
  - **Pause trading and close positions:** the same, and closes every open position at the market price, in profit or in loss.
- It runs only when you press it and confirm; the confirmation lists the accounts it covers. A terminal that doesn't answer within 20 seconds is skipped, and the command is withdrawn so it can't run later.
- Afterwards it shows, per account, what was deleted and closed, what is still there and anything that failed. Every use is logged in `data/logs/kill.log`.
- MetaTrader takes the Journal's orders only while Algo Trading is on. If it is off and something must be deleted or closed, it goes on for a few seconds and then off again.
- **Resume…** (after a confirmation) switches Algo Trading on again, only in the terminals where the kill switch switched it off. Deleted orders and closed positions don't come back. Pressing **Algo Trading** in MetaTrader yourself works too.
- The kill switch doesn't stop trades you place by hand, or bots on another PC or VPS.

### Getting around
- **Quick search:** the magnifier at the top, or **Ctrl + K**, finds pages, settings and trades. Press **?** for the other keys.
- **Summary bar:** once you scroll down, a slim bar keeps the page name, floating profit and today's result in view. Tap it to go back to the top.
- **On a phone,** tapping a trade opens it in a sheet over the list. Swipe the sheet down to close it; your note is saved first.
- **Charts lead to trades:** click a bar in Day by day, or a row in By symbol, to see the trades behind it.

### Settings
- **Bot Names** (admins): give each magic number a name. Trades, Review, Insights, search and exports show it, for every user.
- Themes: Slate (the default in a new browser), Sci-Fi, Dracula, Desk, Nord, Aurora and AMOLED Black, plus Lavender, Ocean, Forest and Coral, each with dark and light modes (AMOLED Black is dark only).
- Every theme shares one look and differs only in its colours: translucent panels over a wave background, with the pages in a bar at the top on wide screens and at the bottom on phones.
- Fonts: Manrope, Plus Jakarta Sans, IBM Plex Sans, Space Grotesk, Sora, Inter or the system font. The system font is used until you pick another. The named fonts are bundled, so nothing loads from the internet.
- **Effects:** Full, Calm or Off. Full adds hover effects, tap ripples and scroll animations. Devices set to reduce motion start with effects off.
- Per-group controls for hiding amounts. Percentages stay visible.
- **Settings follow you across devices:** they are saved on the Journal server per user, so your PC, phone and any other browser share them. The selected account stays per device.

### Works on phones
- Layouts for phone screens, an app icon, and *Add to Home Screen* or *Install app* support.
- **Pull to refresh:** pull down from the top of any page to reload it.

### Desktop widget
- `GET /api/widget` gives a widget on another PC your totals as JSON: balance, equity, open profit and closed results (today, this week, this month; bots and manual apart) per currency, live and demo apart, plus investments. No account numbers, names or single trades.
- It needs the header `X-Widget-Key`. The Journal makes the key when it starts and keeps it in `data/widget-key.txt`. The key opens nothing else. For a new one, delete the file and restart the Journal.
- Days and weeks are the calendar's: midnight on this PC, weeks from Sunday. An investment's change today is its profit since midnight; money you put in or take out does not count.

## Installation

You need:
- Windows 10 or 11.
- **MetaTrader 5**, installed and logged in to each account you want to track. Several terminals, and several terminals on the same account, are fine; an account's trades are counted once.
- **Python 3.10 or newer, 64-bit**, from [python.org](https://www.python.org/downloads/). During setup, tick *Add Python to PATH*.

Steps:

1. Download this repository (*Code → Download ZIP*, then extract it), or clone it:
   ```bat
   git clone https://github.com/lerontonge/mt5-journal.git
   ```
2. Install the Python packages from inside the folder:
   ```bat
   cd mt5-journal
   python -m pip install -r requirements.txt
   ```
3. Start the Journal with either of these:
   - `run.bat`: a console window shows the log; closing the window stops the Journal.
   - `run-hidden.vbs`: runs with no window.
4. Open **http://127.0.0.1:8765** in your browser.

The Journal finds every installed MetaTrader 5 terminal by itself. A terminal shows as live once it is open and logged in.

### Start it with Windows (recommended)

The weekend pause and the saved account copies only work while the Journal is running, so let it start when you sign in:

1. Press **Win + R**, type `shell:startup` and press Enter.
2. In the folder that opens, create a shortcut to `run-hidden.vbs`.

### Restarting after an update

Double-click `restart-journal.bat` (or `install-weekend-schedule.bat`, which also runs the first weekend check). It stops the running Journal and starts it again hidden. Then press **Ctrl + F5** in the browser.

Or stop it by hand: end the `python.exe` processes in Task Manager, then run `run-hidden.vbs`.

### Using it from your phone

The Journal listens on this PC (`127.0.0.1`), plus your NetBird address if NetBird is running, so it isn't exposed to your local network or the internet. It sets up both private tunnels by itself, and Settings → *Open on Other Devices* shows the links:

- **Tailscale:** the Journal turns on [Tailscale Serve](https://tailscale.com/kb/1312/serve) for itself, giving `https://<this-pc>.<tailnet>.ts.net`. It leaves Tailscale Serve alone if this PC already uses it for something else. This link is HTTPS, so phone pop-up notifications and *Install app* work.
- **NetBird:** the Journal also listens on this PC's NetBird address: `http://<this-pc>.<netbird domain>:8765`. Only your NetBird peers can reach it, and WireGuard encrypts the traffic. It is plain HTTP, so phone pop-ups and *Install app* need the Tailscale link (ntfy push works with either).

Both are checked every minute, so they work even when a VPN connects after the Journal starts.

### Turning off the weekend pause

Delete or rename `mt5-weekend.ps1`, then restart the Journal.

## Files

| Path | What it holds |
|---|---|
| `data/journal.sqlite` | Trade notes, tags and ratings; stop-loss and take-profit levels; bot names; Portfolio transactions and prices; notifications |
| `data/users.json`, `data/sessions.json` | Users (PINs stored only as salted hashes) and sign-ins |
| `data/archive/` | Saved copy of each account and its deal history |
| `data/settings/` | Each user's display settings, shared by all their devices |
| `data/watchlist.json` | Watchlist symbols |
| `data/widget-key.txt` | Key for the desktop widget (not included in backups) |
| `data/risk.json`, `data/alerts-state.json` | Risk limits, and which alerts and reports have been sent |
| `data/shots/` | Screenshots attached to trades |
| `data/backups/` | Your data as it was before each restore, and an automatic copy each day (the newest 14, without screenshots) |
| `data/known-terminals.json` | Terminals seen logged in, used for the offline warning |
| `data/logs/` | Terminal connection logs and the weekend log |
| `mt5-weekend.ps1` | The weekend pause, run every 10 minutes by the Journal |

`data/` is private and is not committed to git. Back it up (Settings → Backup & Restore) to keep your notes and history.

## Development

```bat
python -m pip install pytest httpx
python -m pytest tests
```

The server is FastAPI (`app/main.py`). Each terminal is read by its own worker process (`app/worker.py`), and the page is plain HTML, CSS and JavaScript in `app/static`.
