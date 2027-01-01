const filters = {
  range: "30",
  status: "all",
  account: localStorage.getItem("journal-account") || "all",
  q: "",
  day: "",
  tag: "",
  flags: new Set(), // the quick filters: nonote, unrated, wins, losses, bot, manual
};

const view = (() => {
  const now = new Date();
  const saved = (localStorage.getItem("journal-view") || "").split("-").map(Number);
  return saved.length === 2 && saved[0] >= 2000 && saved[0] <= 2100 && saved[1] >= 0 && saved[1] <= 11
    ? { year: saved[0], month: saved[1] } : { year: now.getFullYear(), month: now.getMonth() };
})();
let reviewPeriod = ["day","week","month","d90","year","custom"].includes(localStorage.getItem("journal-review-period")) ? localStorage.getItem("journal-review-period") : "month";
const INSIGHT_PERIODS = ["all", "day", "week", "month", "d90", "year", "custom"];
let insightPeriod = INSIGHT_PERIODS.includes(localStorage.getItem("journal-insights-period")) ? localStorage.getItem("journal-insights-period") : "all";
let chartModel = null;

function paint(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function chartInk() {
  return {
    gain: paint("--gain"),
    loss: paint("--loss"),
    muted: paint("--muted"),
    line: paint("--line"),
    growth: paint("--growth"),
    accent: paint("--brass"),
    flat: paint("--paper-2"),
  };
}

function modePreference() {
  return localStorage.getItem("journal-mode") === "light" ? "light" : "dark";
}

function syncThemeColor() {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", paint("--bg") || "#000000");
}

function syncAppearance() {
  if (!$("theme-grid")) return;
  const theme = document.documentElement.dataset.theme || "slate";
  const fontSelect = $("font-select");
  if (fontSelect) fontSelect.value = document.documentElement.dataset.font || "manrope";
  document.querySelectorAll("#mode-switch button").forEach((button) => {
    const on = button.dataset.mode === (document.documentElement.dataset.mode || "dark");
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", on ? "true" : "false");
    button.disabled = theme === "amoled" && button.dataset.mode === "light";
  });
  renderThemeGrid();
  syncEffects();
  syncThemeColor();
}

function setAppearance(theme, mode) {
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.mode = theme === "amoled" ? "dark" : mode;
  document.documentElement.dataset.font = savedFont() || "system";
  localStorage.setItem("journal-theme", theme);
  localStorage.setItem("journal-mode", mode);
  dashStamp = "";
  reviewStamp = "";
  syncAppearance();
  renderDashboard();
  renderReview();
  renderPortfolio();
}
// Font choice only restyles the page; the SVG charts inherit it, so nothing needs redrawing.
const FONT_CHOICES = ["manrope", "jakarta", "plex", "grotesk", "sora", "inter", "system"];
// Until a font is picked, every theme uses the device's own (Segoe UI on Windows, like the desktop widgets).
function savedFont() {
  let font = null;
  try { font = localStorage.getItem("journal-font"); } catch (error) {}
  return FONT_CHOICES.includes(font) ? font : null;
}
function setFont(font) {
  if (!FONT_CHOICES.includes(font)) font = "manrope";
  document.documentElement.dataset.font = font;
  try { localStorage.setItem("journal-font", font); } catch (error) {}
  syncAppearance();
}
let curveModel = null;
let reviewStamp = "";
let curveMode = localStorage.getItem("journal-cumulative-mode") === "percent" ? "percent" : "profit";

// Every amount belongs to one visibility group. The eye button on a page flips that page's groups,
// and Settings lets each group be flipped on its own.
const HIDE_KEYS = ["balance", "pnl", "calendar", "charts", "review", "trades", "insights", "watchlist", "portfolio"];
const HIDE_LABELS = {
  all: "all amounts",
  balance: "account balances",
  pnl: "closed profit totals",
  calendar: "calendar amounts",
  charts: "chart values",
  review: "review statistics",
  trades: "trade amounts",
  insights: "insight amounts",
  watchlist: "watchlist amounts",
  portfolio: "portfolio amounts",
};
const PAGE_KEYS = {
  overview: ["balance", "pnl", "calendar", "charts", "review"],
  log: ["trades", "pnl"], // Risk Today and the Day Journal show closed profit
  insights: ["insights"],
  watchlist: ["watchlist"],
  portfolio: ["portfolio"],
  settings: ["balance"],
};
const MASK = "••••••";
const EYE_ON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';

function loadHidden() {
  try {
    const saved = JSON.parse(localStorage.getItem("journal-hidden"));
    if (Array.isArray(saved)) return new Set(saved.filter((key) => HIDE_KEYS.includes(key)));
  } catch (error) {}
  // First run of this version: carry over the two older switches.
  const keys = new Set();
  if (localStorage.getItem("journal-hide-balances") === "1") keys.add("balance");
  if (localStorage.getItem("journal-hide-closed") === "1") ["pnl", "calendar", "charts"].forEach((key) => keys.add(key));
  return keys;
}
const hidden = loadHidden();

function isHidden(key) {
  return hidden.has(key);
}
function amount(key, value, currency) {
  return hidden.has(key) ? MASK : money(value, currency);
}

// Display currency. The Eastern Caribbean dollar is pegged at 2.70 XCD per US dollar,
// so amounts in USD (or US cents) convert with a fixed rate. The choice applies on every page.
const XCD_RATES = { USD: 2.7, USC: 0.027 };
let showXcd = localStorage.getItem("journal-currency") === "XCD";

// The account currency the current scope shares, or null when the scope mixes currencies.
function baseCurrency() {
  const set = new Set(scopedAccounts().map((account) => (account.currency || "USD").toUpperCase()));
  if (set.size === 0) return "USD";
  return set.size === 1 ? [...set][0] : null;
}
function xcdRate(currency) {
  const code = String(currency === undefined ? baseCurrency() || "" : currency || "USD").toUpperCase();
  return showXcd ? XCD_RATES[code] || 1 : 1;
}
function shownCurrency(currency) {
  const code = String(currency === undefined ? baseCurrency() || "" : currency || "USD").toUpperCase();
  return showXcd && XCD_RATES[code] ? "XCD" : code;
}
function setCurrency(xcd) {
  if (showXcd === xcd) return;
  showXcd = xcd;
  try { localStorage.setItem("journal-currency", xcd ? "XCD" : "base"); } catch (error) {}
  setHidden([], true);
}
function syncCurrencySwitch() {
  const base = baseCurrency();
  const groups = [$("currency-switch"), ...document.querySelectorAll("[data-currency-switch]")].filter(Boolean);
  for (const el of groups) {
    // The Portfolio switch is about US dollar amounts whatever the selected MetaTrader account is.
    const own = el.id === "currency-switch";
    const code = own ? base : "USD";
    const convertible = code && XCD_RATES[code];
    el.querySelector('[data-currency="base"]').textContent = code === "USC" ? "USD" : code || "Account";
    el.querySelectorAll("button[data-currency]").forEach((button) => {
      const on = (button.dataset.currency === "XCD") === showXcd;
      button.classList.toggle("on", on);
      button.setAttribute("aria-pressed", on ? "true" : "false");
    });
    el.title = convertible
      ? "Show amounts in Eastern Caribbean dollars (fixed rate 2.70 XCD = 1 USD)"
      : "XCD conversion is available for USD accounts only";
  }
}
function hiddenStamp() {
  return HIDE_KEYS.map((key) => (hidden.has(key) ? "1" : "0")).join("");
}
function setHidden(keys, on) {
  for (const key of keys) {
    if (on) hidden.add(key);
    else hidden.delete(key);
  }
  try { localStorage.setItem("journal-hidden", JSON.stringify([...hidden])); } catch (error) {}
  syncPrivacyControls();
  syncCurrencySwitch();
  dashStamp = "";
  tableStamp = "";
  reviewStamp = "";
  editorStamp = "";
  renderMetrics();
  renderTerminals();
  renderInsights();
  renderDashboard();
  renderTable();
  renderEditor();
  renderReview();
  renderWatchlist();
  renderPortfolio();
}
function togglePage(page) {
  const keys = PAGE_KEYS[page] || [];
  setHidden(keys, !keys.every((key) => hidden.has(key)));
  blurAmounts($(`page-${page}`));
}
function toggleKey(key) {
  if (key === "all") setHidden(HIDE_KEYS, !HIDE_KEYS.every((item) => hidden.has(item)));
  else setHidden([key], !hidden.has(key));
}
function syncPrivacyControls() {
  document.querySelectorAll("[data-eye-page]").forEach((button) => {
    const keys = PAGE_KEYS[button.dataset.eyePage] || [];
    const off = keys.length > 0 && keys.every((key) => hidden.has(key));
    const label = off ? "Show amounts" : "Hide amounts";
    button.setAttribute("aria-pressed", off ? "true" : "false");
    button.setAttribute("aria-label", `${label} on this page`);
    button.title = `${label} on this page`;
    button.innerHTML = off ? EYE_OFF : EYE_ON;
  });
  document.querySelectorAll("[data-hide-key]").forEach((button) => {
    const key = button.dataset.hideKey;
    const off = key === "all" ? HIDE_KEYS.every((item) => hidden.has(item)) : hidden.has(key);
    const label = `${off ? "Show" : "Hide"} ${HIDE_LABELS[key] || key}`;
    button.setAttribute("aria-pressed", off ? "true" : "false");
    button.setAttribute("aria-label", label);
    button.title = label;
    button.innerHTML = off ? EYE_OFF : EYE_ON;
  });
  const mode = $("cumulative-mode");
  if (mode) mode.value = curveMode;
}

// Live and demo accounts are two separate books. The page shows one at a time, and `state` holds only that one, so
// no total, chart or list can mix them. `everything` is the server's whole answer, for the few places that need both.
let everything = { terminals: [], accounts: [], trades: [], as_of: 0 };
let state = everything;
// Kept for this tab only: a fresh open of the app always starts on the live accounts.
let book = (() => { try { return sessionStorage.getItem("journal-book") === "demo" ? "demo" : "live"; } catch (error) { return "live"; } })();
const bookAccount = { live: filters.account, demo: localStorage.getItem("journal-demo-account") || "all" }; // the account last picked in each book
if (book === "demo") filters.account = bookAccount.demo;

function bookState(name) {
  const mine = (row) => Boolean(row.demo) === (name === "demo");
  return { ...everything, terminals: everything.terminals.filter(mine), accounts: everything.accounts.filter(mine), trades: everything.trades.filter(mine) };
}
function hasDemo() {
  return everything.accounts.some((account) => account.demo) || everything.terminals.some((terminal) => terminal.demo);
}
function saveBook() {
  try { sessionStorage.setItem("journal-book", book); } catch (error) {}
}
function setBook(name) {
  if (name === book) return;
  if (dirty) saveNote(); // it sends the note before the trade leaves the screen
  bookAccount[book] = filters.account;
  book = name;
  saveBook();
  state = bookState(book);
  filters.account = bookAccount[book];
  filters.day = "";
  filters.tag = "";
  setFlags([]);
  queueOpen = false;
  selectedKey = null;
  dirty = false;
  dashStamp = ""; tableStamp = ""; reviewStamp = "";
  renderBook();
}
function renderBook() {
  renderBookSwitch();
  renderStatus();
  renderAccountSwitch();
  syncCurrencySwitch();
  renderMetrics();
  renderTerminals();
  renderInsights();
  renderTable();
  renderEditor();
  renderDashboard();
  renderReview();
  renderWatchlist();
  renderFriday();
  renderKillCard();
  renderRiskSettings();
  renderServerLive();
}
function renderBookSwitch() {
  const demo = book === "demo";
  document.documentElement.dataset.book = book;
  $("book-switch").hidden = !hasDemo() || pageName() === "portfolio";
  document.querySelectorAll("#book-switch button").forEach((button) => {
    const on = button.dataset.book === book;
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", String(on));
  });
  const note = $("demo-note");
  note.hidden = !demo || ["portfolio", "news"].includes(pageName());
  const folders = state.terminals.map((terminal) => terminal.label).join(" or ");
  const one = state.accounts.find((account) => accountKey(account) === filters.account);
  const who = one ? [one.name, one.server].filter(Boolean).join(" · ") || String(one.login) : "Demo accounts";
  const text = state.accounts.length ? `${who} · not in your live figures`
    : `No demo account yet. Open ${demo && folders ? folders : "the demo terminal"} and log in, and it shows up here.`;
  if (note.textContent !== text) note.textContent = text;
}
let selectedKey = null;
let dirty = false;
let editSeq = 0; // goes up with every edit, so text typed while a save is under way still counts as unsaved
let noteWrites = 0; // goes up as a save starts and ends: a refresh that overlaps one may hold the older note
let noteSaving = 0; // saves under way
function markDirty() {
  dirty = true;
  editSeq += 1;
  $("save-state").textContent = "Unsaved";
}
let rating = null;
let editorStamp = "";
let tableStamp = "";
let dashStamp = "";

const $ = (id) => document.getElementById(id);

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch]));
}

function money(value, currency) {
  const n = Number(value || 0) * xcdRate(currency);
  const sign = n < 0 ? "−" : "";
  return sign + Math.abs(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function price(value) {
  if (value == null || value === "") return "—";
  const n = Number(value);
  const digits = Math.abs(n) >= 50 ? 3 : 5;
  return n.toFixed(digits);
}

function when(unix) {
  if (!unix) return "—";
  return new Date(unix * 1000).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function hold(trade) {
  const end = trade.close_time || Date.now() / 1000;
  const seconds = Math.max(0, end - trade.open_time);
  if (seconds < 90) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `${(seconds / 3600).toFixed(1)}h`;
  return `${(seconds / 86400).toFixed(1)}d`;
}

function tone(value) {
  return Number(value) > 0 ? "gain" : Number(value) < 0 ? "loss" : "";
}

function dayKey(unix) {
  const date = new Date(unix * 1000);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function accountKey(account) {
  return `${account.login}@${account.server}`;
}

function scopedAccounts() {
  if (filters.account === "all") return state.accounts;
  return state.accounts.filter((account) => accountKey(account) === filters.account);
}

// "Bots only": leave out manual trades (magic number 0, i.e. placed by hand) from stats, charts, calendar and insights.
let botsOnly = (() => { try { return localStorage.getItem("journal-bots-only") === "1"; } catch (error) { return false; } })();
function isBotTrade(trade) { return Number(trade.magic || 0) !== 0; }
function accountTrades(includeManual = false) {
  return state.trades.filter((trade) => {
    if (botsOnly && !includeManual && !isBotTrade(trade)) return false;
    if (filters.account === "all") return true;
    return `${trade.login}@${trade.server}` === filters.account;
  });
}
function syncBotsToggles() {
  document.querySelectorAll("[data-bots-toggle]").forEach((button) => button.setAttribute("aria-checked", String(botsOnly)));
}
function setBotsOnly(on) {
  botsOnly = !!on;
  try { localStorage.setItem("journal-bots-only", botsOnly ? "1" : "0"); } catch (error) {}
  syncBotsToggles();
  reviewStamp = ""; dashStamp = "";
  if (!state) return;
  renderMetrics(); renderInsights(); renderDashboard(); renderReview();
}

function filteredTrades() {
  const now = Date.now() / 1000;
  const window = Number(filters.range) * 86400;
  const query = filters.q.trim().toLowerCase();
  return state.trades.filter((trade) => {
    const stamp = trade.close_time || trade.open_time || 0;
    if (filters.day) {
      if (dayKey(stamp) !== filters.day) return false;
    } else if (filters.range !== "all" && now - stamp > window) return false;
    if (filters.status !== "all" && trade.status !== filters.status) return false;
    if (filters.account !== "all" && `${trade.login}@${trade.server}` !== filters.account) return false;
    if (!tagMatches(trade) || !flagsMatch(trade)) return false;
    if (!query) return true;
    const haystack = [trade.symbol, trade.comment, trade.note, trade.account, trade.magic, botName(trade.magic), trade.setup, ...(trade.mistakes || []), ...(trade.tags || [])]
      .join(" ")
      .toLowerCase();
    return haystack.includes(query);
  });
}

function renderStatus() {
  const live = state.terminals.filter((item) => item.connected).length;
  if (!state.terminals.length) {
    $("status").textContent = "No MetaTrader 5 terminals found";
    return;
  }
  const accounts = state.accounts.length;
  const el = $("status");
  const missing = missingTerminals();
  el.classList.toggle("status-warn", missing.length > 0);
  if (missing.length) {
    el.textContent = `\u26A0\uFE0E MetaTrader offline: ${missing.join(", ")}`;
    el.title = "These terminals were live before and the market is open. Open them, or check the weekend schedule.";
    return;
  }
  el.title = "";
  const saved = (state.accounts || []).filter((account) => account.live === false);
  const savedAt = Math.max(0, ...saved.map((account) => Number(account.seen_at) || 0));
  const savedText = savedAt ? ` · showing data saved ${new Date(savedAt * 1000).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}` : "";
  if (!live && !goldMarketOpen()) {
    el.textContent = `Market closed · MetaTrader paused for the weekend${savedText}`;
    return;
  }
  if (!live && saved.length) {
    el.textContent = `MetaTrader not connected${savedText}`;
    return;
  }
  el.textContent = live
    ? `${accounts} account${accounts === 1 ? "" : "s"} · ${live} terminal${live === 1 ? "" : "s"} live`
    : "Terminals found, waiting for a logged-in session";
}

// Gold trades from Sunday 6:00 PM to Friday 5:00 PM New York time (Windows and the browser handle daylight saving).
// The weekend schedule closes MetaTrader at 4:50 PM Friday and reopens it at 6:00 PM Sunday on the PC's clock. Gold opens at 6:00 PM New York; allow until 6:25 PM.
function goldMarketOpen(date = new Date()) {
  const ny = zonedParts(date, "America/New_York");
  const minutes = ny.hour * 60 + ny.minute;
  if (ny.weekday === "Sat") return false;
  if (ny.weekday === "Fri" && minutes >= 16 * 60 + 50) return false;
  if (ny.weekday === "Sun" && minutes < 18 * 60 + 25) return false;
  return true;
}
// Terminals that have been live before (the server remembers them with their account number), but are not now.
function missingTerminals() {
  // The server remembers every terminal it has seen logged in (path -> account number).
  const known = state.known_terminals || {};
  if (!goldMarketOpen()) return [];
  const live = new Set(state.terminals.filter((terminal) => terminal.connected).map((terminal) => terminal.path));
  const present = new Set(state.terminals.map((terminal) => terminal.path));
  // An account counts as offline only if none of its terminals is connected (a spare terminal may stay closed).
  const liveAccounts = new Set([...live].map((path) => known[path]).filter(Boolean));
  for (const terminal of state.terminals) if (terminal.connected && terminal.account) liveAccounts.add(String(terminal.account.login));
  return [...new Set(Object.keys(known).filter((path) => present.has(path) && !live.has(path)).map((path) => known[path]).filter((login) => !liveAccounts.has(String(login))))];
}

function renderMetrics() {
  const groups = new Map();
  for (const account of scopedAccounts()) {
    const currency = account.currency || "USD";
    const row = groups.get(currency) || { balance: 0, equity: 0, floating: 0 };
    row.balance += account.balance;
    row.equity += account.equity;
    row.floating += account.profit;
    groups.set(currency, row);
  }
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const startUnix = start.getTime() / 1000;
  let closedToday = 0, closedCount = 0;
  let openCount = 0, longs = 0;
  for (const trade of accountTrades()) {
    if (trade.status === "open") { openCount += 1; if (trade.side === "long") longs += 1; }
    if (trade.status === "closed" && trade.close_time >= startUnix) { closedToday += trade.net; closedCount += 1; }
  }
  const tiles = [];
  if (!groups.size) groups.set("", null);
  for (const [currency, row] of groups) {
    const unit = currency && shownCurrency(currency);
    const show = (value) => (row ? amount("balance", value, currency) : "—");
    tiles.push(
      { id: `equity-${currency}`, label: "Equity", value: row && row.equity, show, extra: unit, hero: true, spark: row && monthCurve(currency) },
      { id: `balance-${currency}`, label: "Balance", value: row && row.balance, show, extra: unit },
      { id: `floating-${currency}`, label: "Floating", value: row && row.floating, show, extra: unit, tone: row ? tone(row.floating) : "" },
    );
  }
  tiles.push({ id: "today", label: "Closed today", value: closedToday, show: (value) => amount("pnl", value), extra: `${showXcd ? `${shownCurrency()} · ` : ""}${closedCount} trade${closedCount === 1 ? "" : "s"}`, tone: tone(closedToday) });
  tiles.push({ id: "open", label: "Open trades", value: openCount, show: (value) => String(Math.round(value)), extra: openCount ? `${longs} long · ${openCount - longs} short` : "None running" });
  paintMetrics(tiles);
  renderCompare(startUnix);
  renderGlance(tiles);
  setMood(closedToday);
}

// The accounts side by side, best 30-day return first. Closed trades only. The
// return is measured against the balance 30 days ago plus deposits since, and the drawdown is the deepest drop of the
// balance below its high in those 30 days, so money put in or taken out counts as neither.
function compareRow(account, from, today) {
  const key = accountKey(account);
  const mine = (trade) => `${trade.login}@${trade.server}` === key && trade.status === "closed" && trade.close_time >= from;
  const sum = (rows) => rows.reduce((total, trade) => total + (Number(trade.net) || 0), 0);
  const trades = accountTrades().filter(mine);
  const flows = (account.cashflows || []).filter((flow) => flow.time >= from);
  const start = Number(account.balance || 0) - sum(accountTrades(true).filter(mine)) - flows.reduce((total, flow) => total + Number(flow.amount || 0), 0);
  const base = start + flows.reduce((total, flow) => total + Math.max(0, Number(flow.amount || 0)), 0);
  let balance = start, high = start, drop = 0;
  const events = [...trades.map((trade) => ({ time: trade.close_time, net: Number(trade.net) || 0 })), ...flows.map((flow) => ({ time: flow.time, flow: Number(flow.amount) || 0 }))];
  for (const event of events.sort((a, b) => a.time - b.time || (a.flow === undefined ? 1 : -1))) {
    if (event.flow !== undefined) { balance += event.flow; high += event.flow; continue; }
    balance += event.net;
    high = Math.max(high, balance);
    if (high > 0) drop = Math.max(drop, (high - balance) / high * 100);
  }
  const net = sum(trades);
  return {
    key, account, net, drop,
    count: trades.length,
    percent: base > 0.5 ? net / base * 100 : 0,
    wins: trades.length ? Math.round(trades.filter((trade) => trade.net > 0).length / trades.length * 100) : null,
    today: sum(trades.filter((trade) => trade.close_time >= today)),
  };
}
function renderCompare(today) {
  const card = $("compare-card");
  card.hidden = filters.account !== "all" || state.accounts.length < 2;
  if (card.hidden) return;
  const from = Date.now() / 1000 - 30 * 86400;
  const rows = state.accounts.map((account) => compareRow(account, from, today))
    .sort((a, b) => Number(b.count > 0) - Number(a.count > 0) || b.percent - a.percent);
  // Accounts that share a name (your own, usually) lead with their number instead.
  const names = state.accounts.map((account) => account.name);
  const named = (account) => account.name && names.filter((name) => name === account.name).length === 1;
  const other = (account) => (named(account) ? account.login : account.name);
  setHtml(card, `<div class="risk-head"><h2>Compare Accounts</h2><p class="sub">Last 30 days${botsOnly ? " · Bots only" : ""}. Best return first.</p></div>
    <div class="cmp-head" aria-hidden="true"><span>Account</span><span>Return</span><span>Balance</span><span>Closed today</span><span>Win rate</span><span>Max drawdown</span></div>
    <div class="cmp-rows">${rows.map(({ key, account, net, percent, drop, count, wins, today: day }) => `<button type="button" class="cmp-row" data-compare="${esc(key)}">
      <span class="cmp-name"><b>${esc(named(account) ? account.name : account.login)}</b><small>${other(account) ? `${esc(other(account))} · ` : ""}${count} trade${count === 1 ? "" : "s"}${account.live ? "" : " · offline"}</small></span>
      <span class="cmp-net"><b class="${count ? tone(net) : ""}">${count ? signedPct(percent) : "—"}</b><small>${esc(amount("pnl", net, account.currency))} ${esc(shownCurrency(account.currency))}</small></span>
      <span class="cmp-cell"><i>Balance</i>${esc(amount("balance", account.balance, account.currency))}</span>
      <span class="cmp-cell"><i>Today</i><em class="${hidden.has("pnl") ? "" : tone(day)}">${esc(amount("pnl", day, account.currency))}</em></span>
      <span class="cmp-cell"><i>Win rate</i>${wins === null ? "—" : `${wins}%`}</span>
      <span class="cmp-cell"><i>Drawdown</i>${count ? `${drop.toFixed(1)}%` : "—"}</span>
    </button>`).join("")}</div>`);
}

// The running result of the last 30 days (closed trades), for the line behind Equity. The percentage works like the
// calendar's: each day's result against that day's starting balance (plus deposits), compounded, so deposits and
// withdrawals never count as growth.
let equityUnit = localStorage.getItem("journal-equity-unit") === "pct" ? "pct" : "money";
function monthCurve(currency) {
  const from = Date.now() / 1000 - 30 * 86400;
  const accounts = scopedAccounts().filter((account) => (account.currency || "USD") === currency);
  const trades = accountTrades(true)
    .filter((trade) => trade.status === "closed" && trade.close_time >= from && (trade.currency || "USD") === currency)
    .map((trade) => ({ time: trade.close_time, net: Number(trade.net) || 0 }));
  const flows = accounts.flatMap((account) => account.cashflows || []).filter((flow) => flow.time >= from)
    .map((flow) => ({ time: flow.time, flow: Number(flow.amount) || 0, interest: isInterest(flow) }));
  const added = new Map(); // deposits per day
  for (const { time, flow, interest } of flows) if (flow > 0 && !interest) added.set(dayKey(time), (added.get(dayKey(time)) || 0) + flow);
  let balance = accounts.reduce((sum, account) => sum + Number(account.balance || 0), 0)
    - trades.reduce((sum, trade) => sum + trade.net, 0) - flows.reduce((sum, item) => sum + item.flow, 0);
  let total = 0, growth = 1, today = "", base = 0, dayNet = 0, before = 1;
  const points = [0], percents = [0];
  for (const event of [...trades, ...flows].sort((a, b) => a.time - b.time || (a.flow === undefined ? 1 : -1))) {
    const key = dayKey(event.time);
    if (key !== today) { today = key; base = balance + (added.get(key) || 0); dayNet = 0; before = growth; }
    if (event.flow !== undefined) { balance += event.flow; continue; }
    balance += event.net;
    total += event.net;
    dayNet += event.net;
    growth = before * (1 + (base > 0.5 ? dayNet / base : 0));
    points.push(total);
    percents.push((growth - 1) * 100);
  }
  return { currency, points, percents, total, percent: percents[percents.length - 1] };
}
function setEquityUnit(unit) {
  if (unit === equityUnit) return;
  equityUnit = unit;
  try { localStorage.setItem("journal-equity-unit", unit); } catch (error) {}
  renderMetrics();
  if (!motionOn()) return;
  document.querySelectorAll(".hero-spark").forEach((svg) => svg.animate([{ clipPath: "inset(0 100% 0 0)" }, { clipPath: "inset(0 0 0 0)" }], { duration: 700, easing: "cubic-bezier(0.3, 0, 0.2, 1)" }));
  document.querySelectorAll(".hero-month b").forEach(pop);
}
function sparkPath(points) {
  const low = Math.min(...points), span = Math.max(...points) - low || 1;
  return points.map((value, index) => `${index ? "L" : "M"}${((index / (points.length - 1)) * 300).toFixed(1)} ${(74 - ((value - low) / span) * 66).toFixed(1)}`).join(" ");
}

// The tiles stay in place between refreshes, so a hover or a rolling number isn't cut off every few seconds.
function paintMetrics(tiles) {
  const box = $("metrics");
  const stamp = tiles.map((tile) => tile.id).join("|");
  if (box.dataset.stamp !== stamp) {
    box.dataset.stamp = stamp;
    box.innerHTML = tiles.map((tile) => `<article class="metric${tile.hero ? " hero" : ""}" data-tile="${esc(tile.id)}"><span>${esc(tile.label)}</span><strong></strong><em></em>${tile.hero
      ? `<div class="mr-unit hero-unit" role="group" aria-label="Show the 30-day graph as" hidden><button type="button" class="seg" data-equity-unit="money" aria-label="Money">$</button><button type="button" class="seg" data-equity-unit="pct" aria-label="Percent">%</button></div><p class="hero-month" hidden><b></b> last 30 days</p><svg class="hero-spark" viewBox="0 0 300 80" preserveAspectRatio="none" aria-hidden="true" hidden><path class="area"/><path class="line" pathLength="1"/></svg>` : ""}</article>`).join("");
  }
  tiles.forEach((tile, index) => {
    const el = box.children[index];
    const strong = el.querySelector("strong");
    strong.className = tile.tone || "";
    if (!tile.id.startsWith("open")) flashMove(strong, tile.value);
    rollTo(strong, tile.value, tile.show);
    const unit = el.querySelector("em");
    unit.textContent = tile.extra || "";
    unit.hidden = !tile.extra;
    if (!tile.hero) return;
    const spark = tile.spark;
    const drawn = Boolean(spark && spark.points.length > 2);
    const svg = el.querySelector(".hero-spark"), note = el.querySelector(".hero-month");
    svg.toggleAttribute("hidden", !drawn);
    note.hidden = !drawn;
    el.querySelector(".hero-unit").hidden = !drawn;
    el.querySelectorAll("[data-equity-unit]").forEach((button) => {
      const on = button.dataset.equityUnit === equityUnit;
      button.classList.toggle("on", on);
      button.setAttribute("aria-pressed", String(on));
    });
    if (!drawn) return;
    const percent = equityUnit === "pct";
    const result = percent ? spark.percent : spark.total;
    const line = sparkPath(percent ? spark.percents : spark.points);
    if (svg.dataset.line !== line) {
      svg.dataset.line = line;
      svg.querySelector(".line").setAttribute("d", line);
      svg.querySelector(".area").setAttribute("d", `${line} L300 80 L0 80 Z`);
    }
    svg.dataset.dir = result < 0 ? "down" : "up";
    const figure = note.querySelector("b");
    figure.textContent = percent ? mrPct(spark.percent) : amount("pnl", spark.total, spark.currency);
    figure.className = tone(result);
  });
}

function instancesFor(account, terminals = state.terminals) {
  const matched = terminals.filter((terminal) => {
    const sameLogin = terminal.account && terminal.account.login === account.login && terminal.account.server === account.server;
    return sameLogin || (account.terminals || []).includes(terminal.label);
  });
  if (matched.length) return matched;
  return (account.terminals || []).map((label) => ({ label, connected: true }));
}

function renderTerminals() {
  const accounts = scopedAccounts();
  if (!accounts.length && !state.terminals.length) {
    $("settings-terminals").innerHTML = `<article class="terminal"><strong>No terminals</strong><p>Start MetaTrader 5 on this PC. The journal picks up every terminal64.exe.</p></article>`;
    return;
  }
  const cards = accounts.map((account) => {
    const instances = instancesFor(account);
    const live = instances.filter((instance) => instance.connected).length;
    const lines = instances.map((instance) => {
      return `<li class="${instance.connected ? "live" : "offline"}"><i class="dot"></i>${esc(instance.label)} · ${instance.connected ? "live" : "offline"}</li>`;
    }).join("");
    return `<article class="terminal ${live ? "on" : "off"}">
      <span class="meta">${live ? "Live" : "Offline"} · ${instances.length} terminal${instances.length === 1 ? "" : "s"}</span>
      <strong>${esc(account.name || "Account")}</strong>
      <p>${esc(account.login)} · ${esc(account.server)}</p>
      <p>${esc(amount("balance", account.equity, account.currency))} ${esc(shownCurrency(account.currency))} equity</p>
      <ul class="instances">${lines}</ul>
    </article>`;
  });
  if (filters.account === "all") {
    const attached = new Set(accounts.flatMap((account) => (account.terminals || [])));
    for (const terminal of state.terminals) {
      if (terminal.connected || attached.has(terminal.label)) continue;
      cards.push(`<article class="terminal off"><span class="meta"><i class="dot"></i>${esc(terminal.label)}</span><strong>Not connected</strong><p>${esc(terminal.error || "Waiting for a login")}</p></article>`);
    }
  }
  setHtml($("settings-terminals"), cards.join(""));
}

function allAccountsLabel() { return book === "demo" ? "All demo accounts" : "All accounts"; }
function renderAccountSwitch() {
  const el = $("account-switch");
  const keys = ["all", ...state.accounts.map(accountKey)];
  if (!keys.includes(filters.account)) filters.account = "all";
  const stamp = `${book}|${keys.join("|")}`;
  if (el.dataset.stamp !== stamp) {
    el.dataset.stamp = stamp;
    const buttons = [`<button type="button" class="switch-btn" data-account="all" aria-pressed="false" aria-label="${allAccountsLabel()}">All accounts</button>`]; // same short label in both books, so the row fits a phone
    for (const account of state.accounts) {
      const key = accountKey(account);
      const hint = [account.name, account.server].filter(Boolean).join(" · ");
      buttons.push(`<button type="button" class="switch-btn" data-account="${esc(key)}" aria-pressed="false" title="${esc(hint)}" aria-label="${esc(`Account ${account.login}${account.name ? ` (${account.name})` : ""}`)}">${esc(account.login)}</button>`);
    }
    el.innerHTML = buttons.join("");
  }
  el.querySelectorAll("button").forEach((button) => {
    const on = button.dataset.account === filters.account;
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", on ? "true" : "false");
  });
}

function pageName() {
  if (location.hash === "#portfolio" && me && !me.portfolio) return "overview";
  if (TRADE_LINK.test(location.hash)) return "log";
  return ["#log", "#watchlist", "#portfolio", "#insights", "#news", "#settings"].includes(location.hash) ? location.hash.slice(1) : "overview";
}

function showPage(name) {
  const log = name === "log";
  if (!log && dirty) saveNote();
  if (!log && dayDirty) saveDay();
  const settings = name === "settings";
  const insights = name === "insights";
  const watchlist = name === "watchlist";
  const portfolio = name === "portfolio";
  const newsPage = name === "news";
  $("page-overview").hidden = log || settings || insights || watchlist || portfolio || newsPage;
  $("page-news").hidden = !newsPage;
  if (newsPage) loadNews(false);
  $("page-log").hidden = !log;
  $("page-watchlist").hidden = !watchlist;
  $("page-portfolio").hidden = !portfolio;
  // Manual investments are separate from the MetaTrader accounts, so the account buttons do not apply.
  $("account-switch").hidden = portfolio;
  renderBookSwitch();
  $("page-insights").hidden = !insights;
  $("page-settings").hidden = !settings;
  document.querySelectorAll("#pages a, #settings-link").forEach((link) => {
    const on = link.getAttribute("href") === `#${name}`;
    link.classList.toggle("on", on);
    if (on) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  });
  if (log) {
    loadKill(true);
    loadRisk(false);
    renderRiskCard();
    renderReviewQueue();
    renderDayCard();
    renderTable();
    renderEditor();
  }
  if (insights) renderInsights();
  if (settings) { renderMe(); loadUsers(); loadNotifySettings(); loadNetwork(); loadTelegram(); loadFriday(true); loadRisk(true); loadBackupStatus(); }
  requestAnimationFrame(() => replayCharts($(`page-${name}`)));
  enterPage(name);
  if (settings) { renderTerminals(); renderBotNames(); }
  if (watchlist) startWatch();
  else stopWatch();
  if (portfolio) {
    renderPortfolio();
    // Opening the page is the only thing that looks prices up (no timer): load what is stored, then ask for fresh prices.
    loadPortfolio().then(() => refreshPortPrices(false));
  }
  if (!log && !settings && !insights && !watchlist && !portfolio) {
    dashStamp = "";
    renderDashboard();
  }
}

function applyAccount(key) {
  if (filters.account === key) return;
  filters.account = key;
  localStorage.setItem(book === "live" ? "journal-account" : "journal-demo-account", key);
  filters.day = "";
  dashStamp = "";
  tableStamp = "";
  renderBookSwitch();
  renderAccountSwitch();
  syncCurrencySwitch();
  renderMetrics();
  renderTerminals();
  renderInsights();
  renderDashboard();
  renderTable();
  renderReview();
}

// How many trades the filters leave, what they made together and how many of the closed ones won. Open trades count
// with their current result. Accounts in different currencies can't be added up, so then only the number shows.
function renderCount(trades) {
  const closed = trades.filter((trade) => trade.status === "closed");
  const currencies = new Set(trades.map((trade) => trade.currency || "USD"));
  const net = trades.reduce((sum, trade) => sum + (Number(trade.net) || 0), 0);
  const won = closed.length ? ` · ${Math.round(closed.filter((trade) => trade.net > 0).length / closed.length * 100)}% won` : "";
  const total = currencies.size === 1 ? `<b class="${isHidden("trades") ? "" : tone(net)}">${esc(amount("trades", net, [...currencies][0]))}</b>${won}` : "";
  setHtml($("count"), `<span>${trades.length} trade${trades.length === 1 ? "" : "s"}</span>${total ? `<span>${total}</span>` : ""}`);
}
function renderTable() {
  renderTagFilter();
  const scroller = $("table-scroll");
  const top = scroller.scrollTop;
  const trades = shownTrades();
  saveTradeView();
  syncTradeTools(trades);
  renderCount(trades);
  const showAccount = filters.account === "all";
  const stamp = `${hiddenStamp()}|${filters.account}|${selectedKey}|${trades.map((trade) => `${trade.key}:${trade.net}:${trade.status}:${trade.note}:${trade.rating}:${(trade.tags || []).length}:${trade.setup}:${(trade.mistakes || []).length}:${(trade.shots || []).length}:${botName(trade.magic)}`).join("|")}|${tradeSort.key}${tradeSort.dir}|${bulkMode}|${[...picked].join()}`;
  if (stamp === tableStamp && scroller.querySelector("tbody")) return;
  tableStamp = stamp;
  if (!trades.length) {
    scroller.innerHTML = `<p class="empty" style="padding:16px">No trades in this filter yet.</p>`;
    return;
  }
  const rows = trades.map((trade) => {
    const marked = trade.note || (trade.tags && trade.tags.length) || trade.rating || trade.setup || (trade.mistakes || []).length || (trade.shots || []).length ? `<span class="mark">●</span>` : "";
    const exit = trade.status === "open" ? `<span class="pill open">open</span>` : esc(trade.exit || "closed");
    const label = `${trade.account} ${trade.symbol} ${trade.side} ${amount("trades", trade.net, trade.currency)}`;
    return `<tr data-key="${esc(trade.key)}" class="${(bulkMode ? picked.has(trade.key) : trade.key === selectedKey) ? "selected" : ""}" tabindex="0" role="button" ${bulkMode ? `aria-pressed="${picked.has(trade.key)}"` : ""} aria-label="${esc(label)}">
      ${bulkMode ? `<td class="c-pick"><input type="checkbox" tabindex="-1" aria-hidden="true" ${picked.has(trade.key) ? "checked" : ""}></td>` : ""}
      <td class="c-when">${when(trade.close_time || trade.open_time)}</td>
      ${showAccount ? `<td class="c-acct">${esc(trade.account)}</td>` : ""}
      <td class="c-sym">${esc(trade.symbol)} ${marked}${botName(trade.magic) ? `<small class="bot-name">${esc(botName(trade.magic))}</small>` : ""}</td>
      <td class="c-side"><span class="pill ${trade.side === "short" ? "short" : ""}">${esc(trade.side)}</span></td>
      <td class="num c-vol">${trade.volume.toFixed(2)}</td>
      <td class="num c-in">${price(trade.open_price)}</td>
      <td class="num c-out">${price(trade.close_price)}</td>
      <td class="num c-hold">${hold(trade)}</td>
      <td class="num c-net ${tone(trade.net)}">${amount("trades", trade.net, trade.currency)}</td>
      <td class="c-exit">${exit}</td>
      <td class="c-more">${[when(trade.close_time || trade.open_time), showAccount ? esc(trade.account) : "", `${trade.volume.toFixed(2)} lots`, esc(botName(trade.magic))].filter(Boolean).join(" · ")}</td>
    </tr>`;
  }).join("");
  scroller.innerHTML = `<table>
    <thead><tr>${bulkMode ? "<th></th>" : ""}${tradeColumns(showAccount)}</tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
  scroller.scrollTop = top;
  scroller.querySelectorAll("tr[data-key]").forEach((row) => {
    row.addEventListener("click", () => pickTrade(row.dataset.key));
    row.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      pickTrade(row.dataset.key);
      const again = [...scroller.querySelectorAll("tr[data-key]")].find((item) => item.dataset.key === row.dataset.key);
      if (again) again.focus({ preventScroll: true });
    });
  });
}

function selectedTrade() {
  return state.trades.find((trade) => trade.key === selectedKey) || null;
}

function paintFacts(trade) {
  const rows = [
    ["Status", trade.status],
    ["Hold", hold(trade)],
    ["Volume", trade.volume.toFixed(2)],
    ["Bot", botLabel(trade.magic)],
    ["Entry", price(trade.open_price)],
    ["Exit", price(trade.close_price)],
    ["Realized", amount("trades", trade.realized, trade.currency)],
    ["Floating", amount("trades", trade.floating, trade.currency)],
    ["Commission", amount("trades", trade.commission, trade.currency)],
    ["Swap", amount("trades", trade.swap, trade.currency)],
    ["Net", amount("trades", trade.net, trade.currency) + (trade.currency ? ` ${shownCurrency(trade.currency)}` : "")],
    ["Exit reason", trade.exit || "—"],
    ["Stop loss", trade.sl ? price(trade.sl) : "—"],
    ["Take profit", trade.tp ? price(trade.tp) : "—"],
    ["First stop", trade.initial_sl ? price(trade.initial_sl) : "—"],
    ["First target", trade.initial_tp ? price(trade.initial_tp) : "—"],
    ["Initial risk", trade.risk ? amount("trades", trade.risk, trade.currency) : "—"],
    ["R-multiple", rText(trade.r)],
  ];
  const tones = { Net: tone(trade.net), "R-multiple": trade.r == null ? "" : tone(trade.r) };
  $("ed-facts").innerHTML = rows.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd class="${tones[label] || ""}">${esc(value)}</dd></div>`).join("");
  $("ed-risk-note").textContent = trade.risk ? "R is the net result divided by the initial risk (entry to first stop)."
    : trade.initial_sl ? "No R: the first stop didn’t limit a loss, or its value isn’t known yet." : "No R: no stop was recorded when this trade opened.";
}

function renderEditor() {
  const trade = selectedTrade();
  $("editor-empty").hidden = Boolean(trade);
  $("editor-form").hidden = !trade;
  $("review-next").hidden = !trade || !queueOpen;
  if (!trade) return;
  renderShots(trade);
  if (dirty) {
    paintFacts(trade);
    return;
  }
  const stamp = [hiddenStamp(), trade.key, trade.note, trade.rating, (trade.tags || []).join("|"), trade.net, trade.status, trade.close_price, trade.floating, trade.sl, trade.tp, trade.initial_sl, trade.initial_tp, trade.risk, trade.r, botName(trade.magic), trade.setup, (trade.mistakes || []).join("|"), choicesStamp()].join("~");
  if (stamp === editorStamp) return;
  editorStamp = stamp;
  rating = trade.rating || null;
  $("ed-kicker").textContent = `${trade.account} · ${trade.login}`;
  $("ed-title").textContent = `${trade.symbol} ${trade.side}`;
  $("ed-sub").textContent = trade.comment || "No entry comment";
  paintFacts(trade);
  $("tags").value = (trade.tags || []).join(", ");
  $("note").value = trade.note || "";
  setupPick = trade.setup || "";
  mistakePick = [...(trade.mistakes || [])];
  if (historyKey !== trade.key) closeHistory();
  $("save-state").textContent = "";
  renderStars();
  renderTagSuggest();
  renderChoices();
}

function renderStars() {
  $("stars").innerHTML = [1, 2, 3, 4, 5].map((value) => {
    return `<button type="button" data-star="${value}" class="${rating >= value ? "on" : ""}" aria-label="${value} star${value === 1 ? "" : "s"}" aria-pressed="${rating >= value}">${STAR}</button>`;
  }).join("");
  $("stars").querySelectorAll("button").forEach((button) => {
    button.addEventListener("click", () => {
      rateTrade(Number(button.dataset.star));
    });
  });
}

function rateTrade(value) {
  rating = rating === value ? null : value;
  markDirty();
  renderStars();
}

async function selectTrade(key) {
  if (dirty) await saveNote();
  if (dirty) return; // not saved: stay on that trade, so nothing typed is lost
  selectedKey = key;
  dirty = false;
  renderTable();
  renderEditor();
  if (isPhone()) openSheet();
}

async function saveNote() {
  const trade = selectedTrade();
  if (!trade) { dirty = false; return; }
  const seq = editSeq;
  const sentTags = $("tags").value;
  const body = {
    note: $("note").value,
    tags: sentTags.split(",").map((tag) => tag.trim()).filter(Boolean),
    rating,
    setup: setupPick,
    mistakes: mistakePick,
  };
  $("save-state").textContent = "Saving…";
  let saved = body;
  noteWrites += 1;
  noteSaving += 1;
  try {
    const response = await fetch(`/api/notes/${trade.login}/${trade.position_id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      keepalive: document.visibilityState === "hidden", // the page may be closing: let it finish anyway
    });
    if (!response.ok) throw new Error("Save failed");
    try { saved = await response.json(); } catch (error) {}
  } catch (error) {
    if (trade.key === selectedKey) $("save-state").textContent = "Save failed. Your text is still here.";
    else say(`The note on ${trade.symbol} could not be saved`, true);
    return;
  } finally { noteSaving -= 1; noteWrites += 1; }
  takeWriteUp(trade.key, saved); // as the server keeps it: tags in lower case, no repeats
  if (trade.key !== selectedKey) { renderTable(); renderReviewQueue(); return; }
  if (editSeq !== seq) { $("save-state").textContent = "Unsaved"; return; } // more was typed meanwhile
  if ($("tags").value === sentTags) $("tags").value = (saved.tags || []).join(", ");
  dirty = false;
  $("save-state").textContent = "Saved";
  pop($("save-state"));
  tagFilterStamp = "";
  renderTable();
  renderTagSuggest();
  renderReviewQueue();
  if (historyKey === trade.key) openHistory();
}

function isoDate(date) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function dayStamp(value, end) {
  const [year, month, day] = String(value).split("-").map(Number);
  if (!year || !month || !day) return null;
  const date = end ? new Date(year, month - 1, day, 23, 59, 59) : new Date(year, month - 1, day);
  return date.getTime() / 1000;
}

// Review and Insights each have their own period buttons and From / To fields ("review-from", "insights-from"...).
function ensureCustomDates(page = "review") {
  const today = new Date();
  const from = new Date();
  from.setDate(today.getDate() - 29);
  if (!$(`${page}-from`).value) $(`${page}-from`).value = isoDate(from);
  if (!$(`${page}-to`).value) $(`${page}-to`).value = isoDate(today);
}

function periodStart(period) {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  if (period === "week") start.setDate(start.getDate() - 6);
  if (period === "month") start.setDate(start.getDate() - 29);
  if (period === "d90") start.setDate(start.getDate() - 89);
  if (period === "year") start.setDate(start.getDate() - 364);
  return start.getTime() / 1000;
}

function periodBounds(period = reviewPeriod, page = "review") {
  const now = Date.now() / 1000;
  if (period !== "custom") return { start: periodStart(period), end: now };
  ensureCustomDates(page);
  let start = dayStamp($(`${page}-from`).value, false);
  let end = dayStamp($(`${page}-to`).value, true);
  if (start == null || end == null) return { start: periodStart("month"), end: now };
  if (start > end) {
    start = dayStamp($(`${page}-to`).value, false);
    end = dayStamp($(`${page}-from`).value, true);
  }
  return { start, end: Math.min(end, now) };
}

function periodLabel(period, page = "review") {
  if (period === "day") return "Today";
  if (period === "week") return "the past 7 days";
  if (period === "month") return "the past 30 days";
  if (period === "d90") return "the past 90 days";
  if (period === "year") return "the past year";
  const start = dayStamp($(`${page}-from`).value, false);
  const end = dayStamp($(`${page}-to`).value, false);
  if (start == null || end == null) return "a custom range";
  const format = { month: "short", day: "numeric", year: "numeric" };
  const from = new Date(Math.min(start, end) * 1000).toLocaleDateString(undefined, format);
  const to = new Date(Math.max(start, end) * 1000).toLocaleDateString(undefined, format);
  return `${from} – ${to}`;
}

function scopedCashflows(start) {
  const rows = [];
  for (const account of scopedAccounts()) {
    for (const flow of account.cashflows || []) {
      if (flow.time >= start) rows.push(flow);
    }
  }
  return rows;
}

function sampleStdev(values) {
  if (values.length < 2) return null;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

function signedPct(value) {
  if (value == null || Number.isNaN(value)) return "—";
  const sign = value > 0 ? "+" : value < 0 ? "−" : "";
  return `${sign}${Math.abs(value).toFixed(2)}%`;
}

function isInterest(flow) {
  const comment = String(flow.comment || "");
  if (/allint/i.test(comment)) return false;
  return /interest|dividend|tax/i.test(comment);
}

function buildCurve(trades, flows, startBalance, startTime) {
  const events = [
    ...trades.map((trade) => ({ time: trade.close_time, kind: "trade", amount: trade.net })),
    ...flows.map((flow) => ({ time: flow.time, kind: "flow", amount: flow.amount, comment: flow.comment })),
  ].sort((a, b) => a.time - b.time || (a.kind === "flow" ? -1 : 1));
  let equity = startBalance;
  let cash = 0;
  let deposits = Math.max(startBalance, 0);
  let hwm = Math.max(equity, 0);
  let minEquity = equity;
  let maxDd = 0;
  let maxDdMoney = 0;
  const points = [{ growth: 0, drawdown: 0, time: startTime, balance: startBalance, profit: 0 }];
  for (const event of events) {
    if (event.kind === "flow" && !isInterest(event)) {
      equity += event.amount;
      cash += event.amount;
      if (event.amount > 0) deposits += event.amount;
      hwm += event.amount;
      if (hwm < equity) hwm = equity;
    } else {
      equity += event.amount;
    }
    minEquity = Math.min(minEquity, equity);
    if (equity > hwm) hwm = equity;
    const profit = equity - startBalance - cash;
    const growth = deposits > 0.5 ? (profit / deposits) * 100 : 0;
    const ddMoney = Math.max(0, hwm - equity);
    const drawdown = hwm > 0.5 ? (ddMoney / hwm) * 100 : 0;
    maxDd = Math.max(maxDd, drawdown);
    maxDdMoney = Math.max(maxDdMoney, ddMoney);
    points.push({ growth, drawdown, time: event.time, balance: equity, profit, trade: event.kind === "trade" });
  }
  const last = points[points.length - 1];
  return {
    points,
    maxDd,
    maxDdMoney,
    endBalance: equity,
    absoluteDd: Math.max(0, Math.max(startBalance, 0) - minEquity),
    gain: last ? last.growth : 0,
    deposits,
  };
}

function myfxbookStats(trades, flows, curve) {
  const wins = trades.filter((trade) => trade.net > 0);
  const losses = trades.filter((trade) => trade.net < 0);
  const longs = trades.filter((trade) => trade.side === "long");
  const shorts = trades.filter((trade) => trade.side === "short");
  const grossProfit = wins.reduce((sum, trade) => sum + trade.net, 0);
  const grossLoss = Math.abs(losses.reduce((sum, trade) => sum + trade.net, 0));
  const net = trades.reduce((sum, trade) => sum + trade.net, 0);
  const decided = wins.length + losses.length;
  let streak = 0;
  let maxWins = 0;
  let maxLosses = 0;
  let runs = 0;
  let previous = "";
  for (const trade of trades) {
    if (trade.net === 0) continue;
    const side = trade.net > 0 ? "w" : "l";
    if (side !== previous) {
      runs += 1;
      previous = side;
      streak = 0;
    }
    streak += 1;
    if (side === "w") maxWins = Math.max(maxWins, streak);
    else maxLosses = Math.max(maxLosses, streak);
  }
  const winCount = wins.length;
  const lossCount = losses.length;
  let zScore = null;
  const total = winCount + lossCount;
  if (winCount > 0 && lossCount > 0 && total > 1) {
    const expected = (2 * winCount * lossCount) / total + 1;
    const variance = (2 * winCount * lossCount * (2 * winCount * lossCount - total)) / (total * total * (total - 1));
    if (variance > 0) zScore = (runs - expected) / Math.sqrt(variance);
  }
  let balance = Math.max(curve.deposits, 0) || 1;
  const returns = [];
  for (const trade of trades) {
    if (Math.abs(balance) > 0.5) returns.push(trade.net / balance);
    balance += trade.net;
  }
  const ahpr = returns.length ? returns.reduce((sum, value) => sum + (1 + value), 0) / returns.length : null;
  let ghpr = null;
  if (returns.length && returns.every((value) => 1 + value > 0)) {
    const logMean = returns.reduce((sum, value) => sum + Math.log(1 + value), 0) / returns.length;
    ghpr = Math.exp(logMean);
  }
  const daily = new Map();
  for (const trade of trades) {
    const key = dayKey(trade.close_time);
    daily.set(key, (daily.get(key) || 0) + trade.net);
  }
  const dailyReturns = [];
  let dayBalance = Math.max(curve.deposits, 1);
  for (const amount of daily.values()) {
    if (Math.abs(dayBalance) > 0.5) dailyReturns.push(amount / dayBalance);
    dayBalance += amount;
  }
  const dailyStdev = sampleStdev(dailyReturns);
  const dailyMean = dailyReturns.length ? dailyReturns.reduce((sum, value) => sum + value, 0) / dailyReturns.length : null;
  const sharpe = dailyStdev ? (dailyMean / dailyStdev) * Math.sqrt(252) : null;
  const deposits = flows.filter((flow) => flow.amount > 0 && !isInterest(flow)).reduce((sum, flow) => sum + flow.amount, 0);
  const withdrawals = flows.filter((flow) => flow.amount < 0 && !isInterest(flow)).reduce((sum, flow) => sum + flow.amount, 0);
  const interest = flows.filter((flow) => isInterest(flow)).reduce((sum, flow) => sum + flow.amount, 0);
  const holdSeconds = trades.length ? trades.reduce((sum, trade) => sum + Math.max(0, trade.close_time - trade.open_time), 0) / trades.length : 0;
  const gain = curve.deposits > 0.5 ? curve.gain : null;
  const best = trades.reduce((bestTrade, trade) => (bestTrade == null || trade.net > bestTrade.net ? trade : bestTrade), null);
  const worst = trades.reduce((worstTrade, trade) => (worstTrade == null || trade.net < worstTrade.net ? trade : worstTrade), null);
  return {
    gain,
    net,
    trades: trades.length,
    profitability: decided ? (wins.length / decided) * 100 : null,
    lots: trades.reduce((sum, trade) => sum + trade.volume, 0),
    commissions: trades.reduce((sum, trade) => sum + trade.commission, 0),
    swap: trades.reduce((sum, trade) => sum + trade.swap, 0),
    avgWin: wins.length ? grossProfit / wins.length : null,
    avgLoss: losses.length ? -grossLoss / losses.length : null,
    longs: longs.length,
    longsWon: longs.length ? (longs.filter((trade) => trade.net > 0).length / longs.length) * 100 : null,
    shorts: shorts.length,
    shortsWon: shorts.length ? (shorts.filter((trade) => trade.net > 0).length / shorts.length) * 100 : null,
    profitFactor: grossLoss ? grossProfit / grossLoss : (grossProfit > 0 ? Infinity : null),
    expectancy: trades.length ? net / trades.length : null,
    best,
    worst,
    maxWins,
    maxLosses,
    grossProfit,
    grossLoss,
    maxDd: curve.maxDd,
    maxDdMoney: curve.maxDdMoney,
    recovery: curve.maxDdMoney > 0 ? net / curve.maxDdMoney : null,
    stdev: sampleStdev(trades.map((trade) => trade.net)),
    sharpe,
    zScore,
    ahpr,
    ghpr,
    holdSeconds,
    deposits,
    withdrawals,
    interest,
  };
}

function fxRow(label, value, className = "") {
  return `<div class="fx-row"><span>${esc(label)}</span><strong class="${className}">${esc(value)}</strong></div>`;
}

function factorText(value) {
  if (value == null) return "—";
  if (!Number.isFinite(value)) return "∞";
  return value.toFixed(2);
}

function durationText(seconds) {
  if (!seconds) return "—";
  if (seconds < 90) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `${(seconds / 3600).toFixed(1)}h`;
  return `${(seconds / 86400).toFixed(1)}d`;
}

function chartWhen(unix) {
  return new Date(unix * 1000).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function smoothPath(coords) {
  if (!coords.length) return "";
  if (coords.length === 1) return `M${coords[0][0].toFixed(1)},${coords[0][1].toFixed(1)}`;
  let path = `M${coords[0][0].toFixed(1)},${coords[0][1].toFixed(1)}`;
  for (let i = 0; i < coords.length - 1; i++) {
    const p0 = coords[Math.max(0, i - 1)], p1 = coords[i], p2 = coords[i + 1], p3 = coords[Math.min(coords.length - 1, i + 2)];
    const c1x = p1[0] + (p2[0] - p0[0]) / 6, c1y = p1[1] + (p2[1] - p0[1]) / 6;
    const c2x = p2[0] - (p3[0] - p1[0]) / 6, c2y = p2[1] - (p3[1] - p1[1]) / 6;
    path += ` C${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
  }
  return path;
}

// ---- Review chart: Growth, Balance, Profit, Growth by trade, Drawdown ----
const REVIEW_VIEWS = {
  growth: { label: "Growth", title: "Growth" },
  balance: { label: "Balance", title: "Balance" },
  profit: { label: "Profit", title: "Profit" },
  trades: { label: "Growth by trade", title: "Growth by trade" },
  drawdown: { label: "Drawdown", title: "Drawdown" },
};
let reviewView = REVIEW_VIEWS[localStorage.getItem("journal-review-chart")] ? localStorage.getItem("journal-review-chart") : "growth";

// One point per day (the last value of the day; drawdown is the deepest of the day), with that day's lots.
// A view of two days or less keeps every trade instead.
function reviewSeries(curve, trades, start, end) {
  const points = curve.points;
  const lotsByDay = new Map();
  for (const trade of trades) lotsByDay.set(dayKey(trade.close_time), (lotsByDay.get(dayKey(trade.close_time)) || 0) + Number(trade.volume || 0));
  if (reviewView === "trades") {
    const list = [points[0], ...points.filter((point) => point.trade)];
    return list.map((point, index) => ({ ...point, x: index, lots: null, label: index ? `Trade ${index}` : "Start" }));
  }
  const fine = end - start <= 2 * 86400;
  if (fine) return points.map((point) => ({ ...point, x: point.time, lots: null, label: chartWhen(point.time) }));
  const days = new Map();
  for (const point of points) {
    const key = dayKey(point.time);
    const day = days.get(key);
    if (!day) days.set(key, { ...point, worst: point.drawdown });
    else days.set(key, { ...point, worst: Math.max(day.worst, point.drawdown) });
  }
  return [...days.entries()].map(([key, day]) => {
    const [y, m, d] = key.split("-").map(Number);
    const noon = new Date(y, m - 1, d, 12).getTime() / 1000;
    return { ...day, drawdown: day.worst, x: noon, lots: lotsByDay.get(key) || 0,
      label: new Date(noon * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) };
  });
}

function reviewValue(point) {
  if (reviewView === "balance") return point.balance;
  if (reviewView === "profit") return point.profit;
  if (reviewView === "drawdown") return -point.drawdown;
  return point.growth;
}
function reviewText(value) {
  return reviewView === "balance" ? amount("review", value) : reviewView === "profit" ? (hidden.has("review") ? MASK : (value > 0 ? "+" : "") + money(value)) : signedPct(value);
}
function reviewAxis(value, step) {
  if (reviewView !== "balance" && reviewView !== "profit") return axisTick(value, step, true);
  if (hidden.has("review")) return "•••";
  const shown = value * xcdRate();
  const size = Math.abs(shown);
  const body = size >= 10000 ? `${(size / 1000).toFixed(size >= 100000 ? 0 : 1)}k` : size.toFixed(step * xcdRate() < 1 ? 1 : 0);
  return (shown < 0 ? "−" : reviewView === "profit" && shown > 0 ? "+" : "") + body;
}

// A smooth line that never bends above or below its points (monotone cubic), even when points are far apart.
function monotonePath(points) {
  const n = points.length;
  if (n < 3) return points.map((point, i) => `${i ? "L" : "M"}${point[0].toFixed(1)},${point[1].toFixed(1)}`).join(" ");
  const dx = [], slope = [];
  for (let i = 0; i < n - 1; i++) {
    dx.push(Math.max(points[i + 1][0] - points[i][0], 1e-6));
    slope.push((points[i + 1][1] - points[i][1]) / dx[i]);
  }
  const tangent = [slope[0]];
  for (let i = 1; i < n - 1; i++) tangent.push(slope[i - 1] * slope[i] <= 0 ? 0 : (3 * (dx[i - 1] + dx[i])) / ((2 * dx[i] + dx[i - 1]) / slope[i - 1] + (dx[i] + 2 * dx[i - 1]) / slope[i]));
  tangent.push(slope[n - 2]);
  let path = `M${points[0][0].toFixed(1)},${points[0][1].toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const third = dx[i] / 3;
    path += ` C${(points[i][0] + third).toFixed(1)},${(points[i][1] + tangent[i] * third).toFixed(1)} ${(points[i + 1][0] - third).toFixed(1)},${(points[i + 1][1] - tangent[i + 1] * third).toFixed(1)} ${points[i + 1][0].toFixed(1)},${points[i + 1][1].toFixed(1)}`;
  }
  return path;
}

function growthChart(curve, trades, start, end) {
  chartModel = null;
  const series = reviewSeries(curve, trades, start, end);
  const headline = $("review-headline");
  const finalPoint = curve.points[curve.points.length - 1];
  const head = finalPoint ? (reviewView === "drawdown" ? -curve.maxDd : reviewView === "trades" ? finalPoint.growth : reviewValue(finalPoint)) : 0;
  $("review-view-label").textContent = REVIEW_VIEWS[reviewView].title;
  countTo(headline, head, (value) => (reviewView === "balance" ? amount("review", value) : reviewText(value)), reviewView);
  headline.className = "review-headline " + (reviewView === "balance" ? "" : tone(head));
  if (series.length < 2) return `<p class="sub">This view needs at least one closed trade before it can be drawn.</p>`;

  // Drawn at the size it is shown, so text stays readable on a phone.
  const box = $("growth-chart").clientWidth || 760;
  const width = Math.max(300, Math.round(box)), height = width < 560 ? 230 : 280;
  const padL = width < 560 ? 46 : 58, padR = 10, padT = 14, padB = 26;
  const values = series.map(reviewValue);
  const drawdown = reviewView === "drawdown";
  const lo = Math.min(drawdown ? 0 : values[0], ...values), hi = Math.max(drawdown ? 0 : values[0], ...values);
  const span = Math.max(hi - lo, reviewView === "balance" || reviewView === "profit" ? 1 : 0.5);
  const { min, max, step, ticks } = niceScale(drawdown ? lo - span * 0.08 : lo - span * 0.06, drawdown ? 0 : hi + span * 0.06);
  const x0 = series[0].x, x1 = series[series.length - 1].x;
  const x = (value) => padL + ((value - x0) / Math.max(x1 - x0, 1e-9)) * (width - padL - padR);
  const y = (value) => padT + (1 - (value - min) / (max - min)) * (height - padT - padB);
  const ink = chartInk();
  const colour = drawdown ? ink.loss : reviewView === "trades" ? ink.accent : head < 0 ? ink.loss : ink.gain;
  $("review-legend").style.setProperty("--line-tone", colour);
  const grid = ticks.map((tick) => `<line x1="${padL}" x2="${width - padR}" y1="${y(tick).toFixed(1)}" y2="${y(tick).toFixed(1)}" stroke="${ink.line}" stroke-width="1"></line>
      <text x="${padL - 8}" y="${(y(tick) + 4).toFixed(1)}" text-anchor="end" fill="${ink.muted}" font-size="11">${esc(reviewAxis(tick, step))}</text>`).join("");
  // date (or trade number) labels
  // evenly spaced labels, dropping any that would sit too close to the one before (the last always stays)
  const wanted = width < 560 ? 4 : 6, gap = width < 560 ? 62 : 70;
  const marks = [];
  for (let k = wanted - 1; k >= 0; k--) {
    const i = Math.round((k / (wanted - 1)) * (series.length - 1));
    if (!marks.length || x(series[marks[marks.length - 1]].x) - x(series[i].x) >= gap) marks.push(i);
  }
  marks.reverse();
  const xLabels = marks.map((i) => {
    const point = series[i];
    const text = reviewView === "trades" ? String(point.x)
      : end - start <= 2 * 86400 ? new Date(point.x * 1000).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
      : new Date(point.x * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" });
    const anchor = i === 0 ? "start" : i === series.length - 1 ? "end" : "middle";
    return `<text x="${x(point.x).toFixed(1)}" y="${height - 8}" text-anchor="${anchor}" fill="${ink.muted}" font-size="10">${esc(text)}</text>`;
  }).join("");
  // daily volume, faint along the bottom (not drawn on the drawdown and by-trade views)
  let volume = "";
  if (!drawdown && reviewView !== "trades" && series.some((point) => point.lots)) {
    const most = Math.max(...series.map((point) => point.lots || 0));
    const room = (height - padT - padB) * 0.24;
    const barW = Math.max(2, Math.min(14, ((width - padL - padR) / series.length) * 0.55));
    volume = series.filter((point) => point.lots).map((point) => {
      const h = Math.max(2, (point.lots / most) * room);
      return `<rect class="bar up" x="${(x(point.x) - barW / 2).toFixed(1)}" y="${(height - padB - h).toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5" fill="${colour}" opacity="0.22"></rect>`;
    }).join("");
  }
  let body;
  if (drawdown) {
    const barW = Math.max(2, Math.min(16, ((width - padL - padR) / series.length) * 0.6));
    body = series.filter((point) => point.drawdown > 0.0001).map((point) => {
      const top = y(0), bottom = y(-point.drawdown);
      return `<rect class="bar down" x="${(x(point.x) - barW / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, bottom - top).toFixed(1)}" rx="1.5" fill="${colour}" opacity="0.85"></rect>`;
    }).join("");
  } else {
    const coords = series.map((point, i) => [x(point.x), y(values[i])]);
    const line = monotonePath(coords);
    const base = y(Math.max(min, Math.min(max, reviewView === "balance" ? min : 0)));
    const area = `${line} L${coords[coords.length - 1][0].toFixed(1)},${base.toFixed(1)} L${coords[0][0].toFixed(1)},${base.toFixed(1)} Z`;
    body = `<defs><linearGradient id="review-fill" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${colour}" stop-opacity="0.38"></stop><stop offset="100%" stop-color="${colour}" stop-opacity="0.02"></stop></linearGradient></defs>
      <path class="area" d="${area}" fill="url(#review-fill)"></path>
      <path class="line" pathLength="1" d="${line}" fill="none" stroke="${colour}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"></path>`;
  }
  const zero = reviewView === "balance" || drawdown ? "" : `<line x1="${padL}" x2="${width - padR}" y1="${y(0).toFixed(1)}" y2="${y(0).toFixed(1)}" stroke="${ink.muted}" stroke-opacity="0.6" stroke-dasharray="4 3"></line>`;
  chartModel = { width, padL, padR, xs: series.map((point) => x(point.x)), ys: values.map((value) => y(value)), series, values };
  return `<svg class="chart growth-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(REVIEW_VIEWS[reviewView].title)} chart">
    ${grid}${zero}${volume}${body}${xLabels}
    <line id="chart-guide" visibility="hidden" stroke="${ink.muted}" stroke-width="1" stroke-dasharray="3 3" y1="${padT}" y2="${height - padB}"></line>
    <circle id="chart-dot" visibility="hidden" r="4.5" fill="${colour}" stroke="${ink.flat}" stroke-width="2"></circle>
  </svg>`;
}

function syncReviewViews() {
  document.querySelectorAll("#review-views button").forEach((button) => {
    const on = button.dataset.view === reviewView;
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", on ? "true" : "false");
  });
  const legend = $("review-legend");
  if (legend) legend.hidden = reviewView === "drawdown" || reviewView === "trades";
  const { start, end } = periodBounds();
  const fine = end - start <= 2 * 86400;
  const lineText = $("review-legend-line"), barText = $("review-legend-bar");
  if (lineText) lineText.textContent = fine ? "Value after each trade" : "End-of-day value";
  if (barText) barText.hidden = fine;
}

function chartPointer(event) {
  return (event.touches && event.touches[0]) || event;
}

function onChartMove(event) {
  const tip = $("chart-tip");
  const svg = event.currentTarget.querySelector("svg");
  const pointer = chartPointer(event);
  if (!svg || !chartModel || chartModel.series.length < 2 || pointer.clientX == null) {
    tip.hidden = true;
    return;
  }
  const rect = svg.getBoundingClientRect();
  const viewX = ((pointer.clientX - rect.left) / rect.width) * chartModel.width;
  let index = 0;
  chartModel.xs.forEach((value, i) => { if (Math.abs(value - viewX) < Math.abs(chartModel.xs[index] - viewX)) index = i; });
  const point = chartModel.series[index];
  const x = chartModel.xs[index];
  const guide = svg.querySelector("#chart-guide");
  guide.setAttribute("x1", x.toFixed(1));
  guide.setAttribute("x2", x.toFixed(1));
  guide.setAttribute("visibility", "visible");
  const dot = svg.querySelector("#chart-dot");
  dot.setAttribute("cx", x.toFixed(1));
  dot.setAttribute("cy", chartModel.ys[index].toFixed(1));
  dot.setAttribute("visibility", reviewView === "drawdown" ? "hidden" : "visible");
  const rows = [`<strong>${esc(point.label)}</strong>`];
  if (reviewView === "drawdown") rows.push(`<span>Drawdown ${esc(signedPct(-point.drawdown))}</span>`);
  else {
    rows.push(`<span>Growth ${esc(signedPct(point.growth))}</span>`);
    rows.push(`<span>Balance ${esc(amount("review", point.balance))}</span>`);
    rows.push(`<span>Profit ${esc(hidden.has("review") ? MASK : (point.profit > 0 ? "+" : "") + money(point.profit))}</span>`);
    if (point.drawdown > 0.0001) rows.push(`<span>Drawdown ${esc(signedPct(-point.drawdown))}</span>`);
  }
  if (point.lots) rows.push(`<span>Volume ${esc(point.lots.toFixed(2))} lots</span>`);
  tip.hidden = false;
  tip.innerHTML = rows.join("");
  const wrap = event.currentTarget.parentElement.getBoundingClientRect();
  let left = pointer.clientX - wrap.left + 14;
  const top = pointer.clientY - wrap.top - 28;
  if (left + tip.offsetWidth > wrap.width) left = Math.max(8, left - tip.offsetWidth - 28);
  tip.style.left = `${left}px`;
  tip.style.top = `${Math.max(4, top)}px`;
}

function hideChartTip() {
  $("chart-tip").hidden = true;
  const guide = document.querySelector("#chart-guide");
  if (guide) guide.setAttribute("visibility", "hidden");
  const dot = document.querySelector("#chart-dot");
  if (dot) dot.setAttribute("visibility", "hidden");
}

function renderReview() {
  document.querySelectorAll("#review-period button").forEach((button) => {
    const on = button.dataset.period === reviewPeriod;
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", on ? "true" : "false");
  });
  $("custom-period").hidden = reviewPeriod !== "custom";
  const chosen = state.accounts.find((account) => accountKey(account) === filters.account);
  const who = chosen ? chosen.name : allAccountsLabel();
  $("review-note").textContent = `${who} · ${periodLabel(reviewPeriod)}${botsOnly ? " · Bots only" : ""}. Gain excludes deposits. Drawdown is the drop from the high of this view.`;
  const { start, end } = periodBounds();
  const closedSince = accountTrades().filter((trade) => trade.status === "closed" && trade.close_time >= start);
  const flowsSince = scopedCashflows(start);
  const trades = closedSince.filter((trade) => trade.close_time <= end).sort((a, b) => a.close_time - b.close_time);
  const flows = flowsSince.filter((flow) => flow.time <= end);
  const balance = scopedAccounts().reduce((sum, account) => sum + account.balance, 0);
  const equity = scopedAccounts().reduce((sum, account) => sum + account.equity, 0);
  const flowNet = flowsSince.reduce((sum, flow) => sum + flow.amount, 0);
  // The starting balance comes from every trade (manual too), so "Bots only" measures the bots against the real balance.
  const tradingNet = accountTrades(true).filter((trade) => trade.status === "closed" && trade.close_time >= start).reduce((sum, trade) => sum + trade.net, 0);
  const startBalance = balance - tradingNet - flowNet;
  const stamp = [
    reviewPeriod,
    reviewView,
    start.toFixed(0),
    end.toFixed(0),
    filters.account,
    botsOnly,
    balance.toFixed(2),
    hiddenStamp(),
    trades.map((trade) => `${trade.key}:${trade.net.toFixed(2)}:${botName(trade.magic)}`).join(","),
    flows.map((flow) => `${flow.time}:${flow.amount.toFixed(2)}`).join(","),
  ].join("|");
  if (stamp === reviewStamp && $("growth-chart").childElementCount) return;
  reviewStamp = stamp;
  const curve = buildCurve(trades, flows, startBalance, start);
  const stats = myfxbookStats(trades, flows, curve);
  const R = (value) => amount("review", value);
  const B = (value) => amount("balance", value);
  const won = (count, rate) => (count ? `${count} (${rate == null ? "—" : `${rate.toFixed(0)}%`} won)` : "—");
  syncReviewViews();
  paintChart($("growth-chart"), growthChart(curve, trades, start, end));
  $("review-stats").innerHTML = [
    `<div class="fx-label">Summary</div>`,
    fxRow("Gain", signedPct(stats.gain), tone(stats.gain)),
    fxRow("Profit", R(stats.net), tone(stats.net)),
    fxRow("Balance", B(balance)),
    fxRow("Equity", B(equity), tone(equity - balance)),
    fxRow("Deposits", B(stats.deposits)),
    fxRow("Withdrawals", B(stats.withdrawals), tone(stats.withdrawals)),
    fxRow("Interest", B(stats.interest), tone(stats.interest)),
    `<div class="fx-label">Drawdown</div>`,
    fxRow("Max drawdown", signedPct(-stats.maxDd), stats.maxDd ? "loss" : ""),
    fxRow(showXcd && xcdRate() !== 1 ? "Max drawdown XCD" : "Max drawdown $", R(-stats.maxDdMoney), stats.maxDdMoney ? "loss" : ""),
    fxRow("Recovery factor", factorText(stats.recovery)),
    fxRow("Absolute drawdown", R(curve.absoluteDd), curve.absoluteDd ? "loss" : ""),
    `<div class="fx-label">Trades</div>`,
    fxRow("Trades", String(stats.trades)),
    fxRow("Profitability", stats.profitability == null ? "—" : `${stats.profitability.toFixed(1)}%`),
    fxRow("Lots", stats.lots.toFixed(2)),
    fxRow("Commissions", R(stats.commissions), tone(stats.commissions)),
    fxRow("Swap", R(stats.swap), tone(stats.swap)),
    fxRow("Gross profit", R(stats.grossProfit), "gain"),
    fxRow("Gross loss", R(-stats.grossLoss), stats.grossLoss ? "loss" : ""),
    fxRow("Profit factor", factorText(stats.profitFactor)),
    fxRow("Expected payoff", stats.expectancy == null ? "—" : R(stats.expectancy), tone(stats.expectancy)),
    fxRow("Average win", stats.avgWin == null ? "—" : R(stats.avgWin), "gain"),
    fxRow("Average loss", stats.avgLoss == null ? "—" : R(stats.avgLoss), "loss"),
    fxRow("Longs won", won(stats.longs, stats.longsWon)),
    fxRow("Shorts won", won(stats.shorts, stats.shortsWon)),
    fxRow("Best trade", stats.best ? `${stats.best.symbol} ${R(stats.best.net)}` : "—", "gain"),
    fxRow("Worst trade", stats.worst ? `${stats.worst.symbol} ${R(stats.worst.net)}` : "—", "loss"),
    fxRow("Max consecutive wins", String(stats.maxWins)),
    fxRow("Max consecutive losses", String(stats.maxLosses)),
    fxRow("Average trade length", durationText(stats.holdSeconds)),
    `<div class="fx-label">Ratios</div>`,
    fxRow("Standard deviation", stats.stdev == null ? "—" : R(stats.stdev)),
    fxRow("Sharpe ratio", stats.sharpe == null ? "—" : stats.sharpe.toFixed(2), tone(stats.sharpe)),
    fxRow("Z-score", stats.zScore == null ? "—" : stats.zScore.toFixed(2)),
    fxRow("AHPR", stats.ahpr == null ? "—" : stats.ahpr.toFixed(4)),
    fxRow("GHPR", stats.ghpr == null ? "—" : stats.ghpr.toFixed(4)),
  ].join("");
  $("by-symbol").innerHTML = breakdown(trades, (trade) => trade.symbol);
  $("by-magic").innerHTML = breakdown(trades, (trade) => botLabel(trade.magic));
}

function monthDays() {
  const totals = new Map();
  for (const trade of accountTrades()) {
    if (trade.status !== "closed" || !trade.close_time) continue;
    const key = dayKey(trade.close_time);
    const row = totals.get(key) || { net: 0, count: 0 };
    row.net += trade.net;
    row.count += 1;
    totals.set(key, row);
  }
  const count = new Date(view.year, view.month + 1, 0).getDate();
  const days = [];
  for (let day = 1; day <= count; day += 1) {
    const key = `${view.year}-${String(view.month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const row = totals.get(key) || { net: 0, count: 0 };
    days.push({ day, key, net: row.net, count: row.count });
  }
  return days;
}

// ---- Monthly returns: Table, Chart, Calendar and Summary views of closed results, in % or $ ----
const MR_VIEWS = ["table", "chart", "calendar", "summary"];
let mrView = MR_VIEWS.includes(localStorage.getItem("journal-mr-view")) ? localStorage.getItem("journal-mr-view") : "calendar";
let mrUnit = localStorage.getItem("journal-mr-unit") === "money" ? "money" : "pct";
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// Each day's closed result for the selected account(s): net, trades, wins, lots, and its return, which is the day's
// profit over the balance at the start of the day plus that day's deposits. Weeks, months and years compound the days,
// so deposits and withdrawals do not count as gains or losses.
function dailyReturns() {
  const trades = accountTrades(true).filter((trade) => trade.status === "closed" && trade.close_time);
  const flows = scopedCashflows(0);
  const balanceNow = scopedAccounts().reduce((sum, account) => sum + Number(account.balance || 0), 0);
  let balance = balanceNow - trades.reduce((sum, trade) => sum + trade.net, 0) - flows.reduce((sum, flow) => sum + flow.amount, 0);
  const events = [
    ...trades.map((trade) => ({ time: trade.close_time, trade })),
    ...flows.map((flow) => ({ time: flow.time, flow })),
  ].sort((a, b) => a.time - b.time || (a.flow ? -1 : 1));
  const days = new Map();
  for (const event of events) {
    if (event.trade && botsOnly && !isBotTrade(event.trade)) { balance += event.trade.net; continue; } // manual: moves the balance only
    const key = dayKey(event.time);
    let day = days.get(key);
    if (!day) {
      day = { key, start: balance, added: 0, net: 0, count: 0, wins: 0, lots: 0 };
      days.set(key, day);
    }
    if (event.flow && !isInterest(event.flow)) {
      if (event.flow.amount > 0) day.added += event.flow.amount;
      balance += event.flow.amount;
    } else if (event.flow) {
      day.net += event.flow.amount; // interest and dividends are earnings
      balance += event.flow.amount;
    } else {
      const trade = event.trade;
      day.net += trade.net;
      day.count += 1;
      if (trade.net > 0) day.wins += 1;
      day.lots += Number(trade.volume || 0);
      balance += trade.net;
    }
  }
  for (const day of days.values()) {
    const base = day.start + day.added;
    day.ret = base > 0.5 ? day.net / base : 0;
  }
  return days;
}
// Totals over a set of days: net, compounded return, trades, wins, lots, traded days.
function mrTotal(list) {
  let growth = 1, net = 0, count = 0, wins = 0, lots = 0, traded = 0;
  for (const day of list) {
    growth *= 1 + day.ret;
    net += day.net;
    count += day.count;
    wins += day.wins;
    lots += day.lots;
    if (day.count) traded += 1;
  }
  return { pct: (growth - 1) * 100, net, count, wins, lots, traded, active: list.some((day) => day.count || Math.abs(day.net) > 0.0001) };
}
// A percentage that rounds to zero shows as 0.00% (never -0.00%).
function mrPct(value) {
  return Math.abs(value) < 0.005 ? "0.00%" : signedPct(value);
}
function mrText(total, unit = mrUnit) {
  if (!total || !total.active) return "–";
  if (unit === "money") return isHidden("calendar") ? MASK : `${total.net > 0 ? "+" : ""}${money(total.net)}`;
  return mrPct(total.pct);
}
function mrTone(total) {
  if (!total || !total.active) return "";
  const value = mrUnit === "money" ? total.net : total.pct;
  return Math.abs(value) < (mrUnit === "money" ? 0.005 : 0.005) ? "" : tone(value);
}
function mrMonths(days) {
  const months = new Map();
  for (const day of days.values()) {
    const key = day.key.slice(0, 7);
    if (!months.has(key)) months.set(key, []);
    months.get(key).push(day);
  }
  return months;
}

function mrTable(days) {
  const months = mrMonths(days);
  const years = [...new Set([...months.keys()].map((key) => key.slice(0, 4)))].sort().reverse();
  const thisYear = String(new Date().getFullYear());
  if (!years.includes(thisYear)) years.unshift(thisYear);
  const rows = years.map((year) => {
    const cells = MONTH_SHORT.map((name, index) => {
      const key = `${year}-${String(index + 1).padStart(2, "0")}`;
      const total = mrTotal(months.get(key) || []);
      return { key, name, total };
    });
    const yearTotal = mrTotal([...days.values()].filter((day) => day.key.startsWith(year)));
    return { year, cells, yearTotal };
  });
  const all = mrTotal([...days.values()]);
  const desktop = `<div class="mr-table-wrap"><table class="mr-table">
    <thead><tr><th>Year</th>${MONTH_SHORT.map((name) => `<th>${name}</th>`).join("")}<th class="mr-total-col">Total</th></tr></thead>
    <tbody>${rows.map((row) => `<tr><th scope="row">${row.year}</th>${row.cells.map((cell) => `<td><button type="button" class="mr-cell ${mrTone(cell.total)}" data-mr-month="${cell.key}" ${cell.total.active ? "" : "disabled"} aria-label="${esc(`${cell.name} ${row.year}: ${mrText(cell.total)}`)}">${esc(mrText(cell.total))}</button></td>`).join("")}<td class="mr-total-col ${mrTone(row.yearTotal)}">${esc(mrText(row.yearTotal))}</td></tr>`).join("")}</tbody>
    <tfoot><tr><th scope="row">Total</th><td colspan="12"></td><td class="mr-total-col mr-grand ${mrTone(all)}">${esc(mrText(all))}</td></tr></tfoot>
  </table></div>`;
  const phone = `<div class="mr-years">${rows.map((row, index) => `<details class="mr-year"${index === 0 ? " open" : ""}>
      <summary><span class="mr-year-name">${row.year}</span><span class="mr-year-total ${mrTone(row.yearTotal)}">${esc(mrText(row.yearTotal))}</span><i class="mr-chev" aria-hidden="true"></i></summary>
      <div class="mr-grid">${row.cells.map((cell) => `<button type="button" class="mr-tile ${mrTone(cell.total)}" data-mr-month="${cell.key}" ${cell.total.active ? "" : "disabled"}><span>${cell.name}</span><b>${esc(mrText(cell.total))}</b></button>`).join("")}</div>
    </details>`).join("")}
    <div class="mr-grand-row"><span>Total</span><b class="${mrTone(all)}">${esc(mrText(all))}</b></div></div>`;
  return desktop + phone;
}

function mrChart(days) {
  const months = mrMonths(days);
  const now = new Date();
  const list = [];
  for (let back = 11; back >= 0; back -= 1) {
    const date = new Date(now.getFullYear(), now.getMonth() - back, 1);
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
    list.push({ key, label: `${MONTH_SHORT[date.getMonth()]}${date.getMonth() === 0 || back === 11 ? ` ${String(date.getFullYear()).slice(2)}` : ""}`, total: mrTotal(months.get(key) || []) });
  }
  // Start at the first month with results, but always show at least six months.
  const first = list.findIndex((item) => item.total.active);
  const shown = list.slice(first < 0 ? 6 : Math.min(first, 6));
  if (!shown.some((item) => item.total.active)) return `<p class="sub">No closed trades in the last twelve months.</p>`;
  const value = (item) => (mrUnit === "money" ? item.total.net : item.total.pct);
  const values = shown.map(value);
  const box = $("mr-view").clientWidth || 700;
  const width = Math.max(300, Math.round(box)), height = width < 560 ? 220 : 260;
  const padL = width < 560 ? 44 : 56, padR = 8, padT = 12, padB = 26;
  const { min, max, step, ticks } = niceScale(Math.min(0, ...values), Math.max(0, ...values) || 1);
  const y = (v) => padT + (1 - (v - min) / (max - min)) * (height - padT - padB);
  const slot = (width - padL - padR) / shown.length;
  const ink = chartInk();
  const masked = mrUnit === "money" && isHidden("calendar");
  const axis = (v) => (masked ? "•••" : mrUnit === "money" ? `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v * xcdRate()) >= 10000 ? `${(Math.abs(v * xcdRate()) / 1000).toFixed(0)}k` : Math.abs(v * xcdRate()).toFixed(0)}` : axisTick(v, step, true));
  const grid = ticks.map((tick) => `<line x1="${padL}" x2="${width - padR}" y1="${y(tick).toFixed(1)}" y2="${y(tick).toFixed(1)}" stroke="${ink.line}"></line><text x="${padL - 7}" y="${(y(tick) + 4).toFixed(1)}" text-anchor="end" fill="${ink.muted}" font-size="11">${esc(axis(tick))}</text>`).join("");
  const bars = shown.map((item, index) => {
    const v = values[index];
    const barW = Math.min(46, slot * 0.56);
    const cx = padL + slot * (index + 0.5);
    const top = Math.min(y(v), y(0)), h = Math.max(item.total.active ? 2 : 0, Math.abs(y(v) - y(0)));
    const colour = v < 0 ? ink.loss : ink.gain;
    const label = `<text x="${cx.toFixed(1)}" y="${height - 8}" text-anchor="middle" fill="${ink.muted}" font-size="10.5">${esc(item.label)}</text>`;
    const tip = `<title>${esc(`${item.label}: ${mrText(item.total)}${item.total.count ? ` · ${item.total.count} trades` : ""}`)}</title>`;
    return `<g class="mr-col" data-mr-month="${item.key}">${tip}<rect class="bar ${v < 0 ? "down" : "up"}" x="${(cx - barW / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="3" fill="${colour}"></rect>${label}</g>`;
  }).join("");
  return `<svg class="chart mr-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="Monthly returns">
    ${grid}<line x1="${padL}" x2="${width - padR}" y1="${y(0).toFixed(1)}" y2="${y(0).toFixed(1)}" stroke="${ink.muted}" stroke-opacity="0.7"></line>${bars}</svg>`;
}

function mrSummary(days) {
  const now = new Date();
  const today = dayKey(now.getTime() / 1000);
  const weekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - now.getDay());
  const weekKey = dayKey(weekStart.getTime() / 1000);
  const monthKey = today.slice(0, 7), yearKey = today.slice(0, 4);
  const list = [...days.values()];
  const cards = [
    ["Today", mrTotal(list.filter((day) => day.key === today))],
    ["This week", mrTotal(list.filter((day) => day.key >= weekKey && day.key <= today))],
    ["This month", mrTotal(list.filter((day) => day.key.startsWith(monthKey)))],
    ["This year", mrTotal(list.filter((day) => day.key.startsWith(yearKey)))],
  ];
  return `<div class="mr-summary">${cards.map(([label, total]) => {
    const money_ = isHidden("calendar") ? MASK : `${total.net > 0 ? "+" : ""}${money(total.net)}`;
    const main = mrUnit === "money" ? money_ : mrPct(total.pct);
    const second = mrUnit === "money" ? mrPct(total.pct) : money_;
    const rate = total.count ? `${((total.wins / total.count) * 100).toFixed(0)}% won` : "0% won";
    return `<div class="mr-sum"><span>${label}</span><b class="${tone(mrUnit === "money" ? total.net : total.pct)}">${esc(main)}</b><em class="${tone(total.net)}">${esc(second)}</em>
      <small>${total.count} trade${total.count === 1 ? "" : "s"} · ${rate} · ${total.lots.toFixed(2)} lots</small></div>`;
  }).join("")}</div>`;
}

function syncMrControls() {
  document.querySelectorAll("#mr-views button").forEach((button) => {
    const on = button.dataset.mrView === mrView;
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", on ? "true" : "false");
  });
  document.querySelectorAll("#mr-unit button").forEach((button) => {
    const on = button.dataset.mrUnit === mrUnit;
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", on ? "true" : "false");
  });
  $("mr-select").value = mrView;
  $("calendar").hidden = mrView !== "calendar";
  $("mr-view").hidden = mrView === "calendar";
}

function renderDashboard() {
  renderRiskCard();
  renderReviewQueue();
  const days = monthDays();
  const nowDate = new Date();
  const chartDays = view.year === nowDate.getFullYear() && view.month === nowDate.getMonth()
    ? days.slice(0, nowDate.getDate()) : days;
  const allClosed = accountTrades().filter((trade) => trade.status === "closed");
  const balanceNow = scopedAccounts().reduce((sum, account) => sum + Number(account.balance || 0), 0);
  const stamp = `${view.year}-${view.month}|${filters.account}|${botsOnly}|${filters.day}|${curveMode}|${hiddenStamp()}|${mrView}|${mrUnit}|${showXcd}|${dayKey(Date.now() / 1000)}|${balanceNow.toFixed(2)}|${allClosed.length}:${allClosed.reduce((sum, trade) => sum + trade.net, 0).toFixed(2)}|${days.map((day) => `${day.net.toFixed(2)}:${day.count}`).join(",")}|${Object.keys(dayNotes).sort().join()}`;
  renderDayCard();
  if (stamp === dashStamp) return;
  dashStamp = stamp;
  const monthNet = days.reduce((sum, day) => sum + day.net, 0);
  const label = new Date(view.year, view.month, 1).toLocaleDateString(undefined, { month: "long", year: "numeric" });
  $("month-label").textContent = label;
  $("month-net").textContent = amount("pnl", monthNet);
  $("month-net").className = `month-net ${tone(monthNet)}`;
  const now = new Date();
  $("month-next").disabled = view.year > now.getFullYear() || (view.year === now.getFullYear() && view.month >= now.getMonth());
  const returns = dailyReturns();
  syncMrControls();
  $("calendar").innerHTML = calendarHtml(days, returns);
  if (mrView === "table") paintChart($("mr-view"), mrTable(returns));
  else if (mrView === "chart") paintChart($("mr-view"), mrChart(returns));
  else if (mrView === "summary") paintChart($("mr-view"), mrSummary(returns));
  const monthTotal = mrTotal([...returns.values()].filter((day) => day.key.startsWith(`${view.year}-${String(view.month + 1).padStart(2, "0")}`)));
  $("mr-month-note").innerHTML = monthTotal.active
    ? `Month <b class="${tone(monthTotal.pct)}">${esc(mrPct(monthTotal.pct))}</b> · ${monthTotal.traded} traded day${monthTotal.traded === 1 ? "" : "s"}`
    : "No closed trades this month";
  paintChart($("daily-bars"), dailyBars(chartDays));
  paintChart($("curve"), curveSvg(chartDays));
  paintChart($("symbol-bars"), symbolBars(days));
  renderDayChip();
}

// From this day on there is no Saturday trading: a Saturday with nothing on it is shown as a day off.
const NO_SATURDAYS_FROM = "2026-12-05";
function saturdayOff(day) {
  return day.count === 0 && day.key >= NO_SATURDAYS_FROM && new Date(`${day.key}T12:00:00`).getDay() === 6;
}
// Day squares are narrow, so long figures lose decimals instead of being cut off; pointing at the day shows all of it.
function dayLong(shown, value, pct) { return shown.length <= 7 ? shown : dayShort(value, pct); }
// On a phone they shorten sooner.
function dayShort(value, pct) {
  const sign = value < 0 ? "−" : pct ? "+" : "";
  if (pct) return Math.abs(value) < 9.995 ? mrPct(value) : `${sign}${Math.abs(value).toFixed(Math.abs(value) < 99.95 ? 1 : 0)}%`;
  if (isHidden("calendar")) return MASK;
  const size = Math.abs(value) * xcdRate();
  if (size < 99.995) return money(value);
  if (size < 9999.5) return sign + Math.round(size).toLocaleString();
  return size < 999500 ? `${sign}${(size / 1000).toFixed(size < 99950 ? 1 : 0)}k` : `${sign}${(size / 1e6).toFixed(1)}M`;
}
function calendarHtml(days, returns = new Map()) {
  const headers = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
    .map((name) => `<div class="dow">${name}</div>`)
    .join("") + `<div class="dow wk">Week</div>`;
  const lead = new Date(view.year, view.month, 1).getDay();
  const pct = mrUnit === "pct";
  const metric = (day) => (pct ? ((returns.get(day.key) || {}).ret || 0) * 100 : day.net);
  const maxAbs = Math.max(...days.map((day) => Math.abs(metric(day))), pct ? 0.01 : 1);
  const today = dayKey(Date.now() / 1000);
  const slots = [...Array.from({ length: lead }, () => null), ...days];
  while (slots.length % 7) slots.push(null);
  let html = "";
  for (let row = 0; row < slots.length; row += 7) {
    const week = slots.slice(row, row + 7);
    for (const day of week) {
      if (!day) { html += `<div class="day-pad"></div>`; continue; }
      const traded = day.count > 0;
      const value = metric(day);
      const alpha = traded ? (0.2 + 0.46 * (Math.abs(value) / maxAbs)).toFixed(2) : "0";
      const flat = pct ? Math.abs(value) < 0.005 : Math.abs(value) < 0.005;
      const classes = ["day", traded && !flat ? tone(value) : "", saturdayOff(day) ? "off" : "", day.key === today ? "today" : "", day.key === filters.day ? "selected" : "", dayNotes[day.key] ? "noted" : ""].filter(Boolean).join(" ");
      const shown = pct ? mrPct(value) : amount("calendar", day.net);
      const profit = traded
        ? `<span class="p ${flat ? "" : tone(value)}"><span class="full">${esc(dayLong(shown, value, pct))}</span><span class="short">${esc(dayShort(value, pct))}</span></span>`
        : "";
      const noted = dayNotes[day.key] ? ", has a day note" : "";
      const spoken = traded ? `${day.key} ${pct ? shown : isHidden("calendar") ? "amount hidden" : money(day.net)}` : saturdayOff(day) ? `${day.key} no trading` : day.key;
      html += `<button type="button" class="${classes}" data-day="${day.key}" title="${esc(traded ? shown : "Write about this day")}" style="--a:${alpha}" aria-label="${esc(spoken + noted)}" ${traded ? "" : "data-empty"}><span class="d">${day.day}</span>${profit}</button>`;
    }
    const inWeek = week.filter(Boolean).map((day) => returns.get(day.key)).filter(Boolean);
    const total = mrTotal(inWeek);
    const number = Math.floor(row / 7) + 1;
    html += `<div class="wk-cell ${total.active ? mrTone(total) : ""}"><span>Week ${number}</span><b>${esc(mrText(total))}</b><small>${total.traded ? `${total.traded} day${total.traded === 1 ? "" : "s"}` : ""}</small></div>`;
  }
  return `<div class="cal cal-weeks">${headers}${html}</div>`;
}

function runningTotal(days) {
  let equity = 0;
  return days.map((day) => {
    equity += day.net;
    return equity;
  });
}

// ---- chart animation ----
// Bars grow from their baseline, lines draw from left to right and fills sweep in behind them. A chart animates when
// what it shows changes (not on the quiet refresh every few seconds) and when you open its page.
const MOTION = !(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
function animateChart(box) {
  if (!motionOn() || !box || box.offsetParent === null) return;
  const parts = box.querySelectorAll(".bar, .fill, .insight-fill, .p-bar i");
  const step = parts.length > 1 ? Math.min(28, 420 / parts.length) : 0;
  parts.forEach((part, index) => part.style.setProperty("--i", `${Math.round(index * step)}ms`));
  box.classList.remove("anim");
  void box.offsetWidth; // restart the animation
  box.classList.add("anim");
  clearTimeout(box._animTimer);
  box._animTimer = setTimeout(() => box.classList.remove("anim"), 1700);
}
// Put markup in a chart box; animate only when it differs from what is already there.
function paintChart(box, html) {
  if (!box) return;
  if (box._painted === html) return;
  box._painted = html;
  box.innerHTML = html;
  animateChart(box);
}
// For boxes filled directly: animate when the given signature (by default the markup) changed since last time.
function settle(box, signature) {
  if (!box) return;
  const now = signature == null ? box.innerHTML : signature;
  if (box._painted === now) return;
  box._painted = now;
  animateChart(box);
}
// Roll a number from its previous value to the new one (the headline above a chart).
function countTo(el, value, format, key) {
  const from = el._key === key && Number.isFinite(el._value) ? el._value : 0;
  el._key = key;
  el._value = value;
  cancelAnimationFrame(el._frame);
  if (!motionOn() || from === value || hidden.has("review")) { el.textContent = format(value); return; }
  const began = performance.now(), length = 900;
  const step = (now) => {
    const t = Math.min(1, (now - began) / length);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = format(from + (value - from) * eased);
    if (t < 1) el._frame = requestAnimationFrame(step);
  };
  el._frame = requestAnimationFrame(step);
}
function replayCharts(page) {
  if (!motionOn() || !page) return;
  page.querySelectorAll("[data-anim]").forEach((box) => animateChart(box));
}

function chartSize(ratio) {
  const width = 360;
  const height = Math.round(width * ratio);
  return { width, height };
}

// Axis bounds and ticks land on multiples of 5 (0.5 / 2.5 only for very small ranges).
function niceScale(low, high) {
  const span = Math.max(high - low, 0);
  const steps = span < 10
    ? [0.5, 2.5, 5, 10]
    : [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000, 250000, 500000, 1000000, 2500000, 5000000];
  const step = steps.find((item) => span / item <= 6) || steps[steps.length - 1];
  let min = Math.floor(low / step + 1e-9) * step;
  let max = Math.ceil(high / step - 1e-9) * step;
  if (high > 0 && max - high < step * 0.1) max += step;
  if (low < 0 && low - min < step * 0.1) min -= step;
  if (max <= min) max = min + step;
  const ticks = [];
  for (let value = min; value <= max + step / 1000; value += step) ticks.push(Math.round(value / step) * step);
  return { min, max, step, ticks };
}

function axisTick(value, step, percent) {
  if (Math.abs(value) < 1e-9) return percent ? "0%" : "0";
  const body = Math.abs(value).toFixed(Number.isInteger(step) ? 0 : 1) + (percent ? "%" : "");
  return (value < 0 ? "−" : percent ? "" : "+") + body;
}

function dailyBars(days) {
  if (!days.some((day) => day.count)) return `<p class="sub">No closed trades this month.</p>`;
  // Drawn at the card's real width, so its labels match the other charts.
  const width = Math.max(280, Math.round($("daily-bars").clientWidth) || 360), height = 200;
  const padX = 8;
  const padTop = 12;
  const padBottom = 22;
  const max = Math.max(...days.map((day) => Math.abs(day.net)), 1);
  const innerH = height - padTop - padBottom;
  const zero = padTop + innerH / 2;
  const slot = (width - padX * 2) / days.length;
  const labelStep = slot < 16 ? Math.ceil(days.length / 6) : 1;
  const ink = chartInk();
  const bars = days.map((day, index) => {
    const barH = (Math.abs(day.net) / max) * (innerH / 2);
    const x = padX + index * slot + slot * 0.18;
    const barW = Math.max(slot * 0.64, 1);
    const y = day.net >= 0 ? zero - barH : zero;
    const color = day.net > 0 ? ink.gain : day.net < 0 ? ink.loss : ink.flat;
    const heightPx = day.net === 0 ? 1 : Math.max(barH, 1);
    const tick = index % labelStep === 0
      ? `<text x="${(x + barW / 2).toFixed(1)}" y="${height - 6}" text-anchor="middle" fill="${ink.muted}" font-size="11">${day.day}</text>`
      : "";
    return `<g><title>${day.key}: ${isHidden("charts") ? "amount hidden" : money(day.net)}</title><rect class="bar ${day.net < 0 ? "down" : "up"}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${heightPx.toFixed(1)}" rx="2" fill="${color}"></rect>${day.count ? `<rect class="hit" data-bar-day="${day.key}" x="${(padX + index * slot).toFixed(1)}" y="0" width="${slot.toFixed(1)}" height="${height}" fill="transparent"></rect>` : ""}${tick}</g>`;
  }).join("");
  return `<svg class="chart" viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="Profit for each day of the month">
    <line x1="${padX}" x2="${width - padX}" y1="${zero}" y2="${zero}" stroke="${ink.line}"></line>
    ${bars}
  </svg>`;
}

function curveSvg(days) {
  const rawPoints = runningTotal(days);
  const balanceBase = scopedAccounts().reduce((sum, account) => sum + Number(account.balance || 0), 0);
  const divisor = balanceBase > 0 ? balanceBase : 1;
  const percent = curveMode === "percent";
  const points = percent ? rawPoints.map((value) => (value / divisor) * 100) : rawPoints;
  const dayValues = percent ? days.map((day) => ({ ...day, net: (day.net / divisor) * 100 })) : days;
  if (points.length < 2 || points.every((point) => point === 0)) {
    curveModel = null;
    return `<p class="sub">The cumulative line fills in as the month gets closed trades.</p>`;
  }
  // Draw at the card's real width so the box and grid fill it and the text stays 1:1.
  const width = Math.max(300, Math.min(Math.round($("curve").clientWidth) || 360, 1300));
  const height = Math.round(Math.min(300, Math.max(200, width * 0.5)));
  const padL = 54;
  const padR = 14;
  const padT = 14;
  const padB = 28;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const scale = niceScale(Math.min(0, ...points), Math.max(0, ...points));
  const { min, max } = scale;
  const x = (index) => padL + (index / (points.length - 1)) * plotW;
  const y = (value) => padT + (1 - (value - min) / (max - min)) * plotH;
  const line = smoothPath(points.map((value,index) => [x(index),y(value)]));
  const fill = `${line} L${x(points.length - 1).toFixed(1)},${y(0).toFixed(1)} L${x(0).toFixed(1)},${y(0).toFixed(1)} Z`;
  const ink = chartInk();
  const color = points[points.length - 1] >= 0 ? ink.gain : ink.loss;
  const masked = isHidden("charts") && !percent;

  const horizontal = scale.ticks.map((tick) => `<line x1="${padL}" x2="${width - padR}" y1="${y(tick).toFixed(1)}" y2="${y(tick).toFixed(1)}" stroke="${ink.line}" stroke-width="1"></line>`).join("");
  const yLabels = scale.ticks.map((tick) => `<text x="${padL - 8}" y="${(y(tick) + 4).toFixed(1)}" text-anchor="end" fill="${ink.muted}" font-size="12">${masked ? "•••" : axisTick(tick, scale.step, percent)}</text>`).join("");

  const marks = [];
  days.forEach((day, index) => { if (day.day === 1 || day.day % 5 === 0) marks.push(index); });
  const lastIndex = days.length - 1;
  if (!marks.length || lastIndex - marks[marks.length - 1] >= 3) marks.push(lastIndex);
  const vertical = marks.map((index) => `<line x1="${x(index).toFixed(1)}" x2="${x(index).toFixed(1)}" y1="${padT}" y2="${padT + plotH}" stroke="${ink.line}" stroke-width="1"></line>`).join("");
  const xLabels = marks.map((index) => `<text x="${x(index).toFixed(1)}" y="${height - 8}" text-anchor="middle" fill="${ink.muted}" font-size="12">${days[index].day}</text>`).join("");

  const last = points[points.length - 1];
  const spoken = percent ? `${last >= 0 ? "+" : ""}${last.toFixed(2)}%` : (masked ? "hidden" : money(last));
  curveModel = { days: dayValues, ys: points.map(y), points, rawPoints, width, height, padL, padR, padT, padB, divisor, mode: curveMode };
  return `<svg class="chart" viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="Cumulative closed ${percent ? "percentage" : "profit"}, ending at ${spoken}">
    <rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="${ink.flat}" fill-opacity="0.4"></rect>
    ${horizontal}
    ${vertical}
    <line x1="${padL}" x2="${width - padR}" y1="${y(0).toFixed(1)}" y2="${y(0).toFixed(1)}" stroke="${ink.muted}" stroke-opacity="0.65" stroke-dasharray="4 3"></line>
    ${yLabels}
    ${xLabels}
    <path class="area" d="${fill}" fill="${color}" opacity="0.18"></path>
    <path class="line" pathLength="1" d="${line}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round"></path>
    <circle class="end" cx="${x(points.length - 1).toFixed(1)}" cy="${y(last).toFixed(1)}" r="3.5" fill="${color}"></circle>
    <rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="none" stroke="${ink.muted}" stroke-opacity="0.6" stroke-width="1.25"></rect>
    <line id="curve-guide" visibility="hidden" stroke="${ink.accent}" stroke-width="1" y1="${padT}" y2="${padT + plotH}"></line>
    <circle id="curve-dot" visibility="hidden" r="4.5" fill="${color}" stroke="${ink.flat}" stroke-width="2"></circle>
  </svg>`;
}

function onCurveMove(event) {
  const tip = $("curve-tip");
  const svg = event.currentTarget.querySelector("svg");
  const pointer = chartPointer(event);
  if (!svg || !curveModel || pointer.clientX == null) {
    tip.hidden = true;
    return;
  }
  const rect = svg.getBoundingClientRect();
  const viewX = ((pointer.clientX - rect.left) / rect.width) * curveModel.width;
  const plot = curveModel.width - curveModel.padL - curveModel.padR;
  let index = Math.round(((viewX - curveModel.padL) / plot) * (curveModel.points.length - 1));
  index = Math.max(0, Math.min(curveModel.points.length - 1, index));
  const day = curveModel.days[index];
  const value = curveModel.points[index];
  const x = curveModel.padL + (index / (curveModel.points.length - 1)) * plot;
  const guide = svg.querySelector("#curve-guide");
  if (guide) {
    guide.setAttribute("x1", x.toFixed(1));
    guide.setAttribute("x2", x.toFixed(1));
    guide.setAttribute("visibility", "visible");
    const dot = svg.querySelector("#curve-dot");
    dot.setAttribute("cx", x.toFixed(1));
    dot.setAttribute("cy", curveModel.ys[index].toFixed(1));
    dot.setAttribute("visibility", "visible");
  }
  const whenLabel = new Date(day.key + "T00:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" });
  tip.hidden = false;
  const rawValue = curveModel.rawPoints[index];
  const pctValue = (rawValue / curveModel.divisor) * 100;
  const cumulativeLabel = curveModel.mode === "percent" ? `${pctValue >= 0 ? "+" : ""}${pctValue.toFixed(2)}%` : amount("charts", rawValue);
  const dayLabel = curveModel.mode === "percent" ? `${day.net >= 0 ? "+" : ""}${day.net.toFixed(2)}%` : amount("charts", day.net);
  tip.innerHTML = `<strong>${esc(whenLabel)}</strong><span>Cumulative ${esc(cumulativeLabel)}</span><span>Day ${esc(dayLabel)}</span>`;
  const wrap = event.currentTarget.parentElement.getBoundingClientRect();
  let left = pointer.clientX - wrap.left + 12;
  let top = pointer.clientY - wrap.top - 36;
  if (left + tip.offsetWidth > wrap.width) left = Math.max(8, left - tip.offsetWidth - 24);
  tip.style.left = `${left}px`;
  tip.style.top = `${Math.max(4, top)}px`;
}

function hideCurveTip() {
  const tip = $("curve-tip");
  if (tip) tip.hidden = true;
  const guide = document.querySelector("#curve-guide");
  if (guide) guide.setAttribute("visibility", "hidden");
  const dot = document.querySelector("#curve-dot");
  if (dot) dot.setAttribute("visibility", "hidden");
}

function symbolBars(days) {
  const keys = new Set(days.map((day) => day.key));
  const groups = new Map();
  for (const trade of accountTrades()) {
    if (trade.status !== "closed" || !keys.has(dayKey(trade.close_time))) continue;
    const row = groups.get(trade.symbol) || { net: 0 };
    row.net += trade.net;
    groups.set(trade.symbol, row);
  }
  const rows = [...groups.entries()].sort((a, b) => Math.abs(b[1].net) - Math.abs(a[1].net)).slice(0, 8);
  if (!rows.length) return `<p class="sub">No symbol results this month.</p>`;
  const max = Math.max(...rows.map((row) => Math.abs(row[1].net)), 1);
  return rows.map(([name, row]) => {
    const width = Math.max(4, (Math.abs(row.net) / max) * 100);
    return `<div class="hbar" role="button" tabindex="0" data-bar-symbol="${esc(name)}" title="See ${esc(name)} trades"><span>${esc(name)}</span><span class="track"><span class="fill ${tone(row.net)}" style="width:${width.toFixed(1)}%"></span></span><span class="num ${tone(row.net)}">${amount("charts", row.net)}</span></div>`;
  }).join("");
}

function renderDayChip() {
  const button = $("clear-day");
  $("day-note-open").hidden = !filters.day;
  if (!filters.day) {
    button.hidden = true;
    return;
  }
  const [year, month, day] = filters.day.split("-").map(Number);
  const label = new Date(year, month - 1, day).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  button.hidden = false;
  button.textContent = `${label} · clear`;
}

function shiftMonth(delta) {
  const date = new Date(view.year, view.month + delta, 1);
  view.year = date.getFullYear();
  view.month = date.getMonth();
  renderDashboard();
  waveCalendar(delta);
}

function breakdown(trades, keyFn) {
  const groups = new Map();
  for (const trade of trades) {
    if (trade.status !== "closed") continue;
    const key = keyFn(trade);
    const row = groups.get(key) || { trades: 0, wins: 0, net: 0 };
    row.trades += 1;
    row.net += trade.net;
    if (trade.net > 0) row.wins += 1;
    groups.set(key, row);
  }
  const rows = [...groups.entries()].sort((a, b) => b[1].net - a[1].net);
  if (!rows.length) return `<p class="sub">No closed trades in this filter.</p>`;
  return `<table>
    <thead><tr><th>Name</th><th class="num">Trades</th><th class="num">Win</th><th class="num">Net</th></tr></thead>
    <tbody>
      ${rows.map(([name, row]) => `<tr>
        <td>${esc(name)}</td>
        <td class="num">${row.trades}</td>
        <td class="num">${row.trades ? Math.round((row.wins / row.trades) * 100) : 0}%</td>
        <td class="num ${tone(row.net)}">${amount("review", row.net)}</td>
      </tr>`).join("")}
    </tbody>
  </table>`;
}


const SESSION_DEFS = [
  // New York follows US stock-market hours: pre-market 4:00-9:30, regular 9:30-16:00, after-hours 16:00-20:00 (ET).
  // From Sunday, December 6, 2026 trading runs 23 hours a day, 5 days a week: an overnight session 21:00-4:00 ET
  // (Sunday 21:00 to Friday 20:00) and a one-hour maintenance break 20:00-21:00 ET each weekday.
  { name: "New York", zone: "America/New_York", open: 9.5, close: 16, city: "New York, USA", kind: "equity" },
  { name: "London", zone: "Europe/London", open: 8, close: 17, city: "London, UK", kind: "forex" },
  { name: "Asia · Tokyo", zone: "Asia/Tokyo", open: 9, close: 18, city: "Tokyo, Japan", kind: "forex" },
  // Gold (COMEX GC), NASDAQ (E-mini NQ) and S&P 500 (E-mini ES) follow CME Globex: Sunday 18:00 to Friday 17:00
  // New York, with a daily break 17:00-18:00. earlyClose is the halt on a US half-day (hours, New York time).
  { name: "Gold", zone: "America/New_York", city: "Gold", kind: "cme", earlyClose: 13.75 },
  { name: "NASDAQ", zone: "America/New_York", city: "NASDAQ", kind: "cme", earlyClose: 13.25 },
  { name: "S&P 500", zone: "America/New_York", city: "S&P 500", kind: "cme", earlyClose: 13.25 },
];

function zonedParts(date, zone) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hourCycle: "h23" }).formatToParts(date);
  const out = {};
  for (const part of parts) if (part.type !== "literal") out[part.type] = part.value;
  return { weekday: out.weekday, year: +out.year, month: +out.month, day: +out.day, hour: +out.hour, minute: +out.minute };
}
function easterSunday(year) {
  const a=year%19,b=Math.floor(year/100),c=year%100,d=Math.floor(b/4),e=b%4,f=Math.floor((b+8)/25),g=Math.floor((b-f+1)/3),h=(19*a+b-d-g+15)%30,i=Math.floor(c/4),k=c%4,l=(32+2*e+2*i-h-k)%7,m=Math.floor((a+11*h+22*l)/451),month=Math.floor((h+l-7*m+114)/31),day=((h+l-7*m+114)%31)+1;
  return new Date(Date.UTC(year, month-1, day));
}
function nthWeekday(year, monthIndex, weekday, nth) {
  const first = new Date(Date.UTC(year, monthIndex, 1)).getUTCDay();
  return 1 + ((weekday - first + 7) % 7) + (nth - 1) * 7;
}
function lastWeekday(year, monthIndex, weekday) {
  const last = new Date(Date.UTC(year, monthIndex + 1, 0));
  return last.getUTCDate() - ((last.getUTCDay() - weekday + 7) % 7);
}
// ---- Market calendars: exchange holidays and early closes (verified against published exchange calendars) ----
const calendarCache = {};
function weekdayOf(year, month, day) { return new Date(Date.UTC(year, month - 1, day)).getUTCDay(); }
function calendarMap(name, year, build) {
  const key = `${name}:${year}`;
  if (!calendarCache[key]) { const map = {}; build((m, d, label) => { map[`${m}-${d}`] = label; }); calendarCache[key] = map; }
  return calendarCache[key];
}
function easterOffset(year, days) {
  const day = new Date(easterSunday(year).getTime() + days * 86400000);
  return [day.getUTCMonth() + 1, day.getUTCDate()];
}
// NYSE / Nasdaq. A holiday on Saturday is observed on the Friday, on Sunday on the Monday
// (except New Year's Day on a Saturday, which is not moved back into the old year).
function nyseHolidays(year) {
  return calendarMap("nyse", year, (add) => {
    const observe = (m, d, label, skipSaturday) => {
      const w = weekdayOf(year, m, d);
      if (w === 6) { if (!skipSaturday) add(m, d - 1, label); }
      else if (w === 0) add(m, d + 1, label);
      else add(m, d, label);
    };
    observe(1, 1, "New Year's Day", true);
    add(1, nthWeekday(year, 0, 1, 3), "Martin Luther King Jr. Day");
    add(2, nthWeekday(year, 1, 1, 3), "Presidents' Day");
    add(...easterOffset(year, -2), "Good Friday");
    add(5, lastWeekday(year, 4, 1), "Memorial Day");
    if (year >= 2022) observe(6, 19, "Juneteenth", false);
    observe(7, 4, "Independence Day", false);
    add(9, nthWeekday(year, 8, 1, 1), "Labor Day");
    add(11, nthWeekday(year, 10, 4, 4), "Thanksgiving Day");
    observe(12, 25, "Christmas Day", false);
  });
}
// US stocks close at 13:00 ET the day after Thanksgiving, on Dec 24 and on Jul 3 (Monday to Thursday only).
function nyseEarlyClose(parts) {
  const { year, month, day } = parts;
  if (nyseHolidays(year)[`${month}-${day}`]) return false;
  const w = weekdayOf(year, month, day);
  if (month === 11 && day === nthWeekday(year, 10, 4, 4) + 1) return true;
  return (month === 12 || month === 7) && day === (month === 12 ? 24 : 3) && w >= 1 && w <= 4;
}
// UK bank holidays: weekend dates move to the next weekday (Christmas Day and Boxing Day to the 27th and 28th).
function ukHolidays(year) {
  return calendarMap("uk", year, (add) => {
    const nextMonday = (m, d, label) => { const w = weekdayOf(year, m, d); add(m, d + (w === 6 ? 2 : w === 0 ? 1 : 0), label); };
    nextMonday(1, 1, "New Year's Day");
    add(...easterOffset(year, -2), "Good Friday");
    add(...easterOffset(year, 1), "Easter Monday");
    add(5, nthWeekday(year, 4, 1, 1), "Early May Bank Holiday");
    add(5, lastWeekday(year, 4, 1), "Spring Bank Holiday");
    add(8, lastWeekday(year, 7, 1), "Summer Bank Holiday");
    const xmas = weekdayOf(year, 12, 25);
    add(12, xmas === 6 || xmas === 0 ? 27 : 25, "Christmas Day");
    const boxing = weekdayOf(year, 12, 26);
    add(12, boxing === 6 || boxing === 0 ? 28 : 26, "Boxing Day");
  });
}
// Tokyo Stock Exchange: Japanese national holidays (with substitute and citizens' holidays) plus the year-end/new-year closure.
function tseHolidays(year) {
  return calendarMap("tse", year, (add) => {
    const eq = (base) => Math.floor(base + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
    const national = {};
    const set = (m, d, label) => { national[`${m}-${d}`] = label; };
    set(1, 1, "New Year's Day");
    set(1, nthWeekday(year, 0, 1, 2), "Coming of Age Day");
    set(2, 11, "National Foundation Day");
    if (year >= 2020) set(2, 23, "Emperor's Birthday");
    set(3, eq(20.8431), "Vernal Equinox Day");
    set(4, 29, "Showa Day");
    set(5, 3, "Constitution Memorial Day");
    set(5, 4, "Greenery Day");
    set(5, 5, "Children's Day");
    set(7, nthWeekday(year, 6, 1, 3), "Marine Day");
    set(8, 11, "Mountain Day");
    set(9, nthWeekday(year, 8, 1, 3), "Respect for the Aged Day");
    set(9, eq(23.2488), "Autumnal Equinox Day");
    set(10, nthWeekday(year, 9, 1, 2), "Sports Day");
    set(11, 3, "Culture Day");
    set(11, 23, "Labor Thanksgiving Day");
    const result = { ...national };
    const next = (m, d) => { const t = new Date(Date.UTC(year, m - 1, d + 1)); return [t.getUTCMonth() + 1, t.getUTCDate()]; };
    // A national holiday on Sunday moves to the next day that is not already a holiday.
    Object.keys(national).forEach((k) => {
      const [m, d] = k.split("-").map(Number);
      if (weekdayOf(year, m, d) !== 0) return;
      let [nm, nd] = next(m, d);
      while (national[`${nm}-${nd}`] || result[`${nm}-${nd}`]) [nm, nd] = next(nm, nd);
      result[`${nm}-${nd}`] = "Substitute Holiday";
    });
    // A single weekday between two national holidays is a holiday too.
    Object.keys(national).forEach((k) => {
      const [m, d] = k.split("-").map(Number);
      const [m2, d2] = next(m, d), [m3, d3] = next(m2, d2);
      if (national[`${m3}-${d3}`] && !national[`${m2}-${d2}`] && !result[`${m2}-${d2}`] && weekdayOf(year, m2, d2) !== 0) result[`${m2}-${d2}`] = "Citizens' Holiday";
    });
    result["1-2"] = "New Year Holiday"; result["1-3"] = "New Year Holiday"; result["12-31"] = "Year-End Holiday";
    Object.keys(result).forEach((k) => { const [m, d] = k.split("-").map(Number); add(m, d, result[k]); });
  });
}
const MARKET_CALENDARS = { "New York": nyseHolidays, "London": ukHolidays, "Asia · Tokyo": tseHolidays };
// Name of the holiday on this date in the market's own time zone, or null.
function marketHoliday(def, parts) {
  const calendar = MARKET_CALENDARS[def.name];
  return calendar ? calendar(parts.year)[`${parts.month}-${parts.day}`] || null : null;
}
// Hours for one day: regular session plus pre-market and after-hours, with early closes applied.
// US stocks trade 23/5 from Sunday, December 6, 2026 (first overnight session: 21:00 ET that evening, for Monday).
const OVERNIGHT_FROM = "2026-12-07";
function overnightDay(parts) {
  const key = `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
  const w = weekdayOf(parts.year, parts.month, parts.day);
  return key >= OVERNIGHT_FROM && w >= 1 && w <= 5;
}
function overnightLive(now) {
  return overnightDay(zonedParts(new Date(now.getTime() + 4 * 3600000), "America/New_York")) || overnightDay(zonedParts(now, "America/New_York"));
}
// The next time New York reaches this weekday and hour, in the viewer's local time (e.g. Sunday 21:00).
function nextNyText(now, weekday, hour) {
  const ny = zonedParts(now, "America/New_York");
  const order = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  let days = (weekday - order.indexOf(ny.weekday) + 7) % 7;
  if (days === 0 && ny.hour * 60 + ny.minute >= hour * 60) days = 7;
  let target = new Date(now.getTime() + (days * 1440 + hour * 60 - (ny.hour * 60 + ny.minute)) * 60000);
  const t = zonedParts(target, "America/New_York");
  target = new Date(target.getTime() + (hour * 60 - (t.hour * 60 + t.minute)) * 60000);
  return new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "numeric", minute: "2-digit", hour12: true }).format(target);
}
function sessionHours(def, parts) {
  const hours = { open: def.open, close: def.close, ...extendedHours(def), early: false };
  if (def.kind === "equity" && nyseEarlyClose(parts)) { hours.close = 13; hours.post = 17; hours.early = true; }
  return hours;
}
function clockLabel(hour) {
  const h = Math.floor(hour), m = Math.round((hour - h) * 60);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h >= 12 ? "PM" : "AM"}`;
}
function forexWeekend(now) {
  const ny=zonedParts(now,"America/New_York");
  const minutes=ny.hour*60+ny.minute;
  return (ny.weekday==="Fri" && minutes>=17*60) || ny.weekday==="Sat" || (ny.weekday==="Sun" && minutes<17*60);
}
// Pre-market and after-hours exist only for stocks (New York: 4:00-9:30 and 16:00-20:00). Forex sessions have none.
function extendedHours(def) {
  return def.kind === "equity" ? { pre: 4, post: 20 } : { pre: def.open, post: def.close };
}
// The next Monday 4:00 AM New York (US pre-market opens), in the viewer's local time.
function preMarketReopenText(now) {
  const ny = zonedParts(now, "America/New_York");
  const order = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  let days = (1 - order.indexOf(ny.weekday) + 7) % 7;
  if (days === 0 && ny.hour * 60 + ny.minute >= 4 * 60) days = 7;
  let target = new Date(now.getTime() + (days * 1440 + 4 * 60 - (ny.hour * 60 + ny.minute)) * 60000);
  const t = zonedParts(target, "America/New_York"); // correct for a daylight-saving change in between
  target = new Date(target.getTime() + (4 * 60 - (t.hour * 60 + t.minute)) * 60000);
  return new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "numeric", minute: "2-digit", hour12: true }).format(target);
}
// ---- CME Globex sessions ----
// A session belongs to a trade date (Monday to Friday) and runs from 18:00 New York the evening before to 17:00.
// On a US holiday CME trades the morning and halts at 13:00 (it reopens at 18:00 for the next trade date); on Good
// Friday, Christmas Day and New Year's Day there is no session; on a US half-day it halts early. CME confirms each
// holiday's exact hours about two weeks ahead.
const CME_CLOSED = new Set(["Good Friday", "Christmas Day", "New Year's Day"]);
// Milliseconds for a wall-clock time in New York (daylight saving handled).
function zoneWall(zone, year, month, day, hour) {
  const guess = Date.UTC(year, month - 1, day, Math.floor(hour), Math.round((hour % 1) * 60));
  let ms = guess - timezoneOffsetMinutes(new Date(guess), zone) * 60000;
  ms = guess - timezoneOffsetMinutes(new Date(ms), zone) * 60000;
  return ms;
}
function nyWall(year, month, day, hour) { return zoneWall("America/New_York", year, month, day, hour); }
// Every session interval (absolute times) between from and to: CME Globex sessions, or for New York, London and
// Tokyo the regular session on each local trading day (plus pre-market and after-hours for New York).
function sessionIntervals(def, from, to) {
  if (def.kind === "cme") {
    // Sessions plus the one-hour daily break between them (5-6 PM New York), drawn as its own marked segment.
    const sessions = cmeSessions(def, from - 86400000, to + 86400000), out = [];
    sessions.forEach((session, i) => {
      out.push({ start: session.start, end: session.end, cls: "", title: "" });
      const next = sessions[i + 1];
      if (next && next.start > session.end && next.start - session.end <= 3600000) {
        out.push({ start: session.end, end: next.start, cls: "brk", title: `Daily break · ${localClock(session.end)} – ${localClock(next.start)}` });
      }
    });
    return out.filter((item) => item.end > from && item.start < to);
  }
  const out = [];
  const first = zonedParts(new Date(from - 2 * 86400000), def.zone);
  const cursor = new Date(Date.UTC(first.year, first.month - 1, first.day));
  for (; cursor.getTime() <= to + 2 * 86400000; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
    const parts = { year: cursor.getUTCFullYear(), month: cursor.getUTCMonth() + 1, day: cursor.getUTCDate() };
    const w = weekdayOf(parts.year, parts.month, parts.day);
    if (w === 0 || w === 6 || marketHoliday(def, parts)) continue;
    const hours = sessionHours(def, parts);
    const at = (hour) => zoneWall(def.zone, parts.year, parts.month, parts.day, hour);
    if (def.kind === "equity" && overnightDay(parts)) {
      // The overnight session for this trading day starts at 21:00 the evening before.
      const eve = new Date(Date.UTC(parts.year, parts.month - 1, parts.day - 1));
      out.push({ start: zoneWall(def.zone, eve.getUTCFullYear(), eve.getUTCMonth() + 1, eve.getUTCDate(), 21), end: at(hours.pre), cls: "ext overnight", title: "Overnight session" });
    }
    if (hours.pre < hours.open) out.push({ start: at(hours.pre), end: at(hours.open), cls: "ext pre", title: "Pre-Market" });
    out.push({ start: at(hours.open), end: at(hours.close), cls: "", title: "" });
    if (hours.post > hours.close) out.push({ start: at(hours.close), end: at(hours.post), cls: "ext post", title: "Post-Market" });
    if (def.kind === "equity" && hours.post === 20) {
      const next = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1));
      const nextParts = { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() };
      if (overnightDay(nextParts) && !marketHoliday(def, nextParts)) {
        out.push({ start: at(20), end: at(21), cls: "brk", title: `Daily break · ${localClock(at(20))} – ${localClock(at(21))}` });
      }
    }
  }
  return out.filter((item) => item.end > from && item.start < to);
}
function cmeSessions(def, fromMs, toMs) {
  const sessions = [];
  const first = zonedParts(new Date(fromMs - 3 * 86400000), "America/New_York");
  const cursor = new Date(Date.UTC(first.year, first.month - 1, first.day));
  const stop = toMs + 3 * 86400000;
  for (; cursor.getTime() <= stop; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
    const y = cursor.getUTCFullYear(), m = cursor.getUTCMonth() + 1, d = cursor.getUTCDate();
    const w = weekdayOf(y, m, d);
    if (w < 1 || w > 5) continue;
    const holiday = nyseHolidays(y)[`${m}-${d}`] || null;
    if (holiday && CME_CLOSED.has(holiday)) continue;
    const before = new Date(Date.UTC(y, m - 1, d - 1));
    const start = nyWall(before.getUTCFullYear(), before.getUTCMonth() + 1, before.getUTCDate(), 18);
    const closeHour = holiday ? 13 : nyseEarlyClose({ year: y, month: m, day: d }) ? def.earlyClose : 17;
    const end = nyWall(y, m, d, closeHour);
    if (end > fromMs && start < toMs) sessions.push({ start, end, closeHour, holiday, early: !holiday && closeHour !== 17 });
  }
  return sessions;
}
function localClock(ms, withDay) {
  return new Intl.DateTimeFormat(undefined, withDay ? { weekday: "short", hour: "numeric", minute: "2-digit", hour12: true } : { hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(ms));
}
function cmeStatus(def, now) {
  const t = now.getTime();
  const parts = zonedParts(now, def.zone);
  const sessions = cmeSessions(def, t - 4 * 86400000, t + 8 * 86400000);
  const current = sessions.find((session) => session.start <= t && t < session.end);
  if (current) {
    const note = current.holiday ? `${current.holiday} · halts ${localClock(current.end)}` : current.early ? `Early close ${localClock(current.end)}` : "";
    return { status: "Open", parts, note, early: Boolean(current.holiday || current.early) };
  }
  const next = sessions.find((session) => session.start > t);
  const opens = next ? `Opens ${localClock(next.start, true)}` : "";
  const ny = parts, minutes = ny.hour * 60 + ny.minute;
  const weekend = (ny.weekday === "Fri" && minutes >= 17 * 60) || ny.weekday === "Sat" || (ny.weekday === "Sun" && minutes < 18 * 60);
  const holiday = nyseHolidays(ny.year)[`${ny.month}-${ny.day}`] || null;
  if (weekend && !(holiday && CME_CLOSED.has(holiday))) return { status: "Weekend", parts, note: opens };
  if (holiday) return { status: "Holiday", parts, note: `${holiday}${next ? ` · reopens ${localClock(next.start, true)}` : ""}` };
  if (minutes >= 17 * 60 && minutes < 18 * 60) return { status: "Closed", parts, note: `Daily break · reopens ${localClock(next ? next.start : t)}` };
  const halfDay = sessions.some((session) => session.early && session.end <= t && zonedParts(new Date(session.end), "America/New_York").day === ny.day);
  return { status: "Closed", parts, note: halfDay ? `Closed early · ${opens.replace("Opens", "reopens")}` : opens };
}

function sessionStatus(def, now) {
  if (def.kind === "cme") return cmeStatus(def, now);
  const parts=zonedParts(now,def.zone);
  if (def.kind === "equity") {
    // 23/5: the overnight session and the daily maintenance break.
    const t = now.getTime();
    const live = sessionIntervals(def, t - 1, t + 1).find((item) => item.start <= t && t < item.end);
    if (live && live.cls.includes("overnight")) return { status: "Overnight", parts, note: `Pre-market ${localClock(live.end)}` };
    if (live && live.cls === "brk") return { status: "Daily break", parts, note: `Overnight ${localClock(live.end)}` };
    if (overnightLive(now) && parts.weekday === "Fri" && parts.hour >= 20) return { status: "Weekend", parts };
  }
  // Stocks are closed all day Saturday and Sunday. Forex closes on Friday at 17:00 New York and reopens on Sunday at 17:00.
  if (def.kind === "equity" ? (parts.weekday === "Sat" || parts.weekday === "Sun") : forexWeekend(now)) return { status:"Weekend", parts };
  const holiday=marketHoliday(def,parts);
  if (holiday) return { status:"Holiday", parts, note:holiday };
  const hours=sessionHours(def,parts);
  const hour=parts.hour+parts.minute/60;
  const note = hours.early ? `Early close ${clockLabel(hours.close)}` : "";
  const base = { parts, hours, note, early:hours.early };
  if (hour>=hours.open && hour<hours.close) return {status:"Open",...base};
  if (hour>=hours.pre && hour<hours.open) return {status:"Pre-Market",...base};
  if (hour>=hours.close && hour<hours.post) return {status:"Post-Market",...base};
  return {status:"Closed",...base};
}
function timezoneOffsetMinutes(date, zone) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", second:"2-digit", hourCycle:"h23" }).formatToParts(date);
  const values={}; for (const part of parts) if(part.type!=="literal") values[part.type]=Number(part.value);
  return (Date.UTC(values.year,values.month-1,values.day,values.hour,values.minute,values.second)-date.getTime())/60000;
}
// When the forex market reopens (Sunday 17:00 New York) shown in the viewer's local time.
function forexReopenText(now) {
  const ny=zonedParts(now,"America/New_York");
  const daysToSunday=ny.weekday==="Fri"?2:ny.weekday==="Sat"?1:0;
  let target=new Date(now.getTime()+(daysToSunday*1440+17*60-(ny.hour*60+ny.minute))*60000);
  const t=zonedParts(target,"America/New_York"); // correct for a daylight-saving change over the weekend
  target=new Date(target.getTime()+(17*60-(t.hour*60+t.minute))*60000);
  return new Intl.DateTimeFormat(undefined,{weekday:"short",hour:"numeric",minute:"2-digit",hour12:true}).format(target);
}
function renderSessionClocks() {
  const now=new Date();
  const openCount=SESSION_DEFS.filter(def=>sessionStatus(def,now).status==="Open").length;
  const localOffset=-now.getTimezoneOffset();
  const localHour=now.getHours()+now.getMinutes()/60;
  const nowTime=new Intl.DateTimeFormat(undefined,{hour:"2-digit",minute:"2-digit",hour12:true}).format(now);
  const dateLine=$("session-date");
  if (dateLine) {
    dateLine.textContent=new Intl.DateTimeFormat(undefined,{weekday:"long",month:"long",day:"numeric"}).format(now);
    dateLine.dataset.short=new Intl.DateTimeFormat(undefined,{weekday:"short",month:"short",day:"numeric"}).format(now); // phones show this one
  }
  const labelOffset=window.matchMedia("(max-width: 800px)").matches?95:118;
  $("session-market-status").textContent=forexWeekend(now)?`Forex market · Weekend closure · reopens ${forexReopenText(now)}`:`${openCount} of ${SESSION_DEFS.length} markets open`;
  const WINDOW = 24 * 3600000;
  const windowStart = now.getTime() - WINDOW / 2, windowEnd = windowStart + WINDOW;
  // Hour lines that move with the sessions (one per local hour), with a label every 3 hours.
  const firstHour = new Date(windowStart); firstHour.setMinutes(0, 0, 0);
  let ticks = "", axis = "";
  const labelEvery = window.matchMedia("(max-width: 800px)").matches ? 6 : 3;
  for (let t = firstHour.getTime() + 3600000; t < windowEnd; t += 3600000) {
    const left = (((t - windowStart) / WINDOW) * 100).toFixed(3);
    ticks += `<i class="session-tick" style="left:${left}%"></i>`;
    const hour = new Date(t).getHours();
    if (hour % labelEvery === 0) axis += `<span style="left:${left}%">${esc(new Intl.DateTimeFormat(undefined, { hour: "numeric", hour12: true }).format(new Date(t)))}</span>`;
  }
  const rows=SESSION_DEFS.map(def=>{
    const {status,parts,note,early}=sessionStatus(def,now);
    const colorClass = def.name==="New York"?"new-york":def.name==="London"?"london":def.name==="Asia · Tokyo"?"asia":def.name.startsWith("Gold")?"gold":def.name==="NASDAQ"?"nasdaq":"sp500";
    const always = def.kind === "cme";
    // A rolling 24 hours, 12 behind and 12 ahead: the now line stays in the middle and the sessions slide past it.
    const bar = sessionIntervals(def, windowStart, windowEnd).map((item) => {
      const from = Math.max(item.start, windowStart), to = Math.min(item.end, windowEnd);
      const left = ((from - windowStart) / WINDOW) * 100, width = ((to - from) / WINDOW) * 100;
      const tip = item.title || `${localClock(item.start, true)} – ${localClock(item.end, true)}`;
      return `<span class="session-bar ${colorClass}${item.cls ? ` ${item.cls}` : ""}" title="${esc(tip)}" style="left:${left.toFixed(3)}%;width:${width.toFixed(3)}%"></span>`;
    }).join("") + ticks;
    const reopen = def.kind === "equity" && status === "Weekend" ? (overnightLive(new Date(now.getTime() + 3 * 86400000)) ? `Opens ${nextNyText(now, 0, 21)}` : `Pre-market ${preMarketReopenText(now)}`) : "";
    const state=status.toLowerCase().replace(/\s+/g,"-");
    const time=new Intl.DateTimeFormat(undefined,{timeZone:def.zone,hour:"2-digit",minute:"2-digit",hour12:true}).format(now);
    const city=def.name==="Asia · Tokyo"?"Tokyo":def.name;
    const marketLabel = city;
    return `<div class="session-row"><div class="session-city"><strong>${esc(marketLabel)}</strong><span class="session-pill ${state}">${esc(status)}</span>${always ? "" : `<small>${time}</small>`}${note?`<small class="note${early?" early":""}">${esc(note)}</small>`:""}${reopen?`<small class="note">${esc(reopen)}</small>`:""}</div><div class="session-track" data-state="${state}" aria-label="${esc(city)} ${esc(status)}, session hours on a 24 hour local timeline">${bar}</div></div>`;
  }).join("");
  $("session-clocks").innerHTML=`<div class="session-body"><div class="session-rows">${rows}</div><div class="session-axis" aria-hidden="true">${axis}</div><div class="session-now" style="left:calc(50% + ${labelOffset/2}px)" aria-hidden="true"><span>${esc(nowTime)}</span></div></div><div class="session-legend"><span><i class="legend-dot asia"></i>Asia / Tokyo</span><span><i class="legend-dot london"></i>London</span><span><i class="legend-dot new-york"></i>New York</span><span><i class="legend-dot gold"></i>Gold</span><span><i class="legend-dot nasdaq"></i>NASDAQ</span><span><i class="legend-dot sp500"></i>S&amp;P 500</span><span class="session-local-zone">${esc(Intl.DateTimeFormat().resolvedOptions().timeZone||"Local time")}</span></div><div class="session-legend session-key"><span><i class="key key-open"></i>Open</span><span><i class="key key-ext"></i>Pre / Post-Market · Overnight</span><span><i class="key key-break"></i>Daily break</span><span><i class="key key-closed"></i>Closed</span></div>`;
  // Place the line from the real track position (column widths change with screen size) and keep the time tag inside the card.
  const clocks=$("session-clocks"), body=clocks.querySelector(".session-body"), track=clocks.querySelector(".session-track"), line=clocks.querySelector(".session-now");
  if (track && line && body && body.clientWidth) {
    const frac=0.5, lineX=track.offsetLeft+track.offsetWidth*frac; // the now line stays in the middle
    line.style.left=`${lineX.toFixed(1)}px`;
    const tag=line.firstElementChild, half=tag.offsetWidth/2;
    const center=Math.min(Math.max(lineX,half-8),body.clientWidth-half+8);
    tag.style.left=`${(center-lineX).toFixed(1)}px`;
    const axis=clocks.querySelector(".session-axis");
    if (axis) { axis.style.marginLeft=`${track.offsetLeft}px`; axis.style.width=`${track.offsetWidth}px`; }
  }
}
function sessionForTrade(unix) {
  const date=new Date(unix*1000);
  const ny=zonedParts(date,"America/New_York"), london=zonedParts(date,"Europe/London"), tokyo=zonedParts(date,"Asia/Tokyo");
  if(ny.hour>=8&&ny.hour<17) return "New York";
  if(london.hour>=8&&london.hour<17) return "London";
  if(tokyo.hour>=9&&tokyo.hour<18) return "Asia";
  return "Off-hours";
}
function insightBarChart(rows, formatter=(value)=>amount("insights",value)) {
  if(!rows.length || !rows.some(row=>row.count)) return `<p class="sub">No closed trades available for this grouping.</p>`;
  const max=Math.max(...rows.map(row=>Math.abs(row.net)),0.01);
  return `<div class="insight-bars">${rows.map(row=>{const width=Math.max(1,Math.abs(row.net)/max*50);const left=row.net<0?50-width:50;return `<div class="insight-bar-row"><span class="insight-label">${esc(row.label)}</span><div class="insight-track"><i class="insight-fill ${tone(row.net)}${row.net < 0 ? " down" : ""}" style="left:${left.toFixed(1)}%;width:${width.toFixed(1)}%"></i></div><strong class="insight-value ${tone(row.net)}">${formatter(row.net)}</strong><small>${row.count} trade${row.count===1?"":"s"}</small></div>`;}).join("")}</div>`;
}
function renderInsights() {
  syncInsightPeriod();
  const {start,end}=insightPeriod==="all"?{start:-Infinity,end:Infinity}:periodBounds(insightPeriod,"insights");
  // A broker's clock can run ahead of this one, so a period that ends today has no upper limit.
  const last=end>=Date.now()/1000-2?Infinity:end;
  const closed=accountTrades().filter(t=>t.status==="closed"&&t.close_time&&t.close_time>=start&&t.close_time<=last);
  $("insights-count").textContent=`${closed.length} closed trade${closed.length===1?"":"s"}${botsOnly?" · bots only":""}`;
  const weekdays=["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"].map(label=>({label,net:0,count:0}));
  const sessions=["Asia","London","New York","Off-hours"].map(label=>({label,net:0,count:0}));
  const buckets=Array.from({length:6},(_,i)=>({label:`${String(i*4).padStart(2,"0")}:00–${String(i*4+4).padStart(2,"0")}:00`,net:0,count:0}));
  for(const trade of closed){
    const close=new Date(trade.close_time*1000); const weekday=weekdays[close.getDay()]; weekday.net+=Number(trade.net||0);weekday.count++;
    const session=sessions.find(row=>row.label===sessionForTrade(trade.open_time||trade.close_time));session.net+=Number(trade.net||0);session.count++;
    const hour=new Date(trade.open_time*1000).getHours();const bucket=buckets[Math.min(5,Math.floor(hour/4))];bucket.net+=Number(trade.net||0);bucket.count++;
  }
  // Weekends only appear when trades actually closed then (past Saturdays stay; there's no Saturday trading from Dec 5, 2026).
  paintChart($("weekday-insight"), insightBarChart(weekdays.filter((row, i) => (i !== 0 && i !== 6) || row.count)));
  paintChart($("session-insight"), insightBarChart(sessions));
  paintChart($("time-insight"), insightBarChart(buckets));
  renderBotInsight(closed);
  renderMoreInsights(closed);
  renderRInsights(closed);
  renderTagInsights(closed);
  ["bot", "r", "side", "hold", "streak", "lot", "edge", "pace", "cost", "extreme", "tag", "rating"].forEach((name) => settle($(`${name}-insight`)));
}

// ---- more insights: all from closed trades of the selected account ----
const insNet = (trade) => Number(trade.net || 0);
const insMoney = (value) => amount("insights", value);
const insPct = (value) => (value == null || !isFinite(value) ? "–" : `${value.toFixed(0)}%`);
function insGroup(label, trades) {
  const wins = trades.filter((trade) => insNet(trade) > 0).length;
  return { label, net: trades.reduce((sum, trade) => sum + insNet(trade), 0), count: trades.length, winRate: trades.length ? (wins / trades.length) * 100 : null };
}
function insightBars(rows) {
  if (!rows.length || !rows.some((row) => row.count)) return `<p class="sub">No closed trades yet.</p>`;
  const max = Math.max(...rows.map((row) => Math.abs(row.net)), 0.01);
  return `<div class="insight-bars">${rows.map((row) => {
    const width = Math.max(1, (Math.abs(row.net) / max) * 50);
    const left = row.net < 0 ? 50 - width : 50;
    const rate = row.winRate == null ? "" : ` · ${insPct(row.winRate)} won`;
    return `<div class="insight-bar-row"><span class="insight-label">${esc(row.label)}</span><div class="insight-track"><i class="insight-fill ${tone(row.net)}${row.net < 0 ? " down" : ""}" style="left:${left.toFixed(1)}%;width:${width.toFixed(1)}%"></i></div><strong class="insight-value ${tone(row.net)}">${insMoney(row.net)}</strong><small>${row.count} trade${row.count === 1 ? "" : "s"}${rate}</small></div>`;
  }).join("")}</div>`;
}
function insStats(items) {
  return `<div class="ins-stats">${items.map(([label, value, cls]) => `<div><span>${esc(label)}</span><b class="${cls || ""}">${value}</b></div>`).join("")}</div>`;
}
function insDuration(seconds) {
  if (!(seconds > 0)) return "–";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `${(seconds / 3600).toFixed(1)}h`;
  return `${(seconds / 86400).toFixed(1)}d`;
}
function insNone(what) { return `No ${what} ${insightPeriod === "all" ? "yet" : "in this period"}.`; }
// Money added up per currency, because accounts can differ (US dollars and US cents, for example).
function insNetCell(trades) {
  const sums = new Map();
  for (const trade of trades) {
    const code = String(trade.currency || "USD").toUpperCase();
    sums.set(code, (sums.get(code) || 0) + insNet(trade));
  }
  const mixed = baseCurrency() === null;
  return [...sums.entries()].map(([code, net]) => {
    const value = Math.round(net * 100) / 100;
    return `<span class="bot-net ${tone(value)}">${amount("insights", value, code)}${mixed ? ` ${esc(shownCurrency(code))}` : ""}</span>`;
  }).join("");
}
// Each bot's total, and under it the same per account. The server names the bot (`trade.bot`); manual trades come last.
function renderBotInsight(closed) {
  const box = $("bot-insight");
  if (!closed.length) { insEmpty("bot-insight"); return; }
  const groupBy = (trades, keyOf) => {
    const groups = new Map();
    for (const trade of trades) {
      const key = keyOf(trade);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(trade);
    }
    return [...groups.values()];
  };
  const rank = (trades) => trades.reduce((sum, trade) => sum + insNet(trade) * (String(trade.currency).toUpperCase() === "USC" ? 0.01 : 1), 0);
  const byNet = (a, b) => rank(b) - rank(a);
  const cells = (trades) => `<td>${trades.length}</td><td>${insPct(insGroup("", trades).winRate)}</td><td>${insNetCell(trades)}</td>`;
  const bots = groupBy(closed, (trade) => (isBotTrade(trade) ? `bot ${trade.bot || trade.magic}` : "manual"))
    .sort((a, b) => isBotTrade(b[0]) - isBotTrade(a[0]) || byNet(a, b));
  const rows = bots.map((trades) => {
    const magics = isBotTrade(trades[0]) ? [...new Set(trades.map((trade) => String(trade.magic)))] : [];
    const numbers = magics.length ? `<small>Magic ${esc(magics.slice(0, 3).join(", "))}${magics.length > 3 ? ` and ${magics.length - 3} more` : ""}</small>` : "";
    const accounts = groupBy(trades, accountKey).sort(byNet).map((list) => {
      const name = String(list[0].account || list[0].login), login = String(list[0].login);
      return `<tr class="bot-account"><td>${esc(name)}${name === login ? "" : `<small>${esc(login)}</small>`}</td>${cells(list)}</tr>`;
    }).join("");
    return `<tbody><tr class="bot-total"><td>${esc(magics.length ? trades[0].bot || magics[0] : "Manual")}${numbers}</td>${cells(trades)}</tr>${accounts}</tbody>`;
  }).join("");
  box.innerHTML = `<div class="ins-scroll"><table class="ins-table bot-table"><thead><tr><th>Bot / account</th><th>Trades</th><th>Win rate</th><th>Net</th></tr></thead>${rows}
    <tfoot><tr class="bot-total"><td>Total</td>${cells(closed)}</tr></tfoot></table></div>`;
}
function insEmpty(id) { $(id).innerHTML = `<p class="sub">${insNone("closed trades")}</p>`; }

// ---- the period Insights covers ----
function syncInsightPeriod() {
  document.querySelectorAll("#insights-period button").forEach((button) => {
    const on = button.dataset.period === insightPeriod;
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", String(on));
  });
  $("insights-custom").hidden = insightPeriod !== "custom";
  if (insightPeriod === "custom") ensureCustomDates("insights");
  const chosen = state.accounts.find((account) => accountKey(account) === filters.account);
  $("insights-note").textContent = `${chosen ? chosen.name || chosen.login : allAccountsLabel()} · ${insightPeriod === "all" ? "all time" : periodLabel(insightPeriod, "insights")}. Closed trades, in your local time.`;
}
function setInsightPeriod(period) {
  if (!INSIGHT_PERIODS.includes(period)) return;
  insightPeriod = period;
  try { localStorage.setItem("journal-insights-period", period); } catch (error) {}
  renderInsights();
  replayCharts($("page-insights"));
}

// ---- initial risk and R-multiples: a trade's net result divided by what its first stop would have lost ----
function rText(value) {
  if (value == null || !Number.isFinite(Number(value))) return "—";
  const size = Math.abs(value).toFixed(2);
  return `${Number(size) === 0 ? "" : value > 0 ? "+" : "−"}${size}R`;
}
function renderRInsights(closed) {
  const box = $("r-insight");
  const known = closed.filter((trade) => trade.risk && trade.r != null);
  if (!known.length) {
    box.innerHTML = `<p class="sub">${closed.length ? "None of these trades has a recorded stop, so there is no R to show." : insNone("closed trades")}</p>`;
    return;
  }
  const total = (list) => list.reduce((sum, trade) => sum + trade.r, 0);
  const average = (list) => (list.length ? total(list) / list.length : null);
  const won = known.filter((trade) => trade.r > 0), lost = known.filter((trade) => trade.r < 0);
  const risk = known.reduce((sum, trade) => sum + trade.risk, 0) / known.length;
  const cell = (value) => `<td class="${value == null ? "" : tone(value)}">${rText(value)}</td>`;
  const bands = [["Below −1.1R", -Infinity, -1.1], ["Around −1R", -1.1, -0.9], ["−0.9R to 0", -0.9, 0], ["0 to 1R", 0, 1], ["1R to 2R", 1, 2], ["2R and up", 2, Infinity]]
    .map(([label, low, high]) => { const list = known.filter((trade) => trade.r >= low && trade.r < high); return { label, net: total(list), count: list.length }; })
    .filter((row) => row.count);
  const table = (title, nameOf) => {
    const groups = new Map();
    for (const trade of known) { const name = nameOf(trade); groups.set(name, [...(groups.get(name) || []), trade]); }
    const rows = [...groups.entries()].sort((a, b) => total(b[1]) - total(a[1]));
    return `<div class="ins-scroll"><table class="ins-table"><thead><tr><th>${title}</th><th>Trades</th><th class="r-risk">Avg risk</th><th>Avg R</th><th>Total R</th></tr></thead><tbody>${rows.map(([name, list]) =>
      `<tr><td>${esc(name)}</td><td>${list.length}</td><td class="r-risk">${insMoney(list.reduce((sum, trade) => sum + trade.risk, 0) / list.length)}</td>${cell(average(list))}${cell(total(list))}</tr>`).join("")}</tbody></table></div>`;
  };
  box.innerHTML = insStats([
    ["Average R", rText(average(known)), tone(average(known))],
    ["Total R", rText(total(known)), tone(total(known))],
    ["Average win", rText(average(won)), won.length ? "gain" : ""],
    ["Average loss", rText(average(lost)), lost.length ? "loss" : ""],
    ["Average initial risk", insMoney(risk), ""],
  ]) + insightBarChart(bands, rText) + `<div class="ins-extremes r-tables">${table("Symbol", (trade) => trade.symbol)}${table("Bot", (trade) => botLabel(trade.magic))}</div>` +
    (known.length < closed.length ? `<p class="sub">${known.length} of ${closed.length} closed trades have a recorded first stop. The others are left out here.</p>` : "");
}

function renderMoreInsights(closed) {
  const ids = ["side-insight", "hold-insight", "streak-insight", "lot-insight", "edge-insight", "pace-insight", "cost-insight", "extreme-insight"];
  if (!closed.length) { ids.forEach(insEmpty); return; }
  const byTime = [...closed].sort((a, b) => a.close_time - b.close_time);
  const wins = closed.filter((trade) => insNet(trade) > 0);
  const losses = closed.filter((trade) => insNet(trade) < 0);

  // 1. Long vs short, overall and per symbol
  const longs = closed.filter((trade) => trade.side !== "short");
  const shorts = closed.filter((trade) => trade.side === "short");
  const symbols = [...new Set(closed.map((trade) => trade.symbol))];
  const sideRows = symbols.map((symbol) => {
    const l = longs.filter((trade) => trade.symbol === symbol), s = shorts.filter((trade) => trade.symbol === symbol);
    return { symbol, l: insGroup("", l), s: insGroup("", s) };
  }).sort((a, b) => (b.l.count + b.s.count) - (a.l.count + a.s.count));
  const cell = (g) => g.count ? `<span class="${tone(g.net)}">${insMoney(g.net)}</span><small>${g.count} · ${insPct(g.winRate)}</small>` : `<span class="muted">–</span>`;
  $("side-insight").innerHTML = insightBars([insGroup("Long", longs), insGroup("Short", shorts)]) +
    `<table class="ins-table"><thead><tr><th>Symbol</th><th>Long</th><th>Short</th></tr></thead><tbody>${sideRows.map((row) => `<tr><td>${esc(row.symbol)}</td><td>${cell(row.l)}</td><td>${cell(row.s)}</td></tr>`).join("")}</tbody></table>`;

  // 2. Hold time
  const held = (trade) => Math.max(0, trade.close_time - (trade.open_time || trade.close_time));
  const holdBuckets = [["Under 5m", 0, 300], ["5–30m", 300, 1800], ["30m–2h", 1800, 7200], ["2h–1d", 7200, 86400], ["Over 1d", 86400, Infinity]];
  const avgHold = (list) => (list.length ? list.reduce((sum, trade) => sum + held(trade), 0) / list.length : 0);
  const winHold = avgHold(wins), lossHold = avgHold(losses);
  $("hold-insight").innerHTML = insStats([
    ["Avg winner held", insDuration(winHold), "gain"],
    ["Avg loser held", insDuration(lossHold), "loss"],
  ]) + insightBars(holdBuckets.map(([label, lo, hi]) => insGroup(label, closed.filter((trade) => held(trade) >= lo && held(trade) < hi))).filter((row) => row.count)) +
    (losses.length && wins.length && lossHold > winHold * 1.5 ? `<p class="sub ins-flag">You hold losers ${(lossHold / Math.max(winHold, 1)).toFixed(1)}× longer than winners.</p>` : "");

  // 3. Streaks, and how the trade after a loss does
  let best = 0, worst = 0, run = 0, current = 0;
  for (const trade of byTime) {
    const n = insNet(trade);
    if (n > 0) run = run > 0 ? run + 1 : 1;
    else if (n < 0) run = run < 0 ? run - 1 : -1;
    else run = 0;
    best = Math.max(best, run); worst = Math.min(worst, run);
  }
  current = run;
  const after = byTime.slice(1).filter((trade, i) => insNet(byTime[i]) < 0);
  const afterGroup = insGroup("", after), all = insGroup("", closed);
  const afterAvg = after.length ? afterGroup.net / after.length : null, allAvg = all.net / closed.length;
  $("streak-insight").innerHTML = insStats([
    ["Longest win streak", `${best}`, "gain"],
    ["Longest loss streak", `${-worst}`, "loss"],
    ["Current streak", current > 0 ? `${current} won` : current < 0 ? `${-current} lost` : "–", current > 0 ? "gain" : current < 0 ? "loss" : ""],
  ]) + `<table class="ins-table"><thead><tr><th></th><th>Win rate</th><th>Avg result</th></tr></thead><tbody>
      <tr><td>Trade after a loss</td><td>${insPct(afterGroup.winRate)}</td><td class="${tone(afterAvg || 0)}">${afterAvg == null ? "–" : insMoney(afterAvg)}</td></tr>
      <tr><td>All trades</td><td>${insPct(all.winRate)}</td><td class="${tone(allAvg)}">${insMoney(allAvg)}</td></tr></tbody></table>` +
    (after.length >= 5 && afterAvg < allAvg && afterGroup.winRate < all.winRate - 5 ? `<p class="sub ins-flag">Trades right after a loss do worse than usual.</p>` : "");

  // 4. Lot size: exact sizes when there are few, otherwise four equal-count bands
  const sizes = [...new Set(closed.map((trade) => Number(trade.volume || 0)))].sort((a, b) => a - b);
  let lotRows;
  const lot = (v) => (+v).toFixed(2).replace(/\.?0+$/, "") || "0";
  if (sizes.length <= 6) {
    lotRows = sizes.map((size) => insGroup(`${lot(size)} lot${size === 1 ? "" : "s"}`, closed.filter((trade) => Number(trade.volume || 0) === size)));
  } else {
    const bands = [[0, 0.01], [0.02, 0.04], [0.05, 0.09], [0.1, 0.49], [0.5, 0.99], [1, Infinity]];
    lotRows = bands.map(([lo, hi]) => insGroup(hi === Infinity ? `${lot(lo)}+ lots` : lo === 0 ? `${lot(hi)} lots` : `${lot(lo)}–${lot(hi)}`,
      closed.filter((trade) => { const v = Math.round(Number(trade.volume || 0) * 100) / 100; return v >= lo && v <= hi; })));
  }
  $("lot-insight").innerHTML = insightBars(lotRows.filter((row) => row.count));

  // 5. Edge by symbol: expectancy and profit factor
  const edge = symbols.map((symbol) => {
    const list = closed.filter((trade) => trade.symbol === symbol);
    const w = list.filter((trade) => insNet(trade) > 0), l = list.filter((trade) => insNet(trade) < 0);
    const gp = w.reduce((sum, trade) => sum + insNet(trade), 0), gl = -l.reduce((sum, trade) => sum + insNet(trade), 0);
    return { symbol, count: list.length, rate: (w.length / list.length) * 100, avgWin: w.length ? gp / w.length : null, avgLoss: l.length ? -gl / l.length : null,
      exp: (gp - gl) / list.length, pf: gl ? gp / gl : gp > 0 ? Infinity : null, net: gp - gl };
  }).sort((a, b) => b.net - a.net);
  const pf = (v) => (v == null ? "–" : v === Infinity ? "∞" : v.toFixed(2));
  $("edge-insight").innerHTML = `<div class="ins-scroll"><table class="ins-table ins-edge"><thead><tr><th>Symbol</th><th>Trades</th><th>Win rate</th><th>Avg win</th><th>Avg loss</th><th>Per trade</th><th>Profit factor</th><th>Net</th></tr></thead><tbody>${edge.map((row) => `<tr>
      <td>${esc(row.symbol)}</td><td>${row.count}</td><td>${insPct(row.rate)}</td>
      <td class="gain">${row.avgWin == null ? "–" : insMoney(row.avgWin)}</td><td class="loss">${row.avgLoss == null ? "–" : insMoney(row.avgLoss)}</td>
      <td class="${tone(row.exp)}">${insMoney(row.exp)}</td><td class="${row.pf != null && row.pf < 1 ? "loss" : row.pf > 1 ? "gain" : ""}">${pf(row.pf)}</td><td class="${tone(row.net)}">${insMoney(row.net)}</td></tr>`).join("")}</tbody></table></div>
    <p class="sub">Per trade is what each trade earned on average. Profit factor above 1 means the symbol makes more than it loses.</p>`;

  // 6. Trades per day
  const days = new Map();
  for (const trade of closed) { const key = dayKey(trade.close_time); days.set(key, [...(days.get(key) || []), trade]); }
  const paceBands = [["1 trade", 1, 1], ["2 trades", 2, 2], ["3–4 trades", 3, 4], ["5+ trades", 5, Infinity]];
  const paceRows = paceBands.map(([label, lo, hi]) => {
    const list = [...days.values()].filter((day) => day.length >= lo && day.length <= hi);
    const net = list.reduce((sum, day) => sum + day.reduce((s, trade) => s + insNet(trade), 0), 0);
    const green = list.filter((day) => day.reduce((s, trade) => s + insNet(trade), 0) > 0).length;
    return { label, net: list.length ? net / list.length : 0, count: list.length, green: list.length ? (green / list.length) * 100 : null };
  }).filter((row) => row.count);
  $("pace-insight").innerHTML = `<p class="sub">Average result per day, by how many trades you closed that day.</p>` +
    insightBars(paceRows.map((row) => ({ ...row, winRate: null }))).replace(/(\d+) trades?<\/small>/g, "$1 days</small>").replace(/>1 days</g, ">1 day<") +
    `<p class="sub">${paceRows.map((row) => `${esc(row.label)}: ${insPct(row.green)} green`).join(" · ")}</p>`;

  // 7. Costs
  const costOf = (trade) => Number(trade.commission || 0) + Number(trade.swap || 0) + Number(trade.fee || 0);
  const gross = closed.reduce((sum, trade) => sum + Number(trade.profit || 0), 0);
  const comm = closed.reduce((sum, trade) => sum + Number(trade.commission || 0) + Number(trade.fee || 0), 0);
  const swap = closed.reduce((sum, trade) => sum + Number(trade.swap || 0), 0);
  const costs = comm + swap;
  const share = (c, g) => (g > 0 ? insPct((-c / g) * 100) : "–");
  const costRows = symbols.map((symbol) => {
    const list = closed.filter((trade) => trade.symbol === symbol);
    return { symbol, gross: list.reduce((s, trade) => s + Number(trade.profit || 0), 0), cost: list.reduce((s, trade) => s + costOf(trade), 0) };
  }).filter((row) => row.cost).sort((a, b) => a.cost - b.cost);
  $("cost-insight").innerHTML = insStats([
    ["Commission", insMoney(comm), tone(comm)],
    ["Swap", insMoney(swap), tone(swap)],
    ["Share of gross profit", share(costs, gross), costs < 0 ? "loss" : ""],
  ]) + (costRows.length ? `<table class="ins-table"><thead><tr><th>Symbol</th><th>Gross</th><th>Costs</th><th>Share</th></tr></thead><tbody>${costRows.map((row) => `<tr><td>${esc(row.symbol)}</td><td class="${tone(row.gross)}">${insMoney(row.gross)}</td><td class="${tone(row.cost)}">${insMoney(row.cost)}</td><td>${share(row.cost, row.gross)}</td></tr>`).join("")}</tbody></table>` : `<p class="sub">No commissions or swaps recorded.</p>`);

  // 8. Best and worst trades: click to open in the trade log
  const list = (items) => items.map((trade) => `<button type="button" class="ins-trade" data-ins-trade="${esc(trade.key)}">
      <span>${esc(trade.symbol)} <small>${esc(trade.side)} · ${lot(trade.volume)} lot${Number(trade.volume) === 1 ? "" : "s"}</small></span><small>${esc(when(trade.close_time))}</small><b class="${tone(insNet(trade))}">${insMoney(insNet(trade))}</b></button>`).join("");
  const top = [...closed].sort((a, b) => insNet(b) - insNet(a));
  const bestFive = top.filter((trade) => insNet(trade) > 0).slice(0, 5);
  const worstFive = top.filter((trade) => insNet(trade) < 0).reverse().slice(0, 5);
  $("extreme-insight").innerHTML = `<div class="ins-extremes"><div><h4>Best</h4>${list(bestFive) || `<p class="sub">No winners yet.</p>`}</div><div><h4>Worst</h4>${list(worstFive) || `<p class="sub">No losers yet.</p>`}</div></div>`;
}

// ---- server status (Overview) ----
const server = { lastOk: 0, lastFail: 0, ms: 0, startedAt: 0 };
function serverAgo(seconds) {
  if (seconds < 90) return `${Math.max(1, Math.round(seconds))}s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)}m`;
  if (seconds < 172800) return `${Math.round(seconds / 3600)}h`;
  return `${Math.round(seconds / 86400)}d`;
}
function pingText(ms) { return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`; }

function renderServerLive() {
  const pill = $("server-live");
  if (!pill) return;
  const now = Date.now();
  let state_ = "wait", text = "Connecting…", title = "";
  const quiet = server.lastOk ? (now - server.lastOk) / 1000 : Infinity;
  if (server.lastFail > server.lastOk) {
    state_ = "off";
    text = server.lastOk ? `Server offline · ${serverAgo(quiet)}` : "Server offline";
    title = server.lastOk ? `No answer from the journal server since ${new Date(server.lastOk).toLocaleTimeString()}.` : "The journal server is not answering.";
  } else if (server.lastOk && quiet > 12) {
    state_ = "slow";
    text = `Server not answering · ${serverAgo(quiet)}`;
    title = `Last answer at ${new Date(server.lastOk).toLocaleTimeString()}.`;
  } else if (server.lastOk) {
    // "Slow" only when the typical answer time is slow, not after one late reply.
    const recent = (server.pings || []).slice(-5).sort((a, b) => a - b);
    const typical = recent.length ? recent[Math.floor(recent.length / 2)] : server.ms;
    const slow = typical > 2000;
    state_ = slow ? "slow" : "live";
    const up = server.startedAt ? `<span class="live-up"> · up ${esc(serverAgo(now / 1000 - server.startedAt))}</span>` : "";
    text = `${slow ? "Server slow" : "Server online"} · ${pingText(server.ms)}${up}`;
    const live = (state.terminals || []).filter((terminal) => terminal.connected).length;
    const all = server.pings || [];
    title = `Journal server answered in ${server.ms} ms (typical ${typical} ms, slowest of the last ${all.length}: ${Math.max(...all, server.ms)} ms).` +
      (server.startedAt ? ` Running since ${new Date(server.startedAt * 1000).toLocaleString()}.` : "") +
      ` MetaTrader: ${live} of ${(state.terminals || []).length} terminals live.`;
  }
  pill.dataset.state = state_;
  document.documentElement.dataset.server = state_; // the dot beside the clock
  pill.title = title;
  $("server-live-text").innerHTML = text.includes("<span") ? text : esc(text);
}

let stateTag = "";
async function refresh() {
  try {
    const began = performance.now();
    const writes = noteWrites;
    const response = await fetch("/api/state", { cache: "no-store", headers: stateTag ? { "If-None-Match": stateTag } : {} });
    if (response.status === 401) return signedOut();
    if (response.status === 304) everything.as_of = Date.now() / 1000; // nothing changed since the last answer
    else {
      if (!response.ok) throw new Error(String(response.status));
      const fresh = await response.json();
      if (writes !== noteWrites || noteSaving) return; // a note was being saved: this answer may hold the older one
      everything = fresh;
      stateTag = response.headers.get("ETag") || "";
    }
    if (book === "demo" && !hasDemo()) { book = "live"; saveBook(); filters.account = bookAccount.live; }
    state = bookState(book);
    server.ms = Math.round(performance.now() - began);
    server.pings = [...(server.pings || []), server.ms].slice(-20);
    server.lastOk = Date.now();
    server.startedAt = (state.server && state.server.started_at) || 0;
    renderServerLive();
    if (filters.account !== "all" && !state.accounts.some(a => accountKey(a) === filters.account)) {
      filters.account = "all";
      localStorage.setItem(book === "live" ? "journal-account" : "journal-demo-account", "all");
    }
    noticeClosedTrades();
    openTradeLink();
    renderBookSwitch();
    renderStatus();
    renderAccountSwitch();
    syncCurrencySwitch();
    renderMetrics();
    renderTerminals();
    renderBotNames();
    renderChoiceLists();
    renderSessionClocks();
    renderInsights();
    renderTable();
    renderEditor();
    renderDashboard();
    renderReview();
    renderWatchlist();
    renderPortTrading();
    renderBell();
    loadFriday(false);
    renderFriday();
  } catch (error) {
    server.lastFail = Date.now();
    renderServerLive();
    $("status").textContent = "Journal server is not responding";
  }
}

// ---------------------------------------------------------------------------------------------
// Watchlist: live prices for the symbols you trade.
// The page polls /api/quotes only while it is on screen and the tab is visible; the server notices
// the polling and tells the MetaTrader workers to quote once a second instead of idling.
// ---------------------------------------------------------------------------------------------
const WATCH_RATES = { fast: 1000, normal: 2000, relaxed: 5000 };
const WATCH_SORTS = ["default", "symbol", "move", "pl"];
const WATCH_QUIET_SECONDS = 90; // no new tick for this long reads as a quiet or closed market
const WATCH_DELAYED_SECONDS = 8; // prices older than this are shown as delayed
const WATCH_CONFIG_SECONDS = 10; // how often the shared pin/hide list is re-read
const WATCH_SYMBOL = /^[A-Za-z0-9._#@&+!\-]{1,32}$/;
const STAR = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l2.7 5.6 6.1.8-4.5 4.3 1.1 6.1L12 16.9 6.6 19.8l1.1-6.1L3.2 9.4l6.1-.8z"/></svg>';

let watchRate = (() => {
  try { const saved = localStorage.getItem("journal-watch-rate"); return saved in WATCH_RATES ? saved : "normal"; } catch (error) { return "normal"; }
})();
let watchSort = (() => {
  try { const saved = localStorage.getItem("journal-watch-sort"); return WATCH_SORTS.includes(saved) ? saved : "default"; } catch (error) { return "default"; }
})();
let watchEdit = false;
let watchConfig = { pinned: [], extra: [], hidden: [] };
let watchConfigAt = 0;
let watchData = null; // last /api/quotes answer
let watchFailed = false;
let watchTimer = 0;
let watchBusy = false;
let watchNoteTimer = 0;
let watchSuggestKey = "";
const watchRows = new Map(); // symbol -> { el, bid, ... }

function cleanWatchConfig(raw) {
  const out = { pinned: [], extra: [], hidden: [] };
  for (const key of Object.keys(out)) {
    if (raw && Array.isArray(raw[key])) out[key] = raw[key].filter((item) => typeof item === "string");
  }
  return out;
}

function watchActive() {
  return pageName() === "watchlist" && !document.hidden;
}
function startWatch() {
  clearTimeout(watchTimer);
  if (!watchActive()) return;
  pollWatch();
}
function stopWatch() {
  clearTimeout(watchTimer);
}
async function loadWatchConfig() {
  try {
    const response = await fetch("/api/watchlist");
    if (!response.ok) throw new Error(String(response.status));
    watchConfig = cleanWatchConfig(await response.json());
    watchConfigAt = Date.now();
  } catch (error) {}
}
async function pollWatch() {
  clearTimeout(watchTimer);
  if (!watchActive()) return;
  if (!watchBusy) {
    watchBusy = true;
    try {
      if (Date.now() - watchConfigAt > WATCH_CONFIG_SECONDS * 1000) await loadWatchConfig();
      const response = await fetch("/api/quotes", { cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      watchData = await response.json();
      watchFailed = false;
    } catch (error) {
      watchFailed = true;
    } finally {
      watchBusy = false;
    }
    renderWatchlist();
  }
  if (watchActive()) watchTimer = setTimeout(pollWatch, WATCH_RATES[watchRate] || 2000);
}

// Terminals whose prices count for the account currently selected at the top of the page.
function watchTerminals() {
  const list = (watchData && watchData.terminals) || [];
  return list.filter((terminal) => {
    if (!terminal.connected) return false;
    if (filters.account === "all") return Boolean(terminal.account) && state.accounts.some((account) => accountKey(account) === accountKey(terminal.account));
    return terminal.account ? accountKey(terminal.account) === filters.account : false;
  });
}

function watchModel() {
  const trades = accountTrades(true);
  const open = new Map();
  const latest = new Map();
  for (const trade of trades) {
    if (!trade.symbol) continue;
    const stamp = trade.close_time || trade.open_time || 0;
    latest.set(trade.symbol, Math.max(latest.get(trade.symbol) || 0, stamp));
    if (trade.status !== "open") continue;
    const entry = open.get(trade.symbol) || { count: 0, long: 0, short: 0, volume: 0, byCurrency: new Map() };
    entry.count += 1;
    entry[trade.side === "short" ? "short" : "long"] += 1;
    entry.volume += Number(trade.volume || 0);
    const currency = trade.currency || "USD";
    entry.byCurrency.set(currency, (entry.byCurrency.get(currency) || 0) + Number(trade.floating || 0));
    open.set(trade.symbol, entry);
  }
  const hiddenSet = new Set(watchConfig.hidden);
  const auto = new Set([...open.keys(), ...latest.keys()]);

  const quotes = new Map();
  const missing = new Set();
  const answered = new Set();
  for (const terminal of watchTerminals()) {
    for (const symbol of terminal.missing || []) missing.add(symbol);
    for (const [symbol, quote] of Object.entries(terminal.quotes || {})) {
      answered.add(symbol);
      const best = quotes.get(symbol);
      const age = quote.quiet_for == null ? 0 : quote.quiet_for;
      const bestAge = best ? (best.quiet_for == null ? 0 : best.quiet_for) : Infinity;
      if (age < bestAge) quotes.set(symbol, quote);
    }
  }

  const ordered = [];
  const seen = new Set();
  const add = (symbol) => {
    if (!symbol || seen.has(symbol) || hiddenSet.has(symbol)) return;
    seen.add(symbol);
    ordered.push(symbol);
  };
  watchConfig.pinned.forEach(add);
  [...open.keys()].forEach(add);
  watchConfig.extra.forEach(add);
  [...latest.entries()].sort((a, b) => b[1] - a[1]).map((item) => item[0]).forEach(add);
  [...quotes.keys()].forEach(add);

  const rows = ordered.slice(0, 80).map((symbol, index) => ({
    symbol,
    index,
    pinned: watchConfig.pinned.includes(symbol),
    auto: auto.has(symbol),
    quote: quotes.get(symbol) || null,
    missing: !quotes.has(symbol) && missing.has(symbol),
    position: open.get(symbol) || null,
  }));
  const movePct = (row) => (row.quote && row.quote.change_pct != null ? Math.abs(row.quote.change_pct) : -1);
  const plTotal = (row) => (row.position ? [...row.position.byCurrency.values()].reduce((sum, value) => sum + value, 0) : -Infinity);
  const compare = {
    default: (a, b) => a.index - b.index,
    symbol: (a, b) => a.symbol.localeCompare(b.symbol, undefined, { sensitivity: "base" }),
    move: (a, b) => movePct(b) - movePct(a) || a.index - b.index,
    pl: (a, b) => plTotal(b) - plTotal(a) || a.index - b.index,
  }[watchSort] || ((a, b) => a.index - b.index);
  const pinnedRows = rows.filter((row) => row.pinned).sort((a, b) => watchConfig.pinned.indexOf(a.symbol) - watchConfig.pinned.indexOf(b.symbol));
  const rest = rows.filter((row) => !row.pinned).sort(compare);
  return [...pinnedRows, ...rest];
}

function watchPrice(value, digits) {
  if (value == null || !(Number(value) > 0)) return "—";
  const d = Math.max(0, Math.min(8, Number(digits) || 0));
  return Number(value).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
}
function watchQuietText(seconds) {
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

function sparkPoints(spark, price) {
  const values = spark.slice();
  if (price > 0 && values.length) values[values.length - 1] = price;
  if (values.length < 2) return "";
  const low = Math.min(...values);
  const high = Math.max(...values);
  const span = high - low || 1;
  return values
    .map((value, index) => {
      const x = (index / (values.length - 1)) * 96;
      const y = high === low ? 14 : 25 - ((value - low) / span) * 22;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

function newWatchRow(symbol) {
  const el = document.createElement("div");
  el.className = "watch-row";
  el.setAttribute("role", "listitem");
  el.dataset.symbol = symbol;
  el.innerHTML = `
    <div class="w-sym">
      <button type="button" class="w-name"><b></b><small></small></button>
      <span class="w-pos" hidden></span>
    </div>
    <svg class="w-spark" viewBox="0 0 96 28" preserveAspectRatio="none" aria-hidden="true"><polyline points=""/></svg>
    <div class="w-cell w-bid"><span class="w-label">Bid</span><b>—</b></div>
    <div class="w-cell w-ask"><span class="w-label">Ask</span><b>—</b></div>
    <div class="w-cell w-spread"><span class="w-label">Spread</span><b>—</b></div>
    <div class="w-cell w-chg"><span class="w-label">Day</span><b>—</b><small></small></div>
    <div class="w-cell w-range"><span class="w-label">Range</span><span class="w-track"><i></i></span><small><span></span><span></span></small></div>
    <div class="w-cell w-pl"><span class="w-label">Open P/L</span><b></b></div>
    <div class="w-act"></div>
    <div class="w-msg" hidden></div>`;
  const row = {
    el,
    bid: null,
    actKey: "",
    refs: {
      name: el.querySelector(".w-name b"),
      desc: el.querySelector(".w-name small"),
      pos: el.querySelector(".w-pos"),
      spark: el.querySelector(".w-spark polyline"),
      bid: el.querySelector(".w-bid"),
      ask: el.querySelector(".w-ask"),
      spread: el.querySelector(".w-spread b"),
      chg: el.querySelector(".w-chg"),
      range: el.querySelector(".w-range"),
      pl: el.querySelector(".w-pl"),
      act: el.querySelector(".w-act"),
      msg: el.querySelector(".w-msg"),
    },
  };
  row.refs.name.textContent = symbol;
  return row;
}

function flashCell(cell, direction) {
  cell.classList.remove("up", "down");
  void cell.offsetWidth; // restart the animation
  cell.classList.add(direction);
}

function setCell(cell, text) {
  const b = cell.querySelector("b");
  if (b.textContent !== text) b.textContent = text;
}

function updateWatchRow(row, data, isFirst, isLast) {
  const { el, refs } = row;
  const quote = data.quote;
  const pinnedEdit = data.pinned;
  el.dataset.pinned = data.pinned ? "1" : "0";
  const state = quote ? (quote.quiet_for != null && quote.quiet_for >= WATCH_QUIET_SECONDS ? "quiet" : "live") : data.missing ? "none" : "wait";
  if (el.dataset.state !== state) el.dataset.state = state;

  const description = quote ? quote.description || quote.group || "" : "";
  if (refs.desc.textContent !== description) refs.desc.textContent = description;

  // Position badge
  const position = data.position;
  if (position) {
    const side = position.short === 0 ? "Long" : position.long === 0 ? "Short" : "";
    const volume = `${Number(position.volume.toFixed(2))}`;
    const text = side ? `${side} ${volume}` : `${position.count} open`;
    refs.pos.hidden = false;
    refs.pos.textContent = text;
    refs.pos.dataset.side = side ? side.toLowerCase() : "mixed";
    refs.pos.title = `${position.count} open position${position.count === 1 ? "" : "s"} · ${position.volume.toFixed(2)} lots`;
  } else {
    refs.pos.hidden = true;
  }

  // Open P/L
  const plCell = refs.pl;
  plCell.dataset.has = position ? "1" : "0";
  if (position) {
    const parts = [...position.byCurrency.entries()];
    const text = parts.map(([currency, value]) => amount("watchlist", value, currency)).join(" · ");
    const total = parts.reduce((sum, [, value]) => sum + value, 0);
    const css = hidden.has("watchlist") ? "" : tone(total);
    const b = plCell.querySelector("b");
    if (b.textContent !== text) b.textContent = text;
    b.className = css;
  } else {
    const b = plCell.querySelector("b");
    b.textContent = "—";
    b.className = "";
  }

  // Message rows
  if (state === "wait" || state === "none") {
    refs.msg.hidden = false;
    refs.msg.textContent = state === "none"
      ? "Not available on this account. Check the symbol name in the terminal's Market Watch."
      : "Waiting for prices…";
    ["bid", "ask"].forEach((key) => setCell(refs[key], "—"));
    refs.spread.textContent = "—";
    refs.chg.querySelector("b").textContent = "—";
    refs.chg.querySelector("b").className = "";
    refs.chg.querySelector("small").textContent = "";
    refs.spark.setAttribute("points", "");
    refs.range.dataset.has = "0";
    row.bid = null;
  } else {
    const digits = quote.digits;
    const quiet = state === "quiet";
    refs.msg.hidden = !quiet;
    if (quiet) refs.msg.textContent = `No new price for ${watchQuietText(quote.quiet_for)}. The market may be closed.`;
    setCell(refs.bid, watchPrice(quote.bid || quote.price, digits));
    setCell(refs.ask, watchPrice(quote.ask, digits));
    refs.spread.textContent = quote.spread == null ? "—" : String(quote.spread);
    if (row.bid != null && quote.bid !== row.bid) {
      const direction = quote.bid > row.bid ? "up" : "down";
      flashCell(refs.bid, direction);
      flashCell(refs.ask, direction);
    }
    row.bid = quote.bid;

    const pct = quote.change_pct;
    const chgB = refs.chg.querySelector("b");
    chgB.textContent = pct == null ? "—" : signedPct(pct);
    chgB.className = pct == null ? "" : tone(pct);
    refs.chg.querySelector("small").textContent = quote.change == null ? "" : `${quote.change < 0 ? "−" : "+"}${watchPrice(Math.abs(quote.change), digits).replace(/^—$/, "0")}`;

    // 24h sparkline
    const points = sparkPoints(quote.spark || [], quote.price);
    refs.spark.setAttribute("points", points);
    const first = (quote.spark || [])[0];
    refs.spark.parentNode.dataset.dir = !points ? "" : quote.price >= first ? "up" : "down";

    // Day range with a marker at the current price
    const low = quote.day_low, high = quote.day_high;
    if (low != null && high != null && high > 0) {
      const lo = Math.min(low, quote.price || low);
      const hi = Math.max(high, quote.price || high);
      const at = hi > lo ? ((quote.price - lo) / (hi - lo)) * 100 : 50;
      refs.range.dataset.has = "1";
      refs.range.querySelector("i").style.left = `${Math.max(0, Math.min(100, at)).toFixed(1)}%`;
      const labels = refs.range.querySelectorAll("small span");
      labels[0].textContent = watchPrice(lo, digits);
      labels[1].textContent = watchPrice(hi, digits);
      refs.range.title = `Today's range ${watchPrice(lo, digits)} – ${watchPrice(hi, digits)}`;
    } else {
      refs.range.dataset.has = "0";
    }
  }

  // Row actions
  const key = [watchEdit, data.pinned, data.auto, isFirst, isLast].join();
  if (row.actKey !== key) {
    row.actKey = key;
    const star = `<button type="button" class="w-btn w-star${data.pinned ? " on" : ""}" data-w="${data.pinned ? "unpin" : "pin"}" aria-pressed="${data.pinned}" aria-label="${data.pinned ? "Unpin" : "Pin"} ${esc(data.symbol)}" title="${data.pinned ? "Unpin" : "Pin to top"}">${STAR}</button>`;
    let extra = "";
    if (watchEdit) {
      if (data.pinned && watchSort === "default") {
        extra += `<button type="button" class="w-btn" data-w="up" ${isFirst ? "disabled" : ""} aria-label="Move ${esc(data.symbol)} up" title="Move up">▲</button>`;
        extra += `<button type="button" class="w-btn" data-w="down" ${isLast ? "disabled" : ""} aria-label="Move ${esc(data.symbol)} down" title="Move down">▼</button>`;
      }
      extra += data.auto
        ? `<button type="button" class="w-btn w-text" data-w="hide" aria-label="Hide ${esc(data.symbol)}">Hide</button>`
        : `<button type="button" class="w-btn w-text" data-w="remove" aria-label="Remove ${esc(data.symbol)}">Remove</button>`;
    }
    refs.act.innerHTML = extra + star;
  }
}

function renderWatchlist() {
  const page = $("page-watchlist");
  if (!page || page.hidden) return;
  const list = $("watch-list");
  const model = watchModel();

  // Live indicator
  const live = $("watch-live");
  const terminals = watchTerminals();
  let liveState = "wait";
  let text = "Connecting…";
  if (watchFailed) {
    liveState = "off";
    text = "Journal server is not responding";
  } else if (watchData) {
    if (!terminals.length) {
      liveState = "off";
      text = (watchData.terminals || []).some((terminal) => terminal.connected) ? "No terminal for this account" : "No terminal connected";
    } else {
      const freshest = Math.min(...terminals.map((terminal) => (watchData.as_of || 0) - (terminal.updated_at || 0)));
      if (freshest > WATCH_DELAYED_SECONDS) {
        liveState = "slow";
        text = `Delayed · ${Math.round(freshest)}s old`;
      } else {
        liveState = "live";
        text = `Live · every ${WATCH_RATES[watchRate] / 1000}s`;
      }
    }
  }
  if (live.dataset.state !== liveState) live.dataset.state = liveState;
  const label = live.querySelector("span");
  if (label.textContent !== text) label.textContent = text;
  list.dataset.stale = watchFailed ? "1" : "0";

  // Rows (keyed, so a price tick never rebuilds the DOM)
  const keep = new Set(model.map((row) => row.symbol));
  for (const [symbol, row] of watchRows) {
    if (!keep.has(symbol)) {
      row.el.remove();
      watchRows.delete(symbol);
    }
  }
  const pinnedOrder = model.filter((row) => row.pinned).map((row) => row.symbol);
  let cursor = list.firstElementChild;
  for (const data of model) {
    let row = watchRows.get(data.symbol);
    if (!row) {
      row = newWatchRow(data.symbol);
      watchRows.set(data.symbol, row);
    }
    const at = pinnedOrder.indexOf(data.symbol);
    updateWatchRow(row, data, at === 0, at === pinnedOrder.length - 1);
    if (row.el === cursor) cursor = cursor.nextElementSibling;
    else list.insertBefore(row.el, cursor);
  }
  list.dataset.edit = watchEdit ? "1" : "0";
  page.querySelector(".watch-panel").dataset.edit = watchEdit ? "1" : "0";
  $("watch-empty").hidden = model.length > 0 || !watchData;

  // Hidden symbols, so they can be brought back
  const hiddenBox = $("watch-hidden");
  const hiddenList = watchConfig.hidden;
  const hiddenKey = hiddenList.join("|");
  if (hiddenBox.dataset.key !== hiddenKey) {
    hiddenBox.dataset.key = hiddenKey;
    hiddenBox.hidden = hiddenList.length === 0;
    hiddenBox.innerHTML = hiddenList.length
      ? `<span>Hidden</span>${hiddenList.map((symbol) => `<button type="button" data-restore="${esc(symbol)}" title="Show ${esc(symbol)} again">${esc(symbol)} <i aria-hidden="true">+</i></button>`).join("")}<button type="button" class="w-text" data-restore-all="1">Show all</button>`
      : "";
  }

  // Suggestions for the add box: every symbol seen in your trades that is not already listed
  const suggest = [...new Set(accountTrades(true).map((trade) => trade.symbol).filter(Boolean))]
    .filter((symbol) => !keep.has(symbol))
    .sort();
  const suggestKey = suggest.join("|");
  if (suggestKey !== watchSuggestKey) {
    watchSuggestKey = suggestKey;
    $("watch-symbols").innerHTML = suggest.map((symbol) => `<option value="${esc(symbol)}"></option>`).join("");
  }
}

function watchNote(text, bad) {
  const note = $("watch-add-note");
  note.textContent = text;
  note.dataset.bad = bad ? "1" : "0";
  clearTimeout(watchNoteTimer);
  if (text) watchNoteTimer = setTimeout(() => { note.textContent = ""; }, 5000);
}

async function watchOp(op, symbol) {
  try {
    const response = await fetch("/api/watchlist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(symbol == null ? { op } : { op, symbol }),
    });
    if (!response.ok) {
      let detail = String(response.status);
      try { detail = (await response.json()).detail || detail; } catch (error) {}
      throw new Error(detail);
    }
    watchConfig = cleanWatchConfig(await response.json());
    watchConfigAt = Date.now();
    renderWatchlist();
    return true;
  } catch (error) {
    watchNote(`Could not update the watchlist: ${error.message}`, true);
    return false;
  }
}

function openSymbolTrades(symbol) {
  clearTradeFilters();
  filters.q = symbol;
  filters.status = "all";
  filters.day = "";
  renderDayChip();
  filters.range = "all";
  $("search").value = symbol;
  $("status-filter").value = "all";
  $("range").value = "all";
  tableStamp = "";
  renderTable();
  renderReview();
  if (location.hash !== "#log") location.hash = "log";
  else showPage("log");
}

function syncWatchControls() {
  const rate = $("watch-rate");
  if (rate) rate.value = watchRate;
  const sort = $("watch-sort");
  if (sort) sort.value = watchSort;
  const edit = $("watch-edit");
  if (edit) {
    edit.textContent = watchEdit ? "Done" : "Edit";
    edit.setAttribute("aria-pressed", watchEdit ? "true" : "false");
    edit.classList.toggle("on", watchEdit);
  }
}

function bindWatchlist() {
  syncWatchControls();
  $("watch-rate").addEventListener("change", (event) => {
    watchRate = event.target.value in WATCH_RATES ? event.target.value : "normal";
    try { localStorage.setItem("journal-watch-rate", watchRate); } catch (error) {}
    renderWatchlist();
    if (watchActive()) startWatch();
  });
  $("watch-sort").addEventListener("change", (event) => {
    watchSort = WATCH_SORTS.includes(event.target.value) ? event.target.value : "default";
    try { localStorage.setItem("journal-watch-sort", watchSort); } catch (error) {}
    for (const row of watchRows.values()) row.actKey = "";
    renderWatchlist();
  });
  $("watch-edit").addEventListener("click", () => {
    watchEdit = !watchEdit;
    syncWatchControls();
    renderWatchlist();
  });
  $("watch-list").addEventListener("click", (event) => {
    const rowEl = event.target.closest(".watch-row");
    if (!rowEl) return;
    const action = event.target.closest("[data-w]");
    if (action) {
      if (!action.disabled) watchOp(action.dataset.w, rowEl.dataset.symbol);
      return;
    }
    if (!watchEdit) openSymbolTrades(rowEl.dataset.symbol);
  });
  $("watch-hidden").addEventListener("click", (event) => {
    const one = event.target.closest("[data-restore]");
    if (one) return void watchOp("show", one.dataset.restore);
    if (event.target.closest("[data-restore-all]")) watchOp("show_all");
  });
  $("watch-add").addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = $("watch-symbol");
    const symbol = input.value.trim();
    if (!symbol) return;
    if (!WATCH_SYMBOL.test(symbol)) {
      watchNote("Use the symbol name exactly as the terminal shows it, with no spaces.", true);
      return;
    }
    const shown = [...watchRows.keys()].find((name) => name.toLowerCase() === symbol.toLowerCase());
    if (shown) {
      watchNote(`${shown} is already on the list.`, false);
      input.value = "";
      return;
    }
    if (await watchOp("add", symbol)) {
      input.value = "";
      watchNote(`Added ${symbol}. Prices appear within a few seconds.`, false);
      if (watchActive()) startWatch();
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopWatch();
    else if (pageName() === "watchlist") startWatch();
  });
}

// ---------------------------------------------------------------------------------------------
// Portfolio: investments entered by hand (stocks, ETFs, funds, crypto) on any platform.
// The server does the maths (average cost, profit, value over time); this page enters and shows it.
// A holding is worth its quantity times its newest price: one the server looked up online, one you typed in,
// or the price of your latest trade. Prices are looked up when this page is opened (and by the Refresh button),
// never on a timer.

const PORT_KINDS = { stock: "Stock", etf: "ETF", fund: "Fund", crypto: "Crypto", other: "Other" };
const PORT_STALE_SECONDS = 3 * 86400;
const PORT_FEEDS = { yahoo: "Yahoo Finance", nasdaq: "Nasdaq", binance: "Binance", coinbase: "Coinbase" };

let port = null;            // newest answer from /api/investments
let portStatus = "idle";    // idle, loading, ready, missing (server without the feature) or failed
let portLoading = false;
let portCurrency = "";
try { portCurrency = localStorage.getItem("journal-port-currency") || ""; } catch (error) {}
let portFilter = "";        // symbol shown in the transaction list ("" = all)
let portForm = null;        // null while the form is closed, else { id } (id is null for a new transaction)
let portSide = "buy";
let portPriceEdit = "";     // symbol whose price is being typed
let portFocusPrice = false;
let portCashEdit = false;   // the cash balance is being typed
let portFocusCash = false;
let portArm = 0;            // transaction waiting for a second press on Delete
let portArmTimer = 0;
let portNoteTimer = 0;
let portChartModel = null;
let portBusy = false;       // a price lookup is running
let portLookupError = "";   // why the last lookup request could not be made at all
let portDraft = null;       // what was typed in the price editor, kept when the list is redrawn

function portQty(value) {
  if (isHidden("portfolio")) return MASK;
  return Number(value).toLocaleString(undefined, { maximumFractionDigits: 9 });
}
// Price per unit, converted like every other amount (so XCD mode shows XCD everywhere).
function portUnit(value, currency) {
  const n = Number(value || 0) * xcdRate(currency);
  return n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: Math.abs(n) >= 1 ? 4 : 8 });
}
function portPrivateUnit(value, currency) {
  return isHidden("portfolio") ? MASK : portUnit(value, currency);
}
function portMoney(value, currency) {
  return amount("portfolio", value, currency);
}
function portSigned(value, currency) {
  if (isHidden("portfolio")) return MASK;
  if (Math.abs(Number(value) * xcdRate(currency)) < 0.005) return money(0, currency);
  return `${Number(value) > 0 ? "+" : ""}${money(value, currency)}`;
}
function portAge(unix) {
  const seconds = Math.max(0, Date.now() / 1000 - unix);
  if (seconds < 90) return "just now";
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
  const days = Math.round(seconds / 86400);
  return days < 60 ? `${days}d ago` : `${Math.round(days / 30)}mo ago`;
}
function portDate(unix) {
  return new Date(unix * 1000).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}
function portClock(unix) {
  return new Date(unix * 1000).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}
function portLocal(unix) {
  const d = new Date(unix * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function portPlain(value) {
  return Number(value).toFixed(9).replace(/0+$/, "").replace(/\.$/, "");
}

// How a holding's price is found: mode "auto" is looked up online, "manual" stays as typed; ticker overrides the symbol.
function portSetting(symbol) {
  const found = port && port.sources ? port.sources[symbol] : null;
  return found || { mode: "auto", ticker: "", ok: null, error: "", checked_at: null, source: "" };
}
function portAutoPositions() {
  return port ? port.portfolio.positions.filter((item) => portSetting(item.symbol).mode === "auto") : [];
}

function portSymbols() {
  return port ? [...new Set(port.transactions.map((tx) => tx.symbol))].sort() : [];
}
function portLatest(symbol) {
  return port ? port.transactions.find((tx) => tx.symbol === symbol) || null : null; // newest first
}
function portPosition(symbol) {
  return port ? port.portfolio.positions.find((item) => item.symbol === symbol) || null : null;
}
// ---- MetaTrader accounts on the Portfolio page ----
// Every live account the journal sees (the account buttons do not apply here, and demo money is not wealth). US cent accounts count as dollars.
function portAccounts() {
  return bookState("live").accounts.map((account) => {
    const code = String(account.currency || "USD").toUpperCase();
    const scale = code === "USC" ? 0.01 : 1;
    return {
      key: accountKey(account),
      login: account.login,
      name: account.name || "",
      server: account.server || "",
      currency: code === "USC" ? "USD" : code,
      cents: code === "USC",
      balance: Number(account.balance || 0) * scale,
      equity: Number(account.equity || 0) * scale,
      floating: Number(account.profit || 0) * scale,
      live: instancesFor(account, everything.terminals).some((instance) => instance.connected),
    };
  });
}
function portTrading(currency) {
  const list = portAccounts().filter((account) => account.currency === currency);
  return {
    list,
    count: list.length,
    balance: list.reduce((sum, account) => sum + account.balance, 0),
    equity: list.reduce((sum, account) => sum + account.equity, 0),
    floating: list.reduce((sum, account) => sum + account.floating, 0),
  };
}
function portCurrencyList() {
  const list = port ? port.portfolio.totals.map((item) => item.currency) : [];
  for (const account of portAccounts()) if (!list.includes(account.currency)) list.push(account.currency);
  return list;
}
function portActiveCurrency() {
  const list = portCurrencyList();
  if (!list.length) return "";
  if (list.includes(portCurrency)) return portCurrency;
  // Prefer the currency that holds the most investments, as before
  return port && port.portfolio.totals.length ? port.portfolio.totals[0].currency : list[0];
}
function portEmptyTotal(currency) {
  return { currency, value: 0, cash: 0, cost: 0, realized: 0, fees: 0, count: 0, unrealized: 0, unrealized_pct: null };
}

let portTradingStamp = "";
function renderPortAccounts(currency) {
  const { list } = portTrading(currency);
  const box = $("port-trading-box");
  box.hidden = list.length === 0;
  if (!list.length) return;
  $("port-trading").innerHTML = list.map((account) => {
    const detail = [account.name, account.server, account.cents ? "cent account, shown in dollars" : ""].filter(Boolean).join(" · ");
    return `<div class="port-acct" role="listitem">
      <div class="a-name"><b>${esc(account.login)}</b><span class="p-name">${esc(detail)}</span><span class="a-state" data-live="${account.live ? "1" : "0"}">${account.live ? "Live" : "Offline"}</span></div>
      <div data-label="Balance"><b>${esc(portMoney(account.balance, currency))}</b><small>${esc(shownCurrency(currency))}</small></div>
      <div data-label="Equity"><b>${esc(portMoney(account.equity, currency))}</b><small>${esc(shownCurrency(currency))}</small></div>
      <div data-label="Floating"><b class="${tone(account.floating)}">${esc(portSigned(account.floating, currency))}</b><small>${esc(shownCurrency(currency))}</small></div>
    </div>`;
  }).join("");
}
// Called every time the MetaTrader state refreshes: only the parts that show account numbers are redrawn.
function renderPortTrading() {
  const page = $("page-portfolio");
  if (!page || page.hidden || portStatus !== "ready" || !port || !port.transactions.length) return;
  const currency = portActiveCurrency();
  const stamp = JSON.stringify([currency, showXcd, hiddenStamp(), portAccounts()]);
  if (stamp === portTradingStamp) return;
  portTradingStamp = stamp;
  renderPortCurrencies(portCurrencyList(), currency);
  renderPortSummary(port.portfolio.totals.find((item) => item.currency === currency) || portEmptyTotal(currency), currency);
  renderPortAccounts(currency);
}

function portFlash(text, bad) {
  const note = $("port-note");
  note.textContent = text;
  note.dataset.bad = bad ? "1" : "0";
  clearTimeout(portNoteTimer);
  if (text) portNoteTimer = setTimeout(() => { note.textContent = ""; }, 8000);
  if (text && bad) note.scrollIntoView({ block: "center", behavior: "smooth" });
}

async function portSend(method, url, body) {
  const response = await fetch(url, {
    method,
    cache: "no-store",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    let detail = `The server answered ${response.status}`;
    try {
      const data = await response.json();
      if (typeof data.detail === "string") detail = data.detail;
      else if (Array.isArray(data.detail)) detail = data.detail.map((item) => item.msg).join("; ");
    } catch (error) {}
    const failure = new Error(detail);
    failure.status = response.status;
    throw failure;
  }
  return response.json();
}

async function loadPortfolio() {
  if (portLoading) return;
  portLoading = true;
  if (!port) {
    portStatus = "loading";
    renderPortfolio();
  }
  try {
    port = await portSend("GET", "/api/investments");
    portStatus = "ready";
  } catch (error) {
    if (port) portFlash("Could not refresh your investments just now.", true);
    else portStatus = error.status === 404 ? "missing" : "failed";
  }
  portLoading = false;
  renderPortfolio();
}

async function refreshPortPrices(force) {
  if (portBusy || portStatus !== "ready" || !port || !portAutoPositions().length) {
    renderPortLive();
    return;
  }
  portBusy = true;
  portLookupError = "";
  renderPortLive();
  try {
    port = await portSend("POST", "/api/investments/refresh", { force: !!force });
  } catch (error) {
    portLookupError = error.status === 404 || error.status === 405
      ? "Your journal server needs to be closed and started again to look up prices."
      : error.message;
  }
  portBusy = false;
  renderPortfolio();
}

function renderPortLive() {
  const pill = $("port-live");
  if (!pill) return;
  const ready = portStatus === "ready" && port;
  const auto = ready ? portAutoPositions() : [];
  let state = "wait";
  let label = "Prices";
  let detail = "";
  if (!ready) {
    label = "Prices";
  } else if (portBusy) {
    label = "Updating prices…";
  } else if (portLookupError) {
    state = "off";
    label = "Could not fetch prices";
    detail = portLookupError;
  } else if (!auto.length) {
    label = port.portfolio.positions.length ? "Automatic prices are off" : "No open holdings";
  } else {
    const seen = auto.map((item) => ({ symbol: item.symbol, ...portSetting(item.symbol) }));
    const bad = seen.filter((entry) => entry.ok === false);
    const good = seen.filter((entry) => entry.ok === true);
    const when = Math.max(0, ...seen.map((entry) => entry.checked_at || 0));
    detail = bad.map((entry) => `${entry.symbol}: ${entry.error}`).join("\n");
    if (!bad.length && good.length) {
      state = "live";
      label = `Prices updated ${portAge(when)}`;
      detail = `Looked up ${chartWhen(when)}`;
    } else if (bad.length && good.length) {
      state = "slow";
      label = `${bad.length} of ${seen.length} not updating`;
    } else if (bad.length) {
      state = "off";
      label = "Could not fetch prices";
    } else {
      label = "Prices not checked yet";
    }
  }
  pill.dataset.state = state;
  pill.dataset.busy = portBusy ? "1" : "0";
  pill.title = detail;
  $("port-live-text").textContent = label;
  $("port-refresh").disabled = !ready || portBusy || !auto.length;
}

// ---- chart ----

function portDecimals(step) {
  for (let d = 0; d < 9; d++) {
    const scaled = step * 10 ** d;
    if (Math.abs(scaled - Math.round(scaled)) < 1e-9 * Math.max(1, scaled)) return d;
  }
  return 8;
}

// Round tick marks for a value axis: about four steps of 1, 2, 2.5 or 5 times a power of ten.
function portTicks(low, high) {
  const floorAtZero = low >= 0;
  const pad = high > low ? (high - low) * 0.08 : Math.max(Math.abs(high) * 0.05, 1);
  low -= pad;
  high += pad;
  if (floorAtZero && low < 0) low = 0;
  const raw = (high - low) / 4;
  const base = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * base).find((s) => s >= raw * 0.999) || 10 * base;
  const min = Math.floor(low / step + 1e-9) * step;
  const max = Math.ceil(high / step - 1e-9) * step;
  const ticks = [];
  for (let v = min; v <= max + step / 1000; v += step) ticks.push(Math.round(v / step) * step);
  return { min, max, step, ticks };
}

function portAxisDate(unix, spanDays) {
  const d = new Date(unix * 1000);
  if (spanDays < 2) return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (spanDays < 330) return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return d.toLocaleDateString(undefined, { month: "short", year: "2-digit" });
}

function drawPortChart() {
  const box = $("port-chart");
  if (!box || !port || $("port-body").hidden) return;
  const currency = portActiveCurrency();
  const series = port.portfolio.history[currency] || [];
  portChartModel = null;
  if (series.length < 2) {
    box.innerHTML = `<p class="sub port-chart-empty">The chart needs two moments in time. It fills in as you add trades and update prices.</p>`;
    return;
  }
  const k = xcdRate(currency);
  const masked = isHidden("portfolio");
  const width = Math.max(280, Math.round(box.clientWidth) || 640);
  const height = width < 520 ? 210 : 260;
  // The line is everything you have: holdings plus cash. The band under it is the cash part.
  const cash = series.map((point) => (point.cash || 0) * k);
  const values = series.map((point, i) => point.value * k + cash[i]);
  const costs = series.map((point) => point.cost * k);
  const hasCash = cash.some((value) => value >= 0.005);
  $("port-legend-cash").hidden = !hasCash;
  const floor = hasCash ? series.map((point) => point.value * k) : [];
  const scale = portTicks(Math.min(...values, ...costs, ...floor), Math.max(...values, ...costs));
  const digits = portDecimals(scale.step);
  const labels = scale.ticks.map((tick) => tick.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits }));
  const padL = masked ? 10 : Math.max(...labels.map((text) => text.length)) * 6.6 + 16;
  const padR = 14, padT = 14, padB = 26;
  const t0 = series[0].t, t1 = series[series.length - 1].t;
  const plotW = width - padL - padR;
  const x = (t) => padL + ((t - t0) / (t1 - t0)) * plotW;
  const y = (v) => padT + (1 - (v - scale.min) / (scale.max - scale.min)) * (height - padT - padB);
  const ink = chartInk();
  const grid = scale.ticks.map((tick) => `<line x1="${padL}" x2="${width - padR}" y1="${y(tick).toFixed(1)}" y2="${y(tick).toFixed(1)}" stroke="${ink.line}" stroke-width="1"></line>`).join("");
  const yText = masked ? "" : scale.ticks.map((tick, i) => `<text x="${padL - 8}" y="${(y(tick) + 4).toFixed(1)}" text-anchor="end" fill="${ink.muted}" font-size="11">${esc(labels[i])}</text>`).join("");
  const spanDays = (t1 - t0) / 86400;
  const xText = [0, 1, 2, 3, 4].map((i) => {
    const t = t0 + ((t1 - t0) * i) / 4;
    const anchor = i === 0 ? "start" : i === 4 ? "end" : "middle";
    return `<text x="${x(t).toFixed(1)}" y="${height - 7}" text-anchor="${anchor}" fill="${ink.muted}" font-size="10">${esc(portAxisDate(t, spanDays))}</text>`;
  }).join("");
  const line = series.map((point, i) => `${i ? "L" : "M"}${x(point.t).toFixed(1)},${y(values[i]).toFixed(1)}`).join(" ");
  // Cash changes at once when you trade, so the bottom of the band steps instead of sloping.
  let band = "";
  if (hasCash) {
    const bottom = [];
    series.forEach((point, i) => {
      const at = x(point.t).toFixed(1);
      if (i && Math.abs(cash[i] - cash[i - 1]) >= 0.005) bottom.push(`${at},${y(Math.max(scale.min, values[i] - cash[i - 1])).toFixed(1)}`);
      bottom.push(`${at},${y(values[i] - cash[i]).toFixed(1)}`);
    });
    band = `<path class="area" d="${line} L${bottom.reverse().join(" L")} Z" fill="${ink.accent}" opacity="0.28"></path>`;
  }
  const area = `${line} L${x(t1).toFixed(1)},${(height - padB).toFixed(1)} L${x(t0).toFixed(1)},${(height - padB).toFixed(1)} Z`;
  let cost = `M${x(t0).toFixed(1)},${y(series[0].cost * k).toFixed(1)}`;
  for (let i = 1; i < series.length; i++) cost += ` H${x(series[i].t).toFixed(1)} V${y(series[i].cost * k).toFixed(1)}`;
  box.innerHTML = `<svg class="chart port-svg" viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="Portfolio value over time">
    ${grid}${yText}${xText}
    <path class="area" d="${area}" fill="${ink.growth}" opacity="0.12"></path>
    ${band}
    <path class="area" d="${cost}" fill="none" stroke="${ink.muted}" stroke-width="1.6" stroke-dasharray="5 4" stroke-linejoin="round"></path>
    <path class="p-line line" pathLength="1" d="${line}" fill="none" stroke="${ink.growth}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"></path>
    <circle class="end" cx="${x(t1).toFixed(1)}" cy="${y(values[values.length - 1]).toFixed(1)}" r="3.5" fill="${ink.growth}"></circle>
    <line id="port-guide" visibility="hidden" stroke="${ink.accent}" stroke-width="1" y1="${padT}" y2="${height - padB}"></line>
    <circle id="port-dot" visibility="hidden" r="4.5" fill="${ink.growth}" stroke="${ink.accent}" stroke-width="1.5"></circle>
  </svg>`;
  portChartModel = { series, padL, plotW, t0, t1, width, height, padT, y, k, currency };
}

function hidePortTip() {
  const tip = $("port-tip");
  if (tip) tip.hidden = true;
  const guide = document.querySelector("#port-guide");
  if (guide) guide.setAttribute("visibility", "hidden");
  const dot = document.querySelector("#port-dot");
  if (dot) dot.setAttribute("visibility", "hidden");
}

function onPortMove(event) {
  const tip = $("port-tip");
  const model = portChartModel;
  const svg = event.currentTarget.querySelector("svg");
  const pointer = chartPointer(event);
  if (!svg || !model || pointer.clientX == null) {
    tip.hidden = true;
    return;
  }
  const rect = svg.getBoundingClientRect();
  const viewX = ((pointer.clientX - rect.left) / rect.width) * model.width;
  const target = model.t0 + ((viewX - model.padL) / model.plotW) * (model.t1 - model.t0);
  let lo = 0, hi = model.series.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (model.series[mid].t <= target) lo = mid;
    else hi = mid;
  }
  const index = Math.abs(model.series[lo].t - target) <= Math.abs(model.series[hi].t - target) ? lo : hi;
  const point = model.series[index];
  const px = model.padL + ((point.t - model.t0) / (model.t1 - model.t0)) * model.plotW;
  const guide = svg.querySelector("#port-guide");
  const dot = svg.querySelector("#port-dot");
  guide.setAttribute("x1", px.toFixed(1));
  guide.setAttribute("x2", px.toFixed(1));
  guide.setAttribute("visibility", "visible");
  dot.setAttribute("cx", px.toFixed(1));
  dot.setAttribute("cy", model.y((point.value + (point.cash || 0)) * model.k).toFixed(1));
  dot.setAttribute("visibility", "visible");
  const gain = point.value - point.cost;
  const pct = point.cost > 1e-9 ? (gain / point.cost) * 100 : null;
  tip.hidden = false;
  tip.innerHTML = `<strong>${esc(chartWhen(point.t))}</strong><span>Value ${esc(portMoney(point.value + (point.cash || 0), model.currency))}</span>${point.cash >= 0.005 ? `<span>Cash ${esc(portMoney(point.cash, model.currency))}</span><span>Holdings ${esc(portMoney(point.value, model.currency))}</span>` : ""}<span>Cost ${esc(portMoney(point.cost, model.currency))}</span><span class="${tone(gain)}">Profit ${esc(portSigned(gain, model.currency))}${pct == null ? "" : ` (${esc(signedPct(pct))})`}</span>`;
  const wrap = event.currentTarget.parentElement.getBoundingClientRect();
  let left = pointer.clientX - wrap.left + 14;
  const top = pointer.clientY - wrap.top - 36;
  if (left + tip.offsetWidth > wrap.width) left = Math.max(8, left - tip.offsetWidth - 28);
  tip.style.left = `${left}px`;
  tip.style.top = `${Math.max(4, top)}px`;
}

// ---- rendering ----

function renderPortCurrencies(unsorted, active) {
  const list = [...unsorted].sort(); // alphabetical, so the tabs stay put when prices move
  const box = $("port-currencies");
  const key = `${list.join("|")}>${active}`;
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  box.hidden = list.length < 2;
  box.innerHTML = list.map((code) => `<button type="button" class="switch-btn${code === active ? " on" : ""}" data-pcur="${esc(code)}" aria-pressed="${code === active ? "true" : "false"}">${esc(code)}</button>`).join("");
}

function renderPortSummary(total, currency) {
  const card = (label, value, note, cls) => `<div class="metric"><span>${label}</span><strong class="${cls || ""}">${esc(value)}</strong><em class="${cls || ""}">${esc(note)}</em></div>`;
  const shown = shownCurrency(currency);
  const trading = portTrading(currency);
  const box = $("port-summary");
  const cash = total.cash || 0;
  const cashCard = cash >= 0.005 ? [card("Cash", portMoney(cash, currency), "Ready for your next buy")] : [];
  box.dataset.cash = cashCard.length ? "1" : "0";
  if (trading.count) {
    box.dataset.cards = "6";
    setHtml(box, [
      card("Net Worth", portMoney(total.value + cash + trading.balance, currency), `${shown} · investments + ${cashCard.length ? "cash + " : ""}trading`),
      card("Investments", portMoney(total.value, currency), `${total.count} holding${total.count === 1 ? "" : "s"}`),
      ...cashCard,
      card("Trading balance", portMoney(trading.balance, currency), `${trading.count} account${trading.count === 1 ? "" : "s"} · equity ${portMoney(trading.equity, currency)}`),
      card("Unrealized profit", portSigned(total.unrealized, currency), total.unrealized_pct == null ? "On open holdings" : signedPct(total.unrealized_pct), tone(total.unrealized)),
      card("Realized profit", portSigned(total.realized, currency), "From completed sales", tone(total.realized)),
      card("Cost", portMoney(total.cost, currency), "Paid, fees included"),
    ].join(""));
    return;
  }
  box.dataset.cards = "4";
  setHtml(box, [
    card("Value", portMoney(total.value + cash, currency), `${shown} · ${total.count} holding${total.count === 1 ? "" : "s"}${cashCard.length ? " + cash" : ""}`),
    ...cashCard,
    card("Cost", portMoney(total.cost, currency), "Paid, fees included"),
    card("Unrealized profit", portSigned(total.unrealized, currency), total.unrealized_pct == null ? "On open holdings" : signedPct(total.unrealized_pct), tone(total.unrealized)),
    card("Realized profit", portSigned(total.realized, currency), "From completed sales", tone(total.realized)),
  ].join(""));
}

function renderPortPriceNote(positions) {
  const note = $("port-price-note");
  if (!positions.length) {
    note.textContent = "No open holdings.";
    return;
  }
  const auto = positions.filter((item) => portSetting(item.symbol).mode === "auto");
  const manual = positions.filter((item) => portSetting(item.symbol).mode !== "auto");
  const lines = [];
  if (auto.length) {
    lines.push("Prices update when you open this page.");
  }
  for (const item of auto) {
    const setting = portSetting(item.symbol);
    if (setting.ok === false) {
      lines.push(`<span class="port-warn"><b>${esc(item.symbol)}</b> not updated: ${esc(setting.error)}. Showing the price from ${esc(portAge(item.price_time))}.</span>`);
    }
  }
  if (manual.length) {
    const oldest = manual.reduce((a, b) => (a.price_time <= b.price_time ? a : b));
    const names = manual.map((item) => item.symbol).join(", ");
    const age = Date.now() / 1000 - oldest.price_time > PORT_STALE_SECONDS ? ` Last set ${portAge(oldest.price_time)}.` : "";
    lines.push(`${esc(names)}: manual price.${esc(age)}`);
  }
  note.innerHTML = lines.map((line) => (line.startsWith("<span") ? line : `<span>${line}</span>`)).join("");
}

function portHint(currency, auto) {
  return `Per unit in ${currency}. ${auto ? "Updates automatically." : "Stays as typed."}`;
}

function portRow(item) {
  const cur = item.currency;
  const editing = portPriceEdit === item.symbol;
  const setting = portSetting(item.symbol);
  const failing = setting.mode === "auto" && setting.ok === false;
  const stale = failing || Date.now() / 1000 - item.price_time > PORT_STALE_SECONDS;
  const source = item.price_source === "auto" ? PORT_FEEDS[item.price_from] || "online" : item.price_source === "manual" ? "entered" : "last trade";
  const warning = failing ? `\u26A0\uFE0E ` : "";
  const reason = failing ? `Could not update: ${setting.error}. ` : "";
  const tags = [PORT_KINDS[item.kind] || item.kind, ...item.platforms].filter(Boolean).map((tag) => `<i>${esc(tag)}</i>`).join("");
  const share = Math.max(0, Math.min(100, item.allocation_pct || 0));
  const priceCell = editing
    ? `<form class="p-price-form" data-symbol="${esc(item.symbol)}">
        <div class="p-price-line"><input type="number" name="price" step="any" inputmode="decimal" min="0" value="${esc(String(item.price))}" aria-label="New price of ${esc(item.symbol)} in ${esc(cur)}" /><button type="submit">Save</button><button type="button" class="ghost" data-pa="cancel-price" aria-label="Cancel">×</button></div>
        <label class="p-auto"><input type="checkbox" name="auto"${setting.mode === "auto" ? " checked" : ""} /><span>Auto-update</span></label>
        <label class="p-ticker"><span>Ticker</span><input type="text" name="ticker" maxlength="24" value="${esc(setting.ticker)}" placeholder="${esc(item.symbol)}" autocapitalize="characters" autocomplete="off" autocorrect="off" spellcheck="false" aria-label="Ticker to look up for ${esc(item.symbol)}" /></label>
      </form><small class="p-hint" data-cur="${esc(cur)}">${esc(portHint(cur, setting.mode === "auto"))}</small>`
    : `<b>${esc(portUnit(item.price, cur))}</b><small data-stale="${stale ? "1" : "0"}" title="${esc(`${reason}${chartWhen(item.price_time)}`)}">${warning}${esc(source)} · ${esc(portAge(item.price_time))}</small>`;
  return `<div class="port-row" role="listitem" data-symbol="${esc(item.symbol)}" data-editing="${editing ? "1" : "0"}">
    <div class="p-sym"><b>${esc(item.symbol)}</b>${item.name ? `<span class="p-name">${esc(item.name)}</span>` : ""}<span class="p-tags">${tags}</span></div>
    <div class="p-qty" data-label="Quantity">${esc(portQty(item.quantity))}</div>
    <div class="p-avg" data-label="Avg cost">${esc(portUnit(item.avg_cost, cur))}</div>
    <div class="p-price" data-label="Price">${priceCell}</div>
    <div class="p-value" data-label="Value"><b>${esc(portMoney(item.value, cur))}</b><small>${esc(shownCurrency(cur))}</small></div>
    <div class="p-pl" data-label="Profit / loss"><b class="${tone(item.unrealized)}">${esc(portSigned(item.unrealized, cur))}</b><small class="${tone(item.unrealized)}">${esc(item.unrealized_pct == null ? "—" : signedPct(item.unrealized_pct))}</small></div>
    <div class="p-share" data-label="Share"><span class="p-bar"><i style="width:${share.toFixed(1)}%"></i></span><small>${share.toFixed(1)}%</small></div>
    <div class="p-act"><button type="button" class="ghost" data-pa="price">Price</button><button type="button" class="ghost" data-pa="buy">Buy</button><button type="button" class="ghost" data-pa="sell">Sell</button></div>
  </div>`;
}

// Cash sits under the holdings. Sales add to it and buys draw on it; the balance can also be typed in.
function portCashRow(total) {
  if (total.cash == null) return ""; // a currency without transactions, or a server from before cash
  const cur = total.currency;
  const whole = total.value + total.cash;
  const share = whole > 0 ? (total.cash / whole) * 100 : 0;
  const entered = total.cash_entered_at;
  const blank = `<div class="p-blank">—</div>`;
  const editor = `<div class="p-price"><form class="p-price-form p-cash-form">
      <div class="p-price-line"><input type="number" name="amount" step="any" inputmode="decimal" min="0" value="${esc(String(Number(total.cash.toFixed(2))))}" aria-label="Cash you have in ${esc(cur)}" /><button type="submit">Save</button><button type="button" class="ghost" data-pa="cancel-cash" aria-label="Cancel">×</button></div>
    </form><small class="p-hint">What you have now, in ${esc(cur)}. Later trades change it from here.</small></div>`;
  return `<div class="port-row port-cash" role="listitem" data-cash="${esc(cur)}" data-editing="${portCashEdit ? "1" : "0"}">
    <div class="p-sym"><b>Cash</b><span class="p-name">${entered ? `Entered ${esc(portAge(entered))}` : "From your sales"}</span></div>
    ${portCashEdit ? editor : blank + blank + blank}
    <div class="p-value" data-label="Value"><b>${esc(portMoney(total.cash, cur))}</b><small>${esc(shownCurrency(cur))}</small></div>
    ${blank}
    <div class="p-share" data-label="Share"><span class="p-bar"><i style="width:${share.toFixed(1)}%"></i></span><small>${share.toFixed(1)}%</small></div>
    <div class="p-act"><button type="button" class="ghost" data-pa="cash">Set balance</button>${entered ? `<button type="button" class="ghost" data-pa="undo-cash">Undo</button>` : ""}</div>
  </div>`;
}

function renderPortPositions(positions, total) {
  if (portPriceEdit && !positions.some((item) => item.symbol === portPriceEdit)) portPriceEdit = "";
  const box = $("port-positions");
  // A lookup can finish while a price is being typed: remember the fields, redraw, then put them back.
  const open = box.querySelector(".p-price-form[data-symbol]");
  const draft = open && open.dataset.symbol === portPriceEdit
    ? { symbol: portPriceEdit, price: open.elements.price.value, auto: open.elements.auto.checked, ticker: open.elements.ticker.value, focus: document.activeElement && open.contains(document.activeElement) ? document.activeElement.name : "" }
    : null;
  const cashOpen = box.querySelector(".p-cash-form");
  const cashRow = cashOpen && cashOpen.closest(".port-row");
  const cashDraft = cashRow && portCashEdit && cashRow.dataset.cash === total.currency
    ? { amount: cashOpen.elements.amount.value, focus: document.activeElement === cashOpen.elements.amount }
    : null;
  box.innerHTML = (positions.length ? positions.map(portRow).join("") : `<p class="sub port-none">No open holdings in this currency.</p>`) + portCashRow(total);
  const cashInput = box.querySelector(".p-cash-form input");
  if (cashInput && cashDraft) {
    cashInput.value = cashDraft.amount;
    if (cashDraft.focus) cashInput.focus();
  } else if (cashInput && portFocusCash) {
    cashInput.focus();
    cashInput.select();
  }
  portFocusCash = false;
  if (draft) {
    const form = box.querySelector(".p-price-form[data-symbol]");
    if (form && form.dataset.symbol === draft.symbol) {
      form.elements.price.value = draft.price;
      form.elements.auto.checked = draft.auto;
      form.elements.ticker.value = draft.ticker;
      if (draft.focus && form.elements[draft.focus]) form.elements[draft.focus].focus();
    }
  }
  if (portPriceEdit && portFocusPrice) {
    const input = box.querySelector(".p-price-form[data-symbol] input");
    if (input) {
      input.focus();
      input.select();
    }
  }
  portFocusPrice = false;
}

function renderPortClosed(closed) {
  const box = $("port-closed-box");
  box.hidden = closed.length === 0;
  if (!closed.length) return;
  $("port-closed-title").textContent = `Closed positions (${closed.length})`;
  $("port-closed").innerHTML = closed.map((item) => `<div class="port-closed-row"><b>${esc(item.symbol)}</b><span class="p-name">${esc(item.name)}</span><span class="p-dates">${esc(portDate(item.first_time))} → ${esc(portDate(item.closed_time))}</span><b class="${tone(item.realized)}">${esc(portSigned(item.realized, item.currency))}</b></div>`).join("");
}

function portTxRow(tx) {
  const gross = tx.quantity * tx.price;
  const total = tx.side === "buy" ? gross + tx.fee : gross - tx.fee;
  const armed = portArm === tx.id;
  return `<div class="port-tx-row" role="listitem" data-id="${tx.id}">
    <div class="t-date" data-label="Date"><b>${esc(portDate(tx.time))}</b><small>${esc(portClock(tx.time))}</small></div>
    <div class="t-side"><span class="side-pill" data-side="${tx.side}">${tx.side === "buy" ? "Buy" : "Sell"}</span></div>
    <div class="t-sym" data-label="Holding"><b>${esc(tx.symbol)}</b>${tx.name ? `<small>${esc(tx.name)}</small>` : ""}</div>
    <div class="t-qty" data-label="Quantity">${esc(portQty(tx.quantity))}</div>
    <div class="t-price" data-label="Price">${esc(portPrivateUnit(tx.price, tx.currency))}</div>
    <div class="t-fee" data-label="Fee">${tx.fee ? esc(portMoney(tx.fee, tx.currency)) : "—"}</div>
    <div class="t-total" data-label="${tx.side === "buy" ? "Cost" : "Proceeds"}"><b>${esc(portMoney(total, tx.currency))}</b><small>${esc(shownCurrency(tx.currency))}</small></div>
    <div class="t-plat" data-label="Platform">${esc(tx.platform || "—")}${tx.note ? `<small title="${esc(tx.note)}">${esc(tx.note)}</small>` : ""}</div>
    <div class="t-act"><button type="button" class="ghost" data-ta="edit">Edit</button><button type="button" class="ghost${armed ? " armed" : ""}" data-ta="delete">${armed ? "Sure?" : "Delete"}</button></div>
  </div>`;
}

function renderPortTx() {
  const filter = $("port-filter");
  const symbols = portSymbols();
  const key = symbols.join("|");
  if (filter.dataset.key !== key) {
    filter.dataset.key = key;
    filter.innerHTML = `<option value="">All holdings</option>${symbols.map((symbol) => `<option value="${esc(symbol)}">${esc(symbol)}</option>`).join("")}`;
  }
  if (portFilter && !symbols.includes(portFilter)) portFilter = "";
  filter.value = portFilter;
  $("port-tx").innerHTML = port.transactions.filter((tx) => !portFilter || tx.symbol === portFilter).map(portTxRow).join("");
}

function fillPortLists() {
  const symbols = portSymbols();
  const platforms = [...new Set(port.transactions.map((tx) => tx.platform).filter(Boolean))].sort();
  const key = `${symbols.join("|")}#${platforms.join("|")}`;
  const box = $("port-symbols");
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  box.innerHTML = symbols.map((symbol) => `<option value="${esc(symbol)}"></option>`).join("");
  $("port-platforms").innerHTML = platforms.map((name) => `<option value="${esc(name)}"></option>`).join("");
}

function renderPortfolio() {
  const page = $("page-portfolio");
  if (!page || page.hidden) return;
  const ready = portStatus === "ready" && port;
  let problem = "";
  if (!ready) {
    if (portStatus === "missing") problem = "Your journal server does not have the investments feature yet. Close it and start it again (run.bat), then reload this page.";
    else if (portStatus === "failed") problem = "Could not load your investments. The journal server is not responding.";
    else problem = "Loading your investments…";
  }
  const problemBox = $("port-problem");
  problemBox.textContent = problem;
  problemBox.hidden = !problem;
  $("port-open").disabled = !ready;
  renderPortLive();
  if (!ready) {
    $("port-body").hidden = true;
    $("port-empty").hidden = true;
    $("port-form").hidden = true;
    return;
  }
  const has = port.transactions.length > 0;
  $("port-empty").hidden = has;
  $("port-body").hidden = !has;
  fillPortLists();
  if (!has) {
    renderPortCurrencies([], "");
    return;
  }
  const totals = port.portfolio.totals;
  const currency = portActiveCurrency();
  const total = totals.find((item) => item.currency === currency) || portEmptyTotal(currency);
  const positions = port.portfolio.positions.filter((item) => item.currency === currency);
  renderPortCurrencies(portCurrencyList(), currency);
  renderPortSummary(total, currency);
  renderPortAccounts(currency);
  portTradingStamp = "";
  renderPortPriceNote(positions);
  drawPortChart();
  settle($("port-chart"));
  renderPortPositions(positions, total);
  settle($("port-positions"), [currency, ...positions.map((item) => item.symbol + ":" + (item.allocation_pct || 0).toFixed(1))].join("|"));
  renderPortClosed(port.portfolio.closed.filter((item) => item.currency === currency));
  renderPortTx();
}

// ---- the add / edit form ----

function setPortSide(side) {
  portSide = side === "sell" ? "sell" : "buy";
  document.querySelectorAll("#port-side button").forEach((button) => {
    const on = button.dataset.side === portSide;
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", on ? "true" : "false");
  });
  $("port-form").dataset.side = portSide;
  const editing = portForm && portForm.id != null;
  $("port-form-title").textContent = editing ? "Edit transaction" : portSide === "sell" ? "Record a sale" : "Record a purchase";
  $("port-save").textContent = editing ? "Save changes" : portSide === "sell" ? "Save sale" : "Save purchase";
  syncPortHold();
  updatePortTotal();
}

function updatePortTotal() {
  const quantity = parseFloat($("port-qty").value);
  const price = parseFloat($("port-price").value);
  const fee = parseFloat($("port-fee").value) || 0;
  const code = ($("port-cur-in").value.trim() || "USD").toUpperCase();
  const box = $("port-total");
  if (!(quantity > 0) || !(price >= 0)) {
    box.textContent = "";
    return;
  }
  const total = portSide === "buy" ? quantity * price + fee : quantity * price - fee;
  const text = total.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: Math.abs(total) < 1 ? 6 : 2 });
  box.textContent = `${portSide === "buy" ? "Total cost" : "You receive"}: ${text} ${code}`;
}

function syncPortHold() {
  const box = $("port-hold");
  const symbol = $("port-symbol").value.trim().toUpperCase();
  const editing = portForm && portForm.id != null;
  if (portSide === "buy" && !editing) {
    const code = ($("port-cur-in").value.trim() || "USD").toUpperCase();
    const total = port ? port.portfolio.totals.find((item) => item.currency === code) : null;
    box.textContent = total && total.cash >= 0.005 ? `Cash available: ${portMoney(total.cash, code)} ${shownCurrency(code)}. This buy uses it first.` : "";
    return;
  }
  if (portSide !== "sell" || !symbol || editing) {
    box.textContent = "";
    return;
  }
  const position = portPosition(symbol);
  box.innerHTML = position
    ? `You hold ${esc(portQty(position.quantity))} ${esc(symbol)} <button type="button" class="link-btn" data-pa="sell-all">Sell all</button>`
    : `You do not hold any ${esc(symbol)}.`;
}

// A symbol keeps one currency for good, so once it has a transaction the field is locked to it.
function lockPortCurrency() {
  const symbol = $("port-symbol").value.trim().toUpperCase();
  const own = portForm ? portForm.id : null;
  const others = port ? port.transactions.filter((tx) => tx.symbol === symbol && tx.id !== own) : [];
  const input = $("port-cur-in");
  if (others.length) {
    input.value = others[0].currency;
    input.readOnly = true;
    input.title = `${symbol} is tracked in ${others[0].currency}`;
  } else {
    input.readOnly = false;
    input.title = "";
  }
}

function openPortForm(preset = {}) {
  if (!port) return;
  const editing = preset.id != null;
  const known = preset.symbol ? portLatest(preset.symbol) : null;
  const newest = port.transactions[0];
  portForm = { id: editing ? preset.id : null };
  $("port-symbol").value = preset.symbol || "";
  $("port-name").value = preset.name != null ? preset.name : known ? known.name : "";
  $("port-kind").value = preset.kind || (known ? known.kind : "stock");
  $("port-platform").value = preset.platform != null ? preset.platform : known ? known.platform : newest ? newest.platform : "";
  $("port-time").value = portLocal(preset.time || Date.now() / 1000);
  $("port-qty").value = preset.quantity != null ? String(preset.quantity) : "";
  $("port-price").value = preset.price != null ? String(preset.price) : "";
  $("port-fee").value = preset.fee ? String(preset.fee) : "";
  $("port-cur-in").value = preset.currency || (known ? known.currency : portActiveCurrency() || "USD");
  $("port-note-in").value = preset.note || "";
  $("port-error").textContent = "";
  lockPortCurrency();
  setPortSide(preset.side || "buy");
  $("port-form").hidden = false;
  $("port-open").setAttribute("aria-expanded", "true");
  $("port-open").textContent = "Close form";
  $("port-form").scrollIntoView({ block: "nearest", behavior: "smooth" });
  const first = [$("port-symbol"), $("port-qty"), $("port-price")].find((input) => !input.value) || $("port-qty");
  first.focus({ preventScroll: true });
}

function closePortForm() {
  portForm = null;
  $("port-form").hidden = true;
  $("port-error").textContent = "";
  $("port-open").setAttribute("aria-expanded", "false");
  $("port-open").textContent = "+ Add transaction";
}

async function savePortForm() {
  const error = (text) => { $("port-error").textContent = text; };
  const symbol = $("port-symbol").value.trim().toUpperCase();
  const quantity = parseFloat($("port-qty").value);
  const price = parseFloat($("port-price").value);
  const feeText = $("port-fee").value.trim();
  const fee = feeText === "" ? 0 : parseFloat(feeText);
  const time = Math.floor(new Date($("port-time").value).getTime() / 1000);
  if (!symbol) return error("Enter the symbol, for example AAPL or BTC.");
  if (!/^[A-Za-z0-9._\-]{1,24}$/.test(symbol)) return error("The symbol can use letters, numbers, dots, dashes and underscores, with no spaces.");
  if (!(quantity > 0)) return error("Enter how many you bought or sold (more than 0).");
  if (!(price >= 0)) return error("Enter the price per unit.");
  if (!(fee >= 0)) return error("The fee cannot be negative.");
  if (!Number.isFinite(time)) return error("Choose the date and time of the trade.");
  if (time > Date.now() / 1000 + 86400) return error("That date is in the future.");
  const body = {
    symbol,
    name: $("port-name").value.trim(),
    kind: $("port-kind").value,
    platform: $("port-platform").value.trim(),
    side: portSide,
    quantity,
    price,
    fee,
    currency: ($("port-cur-in").value.trim() || "USD").toUpperCase(),
    time,
    note: $("port-note-in").value.trim(),
  };
  const editing = portForm && portForm.id != null;
  const save = $("port-save");
  save.disabled = true;
  error("");
  try {
    port = await portSend(editing ? "PUT" : "POST", editing ? `/api/investments/transactions/${portForm.id}` : "/api/investments/transactions", body);
    portStatus = "ready";
    portCurrency = body.currency;
    try { localStorage.setItem("journal-port-currency", portCurrency); } catch (failure) {}
    closePortForm();
    portFlash(editing ? `Saved your changes to ${symbol}.` : portSide === "sell" ? `Recorded the sale of ${symbol}.` : `Recorded the purchase of ${symbol}.`, false);
    renderPortfolio();
    refreshPortPrices(true); // a new or changed holding gets its price straight away
  } catch (failure) {
    error(failure.message);
  } finally {
    save.disabled = false;
  }
}

async function savePortPrice(form) {
  const symbol = form.dataset.symbol;
  const item = portPosition(symbol);
  const price = parseFloat(form.elements.price.value);
  if (!(price > 0)) return portFlash("Enter a price above 0.", true);
  const setting = portSetting(symbol);
  const mode = form.elements.auto.checked ? "auto" : "manual";
  const ticker = form.elements.ticker.value.trim().toUpperCase();
  const settingsChanged = mode !== setting.mode || ticker !== setting.ticker;
  const priceChanged = !item || price !== Number(item.price);
  let lookup = false;
  try {
    if (settingsChanged) port = await portSend("PUT", "/api/investments/source", { symbol, mode, ticker });
    if (priceChanged) port = await portSend("PUT", "/api/investments/price", { symbol, price });
    portPriceEdit = "";
    if (priceChanged) portFlash(`Updated the price of ${symbol}.`, false);
    else if (settingsChanged) portFlash(mode === "auto" ? `${symbol} will be priced from the internet.` : `${symbol} now keeps the price you type.`, false);
    lookup = mode === "auto" && settingsChanged && !priceChanged;
  } catch (failure) {
    portFlash(failure.message, true);
  }
  renderPortfolio();
  if (lookup) refreshPortPrices(true);
}

async function savePortCash(form) {
  const currency = form.closest(".port-row").dataset.cash;
  const amount = parseFloat(form.elements.amount.value);
  if (!(amount >= 0)) return portFlash("Enter the cash you have, 0 or more.", true);
  try {
    port = await portSend("PUT", "/api/investments/cash", { currency, amount });
    portCashEdit = false;
    portFlash(`Set your ${currency} cash.`, false);
  } catch (failure) {
    portFlash(failure.message, true);
  }
  renderPortfolio();
}

async function undoPortCash(currency) {
  try {
    port = await portSend("DELETE", `/api/investments/cash/${encodeURIComponent(currency)}`);
    portCashEdit = false;
    portFlash(`Removed the last ${currency} cash balance you entered.`, false);
  } catch (failure) {
    portFlash(failure.message, true);
  }
  renderPortfolio();
}

async function deletePortTx(id) {
  clearTimeout(portArmTimer);
  portArm = 0;
  try {
    port = await portSend("DELETE", `/api/investments/transactions/${id}`);
    portFlash("Deleted the transaction.", false);
  } catch (failure) {
    portFlash(failure.message, true);
  }
  renderPortfolio();
}

function bindPortfolio() {
  $("port-open").addEventListener("click", () => {
    if (portForm) closePortForm();
    else openPortForm({});
  });
  $("port-cancel").addEventListener("click", closePortForm);
  $("port-refresh").addEventListener("click", () => refreshPortPrices(true));
  $("port-side").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-side]");
    if (button) setPortSide(button.dataset.side);
  });
  $("port-form").addEventListener("input", (event) => {
    updatePortTotal();
    if (event.target.id === "port-symbol" || event.target.id === "port-cur-in") syncPortHold();
  });
  $("port-symbol").addEventListener("change", () => {
    const symbol = $("port-symbol").value.trim().toUpperCase();
    $("port-symbol").value = symbol;
    const known = portLatest(symbol);
    if (known && !(portForm && portForm.id != null)) {
      if (!$("port-name").value) $("port-name").value = known.name;
      $("port-kind").value = known.kind;
      if (!$("port-platform").value) $("port-platform").value = known.platform;
    }
    lockPortCurrency();
    syncPortHold();
    updatePortTotal();
  });
  $("port-form").addEventListener("submit", (event) => {
    event.preventDefault();
    savePortForm();
  });
  $("port-form").addEventListener("keydown", (event) => {
    if (event.key === "Escape") closePortForm();
  });
  $("port-hold").addEventListener("click", (event) => {
    if (!event.target.closest("[data-pa='sell-all']")) return;
    const position = portPosition($("port-symbol").value.trim().toUpperCase());
    if (!position) return;
    $("port-qty").value = portPlain(position.quantity);
    updatePortTotal();
    $("port-price").focus();
  });
  $("port-currencies").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-pcur]");
    if (!button) return;
    portCurrency = button.dataset.pcur;
    portCashEdit = false;
    try { localStorage.setItem("journal-port-currency", portCurrency); } catch (error) {}
    renderPortfolio();
  });
  $("port-positions").addEventListener("click", (event) => {
    const button = event.target.closest("[data-pa]");
    const row = event.target.closest(".port-row");
    if (!button || !row) return;
    const symbol = row.dataset.symbol;
    const action = button.dataset.pa;
    if (action === "price") {
      portPriceEdit = symbol;
      portFocusPrice = true;
      renderPortfolio();
    } else if (action === "cancel-price") {
      portPriceEdit = "";
      renderPortfolio();
    } else if (action === "cash") {
      portCashEdit = true;
      portFocusCash = true;
      renderPortfolio();
    } else if (action === "cancel-cash") {
      portCashEdit = false;
      renderPortfolio();
    } else if (action === "undo-cash") {
      undoPortCash(row.dataset.cash);
    } else if (action === "buy" || action === "sell") {
      openPortForm({ symbol, side: action });
    }
  });
  $("port-positions").addEventListener("change", (event) => {
    const box = event.target.closest(".p-auto");
    const form = event.target.closest(".p-price-form");
    if (!box || !form) return;
    const hint = form.parentElement.querySelector(".p-hint");
    if (hint) hint.textContent = portHint(hint.dataset.cur, form.elements.auto.checked);
  });
  $("port-positions").addEventListener("submit", (event) => {
    const form = event.target.closest(".p-price-form");
    if (!form) return;
    event.preventDefault();
    if (form.classList.contains("p-cash-form")) savePortCash(form);
    else savePortPrice(form);
  });
  $("port-tx").addEventListener("click", (event) => {
    const button = event.target.closest("[data-ta]");
    const row = event.target.closest(".port-tx-row");
    if (!button || !row || !port) return;
    const id = Number(row.dataset.id);
    const tx = port.transactions.find((item) => item.id === id);
    if (!tx) return;
    if (button.dataset.ta === "edit") {
      openPortForm({ ...tx });
    } else if (portArm === id) {
      deletePortTx(id);
    } else {
      portArm = id;
      clearTimeout(portArmTimer);
      portArmTimer = setTimeout(() => { portArm = 0; renderPortTx(); }, 4000);
      renderPortTx();
    }
  });
  $("port-filter").addEventListener("change", (event) => {
    portFilter = event.target.value;
    renderPortTx();
  });
  const chart = $("port-chart");
  chart.addEventListener("mousemove", onPortMove);
  chart.addEventListener("mouseleave", hidePortTip);
  chart.addEventListener("touchstart", onPortMove, { passive: true });
  chart.addEventListener("touchmove", onPortMove, { passive: true });
  let resizeTimer = 0;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (!$("page-portfolio").hidden) drawPortChart();
    }, 150);
  });
}

function bind() {
  syncAppearance();
  syncPrivacyControls();
  syncCurrencySwitch();
  document.addEventListener("click", (event) => {
    const cur = event.target.closest("button[data-currency]");
    if (cur) {
      setCurrency(cur.dataset.currency === "XCD");
      return;
    }
    const equity = event.target.closest("[data-equity-unit]");
    if (equity) { setEquityUnit(equity.dataset.equityUnit); return; }
    const eye = event.target.closest("[data-eye-page]");
    if (eye) {
      togglePage(eye.dataset.eyePage);
      return;
    }
    const toggle = event.target.closest("[data-hide-key]");
    if (toggle) toggleKey(toggle.dataset.hideKey);
  });
  $("cumulative-mode").addEventListener("change", (event) => {
    curveMode = event.target.value === "percent" ? "percent" : "profit";
    localStorage.setItem("journal-cumulative-mode", curveMode);
    dashStamp = "";
    renderDashboard();
  });
  $("theme-grid").addEventListener("click", (event) => {
    const tile = event.target.closest("[data-theme-pick]");
    if (!tile || tile.dataset.themePick === document.documentElement.dataset.theme) return;
    spreadFrom(event, () => setAppearance(tile.dataset.themePick, modePreference()));
  });
  $("fx-switch").addEventListener("click", (event) => {
    const button = event.target.closest("[data-fx-level]");
    if (button) setEffects(button.dataset.fxLevel);
  });
  $("font-select").addEventListener("change", (event) => setFont(event.target.value));
  $("mode-switch").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-mode]");
    if (!button || button.disabled) return;
    if (button.dataset.mode === document.documentElement.dataset.mode) return;
    spreadFrom(event, () => setAppearance(document.documentElement.dataset.theme || "slate", button.dataset.mode));
  });
  $("review-period").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-period]");
    if (!button || button.dataset.period === reviewPeriod) return;
    reviewPeriod = button.dataset.period;
    localStorage.setItem("journal-review-period", reviewPeriod);
    if (reviewPeriod === "custom") ensureCustomDates();
    hideChartTip();
    renderReview();
  });
  const applyCustom = () => {
    reviewPeriod = "custom";
    hideChartTip();
    renderReview();
  };
  $("review-from").addEventListener("change", applyCustom);
  $("review-to").addEventListener("change", applyCustom);
  let reviewWidth = 0;
  window.addEventListener("resize", () => {
    const now = $("growth-chart").clientWidth;
    if (Math.abs(now - reviewWidth) < 24) return;
    reviewWidth = now;
    reviewStamp = "";
    renderReview();
  });
  $("review-views").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-view]");
    if (!button || button.dataset.view === reviewView) return;
    reviewView = button.dataset.view;
    try { localStorage.setItem("journal-review-chart", reviewView); } catch (error) {}
    hideChartTip();
    renderReview();
  });
  $("growth-chart").addEventListener("mousemove", onChartMove);
  $("growth-chart").addEventListener("mouseleave", hideChartTip);
  $("growth-chart").addEventListener("touchstart", onChartMove, { passive: true });
  $("growth-chart").addEventListener("touchmove", onChartMove, { passive: true });
  $("curve").addEventListener("mousemove", onCurveMove);
  $("curve").addEventListener("mouseleave", hideCurveTip);
  $("curve").addEventListener("touchstart", onCurveMove, { passive: true });
  $("curve").addEventListener("touchmove", onCurveMove, { passive: true });
  let resizeTimer = 0;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      dashStamp = "";
      renderDashboard();
    }, 150);
  });
  bindEffects();
  bindPlay();
  $("month-prev").addEventListener("click", () => shiftMonth(-1));
  $("month-next").addEventListener("click", () => shiftMonth(1));
  const setMr = (key, value) => { try { localStorage.setItem(key, value); } catch (error) {} };
  $("mr-views").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-mr-view]");
    if (!button || button.dataset.mrView === mrView) return;
    mrView = button.dataset.mrView; setMr("journal-mr-view", mrView); renderDashboard();
  });
  $("mr-select").addEventListener("change", () => {
    if (!MR_VIEWS.includes($("mr-select").value)) return;
    mrView = $("mr-select").value; setMr("journal-mr-view", mrView); renderDashboard();
  });
  $("mr-unit").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-mr-unit]");
    if (!button || button.dataset.mrUnit === mrUnit) return;
    mrUnit = button.dataset.mrUnit; setMr("journal-mr-unit", mrUnit); renderDashboard();
  });
  // A month in the table or chart opens that month in the calendar.
  $("mr-view").addEventListener("click", (event) => {
    const target = event.target.closest("[data-mr-month]");
    if (!target || target.disabled) return;
    const [year, month] = target.dataset.mrMonth.split("-").map(Number);
    view.year = year; view.month = month - 1;
    mrView = "calendar"; setMr("journal-mr-view", mrView);
    renderDashboard();
  });
  $("calendar").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-day]");
    if (!button || button.disabled) return;
    if ("empty" in button.dataset) { goDay(button.dataset.day); return; }
    filters.day = button.dataset.day;
    renderDashboard();
    renderTable();
    if (location.hash !== "#log") location.hash = "log";
    else showPage("log");
  });
  $("page-insights").addEventListener("click", (event) => {
    const button = event.target.closest("[data-ins-trade]");
    if (!button) return;
    const trade = accountTrades(true).find((item) => item.key === button.dataset.insTrade);
    if (!trade) return;
    clearTradeFilters();
    filters.day = dayKey(trade.close_time);
    renderDashboard();
    selectTrade(trade.key);
    location.hash = "log";
  });
  $("insights-period").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-period]");
    if (button && button.dataset.period !== insightPeriod) setInsightPeriod(button.dataset.period);
  });
  for (const id of ["insights-from", "insights-to"]) $(id).addEventListener("change", () => setInsightPeriod("custom"));
  bindWatchlist();
  bindPortfolio();
  window.addEventListener("hashchange", () => { takeTradeLink(); showPage(pageName()); openTradeLink(); });
  takeTradeLink();
  // A fresh open of the app always starts on Overview, even if the browser restored
  // an old #settings link. Reloading the same tab keeps the page you were on.
  let opened = false;
  try { opened = sessionStorage.getItem("journal-opened") === "1"; sessionStorage.setItem("journal-opened", "1"); } catch (error) {}
  if (!opened && !linkedTrade && location.hash && location.hash !== "#overview") {
    history.replaceState(null, "", location.pathname + location.search);
  }
  showPage(pageName());
  $("clear-day").addEventListener("click", () => {
    filters.day = "";
    dashStamp = "";
    renderDashboard();
    renderTable();
  });
  $("range").addEventListener("change", (event) => { filters.range = event.target.value; renderTable(); renderReview(); });
  $("status-filter").addEventListener("change", (event) => { filters.status = event.target.value; renderTable(); renderReview(); });
  $("book-switch").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-book]");
    if (button) setBook(button.dataset.book);
  });
  $("compare-card").addEventListener("click", (event) => {
    const row = event.target.closest("[data-compare]");
    if (!row) return;
    applyAccount(row.dataset.compare);
    pageScroller().scrollTo({ top: 0, behavior: motionOn() ? "smooth" : "auto" });
    const on = document.querySelector("#account-switch .on"); // the row is gone now, so the keyboard carries on from here
    if (on) on.focus({ preventScroll: true });
  });
  $("account-switch").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-account]");
    if (!button) return;
    applyAccount(button.dataset.account);
  });
  $("search").addEventListener("input", (event) => { filters.q = event.target.value; renderTable(); renderReview(); });
  $("note").addEventListener("input", markDirty);
  $("tags").addEventListener("input", markDirty);
  $("editor-form").addEventListener("submit", (event) => { event.preventDefault(); saveNote(); });
  document.addEventListener("keydown", (event) => {
    const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName);
    if (typing || pageName() !== "log" || bulkMode || event.ctrlKey || event.metaKey || event.altKey || !state.trades.length) return;
    const trades = shownTrades();
    const index = trades.findIndex((trade) => trade.key === selectedKey);
    if (event.key === "j" || event.key === "ArrowDown") {
      const next = trades[Math.min(trades.length - 1, index + 1)] || trades[0];
      if (next) selectTrade(next.key);
    }
    if (event.key === "k" || event.key === "ArrowUp") {
      const next = trades[Math.max(0, index < 0 ? 0 : index - 1)];
      if (next) selectTrade(next.key);
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Users and PIN sign-in. Nothing loads until /api/auth/me says who is signed in; otherwise the PIN
// screen is shown. A sign-in reloads the page so that person's own settings (theme, font...) apply.
// ---------------------------------------------------------------------------------------------
let me = null;
const SYNCED_PREFIX = "journal-";
const DEVICE_KEYS = new Set(["journal-last-user", "journal-notify-device", "journal-notified-id", "journal-opened"]);

function greetingFor(date = new Date()) {
  const hour = date.getHours();
  if (hour >= 5 && hour < 12) return "Good morning";
  if (hour >= 12 && hour < 17) return "Good afternoon";
  return "Good evening";
}
function firstName(name) { return String(name || "").trim().split(/\s+/)[0] || ""; }

async function api(method, url, body) {
  const response = await fetch(url, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  });
  let data = null;
  try { data = await response.json(); } catch (error) {}
  if (!response.ok) {
    const detail = data && data.detail;
    const error = new Error(typeof detail === "string" ? detail : "Something went wrong");
    error.status = response.status;
    throw error;
  }
  return data;
}

function signedOut() {
  leaving = true;
  document.documentElement.dataset.auth = "locked";
  location.reload();
}

// Signing out clears this browser's copy of the user's display settings, so the next person gets their own.
function forgetUserSettings() {
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i += 1) keys.push(localStorage.key(i));
    keys.filter((key) => key && key.startsWith(SYNCED_PREFIX) && !DEVICE_KEYS.has(key) && key !== "journal-theme" && key !== "journal-mode" && key !== "journal-font")
      .forEach((key) => Storage.prototype.removeItem.call(localStorage, key));
    Storage.prototype.removeItem.call(localStorage, "journal-sync-pending");
  } catch (error) {}
}

async function endSession(forget) {
  await Promise.race([saveEverything(), new Promise((resolve) => setTimeout(resolve, 3000))]); // locking never waits long
  leaving = true;
  try { await api("POST", "/api/auth/logout"); } catch (error) {}
  if (forget) forgetUserSettings();
  try { sessionStorage.removeItem("journal-opened"); } catch (error) {}
  document.documentElement.dataset.auth = "locked";
  location.replace(location.pathname);
}

const KEYPAD = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "back", "0", "go"];
const BACK_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 5H9l-7 7 7 7h12a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1z"/><path d="M18 9l-6 6M12 9l6 6"/></svg>';
const GO_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';

function initials(name) {
  const parts = String(name || "?").trim().split(/\s+/);
  return ((parts[0] || "?")[0] + (parts.length > 1 ? parts[parts.length - 1][0] : (parts[0][1] || ""))).toUpperCase();
}

// The PIN screen: first-time setup (name + PIN + confirm) or sign in (choose user + PIN).
function showLock(info) {
  document.documentElement.dataset.auth = "locked";
  const setup = info.setup;
  const roster = info.users || [];
  let lastUser = "";
  try { lastUser = localStorage.getItem("journal-last-user") || ""; } catch (error) {}
  let chosen = roster.some((user) => user.id === lastUser) ? lastUser : roster.length === 1 ? roster[0].id : "";
  let step = setup ? "name" : "pin";
  let firstPin = "";
  let pin = "";
  let busy = false;
  const touch = window.matchMedia("(pointer: coarse)").matches;

  const box = document.createElement("div");
  box.id = "lock";
  box.className = "lock";
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-modal", "true");
  box.setAttribute("aria-labelledby", "lock-title");
  box.innerHTML = `
    <div class="lock-card">
      <img class="lock-logo" src="/icon-192.png?v=16" alt="" width="64" height="64">
      <h1 id="lock-title">Journal</h1>
      <p id="lock-sub" class="lock-sub"></p>
      <div id="lock-users" class="lock-users" role="radiogroup" aria-label="User"></div>
      <form id="lock-form" class="lock-form" autocomplete="off">
        <input id="lock-name" class="lock-name" maxlength="40" placeholder="Your name" autocomplete="name" hidden>
        <input id="lock-pin" class="lock-pin" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="8" aria-label="PIN" autocomplete="current-password">
        <div id="lock-dots" class="lock-dots" aria-hidden="true"></div>
        <p id="lock-msg" class="lock-msg" role="alert"></p>
        <div id="lock-keypad" class="keypad">${KEYPAD.map((key) => `<button type="${key === "go" ? "submit" : "button"}" data-key="${key}" class="${key === "go" ? "go" : key === "back" ? "back" : ""}" aria-label="${key === "go" ? "Continue" : key === "back" ? "Delete" : key}">${key === "back" ? BACK_ICON : key === "go" ? GO_ICON : key}</button>`).join("")}</div>
        <button type="submit" id="lock-next" class="lock-next" hidden>Continue</button>
      </form>
    </div>`;
  document.body.appendChild(box);
  const nameInput = $("lock-name");
  const pinInput = $("lock-pin");
  if (touch) pinInput.readOnly = true; // the on-screen keypad is used; no phone keyboard over it

  function message(text, bad) {
    $("lock-msg").textContent = text || "";
    $("lock-msg").classList.toggle("bad", !!bad);
    if (bad) { const dots = $("lock-dots"); dots.classList.remove("shake"); void dots.offsetWidth; dots.classList.add("shake"); }
  }
  function draw() {
    const naming = step === "name";
    $("lock-sub").textContent = naming ? "Welcome. Create the first account to protect your journal."
      : step === "new" ? "Choose a PIN of 4 to 8 digits."
      : step === "confirm" ? "Enter the same PIN again."
      : !roster.length ? "" : chosen ? "Enter your PIN" : "Who's signing in?";
    const users = $("lock-users");
    users.hidden = setup || roster.length < 2;
    users.innerHTML = roster.map((user) => `<button type="button" role="radio" aria-checked="${user.id === chosen}" data-user="${esc(user.id)}"><span class="avatar">${esc(initials(user.name))}</span><span>${esc(user.name)}</span></button>`).join("");
    nameInput.hidden = !naming;
    pinInput.hidden = naming || (!setup && !chosen);
    $("lock-dots").hidden = pinInput.hidden;
    $("lock-keypad").hidden = pinInput.hidden;
    $("lock-next").hidden = !naming;
    $("lock-dots").innerHTML = Array.from({ length: Math.max(4, pin.length) }, (_, i) => `<i class="${i < pin.length ? "on" : ""}"></i>`).join("");
    pinInput.value = pin;
  }
  function focus() {
    if (step === "name") nameInput.focus();
    else if (!pinInput.hidden && !touch) pinInput.focus();
  }
  async function submit() {
    if (busy) return;
    if (step === "name") {
      if (!nameInput.value.trim()) return message("Enter your name", true);
      step = "new"; pin = ""; message(""); draw(); focus(); return;
    }
    if (!/^\d{4,8}$/.test(pin)) return message("The PIN is 4 to 8 digits", true);
    if (step === "new") { firstPin = pin; pin = ""; step = "confirm"; message(""); draw(); focus(); return; }
    if (step === "confirm" && pin !== firstPin) { pin = ""; firstPin = ""; step = "new"; draw(); return message("The PINs didn't match. Choose a PIN again.", true); }
    busy = true;
    message("");
    try {
      const result = setup
        ? await api("POST", "/api/auth/setup", { name: nameInput.value.trim(), pin })
        : await api("POST", "/api/auth/login", { user_id: chosen, pin });
      try {
        localStorage.setItem("journal-last-user", result.user.id);
        sessionStorage.setItem("journal-greet", "1");
        sessionStorage.removeItem("journal-opened");
      } catch (error) {}
      $("lock-sub").textContent = "Loading your journal…";
      $("lock-msg").textContent = "";
      ["lock-users", "lock-name", "lock-pin", "lock-dots", "lock-keypad", "lock-next"].forEach((id) => { const el = $(id); if (el) el.hidden = true; });
      $("lock-form").insertAdjacentHTML("beforeend", '<div class="boot-bar"><i></i></div>');
      location.reload();
    } catch (error) {
      busy = false;
      pin = "";
      draw();
      message(error.message, true);
      focus();
    }
  }
  box.addEventListener("click", (event) => {
    const user = event.target.closest("[data-user]");
    if (user) { chosen = user.dataset.user; pin = ""; message(""); draw(); focus(); return; }
    const key = event.target.closest("[data-key]");
    if (!key || key.type === "submit") return;
    if (key.dataset.key === "back") pin = pin.slice(0, -1);
    else if (pin.length < 8) pin += key.dataset.key;
    message("");
    draw();
  });
  pinInput.addEventListener("input", () => { pin = pinInput.value.replace(/\D/g, "").slice(0, 8); message(""); draw(); });
  document.addEventListener("keydown", (event) => {
    if (!document.getElementById("lock") || step === "name" || document.activeElement === pinInput) return;
    if (/^\d$/.test(event.key) && pin.length < 8) { pin += event.key; draw(); }
    else if (event.key === "Backspace") { pin = pin.slice(0, -1); draw(); }
    else if (event.key === "Enter") submit();
  });
  $("lock-form").addEventListener("submit", (event) => { event.preventDefault(); submit(); });
  draw();
  focus();
  decorateLock(box);
}

function decorateLock(box) {
  const card = box.querySelector(".lock-card");
  if (!card || card.querySelector(".lock-clock")) return;
  const clock = document.createElement("p");
  clock.className = "lock-clock";
  card.insertBefore(clock, card.querySelector("h1"));
  const tick = () => {
    clock.textContent = new Date().toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" });
  };
  tick();
  const timer = setInterval(() => {
    if (!document.body.contains(box)) { clearInterval(timer); return; }
    tick();
  }, 1000);
}

// Loading screen → greeting (right after you sign in) → the journal, already filled in.
function reveal() {
  let greet = false;
  try { greet = sessionStorage.getItem("journal-greet") === "1"; sessionStorage.removeItem("journal-greet"); } catch (error) {}
  const show = () => {
    document.documentElement.dataset.auth = "ok";
    requestAnimationFrame(() => { try { replayCharts($(`page-${pageName()}`)); rollFromZero(); armReveal(pageName()); } catch (error) {} });
  };
  if (!greet || !me) { show(); return; }
  const splash = document.createElement("div");
  splash.className = "greet-splash";
  splash.setAttribute("role", "status");
  splash.innerHTML = `<p>${esc(greetingFor())},</p><strong aria-label="${esc(firstName(me.name))}">${letters(firstName(me.name))}</strong>`;
  document.body.appendChild(splash);
  document.documentElement.dataset.auth = "greet"; // the journal stays hidden behind the greeting
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    show();
    splash.classList.add("out");
    setTimeout(() => splash.remove(), 650);
  };
  splash.addEventListener("click", finish);
  setTimeout(finish, 1700);
}

function renderGreeting() {
  const box = $("greeting");
  if (box && me) box.textContent = `${greetingFor()}, ${firstName(me.name)}`;
}

// Auto-lock: no tap, click or key for the chosen time signs this device out (the PIN brings you back).
let lastActive = Date.now();
function autolockMinutes() {
  try { const value = localStorage.getItem("journal-autolock"); return value === null ? 30 : Number(value) || 0; } catch (error) { return 30; }
}
function checkAutolock() {
  const minutes = autolockMinutes();
  if (me && minutes > 0 && Date.now() - lastActive > minutes * 60000) endSession(false);
}
function bindAutolock() {
  const touchActive = () => { lastActive = Date.now(); };
  ["pointerdown", "keydown", "wheel", "touchstart"].forEach((name) => window.addEventListener(name, touchActive, { passive: true }));
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") checkAutolock(); });
  setInterval(checkAutolock, 15000);
}

// ---------------------------------------------------------------------------------------------
// Notifications: the bell (list kept by the server), pop-ups on this device, and phone push (ntfy).
// ---------------------------------------------------------------------------------------------
let bellItems = [];
let bellSeen = 0;
let notifyPrefs = null;

function relTime(ts) {
  const seconds = Math.max(0, Date.now() / 1000 - ts);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  const date = new Date(ts * 1000);
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short" }) + " " + date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}
function maskMoney(text) { return isHidden("trades") || isHidden("balance") ? String(text).replace(/[+-]?\$[\d,]+(\.\d+)?|[+-]?[\d,]+\.\d{2} [A-Z]{3}/g, MASK) : text; }

function renderBell() {
  const info = (state && state.notifications) || {};
  const count = $("bell-count");
  if (!count) return;
  const unread = Number(info.unread || 0);
  if (unread > Number(count.dataset.unread || 0)) ringBell();
  count.dataset.unread = String(unread);
  count.hidden = !unread;
  count.textContent = unread > 9 ? "9+" : String(unread);
  $("bell").setAttribute("aria-label", unread ? `Notifications, ${unread} unread` : "Notifications");
  if (!$("bell-panel").hidden && info.latest > (bellItems[0] ? bellItems[0].id : 0)) loadBell(true);
  deviceNotify(info);
}

function bellHtml() {
  if (!bellItems.length) return `<li class="bell-empty">No notifications yet. Closed trades will show here.</li>`;
  return bellItems.map((item) => {
    const tone = item.net > 0 ? "gain" : item.net < 0 ? "loss" : "";
    return `<li><button type="button" class="bell-item ${item.id > bellSeen ? "new" : ""}" data-note="${item.id}">
      <i class="dot ${tone}" aria-hidden="true"></i>
      <span class="bell-text"><strong>${esc(maskMoney(item.title))}</strong><span>${esc(maskMoney(item.body))}</span></span>
      <time datetime="${new Date(item.ts * 1000).toISOString()}">${esc(relTime(item.ts))}</time>
    </button></li>`;
  }).join("");
}

async function loadBell(markRead) {
  try {
    const data = await api("GET", "/api/notifications?limit=40");
    bellItems = data.items || [];
    if (!markRead) bellSeen = data.seen;
    $("bell-list").innerHTML = bellHtml();
    if (markRead && data.latest > data.seen) {
      const summary = await api("POST", "/api/notifications/seen", { id: data.latest });
      if (state) state.notifications = summary;
      const count = $("bell-count");
      count.hidden = true;
    }
  } catch (error) {
    if (error.status === 401) return signedOut();
    $("bell-list").innerHTML = `<li class="bell-empty">Couldn't load notifications.</li>`;
  }
}

function openBell(open) {
  const panel = $("bell-panel");
  panel.hidden = !open;
  $("bell").setAttribute("aria-expanded", String(open));
  if (open) { bellSeen = (state && state.notifications && state.notifications.seen) || 0; loadBell(true); }
}

function bindBell() {
  $("bell").addEventListener("click", (event) => { event.stopPropagation(); openBell($("bell-panel").hidden); });
  document.addEventListener("click", (event) => {
    if (!$("bell-panel").hidden && !event.target.closest(".bell-wrap")) openBell(false);
  });
  document.addEventListener("keydown", (event) => { if (event.key === "Escape" && !$("bell-panel").hidden) { openBell(false); $("bell").focus(); } });
  $("bell-list").addEventListener("click", (event) => {
    const button = event.target.closest("[data-note]");
    if (!button) return;
    const item = bellItems.find((note) => String(note.id) === button.dataset.note);
    const trade = item && everything.trades.find((row) => (item.trades || []).includes(row.key));
    openBell(false);
    if (!trade) return;
    setBook(trade.demo ? "demo" : "live");
    clearTradeFilters();
    filters.day = dayKey(trade.close_time);
    renderDashboard();
    selectTrade(trade.key);
    location.hash = "log";
  });
  $("bell-foot").addEventListener("click", (event) => {
    event.preventDefault();
    openBell(false);
    if (location.hash !== "#settings") location.hash = "settings"; else showPage("settings");
    setTimeout(() => $("settings-notify").scrollIntoView({ behavior: "smooth", block: "start" }), 60);
  });
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", (event) => { if (event.data && event.data.type === "open-notifications") openBell(true); });
  }
}

// Pop-ups on this device: shown for notifications newer than the last one this device showed.
function deviceNotifyOn() {
  try { return localStorage.getItem("journal-notify-device") === "1" && "Notification" in window && Notification.permission === "granted"; } catch (error) { return false; }
}
let deviceBusy = false;
async function deviceNotify(info) {
  if (!deviceNotifyOn() || deviceBusy || !info || !info.latest) return;
  let saved = null;
  try { saved = localStorage.getItem("journal-notified-id"); } catch (error) {}
  if (saved === null) { try { localStorage.setItem("journal-notified-id", String(info.latest)); } catch (error) {} return; }
  const shown = Number(saved) || 0;
  if (info.latest <= shown) return;
  deviceBusy = true;
  try {
    const data = await api("GET", "/api/notifications?limit=10");
    const fresh = (data.items || []).filter((item) => item.id > shown && Date.now() / 1000 - item.ts < 3600).reverse();
    localStorage.setItem("journal-notified-id", String(info.latest));
    const registration = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : null;
    for (const item of fresh) {
      const options = { body: maskMoney(item.body), tag: `journal-${item.id}`, icon: "/icon-192.png?v=16", badge: "/favicon-32.png?v=16" };
      if (registration) await registration.showNotification(maskMoney(item.title), options);
      else new Notification(maskMoney(item.title), options);
    }
  } catch (error) {} finally { deviceBusy = false; }
}

function setToggle(id, on, disabled) {
  const button = $(id);
  button.setAttribute("aria-checked", String(!!on));
  button.disabled = !!disabled;
}

function renderNotifySettings() {
  if (!notifyPrefs) return;
  setToggle("nt-closed", notifyPrefs.closed);
  setToggle("nt-ntfy", notifyPrefs.ntfy);
  $("nt-ntfy-help").hidden = !notifyPrefs.ntfy;
  $("nt-topic").textContent = notifyPrefs.topic || "";
  const supported = "Notification" in window;
  const secure = window.isSecureContext;
  const denied = supported && Notification.permission === "denied";
  setToggle("nt-device", deviceNotifyOn(), !supported || !secure || denied);
  $("nt-device-note").textContent = !supported ? "This browser can't show notifications"
    : !secure ? "Needs the Journal opened over HTTPS on this device"
    : denied ? "Blocked in this browser's site settings"
    : "Pop-up notifications while the Journal is open";
  renderNotifyExtra();
}

async function loadNotifySettings() {
  try { notifyPrefs = await api("GET", "/api/notifications/prefs"); renderNotifySettings(); } catch (error) { if (error.status === 401) signedOut(); }
}
async function saveNotify(values) {
  try { notifyPrefs = await api("PUT", "/api/notifications/prefs", values); renderNotifySettings(); }
  catch (error) { $("nt-msg").textContent = error.message; }
}

// Telegram: your own bot sends you the messages. The token is saved on the Journal server, never shown again.
let tgState = null;
let tgOpen = false;
function renderTelegram() {
  if (!tgState) return;
  const ready = tgState.has_token && tgState.chat;
  setToggle("tg-toggle", tgState.enabled && ready);
  $("tg-help").hidden = !(tgOpen || (tgState.enabled && !ready));
  $("tg-bot").textContent = tgState.bot ? `@${tgState.bot}` : "your bot";
  $("tg-token").placeholder = tgState.has_token ? "Saved · paste a new token to replace it" : "123456789:ABC…";
  $("tg-note").textContent = ready
    ? `${tgState.enabled ? "On" : "Off"} · @${tgState.bot} → ${tgState.chat_name}`
    : tgState.has_token ? "Almost done: press Start in your bot, then Connect" : "Messages from your own Telegram bot";
  $("tg-connect").textContent = tgState.chat ? "Reconnect" : "Connect";
}
async function loadTelegram() {
  try { tgState = await api("GET", "/api/notifications/telegram"); renderTelegram(); } catch (error) {}
}
async function telegramAction(method, url, body, done) {
  $("tg-msg").textContent = "Working…";
  try { const result = await api(method, url, body); if (result && "has_token" in result) tgState = result; $("tg-msg").textContent = done || ""; renderTelegram(); }
  catch (error) { $("tg-msg").textContent = error.message; }
}
function bindTelegram() {
  $("tg-toggle").addEventListener("click", () => {
    if (!tgState) return;
    const ready = tgState.has_token && tgState.chat;
    if (!ready) { tgOpen = !tgOpen; renderTelegram(); if (tgOpen) $("tg-token").focus(); return; }
    telegramAction("PUT", "/api/notifications/telegram", { enabled: !tgState.enabled }, tgState.enabled ? "Telegram messages off" : "Telegram messages on");
  });
  $("tg-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const token = $("tg-token").value.trim();
    if (!token) return;
    telegramAction("PUT", "/api/notifications/telegram", { token }, "Token saved. Now press Start in your bot, then Connect.").then(() => { $("tg-token").value = ""; });
  });
  $("tg-connect").addEventListener("click", () => telegramAction("POST", "/api/notifications/telegram/connect", undefined, "Connected. Check Telegram for a message."));
  $("tg-test").addEventListener("click", () => telegramAction("POST", "/api/notifications/telegram/test", undefined, "Sent. Check Telegram."));
  $("tg-forget").addEventListener("click", () => { tgOpen = false; telegramAction("PUT", "/api/notifications/telegram", { forget: true }, "Disconnected"); });
}

function bindNotifySettings() {
  $("nt-closed").addEventListener("click", () => saveNotify({ closed: !(notifyPrefs && notifyPrefs.closed) }));
  $("nt-ntfy").addEventListener("click", () => { $("nt-msg").textContent = ""; saveNotify({ ntfy: !(notifyPrefs && notifyPrefs.ntfy) }); });
  $("nt-new").addEventListener("click", () => { $("nt-msg").textContent = "New topic made. Subscribe to it in ntfy."; saveNotify({ new_topic: true }); });
  $("nt-copy").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(notifyPrefs.topic); $("nt-msg").textContent = "Topic copied"; }
    catch (error) { $("nt-msg").textContent = "Select the topic and copy it"; }
  });
  $("nt-test").addEventListener("click", async () => {
    $("nt-msg").textContent = "Sending…";
    try { await api("POST", "/api/notifications/test"); $("nt-msg").textContent = "Sent. Check your phone."; }
    catch (error) { $("nt-msg").textContent = error.message; }
  });
  $("nt-device").addEventListener("click", async () => {
    if (deviceNotifyOn()) { localStorage.setItem("journal-notify-device", "0"); return renderNotifySettings(); }
    try {
      const permission = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
      if (permission === "granted") {
        if ("serviceWorker" in navigator) { try { await navigator.serviceWorker.register("/sw.js"); } catch (error) {} }
        localStorage.setItem("journal-notify-device", "1");
        localStorage.setItem("journal-notified-id", String((state && state.notifications && state.notifications.latest) || 0));
      }
    } catch (error) {}
    renderNotifySettings();
  });
}

// ---------------------------------------------------------------------------------------------
// Settings: your account, and (for admins) the users who can sign in.
// ---------------------------------------------------------------------------------------------
let userList = [];
let editingUser = null;

function renderMe() {
  if (!me) return;
  $("me-name").textContent = me.name;
  $("me-role").textContent = me.admin ? " · Admin" : "";
  if (document.activeElement !== $("me-name-input")) $("me-name-input").value = me.name;
  $("autolock").value = String(autolockMinutes());
  $("users-section").hidden = !me.admin;
  renderGreeting();
}

function accountChoices() {
  const known = new Map();
  for (const account of everything.accounts) known.set(Number(account.login), [account.login, account.name, account.demo ? "Demo" : ""].filter(Boolean).join(" · "));
  for (const user of userList) for (const login of user.accounts || []) if (!known.has(login)) known.set(login, String(login));
  return [...known.entries()].sort((a, b) => a[0] - b[0]);
}

function accessText(user) {
  if (user.admin) return "Admin · all accounts";
  const accounts = user.accounts === null ? "All accounts" : user.accounts.length ? user.accounts.join(", ") : "No accounts";
  return `${accounts}${user.portfolio ? " · Portfolio" : ""}`;
}

function renderUsers() {
  $("users-list").innerHTML = userList.map((user) => `
    <li>
      <span class="avatar">${esc(initials(user.name))}</span>
      <span class="user-text"><strong>${esc(user.name)}${user.id === me.id ? " <em>(you)</em>" : ""}</strong><small>${esc(accessText(user))}</small></span>
      <button type="button" class="ghost small" data-user-edit="${esc(user.id)}">Edit</button>
      ${user.id === me.id ? "" : `<button type="button" class="ghost small danger" data-user-remove="${esc(user.id)}">Remove</button>`}
    </li>`).join("");
}

async function loadNetwork() {
  let data;
  try { data = await api("GET", "/api/network"); } catch (error) { return; }
  const rows = [
    ...(data.links || []).map((link) => [link.label, { url: link.url }]),
    ["Tailscale", data.tailscale],
    ["NetBird", data.netbird],
  ].filter(([, row]) => row);
  $("network-section").hidden = !rows.length;
  $("network-list").innerHTML = rows.map(([label, row]) => `
    <li>
      <span class="net-name">${esc(label)}</span>
      ${row.url ? `<a href="${esc(row.url)}" target="_blank" rel="noopener">${esc(row.url.replace(/\/$/, ""))}</a>` : `<span class="sub">${esc(row.note || "Not available")}</span>`}
      ${row.url ? `<button type="button" class="ghost small" data-copy="${esc(row.url)}">Copy</button>` : ""}
    </li>`).join("");
}

async function loadUsers() {
  if (!me || !me.admin) return;
  try { userList = (await api("GET", "/api/users")).users || []; renderUsers(); } catch (error) { if (error.status === 401) signedOut(); }
}

function openUserForm(user) {
  editingUser = user || null;
  const form = $("user-form");
  form.hidden = false;
  $("user-add").hidden = true;
  $("user-form-title").textContent = user ? `Edit ${user.name}` : "Add user";
  $("uf-name").value = user ? user.name : "";
  $("uf-pin").value = "";
  $("uf-pin").placeholder = user ? "Leave blank to keep" : "4–8 digits";
  $("uf-pin-label").textContent = user ? "New PIN" : "PIN";
  $("uf-admin").checked = !!(user && user.admin);
  $("uf-admin").disabled = !!(user && user.id === me.id);
  $("uf-portfolio").checked = user ? !!user.portfolio : true;
  $("uf-all").checked = !user || user.accounts === null;
  const chosen = new Set((user && user.accounts) || []);
  $("uf-account-list").innerHTML = accountChoices().map(([login, label]) =>
    `<label class="check"><input type="checkbox" value="${login}" ${chosen.has(login) ? "checked" : ""}>${esc(label)}</label>`).join("")
    || `<p class="sub">No trading accounts found yet.</p>`;
  $("uf-msg").textContent = "";
  syncUserForm();
  $("uf-name").focus();
}
function closeUserForm() { $("user-form").hidden = true; $("user-add").hidden = false; editingUser = null; }
function syncUserForm() {
  const admin = $("uf-admin").checked;
  $("uf-accounts").hidden = admin;
  $("uf-portfolio").closest("label").hidden = admin;
  $("uf-account-list").querySelectorAll("input").forEach((input) => { input.disabled = $("uf-all").checked; });
  $("uf-account-list").classList.toggle("off", $("uf-all").checked);
}

async function saveUserForm() {
  const pin = $("uf-pin").value.trim();
  const body = {
    name: $("uf-name").value.trim(),
    admin: $("uf-admin").checked,
    portfolio: $("uf-portfolio").checked,
    all_accounts: $("uf-all").checked,
    accounts: [...$("uf-account-list").querySelectorAll("input:checked")].map((input) => Number(input.value)),
  };
  if (!body.name) return ($("uf-msg").textContent = "Enter a name");
  if (pin || !editingUser) {
    if (!/^\d{4,8}$/.test(pin)) return ($("uf-msg").textContent = "The PIN must be 4 to 8 digits");
    body.pin = pin;
  }
  try {
    if (editingUser) await api("PUT", `/api/users/${encodeURIComponent(editingUser.id)}`, body);
    else await api("POST", "/api/users", body);
    closeUserForm();
    await loadUsers();
    if (editingUser === null && body.name) $("me-msg").textContent = "";
  } catch (error) { $("uf-msg").textContent = error.message; }
}

function bindAccountSettings() {
  $("me-name-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try { me = (await api("PUT", "/api/auth/profile", { name: $("me-name-input").value })).user; renderMe(); loadUsers(); $("me-msg").textContent = "Name saved"; }
    catch (error) { $("me-msg").textContent = error.message; }
  });
  $("pin-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const current = $("pin-current").value, next = $("pin-new").value;
    if (!/^\d{4,8}$/.test(next)) return ($("me-msg").textContent = "The new PIN must be 4 to 8 digits");
    try { await api("PUT", "/api/auth/pin", { current, new: next }); $("pin-current").value = ""; $("pin-new").value = ""; $("me-msg").textContent = "PIN changed. Other devices will ask for the new PIN."; }
    catch (error) { $("me-msg").textContent = error.message; }
  });
  $("autolock").addEventListener("change", (event) => { localStorage.setItem("journal-autolock", event.target.value); lastActive = Date.now(); });
  $("lock-now").addEventListener("click", () => endSession(false));
  $("sign-out").addEventListener("click", () => endSession(true));
  $("user-add").addEventListener("click", () => openUserForm(null));
  $("network-list").addEventListener("click", async (event) => {
    const button = event.target.closest("[data-copy]");
    if (!button) return;
    try { await navigator.clipboard.writeText(button.dataset.copy); button.textContent = "Copied"; }
    catch (error) { button.textContent = "Select and copy"; }
    setTimeout(() => { button.textContent = "Copy"; }, 2000);
  });
  $("uf-cancel").addEventListener("click", closeUserForm);
  $("uf-admin").addEventListener("change", syncUserForm);
  $("uf-all").addEventListener("change", syncUserForm);
  $("user-form").addEventListener("submit", (event) => { event.preventDefault(); saveUserForm(); });
  $("users-list").addEventListener("click", async (event) => {
    const edit = event.target.closest("[data-user-edit]");
    if (edit) return openUserForm(userList.find((user) => user.id === edit.dataset.userEdit));
    const remove = event.target.closest("[data-user-remove]");
    if (!remove) return;
    if (remove.dataset.confirm !== "1") { remove.dataset.confirm = "1"; remove.textContent = "Confirm remove"; setTimeout(() => { remove.dataset.confirm = ""; remove.textContent = "Remove"; }, 4000); return; }
    try { await api("DELETE", `/api/users/${encodeURIComponent(remove.dataset.userRemove)}`); await loadUsers(); }
    catch (error) { $("me-msg").textContent = error.message; }
  });
}

function applyAccess() {
  // People without the Portfolio don't get its tab.
  const link = document.querySelector('#pages a[href="#portfolio"]');
  if (link) link.style.display = me.portfolio ? "" : "none";
}

document.addEventListener("click", (event) => {
  const button = event.target.closest("[data-bots-toggle]");
  if (button) setBotsOnly(!botsOnly);
});

// ---------------------------------------------------------------------------------------------
// Friday close-out: the setting (admins), and approving losing trades it left open (Overview card).
// ---------------------------------------------------------------------------------------------
let fridayState = null;
let fridayBusy = false;
let fridayLoaded = 0;

function nyLabel(hhmm) {
  const [h, m] = String(hhmm || "16:40").split(":").map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"} New York`;
}

async function loadFriday(force) {
  if (!force && Date.now() - fridayLoaded < 30000) return;
  fridayLoaded = Date.now();
  try { fridayState = await api("GET", "/api/friday"); renderFriday(); } catch (error) {}
}

function fridayLive(item) {
  const trade = everything.trades.find((row) => row.status === "open" && Number(row.login) === Number(item.login) && Number(row.position_id) === Number(item.position_id));
  return trade ? Number(trade.net) : Number(item.profit);
}

function renderFriday() {
  if (!fridayState) return;
  const f = fridayState;
  // Settings
  $("friday-section").hidden = !f.can_edit;
  setToggle("fr-toggle", f.enabled);
  if (document.activeElement !== $("fr-time")) $("fr-time").value = f.time;
  $("fr-note").textContent = f.enabled ? `On · Fridays at ${nyLabel(f.time)}` : "Off";
  const r = f.report;
  $("fr-last").textContent = r
    ? `Last run ${new Date(r.at * 1000).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}: ${r.removed} order${r.removed === 1 ? "" : "s"} deleted, ${r.closed} trade${r.closed === 1 ? "" : "s"} closed (${r.closed_net < 0 ? "−" : "+"}$${Math.abs(r.closed_net).toFixed(2)})${r.errors && r.errors.length ? ` · problems: ${r.errors.join("; ")}` : ""}`
    : "Hasn't run yet.";
  // Overview card
  const card = $("friday-card");
  const pending = f.pending || [];
  card.hidden = !pending.length || book === "demo"; // the close-out leaves demo terminals alone
  if (!pending.length) { card.innerHTML = ""; return; }
  const rows = pending.map((item) => {
    const live = fridayLive(item);
    return `<li>
      <span class="fr-sym"><strong>${esc(item.symbol)}</strong><small>${esc(item.side)} ${esc(item.volume)} · ${esc(item.login)}</small></span>
      <b class="${tone(live)}">${esc(amount("trades", live))}</b>
      <button type="button" class="small danger-solid" data-fr-close="${item.ticket}" ${fridayBusy ? "disabled" : ""}>Close</button>
      <button type="button" class="ghost small" data-fr-keep="${item.ticket}" ${fridayBusy ? "disabled" : ""}>Keep open</button>
    </li>`;
  }).join("");
  card.innerHTML = `
    <div class="fr-head">
      <div><h3>Friday close-out</h3><p class="sub">${pending.length} trade${pending.length === 1 ? " is" : "s are"} in a loss. Close ${pending.length === 1 ? "it" : "them"} before the weekend, or keep ${pending.length === 1 ? "it" : "them"} open? MetaTrader closes at 4:50 PM New York.</p></div>
      ${pending.length > 1 ? `<div class="fr-all"><button type="button" class="small danger-solid" data-fr-close="all" ${fridayBusy ? "disabled" : ""}>Close all</button><button type="button" class="ghost small" data-fr-keep="all" ${fridayBusy ? "disabled" : ""}>Keep all</button></div>` : ""}
    </div>
    <ul class="fr-list">${rows}</ul>
    <p id="fr-card-msg" class="form-msg" role="status"></p>`;
}

async function fridayAction(kind, ticket) {
  if (fridayBusy) return;
  const tickets = ticket === "all" ? null : [Number(ticket)];
  fridayBusy = true;
  renderFriday();
  let note = "";
  try {
    const result = await api("POST", `/api/friday/${kind}`, { tickets });
    fridayState = result;
    if (kind === "close") {
      const bad = (result.results || []).filter((item) => !item.ok);
      note = bad.length ? bad.map((item) => `${item.symbol || "#" + item.ticket}: ${item.error}`).join("; ") : "Closed.";
    }
  } catch (error) { note = error.message; }
  fridayBusy = false;
  renderFriday();
  const msg = $("fr-card-msg");
  if (msg) msg.textContent = note;
  else if (note && note !== "Closed.") $("status").textContent = note;
}

function bindFriday() {
  $("friday-card").addEventListener("click", (event) => {
    const close = event.target.closest("[data-fr-close]");
    if (close) return fridayAction("close", close.dataset.frClose);
    const keep = event.target.closest("[data-fr-keep]");
    if (keep) fridayAction("keep", keep.dataset.frKeep);
  });
  const save = async (body) => {
    $("fr-msg").textContent = "";
    try { fridayState = await api("PUT", "/api/friday", body); renderFriday(); }
    catch (error) { $("fr-msg").textContent = error.message; renderFriday(); }
  };
  $("fr-toggle").addEventListener("click", () => save({ enabled: !(fridayState && fridayState.enabled) }));
  $("fr-time").addEventListener("change", (event) => save({ time: event.target.value }));
}

// ---------------------------------------------------------------------------------------------
// Kill switch (admins): choose an option, confirm it, then see what was done on each account.
// Nothing is sent before the red button on the confirmation, and it covers exactly the accounts listed there.
// ---------------------------------------------------------------------------------------------
let killState = null;
let killLoaded = 0;
let killAsk = null; // { keys, mode } while the dialog asks; null while it shows a report
let killSending = false;

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

async function loadKill(force) {
  if (!me || !me.admin || (!force && Date.now() - killLoaded < 10000)) return;
  killLoaded = Date.now();
  try { killState = await api("GET", "/api/kill"); renderKillCard(); } catch (error) {}
}
function killRows() { return ((killState && killState.accounts) || []).filter((row) => row.demo === (book === "demo")); }
function killName(row) { return `${esc(row.login)}${row.name ? ` <em>${esc(row.name)}</em>` : ""}`; }
function killFacts(row) {
  if (!row.terminals.length) return "MetaTrader isn't connected";
  const on = row.terminals.filter((terminal) => terminal.algo).length;
  const algo = row.terminals.some((terminal) => terminal.algo == null) ? "Algo Trading unknown" : on === 0 ? "Algo Trading off" : on === row.terminals.length ? "Algo Trading on" : `Algo Trading on in ${on} of ${row.terminals.length} terminals`;
  return `${algo} · ${plural(row.positions || 0, "open position")}${row.orders == null ? "" : ` · ${plural(row.orders, "pending order")}`}`;
}

const killResumable = (row) => row.terminals.filter((terminal) => terminal.resume);

function renderKillCard() {
  const card = $("kill-card");
  const rows = killRows();
  card.hidden = !(killState && killState.can_use && rows.length);
  if (card.hidden) return;
  const running = killState.report && killState.report.running;
  const live = rows.filter((row) => row.terminals.length);
  const report = killState.report;
  const paused = rows.filter((row) => killResumable(row).length);
  setHtml(card, `
    <div class="kill-head">
      <div><h2>Kill Switch</h2><p class="sub">Stop trading now. You choose what it does and confirm first.</p></div>
      <div class="kill-buttons">
        ${paused.length > 1 ? `<button type="button" class="ghost" data-kill-resume="all" ${running ? "disabled" : ""}>Resume all…</button>` : ""}
        <button type="button" class="danger-solid" data-kill="all" ${running || !live.length ? "disabled" : ""}>Stop ${esc(allAccountsLabel().toLowerCase())}…</button>
      </div>
    </div>
    <ul class="kill-list">${rows.map((row) => `<li>
      <span><strong>${killName(row)}</strong><small>${esc(killFacts(row))}</small></span>
      <div class="kill-buttons">
        ${killResumable(row).length ? `<button type="button" class="ghost small" data-kill-resume="${esc(row.key)}" aria-label="Resume account ${esc(row.login)}" ${running ? "disabled" : ""}>Resume…</button>` : ""}
        <button type="button" class="ghost small" data-kill="${esc(row.key)}" aria-label="Stop account ${esc(row.login)}" ${running || !row.terminals.length ? "disabled" : ""}>Stop…</button>
      </div>
    </li>`).join("")}</ul>
    ${report ? `<p class="sub kill-last">${running ? "Running now" : `Last used ${esc(when(report.at))}`} · <button type="button" class="linkish" data-kill-report>See what it did</button></p>` : ""}`);
}

async function openKill(target, mode = null) {
  await loadKill(true); // the dialog must show the accounts as they are now
  const rows = killRows().filter((row) => (target === "all" || row.key === target) && (mode !== "resume" || killResumable(row).length));
  if (!rows.length) return;
  killAsk = { keys: rows.map((row) => row.key), rows, mode, all: target === "all" };
  renderKillDialog();
  $("kill-dialog").showModal();
}

function renderKillDialog(note = "") {
  const body = $("kill-body");
  if (!killAsk) { renderKillReport(); return; }
  const { rows, mode, all } = killAsk;
  const live = rows.filter((row) => row.terminals.length);
  const title = all ? allAccountsLabel() : `Account ${rows[0].login}`;
  const list = `<ul class="kill-list">${rows.map((row) => `<li><span><strong>${killName(row)}</strong><small>${esc(killFacts(row))}${row.unreached.length ? ` · ${esc(row.unreached.join(", "))} is open but not connected, so it can't be paused from here` : ""}</small></span></li>`).join("")}</ul>`;
  if (!mode) {
    body.innerHTML = `
      <h2 id="kill-title">Stop ${esc(title.toLowerCase())}</h2>${list}
      <button type="button" class="kill-option" data-kill-mode="pause"><strong>Pause trading</strong><small>Delete pending orders and switch Algo Trading off. Open positions stay open.</small></button>
      <button type="button" class="kill-option close" data-kill-mode="close"><strong>Pause trading and close positions</strong><small>The same, and close every open position at the market price.</small></button>
      <div class="kill-actions"><button type="button" class="ghost" data-kill-cancel>Cancel</button></div>`;
    return;
  }
  if (mode === "resume") {
    body.innerHTML = `
      <h2 id="kill-title">Resume trading?</h2>
      <ul class="kill-list">${rows.map((row) => `<li><span><strong>${killName(row)}</strong><small>Algo Trading goes on in ${esc(killResumable(row).map((terminal) => terminal.label).join(", "))}</small></span></li>`).join("")}</ul>
      <ul class="kill-points">
        <li>Bots there can open trades again straight away.</li>
        <li>Deleted orders and closed positions don't come back.</li>
        <li>Only terminals the kill switch turned off are switched on.</li>
      </ul>
      <p class="form-msg" role="alert">${esc(note)}</p>
      <div class="kill-actions">
        <button type="button" class="ghost" data-kill-cancel ${killSending ? "disabled" : ""}>Cancel</button>
        <button type="button" class="btn" data-kill-go ${killSending ? "disabled" : ""}>Yes, resume trading</button>
      </div>`;
    body.querySelector("[data-kill-cancel]").focus();
    return;
  }
  const off = live.flatMap((row) => row.terminals.filter((terminal) => terminal.algo === false).map((terminal) => terminal.label));
  const count = live.reduce((sum, row) => sum + (row.positions || 0), 0);
  body.innerHTML = `
    <h2 id="kill-title">${mode === "close" ? `Close ${plural(count, "open position")} and pause trading?` : "Pause trading?"}</h2>
    ${list}
    <ul class="kill-points">
      <li>Every pending order is deleted, including any you placed by hand.</li>
      ${mode === "close" ? "<li><b>Every open position is closed at the market price, in profit or in loss. This can't be undone.</b></li>" : "<li>Open positions stay open with their stop loss and take profit, but bots no longer manage them.</li>"}
      <li>Algo Trading goes off in every connected terminal of ${live.length === 1 ? "this account" : "these accounts"}. Bots stay stopped until you press Resume.</li>
      ${off.length ? `<li>Algo Trading is off now in ${esc(off.join(", "))}. If something has to be deleted or closed there, it goes on for a few seconds, and bots can act in that time.</li>` : ""}
      ${live.length < rows.length ? "<li>Accounts whose MetaTrader isn't connected can't be stopped from here.</li>" : ""}
    </ul>
    <p class="form-msg" role="alert">${esc(note)}</p>
    <div class="kill-actions">
      <button type="button" class="ghost" data-kill-back autofocus ${killSending ? "disabled" : ""}>Back</button>
      <button type="button" class="danger-solid" data-kill-go ${killSending || !live.length ? "disabled" : ""}>${mode === "close" ? "Yes, close and pause" : "Yes, pause trading"}</button>
    </div>`;
  body.querySelector("[data-kill-back]").focus();
}

function killItems(items, word, verb) {
  if (!items.length) return "";
  return `<li>${plural(items.length, word)} ${verb}<small>${items.map((item) => `${esc(item.symbol)} ${esc(item.volume)} #${esc(item.ticket)}${item.profit == null ? "" : ` (about ${esc(amount("trades", item.profit))})`}`).join(", ")}</small></li>`;
}
function killAccountHtml(row, mode) {
  const of = (kind, test) => row.items.filter((item) => item.kind === kind && test(item));
  const lines = [];
  if (row.running) lines.push("<li>Working…</li>");
  else if (mode === "resume") {
    const on = row.terminals.filter((terminal) => terminal.paused === false).map((terminal) => terminal.label);
    if (on.length) lines.push(`<li>Algo Trading on: ${esc(on.join(", "))}</li>`);
    row.errors.forEach((error) => lines.push(`<li class="bad">${esc(error)}</li>`));
  }
  else {
    const off = row.terminals.filter((terminal) => terminal.paused).map((terminal) => terminal.label);
    const on = row.terminals.filter((terminal) => !terminal.paused).map((terminal) => terminal.label);
    if (off.length) lines.push(`<li>Algo Trading off: ${esc(off.join(", "))}</li>`);
    if (on.length) lines.push(`<li class="bad">Not confirmed off: ${esc(on.join(", "))}. Check it in MetaTrader.</li>`);
    lines.push(killItems(of("order", (item) => item.ok), "pending order", "deleted"));
    lines.push(killItems(of("position", (item) => item.ok), "position", "closed"));
    lines.push(killItems(row.items.filter((item) => item.gone), "item", "already gone when it got there"));
    if (row.left && !row.items.length && !row.left.orders.length) lines.push(`<li>No pending orders${mode === "close" ? " or open positions" : ""} to clear</li>`);
    if (row.left && row.left.orders.length) lines.push(`<li class="bad">${plural(row.left.orders.length, "pending order")} still there</li>`);
    if (row.left && row.left.positions.length) lines.push(`<li class="${mode === "close" ? "bad" : ""}">${plural(row.left.positions.length, "position")} still open</li>`);
    if (!row.left && row.terminals.length) lines.push(`<li class="bad">What is left couldn't be read. Check MetaTrader.</li>`);
    row.items.filter((item) => !item.ok && !item.gone).forEach((item) => lines.push(`<li class="bad">${esc(item.symbol)} #${esc(item.ticket)}: ${esc(item.error)}</li>`));
    row.errors.forEach((error) => lines.push(`<li class="bad">${esc(error)}</li>`));
  }
  return `<article class="kill-result ${row.running ? "" : row.ok ? "ok" : "bad"}">
    <h3>${esc(row.login)}${row.demo ? " · Demo" : ""}<span>${row.running ? "Working" : row.ok ? "Done" : "Needs your attention"}</span></h3>
    <ul>${lines.join("")}</ul></article>`;
}
function renderKillReport(note = "") {
  const report = killState && killState.report;
  if (!report) return;
  setHtml($("kill-body"), `
    <h2 id="kill-title">${report.mode === "resume" ? (report.running ? "Resuming…" : "Resume trading") : report.running ? "Stopping…" : "What the kill switch did"}</h2>
    <p class="sub">${report.mode === "resume" ? "" : report.mode === "close" ? "Pause trading and close positions · " : "Pause trading · "}${esc(when(report.at))} · ${esc(report.by)}</p>
    <div role="status">${report.accounts.map((row) => killAccountHtml(row, report.mode)).join("")}</div>
    ${report.mode === "resume" ? "" : `<p class="sub">To let bots trade again, press Resume on the Trades page.</p>`}
    <p class="form-msg" role="alert">${esc(note)}</p>
    <div class="kill-actions"><button type="button" class="ghost" data-kill-cancel>Close</button></div>`);
}

async function sendKill() {
  if (killSending || !killAsk || !killAsk.mode) return;
  const ask = killAsk;
  killSending = true;
  renderKillDialog();
  let problem = "";
  try {
    const answer = await api("POST", "/api/kill", { mode: ask.mode, accounts: ask.keys, confirmed: true });
    killState.report = answer.report;
  } catch (error) {
    problem = error.status ? error.message : "No answer from the Journal. It may still have started: close this and look under \u201cSee what it did\u201d before trying again.";
  }
  killSending = false;
  if (problem) { renderKillDialog(problem); return; }
  killAsk = null;
  followKill();
}
let killFollowing = false;
async function followKill() {
  if (killFollowing) return;
  killFollowing = true;
  let note = "";
  while (killState && killState.report) {
    if (!killAsk) renderKillReport(note);
    renderKillCard();
    if (!killState.report.running && !note) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
    try { killState = await api("GET", "/api/kill"); note = ""; }
    catch (error) { note = "The Journal isn't answering. It carries on by itself; this updates when it is back."; }
  }
  killFollowing = false;
  refresh();
  setTimeout(() => loadKill(true), 3000); // the terminals report their new counts within a few seconds
}

function bindKill() {
  const dialog = $("kill-dialog");
  $("kill-card").addEventListener("click", (event) => {
    const stop = event.target.closest("[data-kill]");
    if (stop) return openKill(stop.dataset.kill);
    const resume = event.target.closest("[data-kill-resume]");
    if (resume) return openKill(resume.dataset.killResume, "resume");
    if (event.target.closest("[data-kill-report]")) { killAsk = null; renderKillReport(); dialog.showModal(); followKill(); }
  });
  dialog.addEventListener("click", (event) => {
    const mode = event.target.closest("[data-kill-mode]");
    if (mode && killAsk) { killAsk.mode = mode.dataset.killMode; renderKillDialog(); }
    else if (event.target.closest("[data-kill-back]") && killAsk) { killAsk.mode = null; renderKillDialog(); }
    else if (event.target.closest("[data-kill-go]")) sendKill();
    else if (event.target.closest("[data-kill-cancel]")) dialog.close();
  });
  dialog.addEventListener("cancel", (event) => { if (killSending) event.preventDefault(); });
  dialog.addEventListener("close", () => { killAsk = null; });
  dialog.addEventListener("keydown", (event) => event.stopPropagation()); // page shortcuts stay out of it
}

// ---------------------------------------------------------------------------------------------
// News: economic calendar (impact levels from Forex Factory) and headlines about USD, gold and US indices.
// ---------------------------------------------------------------------------------------------
let newsData = null;
let newsLoading = false;
let newsLoadedAt = 0;
function newsPref(key, fallback) {
  try { const value = localStorage.getItem(key); return value === null ? fallback : JSON.parse(value); } catch (error) { return fallback; }
}
function setNewsPref(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch (error) {} }
const IMPACT_RANK = { High: 3, Medium: 2, Low: 1, Holiday: 0 };

async function loadNews(force) {
  if (newsLoading) return;
  if (!force && newsData && Date.now() - newsLoadedAt < 120000) { renderNews(); return; }
  newsLoading = true;
  $("news-refresh").disabled = true;
  $("news-updated").textContent = "Loading…";
  try {
    newsData = await api("GET", `/api/news${force ? "?refresh=1" : ""}`);
    newsLoadedAt = Date.now();
  } catch (error) {
    if (error.status === 401) return signedOut();
    newsData = newsData || { calendar: [], headlines: [], errors: [error.message] };
  } finally {
    newsLoading = false;
    $("news-refresh").disabled = false;
  }
  renderNews();
}

function newsDayLabel(ms) {
  const day = new Date(ms); day.setHours(0, 0, 0, 0);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = Math.round((day - today) / 86400000);
  const date = day.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "short" });
  return diff === 0 ? `Today · ${date}` : diff === 1 ? `Tomorrow · ${date}` : diff === -1 ? `Yesterday · ${date}` : date;
}
function untilText(ms) {
  const minutes = Math.max(0, Math.round((ms - Date.now()) / 60000));
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  if (hours < 48) return `in ${hours}h ${String(rest).padStart(2, "0")}m`;
  return `in ${Math.round(hours / 24)} days`;
}
function impactBadge(impact, estimated) {
  const cls = impact.toLowerCase();
  const bars = { High: 3, Medium: 2, Low: 1, Holiday: 0 }[impact] || 0;
  return `<span class="impact ${cls}" title="${esc(impact)} impact${estimated ? " (estimated from the headline)" : ""}"><i class="${bars >= 1 ? "on" : ""}"></i><i class="${bars >= 2 ? "on" : ""}"></i><i class="${bars >= 3 ? "on" : ""}"></i><b>${esc(impact === "Holiday" ? "Holiday" : impact)}</b></span>`;
}
function assetTags(assets) {
  return (assets || []).map((asset) => `<span class="asset-tag ${esc(asset.toLowerCase())}">${esc(asset)}</span>`).join("");
}

function renderNews() {
  if (!newsData) return;
  const impacts = newsPref("journal-news-impact", ["High", "Medium"]);
  const currencies = newsPref("journal-news-currencies", ["USD"]);
  const focus = newsPref("journal-news-focus", "all");
  const tab = newsPref("journal-news-tab", "calendar");
  document.querySelectorAll("[data-news-impact]").forEach((chip) => chip.setAttribute("aria-pressed", String(impacts.includes(chip.dataset.newsImpact))));
  document.querySelectorAll("[data-news-cur]").forEach((chip) => chip.setAttribute("aria-pressed", String(currencies.includes(chip.dataset.newsCur))));
  document.querySelectorAll("[data-news-focus]").forEach((chip) => chip.setAttribute("aria-pressed", String(focus === chip.dataset.newsFocus)));
  document.querySelectorAll("[data-news-tab]").forEach((button) => button.setAttribute("aria-selected", String(tab === button.dataset.newsTab)));
  $("news-body").dataset.tab = tab;

  const now = Date.now();
  // Calendar: chosen currencies and impact levels; holidays for those currencies always show.
  const events = (newsData.calendar || []).filter((row) => currencies.includes(row.currency) && (row.impact === "Holiday" || impacts.includes(row.impact)));
  const next = (newsData.calendar || []).find((row) => row.currency === "USD" && row.impact === "High" && row.time * 1000 > now - 5 * 60000);
  const banner = $("news-next");
  banner.hidden = !next;
  if (next) {
    const at = next.time * 1000;
    const live = at <= now;
    banner.innerHTML = `${impactBadge("High")}<div><strong>${live ? "Just released" : "Next high-impact"}: ${esc(next.title)}</strong><span class="sub">USD · ${esc(new Date(at).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" }))}${live ? "" : ` · ${untilText(at)}`}${next.forecast ? ` · forecast ${esc(next.forecast)}` : ""}${next.previous ? ` · previous ${esc(next.previous)}` : ""}</span></div>${assetTags(next.assets)}`;
  }
  let lastDay = "", html = "";
  let nowMarked = false;
  for (const row of events) {
    const at = row.time * 1000;
    const day = newsDayLabel(at);
    if (day !== lastDay) { html += `${lastDay ? "</ul>" : ""}<h4 class="news-day">${esc(day)}</h4><ul class="cal-list">`; lastDay = day; }
    if (!nowMarked && at > now && new Date(at).toDateString() === new Date(now).toDateString()) { html += `<li class="cal-now"><span>Now</span></li>`; nowMarked = true; }
    const past = at + 60000 < now;
    const time = row.all_day ? "All day" : new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    const numbers = [row.actual ? `<span><small>Actual</small>${esc(row.actual)}</span>` : "", row.forecast ? `<span><small>Forecast</small>${esc(row.forecast)}</span>` : "", row.previous ? `<span><small>Previous</small>${esc(row.previous)}</span>` : ""].join("");
    html += `<li class="cal-row ${past ? "past" : ""} imp-${row.impact.toLowerCase()}">
      <time>${esc(time)}</time>
      ${impactBadge(row.impact)}
      <div class="cal-main"><strong><span class="cur">${esc(row.currency)}</span> ${esc(row.title)}</strong><div class="cal-meta">${numbers}${assetTags(row.assets)}</div></div>
    </li>`;
  }
  $("news-cal-list").innerHTML = html ? `${html}</ul>` : `<p class="sub news-empty">No events for these filters this week.</p>`;

  const heads = (newsData.headlines || []).filter((item) => impacts.includes(item.impact) && (focus === "all" || item.assets.includes(focus)));
  $("news-head-list").innerHTML = heads.length ? `<ul class="head-list">${heads.map((item) => `
    <li class="imp-${item.impact.toLowerCase()}">
      ${impactBadge(item.impact, true)}
      <div class="news-item">
        <a href="${esc(item.link)}" target="_blank" rel="noopener noreferrer">${esc(item.title)}</a>
        ${item.summary ? `<p>${esc(item.summary)}</p>` : ""}
        <div class="head-meta">${assetTags(item.assets)}<span class="sub">${esc(item.source)} · ${esc(relTime(item.time))}</span></div>
      </div>
    </li>`).join("")}</ul>` : `<p class="sub news-empty">No headlines for these filters right now.</p>`;

  const fetched = newsData.fetched_at ? relTime(newsData.fetched_at) : "";
  $("news-updated").textContent = fetched ? `Updated ${fetched}` : "";
  const errors = newsData.errors || [];
  $("news-foot").textContent = `Calendar: ${newsData.sources ? newsData.sources.calendar : "Forex Factory"} (impact levels as published). Headlines: ${newsData.sources ? newsData.sources.headlines : "FXStreet"}, impact estimated from the topic. Times are in your time zone.${errors.length ? ` Couldn't update: ${errors.join("; ")}.` : ""}`;
}

function bindNews() {
  const toggle = (key, value, fallback) => {
    const list = newsPref(key, fallback);
    const next = list.includes(value) ? list.filter((item) => item !== value) : [...list, value];
    setNewsPref(key, next.length ? next : list);
    renderNews();
  };
  document.querySelectorAll("[data-news-impact]").forEach((chip) => chip.addEventListener("click", () => toggle("journal-news-impact", chip.dataset.newsImpact, ["High", "Medium"])));
  document.querySelectorAll("[data-news-cur]").forEach((chip) => chip.addEventListener("click", () => toggle("journal-news-currencies", chip.dataset.newsCur, ["USD"])));
  document.querySelectorAll("[data-news-focus]").forEach((chip) => chip.addEventListener("click", () => { setNewsPref("journal-news-focus", chip.dataset.newsFocus); renderNews(); }));
  document.querySelectorAll("[data-news-tab]").forEach((button) => button.addEventListener("click", () => { setNewsPref("journal-news-tab", button.dataset.newsTab); renderNews(); }));
  $("news-refresh").addEventListener("click", () => loadNews(true));
  // While the page is open: redraw countdowns every minute, fetch again every 5 minutes (the server caches).
  setInterval(() => { if (!$("page-news").hidden) { if (Date.now() - newsLoadedAt > 300000) loadNews(false); else renderNews(); } }, 60000);
}

// ---------------------------------------------------------------------------------------------
// Tags: filter the trade list by tag, suggest tags you've used before, and P/L by tag and rating.
// ---------------------------------------------------------------------------------------------
const UNTAGGED = " untagged"; // saved tags never start with a space, so this can't clash with one
let tagFilterStamp = "";

function tagCounts() {
  const counts = new Map();
  for (const trade of (state && state.trades) || []) {
    for (const tag of trade.tags || []) counts.set(tag, (counts.get(tag) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function tagMatches(trade) {
  if (!filters.tag) return true;
  const tags = trade.tags || [];
  return filters.tag === UNTAGGED ? tags.length === 0 : tags.includes(filters.tag);
}

function renderTagFilter() {
  const select = $("tag-filter");
  if (!select || !state) return;
  const tags = tagCounts();
  if (everything.as_of && filters.tag && filters.tag !== UNTAGGED && !tags.some(([tag]) => tag === filters.tag)) filters.tag = "";
  const stamp = `${tags.map(([tag, n]) => `${tag}:${n}`).join("|")}|${filters.tag}`;
  if (stamp === tagFilterStamp) return;
  tagFilterStamp = stamp;
  select.innerHTML = `<option value="">All tags</option><option value="${UNTAGGED}">Untagged</option>`
    + tags.map(([tag, n]) => `<option value="${esc(tag)}">${esc(tag)} (${n})</option>`).join("");
  select.value = filters.tag;
}

function typedTags() {
  return $("tags").value.split(",").map((tag) => tag.trim().toLowerCase()).filter(Boolean);
}

function renderTagSuggest() {
  const box = $("tag-suggest");
  if (!box) return;
  const have = new Set(typedTags());
  const list = tagCounts().map(([tag]) => tag).filter((tag) => !have.has(tag)).slice(0, 10);
  box.hidden = !list.length;
  box.innerHTML = list.map((tag) => `<button type="button" class="chip" data-add-tag="${esc(tag)}"><span aria-hidden="true">+</span> ${esc(tag)}</button>`).join("");
}

// P/L per setup or per mistake: `names` gives the ones a trade has, `without` labels the trades with none.
function writeUpInsight(box, closed, names, without, empty) {
  const groups = new Map();
  const none = [];
  for (const trade of closed) {
    const list = names(trade);
    if (!list.length) none.push(trade);
    for (const name of list) groups.set(name, [...(groups.get(name) || []), trade]);
  }
  const rows = [...groups.entries()].map(([name, list]) => insGroup(name, list)).sort((a, b) => b.net - a.net);
  if (rows.length && none.length) rows.push(insGroup(without, none));
  $(box).innerHTML = rows.length ? insightBars(rows) : `<p class="sub">${empty}</p>`;
}
function renderTagInsights(closed) {
  writeUpInsight("setup-insight", closed, (trade) => (trade.setup ? [trade.setup] : []), "No setup", `${insNone("trades with a setup")} Pick one in a trade’s panel on the Trades page.`);
  writeUpInsight("mistake-insight", closed, (trade) => trade.mistakes || [], "No mistakes marked", `${insNone("trades with a mistake")} Mark them in a trade’s panel on the Trades page.`);
  const groups = new Map();
  const untagged = [];
  for (const trade of closed) {
    const tags = trade.tags || [];
    if (!tags.length) untagged.push(trade);
    for (const tag of tags) {
      if (!groups.has(tag)) groups.set(tag, []);
      groups.get(tag).push(trade);
    }
  }
  const tagBox = $("tag-insight");
  if (!groups.size) {
    tagBox.innerHTML = `<p class="sub">${insNone("tagged trades")} Tag trades on the Trades page (for example breakout, news, mistake) to compare them here.</p>`;
  } else {
    const rows = [...groups.entries()].map(([tag, list]) => insGroup(tag, list)).sort((a, b) => b.net - a.net).slice(0, 12);
    if (untagged.length) rows.push(insGroup("Untagged", untagged));
    tagBox.innerHTML = insightBars(rows);
  }
  const rated = [5, 4, 3, 2, 1].map((stars) => insGroup(`${stars} star${stars === 1 ? "" : "s"}`, closed.filter((trade) => trade.rating === stars))).filter((row) => row.count);
  $("rating-insight").innerHTML = rated.length ? insightBars(rated) : `<p class="sub">${insNone("rated trades")} Give a trade 1 to 5 stars on the Trades page.</p>`;
}

// ---------------------------------------------------------------------------------------------
// Bot names: a magic number can be given a name in Settings. The server keeps them, so everyone sees the same.
// ---------------------------------------------------------------------------------------------
let botsStamp = "";
function botName(magic) { return (everything.magic_names || {})[String(magic || 0)] || ""; }
function botLabel(magic) {
  if (!Number(magic || 0)) return "Manual";
  const name = botName(magic);
  return name ? `${name} (${magic})` : String(magic);
}
function botRows() {
  const rows = new Map();
  for (const trade of everything.trades) {
    if (!isBotTrade(trade)) continue;
    const magic = String(trade.magic);
    const row = rows.get(magic) || { magic, count: 0, symbols: new Set(), live: false, demo: false, last: 0 };
    row.count += 1;
    row.symbols.add(trade.symbol);
    row[trade.demo ? "demo" : "live"] = true;
    row.last = Math.max(row.last, trade.close_time || trade.open_time || 0);
    rows.set(magic, row);
  }
  return [...rows.values()].sort((a, b) => b.last - a.last);
}
function botRowsStamp(rows) { return rows.map((row) => `${row.magic}:${row.count}:${botName(row.magic)}`).join("|"); }
function renderBotNames() {
  const box = $("bot-rows");
  if (!box || $("page-settings").hidden) return;
  const rows = botRows();
  const stamp = botRowsStamp(rows);
  const typing = [...box.querySelectorAll("input")].some((input) => input === document.activeElement || input.value !== input.defaultValue);
  if ((stamp === botsStamp && box.childElementCount) || typing) return; // don't wipe what is being typed
  botsStamp = stamp;
  const edit = me && me.admin;
  box.innerHTML = rows.map((row) => {
    const symbols = [...row.symbols];
    const note = `${row.count} trade${row.count === 1 ? "" : "s"} · ${symbols.slice(0, 3).join(", ")}${symbols.length > 3 ? ` +${symbols.length - 3}` : ""}`;
    return `<form class="bot-row" data-bot-magic="${esc(row.magic)}">
      <div class="bot-row-text"><b>${esc(row.magic)}</b>${row.demo && !row.live ? `<em class="demo-tag">Demo</em>` : ""}<small>${esc(note)}</small></div>
      <input name="name" type="text" maxlength="40" autocomplete="off" placeholder="No name" aria-label="Name for magic number ${esc(row.magic)}" value="${esc(botName(row.magic))}" ${edit ? "" : "disabled"}/>
      ${edit ? `<button type="submit" class="btn tonal">Save</button>` : ""}
    </form>`;
  }).join("") || `<p class="sub">No bot trades yet. A bot shows up here after its first trade.</p>`;
  if (rows.length && !edit) box.innerHTML += `<p class="sub">Only an admin can change the names.</p>`;
}
async function saveBotName(form) {
  const magic = form.dataset.botMagic, input = form.elements.name, msg = $("bot-msg");
  msg.textContent = "Saving…";
  try {
    const saved = await api("PUT", `/api/magics/${encodeURIComponent(magic)}`, { name: input.value });
    everything.magic_names = saved.magic_names;
    state.magic_names = saved.magic_names;
    input.value = botName(magic);
    input.defaultValue = input.value;
    msg.textContent = input.value ? `${magic} is now “${input.value}”.` : `${magic} has no name.`;
    renderTable(); renderEditor(); renderInsights(); renderReview();
  } catch (error) {
    if (error.status === 401) return signedOut();
    msg.textContent = error.message;
  }
}

// ---------------------------------------------------------------------------------------------
// Quick filters on the Trades page. Wins and Losses are closed trades; each pair rules the other out.
// ---------------------------------------------------------------------------------------------
const FLAGS = {
  nonote: (trade) => !(trade.note || "").trim(),
  unrated: (trade) => !trade.rating,
  wins: (trade) => trade.status === "closed" && trade.net > 0,
  losses: (trade) => trade.status === "closed" && trade.net < 0,
  bot: isBotTrade,
  manual: (trade) => !isBotTrade(trade),
};
const FLAG_PAIRS = { wins: "losses", losses: "wins", bot: "manual", manual: "bot" };
function flagsMatch(trade) { return [...filters.flags].every((flag) => FLAGS[flag](trade)); }
function setFlags(flags) {
  filters.flags = new Set(flags);
  document.querySelectorAll("#trade-flags [data-flag]").forEach((chip) => {
    const on = filters.flags.has(chip.dataset.flag);
    chip.classList.toggle("on", on);
    chip.setAttribute("aria-pressed", String(on));
  });
}
function toggleFlag(flag) {
  const flags = new Set(filters.flags);
  if (!flags.delete(flag)) { flags.add(flag); flags.delete(FLAG_PAIRS[flag]); }
  setFlags(flags);
  renderTable();
}
// Going to particular trades from elsewhere: filters left on the Trades page must not hide them.
function clearTradeFilters() {
  setFlags([]);
  filters.tag = "";
  filters.q = "";
  filters.status = "all";
  queueOpen = false;
  $("search").value = "";
  $("status-filter").value = "all";
}

// ---------------------------------------------------------------------------------------------
// Review queue (Trades page): closed trades still missing a note, a tag or a rating, newest first.
// ---------------------------------------------------------------------------------------------
const QUEUE_ROWS = 5;
let queueOpen = false; // the open trade came from the queue, so its panel offers the next one
function reviewGaps(trade) {
  return [FLAGS.nonote(trade) && "note", !(trade.tags || []).length && "tag", FLAGS.unrated(trade) && "rating"].filter(Boolean);
}
function reviewQueue() {
  return accountTrades().filter((trade) => trade.status === "closed" && reviewGaps(trade).length)
    .sort((a, b) => b.close_time - a.close_time || (a.key < b.key ? 1 : -1));
}
function renderReviewQueue() {
  const card = $("review-queue");
  const queue = reviewQueue();
  card.hidden = !accountTrades().some((trade) => trade.status === "closed");
  $("jump-queue").hidden = card.hidden;
  if (card.hidden) { setHtml(card, ""); return; }
  const missing = (gap) => queue.filter((trade) => reviewGaps(trade).includes(gap)).length;
  const link = (gap, label) => (missing(gap) ? `<button type="button" class="chip" data-queue-gap="${gap}">${label} <b>${missing(gap)}</b></button>` : "");
  const rows = queue.slice(0, QUEUE_ROWS).map((trade) => `<button type="button" class="rq-row" data-queue-trade="${esc(trade.key)}">
      <span class="rq-what"><strong>${esc(trade.symbol)}</strong> ${esc(trade.side)}<small>${esc([when(trade.close_time), filters.account === "all" ? trade.account : "", botName(trade.magic)].filter(Boolean).join(" · "))}</small></span>
      <span class="rq-gaps">No ${reviewGaps(trade).join(", ")}</span>
      <b class="${tone(trade.net)}">${esc(amount("trades", trade.net, trade.currency))}</b>
    </button>`).join("");
  setHtml(card, `<div class="risk-head"><h2>Review Queue</h2><span class="rq-count">${queue.length ? `${queue.length} to review` : "All caught up"}</span></div>
    <p class="sub">${queue.length ? `Closed trades still missing a note, a tag or a rating${botsOnly ? " (bots only)" : ""}.` : "Every closed trade has a note, a tag and a rating."}</p>
    ${queue.length ? `<div class="rq-list">${rows}</div><div class="chip-set rq-links">${link("note", "No note")}${link("tag", "No tag")}${link("rating", "Unrated")}</div>` : ""}`);
}
function openQueueGap(gap) {
  goTrades({ status: "closed", range: "all", flags: [...(gap === "tag" ? [] : [gap === "note" ? "nonote" : "unrated"]), ...(botsOnly ? ["bot"] : [])], tag: gap === "tag" ? UNTAGGED : "" });
}
async function nextInQueue() {
  const now = selectedTrade();
  if (dirty) {
    try { await saveNote(); } catch (error) { $("save-state").textContent = "Save failed"; }
    if (dirty) return; // not saved: stay here, so nothing typed is lost
  }
  const queue = reviewQueue().filter((trade) => !now || trade.key !== now.key);
  const next = (now && queue.find((trade) => trade.close_time <= now.close_time)) || queue[0];
  if (!next) { await closeSheet(); goTo("log", "#review-queue"); return; }
  goTrade(next, true);
  $("editor").scrollTop = 0;
}

// ---------------------------------------------------------------------------------------------
// Writing trades up: saving that never loses text, setups and mistakes, templates, earlier versions, screenshots,
// changing many trades at once, sorting, links to a trade, and a note for each day.
// ---------------------------------------------------------------------------------------------
let leaving = false; // signing out or reloading on purpose: don't ask "leave this page?"

function say(text, bad) {
  const box = document.createElement("div");
  box.className = "toast";
  if (bad) box.dataset.tone = "loss";
  box.textContent = text;
  $("toasts").appendChild(box);
  setTimeout(() => { box.classList.add("out"); setTimeout(() => box.remove(), 300); }, 3500);
}

// What the server saved for a trade, put into the copy on this page (a refresh may have replaced it meanwhile).
function takeWriteUp(key, saved) {
  const trade = everything.trades.find((item) => item.key === key);
  if (!trade) return;
  trade.note = saved.note;
  trade.tags = saved.tags || [];
  trade.rating = saved.rating;
  trade.setup = saved.setup || "";
  trade.mistakes = saved.mistakes || [];
}

async function saveEverything() {
  if (dirty) await saveNote();
  if (dayDirty) await saveDay();
}

// The page asks for news every 3 seconds. Out of sight it stops, or slows down when this device shows notifications.
function poll() {
  if (document.hidden && (!deviceNotifyOn() || Date.now() - (server.lastOk || 0) < 15000)) return;
  refresh();
}

// ---- the list: columns, order, and remembering how it was left (on this device, for this person) ----
const TRADE_SORTS = {
  when: ["When", (trade) => trade.close_time || trade.open_time || 0, -1],
  account: ["Account", (trade) => String(trade.account || "").toLowerCase(), 1],
  symbol: ["Symbol", (trade) => trade.symbol.toLowerCase(), 1],
  side: ["Side", (trade) => trade.side, 1],
  volume: ["Vol", (trade) => trade.volume, -1, "num"],
  entry: ["Entry", (trade) => trade.open_price, -1, "num"],
  exit: ["Exit", (trade) => trade.close_price, -1, "num"],
  hold: ["Hold", (trade) => (trade.close_time || Date.now() / 1000) - trade.open_time, -1, "num"],
  net: ["Net", (trade) => trade.net, -1, "num"],
  reason: ["Closed by", (trade) => (trade.status === "open" ? "" : trade.exit || "closed"), 1],
};
const FIRST_SORT = { key: "when", dir: -1 };
let tradeSort = { ...FIRST_SORT };
let tradeViewSaved = "";

function shownTrades() {
  const trades = filteredTrades();
  if (tradeSort.key === "when" && tradeSort.dir === -1) return trades; // as the server sends them: open first, then newest
  const value = TRADE_SORTS[tradeSort.key][1];
  return trades.map((trade) => [value(trade), trade])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0) * tradeSort.dir).map(([, trade]) => trade);
}
function tradeColumns(showAccount) {
  return Object.entries(TRADE_SORTS).filter(([key]) => key !== "account" || showAccount).map(([key, [label, , , cls]]) => {
    const on = tradeSort.key === key;
    return `<th class="${cls || ""} c-h-${key}" aria-sort="${on ? (tradeSort.dir < 0 ? "descending" : "ascending") : "none"}"><button type="button" class="sort-btn" data-sort="${key}">${label}<i aria-hidden="true">${on ? (tradeSort.dir < 0 ? "↓" : "↑") : ""}</i></button></th>`;
  }).join("");
}
function sortTrades(key, dir) {
  tradeSort = { key, dir: dir || (tradeSort.key === key ? -tradeSort.dir : TRADE_SORTS[key][2]) };
  renderTable();
}
function tradeFiltersOn() {
  return Boolean(filters.q || filters.tag || filters.flags.size || filters.status !== "all" || filters.day);
}
function syncTradeTools(trades) {
  $("clear-filters").hidden = !tradeFiltersOn();
  $("sort-by").value = `${tradeSort.key}:${tradeSort.dir}`;
  const chosen = trades.filter((trade) => picked.has(trade.key)).length;
  $("bulk-bar").hidden = !bulkMode;
  $("bulk-toggle").setAttribute("aria-pressed", String(bulkMode));
  $("bulk-count").textContent = `${chosen} selected`;
  $("bulk-all").textContent = chosen && chosen === trades.length ? "Select none" : `Select all ${trades.length}`;
  $("bulk-apply").disabled = !chosen || bulkBusy;
}
function tradeViewKey() { return `trades-view:${me ? me.id : ""}`; }
function saveTradeView() {
  if (!everything.as_of) return; // nothing loaded yet: the saved tag can't be checked, so leave it be
  const view = JSON.stringify({ range: filters.range, status: filters.status, q: filters.q, tag: filters.tag, flags: [...filters.flags], sort: tradeSort });
  if (view === tradeViewSaved) return;
  tradeViewSaved = view;
  try { localStorage.setItem(tradeViewKey(), view); } catch (error) {}
}
function loadTradeView() {
  let view = null;
  try { view = JSON.parse(localStorage.getItem(tradeViewKey())); } catch (error) {}
  if (!view || typeof view !== "object") return;
  const has = (id, value) => [...$(id).options].some((option) => option.value === value);
  if (has("range", view.range)) filters.range = view.range;
  if (has("status-filter", view.status)) filters.status = view.status;
  filters.q = typeof view.q === "string" ? view.q : "";
  filters.tag = typeof view.tag === "string" ? view.tag : "";
  setFlags((Array.isArray(view.flags) ? view.flags : []).filter((flag) => Object.hasOwn(FLAGS, flag)));
  if (view.sort && Object.hasOwn(TRADE_SORTS, view.sort.key)) tradeSort = { key: view.sort.key, dir: view.sort.dir === 1 ? 1 : -1 };
  $("range").value = filters.range;
  $("status-filter").value = filters.status;
  $("search").value = filters.q;
}

// ---- a link to one trade: #log/<account>:<ticket> ----
const TRADE_LINK = /^#log\/(\d+:\d+)$/;
let linkedTrade = "";
function takeTradeLink() {
  const match = TRADE_LINK.exec(location.hash);
  if (!match) return;
  linkedTrade = match[1];
  history.replaceState(null, "", "#log"); // a reload later shouldn't jump back to it
}
function openTradeLink() {
  if (!linkedTrade || !everything.as_of) return;
  const trade = everything.trades.find((item) => item.key === linkedTrade);
  linkedTrade = "";
  if (trade) goTrade(trade);
  else say("That trade isn’t in the accounts you can see", true);
}
async function copyTradeLink() {
  const trade = selectedTrade();
  if (!trade) return;
  const link = `${location.origin}/#log/${trade.key}`;
  try {
    await navigator.clipboard.writeText(link);
    say("Link copied");
  } catch (error) { window.prompt("Copy this link", link); } // no clipboard outside HTTPS
}

// ---- setups and mistakes: short lists kept in Settings, picked per trade ----
let setupPick = "";
let mistakePick = [];
let choicesSeen = null;
function choices() { return everything.choices || { setup: [], mistake: [] }; }
function choicesStamp() { return JSON.stringify(choices()); }
function withSaved(list, saved) { return [...list, ...saved.filter((name) => name && !list.includes(name))]; } // taken off the list, but still on this trade
function setupOptions(current, none) {
  return `<option value="">${none}</option>${withSaved(choices().setup, [current]).map((name) => `<option value="${esc(name)}">${esc(name)}</option>`).join("")}`;
}
function renderChoices() {
  setHtml($("setup"), setupOptions(setupPick, choices().setup.length ? "No setup" : "Add setups in Settings"));
  $("setup").value = setupPick;
  const names = withSaved(choices().mistake, mistakePick);
  $("mistakes-field").hidden = !names.length;
  setHtml($("mistakes"), names.map((name) => `<button type="button" class="chip filter ${mistakePick.includes(name) ? "on" : ""}" data-mistake="${esc(name)}" aria-pressed="${mistakePick.includes(name)}">${esc(name)}</button>`).join(""));
}
function renderChoiceLists() {
  const stamp = choicesStamp();
  if (stamp === choicesSeen) return;
  choicesSeen = stamp;
  const edit = Boolean(me && me.admin);
  for (const kind of ["setup", "mistake"]) {
    $(`${kind}-list`).innerHTML = choices()[kind].map((name) => (edit
      ? `<button type="button" class="chip" data-drop-choice="${kind}" data-name="${esc(name)}" aria-label="Remove ${esc(name)}">${esc(name)} <span aria-hidden="true">×</span></button>`
      : `<span class="chip">${esc(name)}</span>`)).join("") || `<p class="sub">None yet.</p>`;
    $(`${kind}-add`).hidden = !edit;
  }
  $("bulk-setup").innerHTML = setupOptions("", "Setup");
  $("bulk-mistake").innerHTML = `<option value="">Mistake</option>${choices().mistake.map((name) => `<option value="${esc(name)}">${esc(name)}</option>`).join("")}`;
}
async function changeChoice(url, kind, name) {
  const msg = $("writing-msg");
  try {
    const saved = await api("POST", url, { kind, name });
    noteWrites += 1;
    everything.choices = saved.choices;
    state.choices = saved.choices;
    msg.textContent = "";
    renderChoiceLists();
    renderEditor();
    return true;
  } catch (error) {
    if (error.status === 401) { signedOut(); return false; }
    msg.textContent = error.message;
    return false;
  }
}

// ---- templates: questions to answer, put into the note ----
const TEMPLATES = {
  full: ["Full review", "Why I entered:\n\nHow I managed it:\n\nWhat went well:\n\nWhat I would change:\n\nLesson:\n"],
  loss: ["Losing trade", "Did it follow the plan?\n\nWhat went wrong:\n\nWas the size right?\n\nWhat I will do next time:\n"],
  bot: ["Bot trade", "Market conditions:\n\nDid the bot do what it should?\n\nAnything to change in its settings:\n"],
};
function myTemplate() { try { return localStorage.getItem("journal-note-template") || ""; } catch (error) { return ""; } }
function renderTemplates() {
  const own = myTemplate().trim() ? [["own", "My template"]] : [];
  $("templates").innerHTML = [...own, ...Object.entries(TEMPLATES).map(([key, [label]]) => [key, label])]
    .map(([key, label]) => `<button type="button" class="chip" data-template="${key}"><span aria-hidden="true">+</span> ${label}</button>`).join("");
}
function insertTemplate(key) {
  const text = key === "own" ? myTemplate() : TEMPLATES[key][1];
  const box = $("note");
  const start = box.value.trim() ? `${box.value.replace(/\s+$/, "")}\n\n` : "";
  box.value = start + text;
  markDirty();
  box.focus();
  const line = text.indexOf("\n");
  const at = start.length + (line < 0 ? text.length : line + 1);
  box.setSelectionRange(at, at);
}

// ---- earlier versions of a write-up ----
let historyKey = "";
let versions = [];
function closeHistory() {
  historyKey = "";
  $("note-history").hidden = true;
  $("history-btn").setAttribute("aria-expanded", "false");
}
async function openHistory() {
  const trade = selectedTrade();
  if (!trade) return;
  historyKey = trade.key;
  const box = $("note-history");
  try {
    const found = await api("GET", `/api/notes/${trade.login}/${trade.position_id}/history`);
    if (historyKey !== trade.key || selectedKey !== trade.key) return;
    versions = found.versions;
  } catch (error) {
    if (error.status === 401) return signedOut();
    closeHistory();
    $("save-state").textContent = "Could not load earlier versions";
    return;
  }
  box.hidden = false;
  $("history-btn").setAttribute("aria-expanded", "true");
  box.innerHTML = versions.map((version, index) => {
    const extras = [version.rating ? `${version.rating} star${version.rating === 1 ? "" : "s"}` : "", version.setup, ...version.mistakes, ...version.tags].filter(Boolean).join(" · ");
    return `<div class="version"><small>Until ${esc(new Date(version.replaced_at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }))}</small>
      <p>${esc(version.note) || "<i>No note</i>"}</p>${extras ? `<small>${esc(extras)}</small>` : ""}
      <button type="button" class="ghost small" data-restore="${index}">Bring back</button></div>`;
  }).join("") || `<p class="sub">No earlier versions of this trade’s notes.</p>`;
}
async function restoreVersion(index) {
  const version = versions[index];
  if (!version || historyKey !== selectedKey) return;
  if (dirty) await saveNote(); // what is there now becomes a version too
  if (dirty) return;
  $("note").value = version.note;
  $("tags").value = version.tags.join(", ");
  rating = version.rating;
  setupPick = version.setup;
  mistakePick = [...version.mistakes];
  markDirty();
  renderStars();
  renderChoices();
  await saveNote();
}

// ---- screenshots ----
let shotOpen = "";
function renderShots(trade) {
  setHtml($("shots"), (trade.shots || []).map((name, index) =>
    `<button type="button" class="shot" data-shot="${esc(name)}" aria-label="Open screenshot ${index + 1}"><img src="/api/shots/${esc(name)}" alt="" loading="lazy"></button>`).join("") || `<p class="sub">Paste or drop a chart image here.</p>`);
}
function takeShots(key, shots) {
  noteWrites += 1;
  const trade = everything.trades.find((item) => item.key === key);
  if (trade) trade.shots = shots;
  renderTable();
  renderEditor();
}
async function addShots(files) {
  const trade = selectedTrade();
  const images = [...files].filter((file) => file.type.startsWith("image/"));
  const msg = $("shot-msg");
  if (!trade) return;
  if (!images.length) { msg.textContent = "Use a PNG, JPEG or WebP image"; return; }
  for (const [index, file] of images.entries()) {
    msg.textContent = images.length > 1 ? `Adding ${index + 1} of ${images.length}…` : "Adding…";
    try {
      const response = await fetch(`/api/shots/${trade.login}/${trade.position_id}`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file });
      if (response.status === 401) return signedOut();
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(typeof data.detail === "string" ? data.detail : "The screenshot could not be saved");
      takeShots(trade.key, data.shots);
    } catch (error) {
      msg.textContent = error.message;
      return;
    }
  }
  msg.textContent = "";
}
function openShot(name) {
  shotOpen = name;
  $("shot-full").src = `/api/shots/${name}`;
  $("shot-delete").textContent = "Delete";
  delete $("shot-delete").dataset.sure;
  $("shot-dialog").showModal();
}
async function deleteShot() {
  const button = $("shot-delete");
  if (!button.dataset.sure) { button.dataset.sure = "1"; button.textContent = "Delete for good?"; return; }
  const trade = everything.trades.find((item) => (item.shots || []).includes(shotOpen));
  try {
    const saved = await api("DELETE", `/api/shots/${shotOpen}`);
    $("shot-dialog").close();
    if (trade) takeShots(trade.key, saved.shots);
  } catch (error) {
    if (error.status === 401) return signedOut();
    button.textContent = "Could not delete";
  }
}

// ---- many trades at once ----
let bulkMode = false;
let bulkBusy = false;
const picked = new Set();
function pickTrade(key) {
  if (!bulkMode) return selectTrade(key);
  if (!picked.delete(key)) picked.add(key);
  renderTable();
}
function setBulk(on) {
  bulkMode = on;
  picked.clear();
  $("bulk-msg").textContent = "";
  renderTable();
}
async function applyBulk() {
  const keys = shownTrades().map((trade) => trade.key).filter((key) => picked.has(key));
  const msg = $("bulk-msg");
  const body = {
    keys,
    tags: $("bulk-tags").value.split(",").map((tag) => tag.trim()).filter(Boolean),
    rating: Number($("bulk-rating").value) || null,
    setup: $("bulk-setup").value || null,
    mistakes: [$("bulk-mistake").value].filter(Boolean),
  };
  if (!keys.length || bulkBusy) return;
  if (!body.tags.length && !body.rating && !body.setup && !body.mistakes.length) { msg.textContent = "Choose a tag, rating, setup or mistake first"; return; }
  bulkBusy = true;
  $("bulk-apply").disabled = true;
  msg.textContent = "Saving…";
  noteWrites += 1;
  noteSaving += 1;
  try {
    if (dirty) await saveNote();
    if (dirty) throw new Error("The open trade’s note could not be saved, so nothing was changed");
    const { saved } = await api("POST", "/api/notes/bulk", body);
    for (const [key, content] of Object.entries(saved)) takeWriteUp(key, content);
    picked.clear();
    ["bulk-tags", "bulk-rating", "bulk-setup", "bulk-mistake"].forEach((id) => { $(id).value = ""; });
    msg.textContent = `Updated ${keys.length} trade${keys.length === 1 ? "" : "s"}`;
  } catch (error) {
    if (error.status === 401) return signedOut();
    msg.textContent = error.message;
  } finally {
    bulkBusy = false;
    noteSaving -= 1;
    noteWrites += 1;
    tagFilterStamp = "";
    renderTable();
    renderEditor();
    renderReviewQueue();
  }
}

// ---- a note for each day: a plan before, a review after (each user has their own) ----
let dayNotes = {};
let dayOpen = "";
let dayDirty = false;
let daySeq = 0;
let dayStampShown = "";
async function loadDays() {
  try {
    const seq = daySeq;
    const found = await api("GET", "/api/days");
    if (seq !== daySeq || dayDirty) return; // changed here meanwhile
    dayNotes = found.days;
    renderDashboard();
  } catch (error) { if (error.status === 401) signedOut(); }
}
function renderDayCard() {
  if (!dayOpen) dayOpen = dayKey(Date.now() / 1000);
  const today = dayKey(Date.now() / 1000);
  const closed = accountTrades().filter((trade) => trade.status === "closed" && dayKey(trade.close_time) === dayOpen);
  const net = closed.reduce((sum, trade) => sum + trade.net, 0);
  $("day-today").hidden = dayOpen === today;
  setHtml($("day-result"), closed.length
    ? `<button type="button" class="linkish" data-day-trades>${closed.length} closed trade${closed.length === 1 ? "" : "s"}</button> <b class="${tone(net)}">${esc(amount("pnl", net))}</b>`
    : dayOpen > today ? "Still to come" : "No closed trades");
  const note = dayNotes[dayOpen] || { plan: "", review: "", updated_at: "" };
  const stamp = `${dayOpen}|${note.updated_at}`;
  if (dayDirty || stamp === dayStampShown) return;
  dayStampShown = stamp;
  $("day-date").value = dayOpen;
  $("day-plan").value = note.plan;
  $("day-review").value = note.review;
}
async function saveDay() {
  if (!dayDirty) return;
  const day = dayOpen, seq = daySeq, status = $("day-state");
  status.textContent = "Saving…";
  try {
    const response = await fetch(`/api/days/${day}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ plan: $("day-plan").value, review: $("day-review").value }),
      keepalive: document.visibilityState === "hidden",
    });
    if (!response.ok) throw new Error("Save failed");
    const saved = await response.json();
    if (saved.plan || saved.review) dayNotes[day] = saved;
    else delete dayNotes[day];
  } catch (error) {
    status.textContent = "Save failed. Your text is still here.";
    return;
  }
  if (seq !== daySeq) { status.textContent = "Unsaved"; return; }
  dayDirty = false;
  dayStampShown = `${dayOpen}|${(dayNotes[dayOpen] || { updated_at: "" }).updated_at}`;
  status.textContent = "Saved";
  renderDashboard();
}
async function openDay(day) {
  if (dayDirty) await saveDay();
  if (dayDirty || !/^\d{4}-\d{2}-\d{2}$/.test(day)) { $("day-date").value = dayOpen; return false; }
  dayOpen = day;
  $("day-state").textContent = "";
  renderDayCard();
  return true;
}
async function goDay(day) {
  if (await openDay(day)) goTo("log", "#day-card");
}
function shiftDay(by) {
  const [year, month, day] = dayOpen.split("-").map(Number);
  openDay(isoDate(new Date(year, month - 1, day + by)));
}

function bindJournaling() {
  document.addEventListener("visibilitychange", () => { if (document.hidden) saveEverything(); else refresh(); });
  window.addEventListener("beforeunload", (event) => {
    if (leaving || (!dirty && !dayDirty)) return;
    saveEverything();
    event.preventDefault();
  });

  // the list
  $("table-scroll").addEventListener("click", (event) => {
    const button = event.target.closest("[data-sort]");
    if (!button) return;
    sortTrades(button.dataset.sort);
    const again = $("table-scroll").querySelector(`[data-sort="${button.dataset.sort}"]`);
    if (again) again.focus({ preventScroll: true });
  });
  $("sort-by").addEventListener("change", (event) => { const [key, dir] = event.target.value.split(":"); sortTrades(key, Number(dir)); });
  $("clear-filters").addEventListener("click", () => {
    clearTradeFilters();
    filters.day = "";
    tagFilterStamp = "";
    dashStamp = "";
    renderDashboard();
    renderTable();
    renderReview();
  });
  $("bulk-toggle").addEventListener("click", () => setBulk(!bulkMode));
  $("bulk-all").addEventListener("click", () => {
    const keys = shownTrades().map((trade) => trade.key);
    const all = keys.length && keys.every((key) => picked.has(key));
    picked.clear();
    if (!all) keys.forEach((key) => picked.add(key));
    renderTable();
  });
  $("bulk-bar").addEventListener("submit", (event) => { event.preventDefault(); applyBulk(); });

  // the trade panel
  $("setup").addEventListener("change", (event) => { setupPick = event.target.value; markDirty(); });
  $("mistakes").addEventListener("click", (event) => {
    const chip = event.target.closest("[data-mistake]");
    if (!chip) return;
    const name = chip.dataset.mistake;
    mistakePick = mistakePick.includes(name) ? mistakePick.filter((item) => item !== name) : [...mistakePick, name];
    markDirty();
    renderChoices();
    const again = [...$("mistakes").children].find((item) => item.dataset.mistake === name);
    if (again) again.focus({ preventScroll: true });
  });
  $("templates").addEventListener("click", (event) => { const chip = event.target.closest("[data-template]"); if (chip) insertTemplate(chip.dataset.template); });
  $("trade-link").addEventListener("click", copyTradeLink);
  $("history-btn").addEventListener("click", () => { if ($("note-history").hidden) openHistory(); else closeHistory(); });
  $("note-history").addEventListener("click", (event) => { const button = event.target.closest("[data-restore]"); if (button) restoreVersion(Number(button.dataset.restore)); });

  // screenshots: choose, paste or drop
  $("shot-file").addEventListener("change", async (event) => { await addShots(event.target.files); event.target.value = ""; });
  $("shots").addEventListener("click", (event) => { const shot = event.target.closest("[data-shot]"); if (shot) openShot(shot.dataset.shot); });
  $("shot-delete").addEventListener("click", deleteShot);
  $("shot-close").addEventListener("click", () => $("shot-dialog").close());
  $("shot-dialog").addEventListener("click", (event) => { if (event.target === $("shot-dialog")) $("shot-dialog").close(); });
  $("shot-dialog").addEventListener("keydown", (event) => event.stopPropagation()); // page shortcuts stay out of it
  $("shot-dialog").addEventListener("close", () => $("shot-full").removeAttribute("src"));
  document.addEventListener("paste", (event) => {
    if (pageName() !== "log" || !selectedTrade() || event.target.closest("#day-card")) return;
    const files = [...((event.clipboardData && event.clipboardData.files) || [])].filter((file) => file.type.startsWith("image/"));
    if (!files.length || event.clipboardData.getData("text/plain")) return; // copied text can carry a picture of itself
    event.preventDefault();
    addShots(files);
  });
  const panel = $("editor");
  const carriesFiles = (event) => event.dataTransfer && [...event.dataTransfer.types].includes("Files");
  panel.addEventListener("dragover", (event) => { if (carriesFiles(event)) { event.preventDefault(); panel.classList.add("dropping"); } });
  panel.addEventListener("dragleave", (event) => { if (!panel.contains(event.relatedTarget)) panel.classList.remove("dropping"); });
  panel.addEventListener("drop", (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    panel.classList.remove("dropping");
    addShots(event.dataTransfer.files);
  });

  // settings: the lists and your own template
  $("set-writing-body").addEventListener("click", (event) => {
    const chip = event.target.closest("[data-drop-choice]");
    if (chip) changeChoice("/api/choices/remove", chip.dataset.dropChoice, chip.dataset.name);
  });
  for (const kind of ["setup", "mistake"]) {
    $(`${kind}-add`).addEventListener("submit", async (event) => {
      event.preventDefault();
      const input = event.target.elements.name;
      if (input.value.trim() && await changeChoice("/api/choices", kind, input.value)) input.value = "";
    });
  }
  $("my-template").value = myTemplate();
  $("template-save").addEventListener("click", () => {
    try {
      localStorage.setItem("journal-note-template", $("my-template").value);
      $("writing-msg").textContent = $("my-template").value.trim() ? "Template saved." : "Your template is empty, so its button is hidden.";
    } catch (error) { $("writing-msg").textContent = "This browser could not save it"; }
    renderTemplates();
  });
  renderTemplates();

  // the day card
  for (const id of ["day-plan", "day-review"]) $(id).addEventListener("input", () => { dayDirty = true; daySeq += 1; $("day-state").textContent = "Unsaved"; });
  $("day-form").addEventListener("submit", (event) => { event.preventDefault(); saveDay(); });
  $("day-date").addEventListener("change", (event) => openDay(event.target.value));
  $("day-prev").addEventListener("click", () => shiftDay(-1));
  $("day-next").addEventListener("click", () => shiftDay(1));
  $("day-today").addEventListener("click", () => openDay(dayKey(Date.now() / 1000)));
  $("day-result").addEventListener("click", (event) => { if (event.target.closest("[data-day-trades]")) { goTrades({ day: dayOpen, status: "closed" }); showList(); } });
  $("day-note-open").addEventListener("click", () => goDay(filters.day));

  // keys
  $("search").addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    if (!$("search").value) { $("search").blur(); return; }
    $("search").value = "";
    filters.q = "";
    renderTable();
    renderReview();
  });
  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s") {
      event.preventDefault();
      saveEverything();
      return;
    }
    const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName);
    if (typing || event.ctrlKey || event.metaKey || event.altKey || document.querySelector("dialog[open]") || !$("cmd").hidden) return;
    if (event.key === "/") {
      event.preventDefault();
      goPage("log");
      $("search").focus();
      $("search").select();
      return;
    }
    if (pageName() !== "log" || bulkMode || !selectedTrade()) return;
    const star = event.shiftKey && /^Digit([1-5])$/.exec(event.code);
    if (star) { event.preventDefault(); event.stopImmediatePropagation(); rateTrade(Number(star[1])); }
    else if (event.key === "n") { event.preventDefault(); $("note").focus(); }
  });
}

// ---------------------------------------------------------------------------------------------
// Export the trades the Trades page shows (its range, status, tag and search) as CSV or Excel.
// ---------------------------------------------------------------------------------------------
const EXPORT_COLUMNS = ["Account", "Account name", "Ticket", "Symbol", "Side", "Volume", "Open time", "Close time", "Open price", "Close price", "Stop loss", "Take profit", "First stop", "First target", "Initial risk", "R-multiple", "Profit", "Commission", "Swap", "Fee", "Net", "Currency", "Status", "Exit", "Magic", "Bot name", "Placed by", "Comment", "Setup", "Mistakes", "Tags", "Rating", "Note"];

function exportNumber(value) {
  const number = Number(value);
  return value == null || value === "" || !Number.isFinite(number) ? null : Math.round(number * 1e8) / 1e8;
}
function localStamp(ts) {
  if (!ts) return "";
  const date = new Date(ts * 1000);
  const two = (n) => String(n).padStart(2, "0");
  return `${isoDate(date)} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}
function exportRows() {
  return shownTrades().map((t) => {
    const magic = Number(t.magic || 0);
    return [
      t.login, t.account || "", t.position_id, t.symbol, t.side, exportNumber(t.volume),
      localStamp(t.open_time), localStamp(t.close_time), exportNumber(t.open_price), exportNumber(t.close_price),
      t.sl ? exportNumber(t.sl) : null, t.tp ? exportNumber(t.tp) : null,
      exportNumber(t.initial_sl), exportNumber(t.initial_tp), exportNumber(t.risk), exportNumber(t.r),
      exportNumber(t.profit), exportNumber(t.commission), exportNumber(t.swap), exportNumber(t.fee), exportNumber(t.net),
      t.currency || "", t.status, t.exit || "", magic, botName(magic), magic ? "Bot" : "Manual", t.comment || "",
      t.setup || "", (t.mistakes || []).join(", "),
      (t.tags || []).join(", "), t.rating || null, t.note || "",
    ];
  });
}
function csvCell(value) {
  if (value == null) return "";
  if (typeof value === "number") return String(value);
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`; // a spreadsheet must not read a note as a formula
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
function exportName() {
  const scope = filters.account === "all" ? (book === "demo" ? "all-demo-accounts" : "all-accounts") : filters.account.split("@")[0];
  return `trades-${scope}-${isoDate(new Date())}`;
}
function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
async function exportTrades(kind) {
  const rows = exportRows();
  const count = $("count");
  if (!rows.length) { count.textContent = "Nothing to export in this filter"; return; }
  if (kind === "csv") {
    const text = [EXPORT_COLUMNS, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n");
    saveBlob(new Blob(["﻿" + text], { type: "text/csv;charset=utf-8" }), `${exportName()}.csv`);
    return;
  }
  const label = $("export-btn");
  label.disabled = true;
  try {
    const response = await fetch("/api/export/xlsx", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: exportName(), sheet: "Trades", columns: EXPORT_COLUMNS, rows }),
    });
    if (response.status === 401) return signedOut();
    if (!response.ok) throw new Error("Export failed");
    saveBlob(await response.blob(), `${exportName()}.xlsx`);
  } catch (error) {
    count.textContent = "Excel export failed. Try CSV.";
  } finally { label.disabled = false; }
}
function openExportMenu(open) {
  $("export-menu").hidden = !open;
  $("export-btn").setAttribute("aria-expanded", String(open));
}

// ---------------------------------------------------------------------------------------------
// Risk: today's result and drawdown against the limits, on the Trades page and in Settings.
// ---------------------------------------------------------------------------------------------
let riskState = null;
let riskLoadedAt = 0;
let riskBusy = false;

async function loadRisk(force) {
  if (riskBusy || (!force && Date.now() - riskLoadedAt < 15000)) return;
  riskBusy = true;
  try {
    riskState = await api("GET", "/api/risk");
    riskLoadedAt = Date.now();
  } catch (error) {
    if (error.status === 401) return signedOut();
  } finally { riskBusy = false; }
  renderRiskCard();
  renderRiskSettings();
}

// A wavy progress bar (Material 3 Expressive): the wave is how much of the limit is used.
function wavyBar(used, level) {
  const share = Math.max(0, Math.min(1, Number(used) || 0));
  const width = 240;
  const end = share * width;
  let wave = "";
  for (let x = 0; x <= end + 0.01; x += 2) wave += `${x ? " L" : "M"}${x.toFixed(1)} ${(7 + 2.6 * Math.sin((x / 18) * 2 * Math.PI)).toFixed(2)}`;
  const gap = end > 0 ? 6 : 0;
  const track = end + gap < width - 3 ? `<path class="wv-track" d="M${(end + gap).toFixed(1)} 7 H${width - 4}"/><circle class="wv-stop" cx="${width - 2}" cy="7" r="2"/>` : "";
  return `<svg class="wavy ${level}" viewBox="0 0 ${width} 14" preserveAspectRatio="none" aria-hidden="true">${track}${end > 0 ? `<path class="wv-fill" d="${wave}"/>` : ""}</svg>`;
}
function riskLevel(used) { return used == null ? "" : used >= 1 ? "hit" : used >= 0.8 ? "warn" : "ok"; }

function riskLines(row) {
  const out = [];
  if (row.daily_loss) {
    const level = riskLevel(row.daily_used);
    out.push(`<div class="risk-line ${level}">
      <div class="risk-label"><span>Today</span><strong class="${tone(row.today)}">${esc(amount("pnl", row.today, row.currency))}</strong><small>of ${esc(amount("pnl", -row.daily_loss, row.currency))} limit</small></div>
      ${wavyBar(row.daily_used, level)}
    </div>`);
  }
  if (row.drawdown_pct) {
    const level = riskLevel(row.drawdown_used);
    out.push(`<div class="risk-line ${level}">
      <div class="risk-label"><span>Drawdown today</span><strong class="${row.drawdown > 0 ? "loss" : ""}">${row.drawdown.toFixed(1)}%</strong><small>of ${row.drawdown_pct}% limit</small></div>
      <div class="risk-high">Balance at midnight ${esc(amount("balance", row.midnight, row.currency))}</div>
      ${wavyBar(row.drawdown_used, level)}
    </div>`);
  }
  return out.join("");
}

function renderRiskCard() {
  const card = $("risk-card");
  if (!card) return;
  const rows = ((riskState && riskState.accounts) || [])
    .filter((row) => Boolean(row.demo) === (book === "demo") && (row.daily_loss || row.drawdown_pct))
    .filter((row) => filters.account === "all" || String(filters.account).split("@")[0] === String(row.login));
  card.hidden = !rows.length;
  $("jump-risk").hidden = card.hidden;
  if (!rows.length) { setHtml(card, ""); return; }
  const worst = Math.max(...rows.map((row) => Math.max(row.daily_used || 0, row.drawdown_used || 0)));
  const head = worst >= 1 ? "Limit reached" : worst >= 0.8 ? "Close to a limit" : "Within limits";
  card.dataset.level = riskLevel(worst);
  setHtml(card, `<div class="risk-head"><h2>Risk Today</h2><span class="risk-pill">${esc(head)}</span>${me && me.admin ? `<a class="linkish" href="#settings-risk" data-goto-risk>Limits</a>` : ""}</div>
    <div class="risk-grid">${rows.map((row) => `<div class="risk-acct${row.live ? "" : " stale"}">
      <div class="risk-name"><b>${esc(row.login)}</b>${row.name ? `<span>${esc(row.name)}</span>` : ""}${row.live ? "" : `<em>offline</em>`}</div>
      ${riskLines(row)}
    </div>`).join("")}</div>`);
}

function renderRiskSettings() {
  const box = $("risk-rows");
  if (!box || !riskState) return;
  const rows = [...(riskState.accounts || [])].sort((a, b) => Number(Boolean(b.demo) === (book === "demo")) - Number(Boolean(a.demo) === (book === "demo"))); // the book on screen first
  if (!rows.length) { box.innerHTML = `<p class="sub">No trading accounts yet.</p>`; return; }
  if (box.contains(document.activeElement) && document.activeElement.tagName === "INPUT") return; // don't wipe what is being typed
  const edit = riskState.can_edit;
  box.innerHTML = rows.map((row) => `<form class="risk-row" data-risk-login="${esc(row.login)}">
    <div class="risk-row-head"><b>${esc(row.login)}</b>${row.demo ? `<em class="demo-tag">Demo</em>` : ""}${row.name ? `<span>${esc(row.name)}</span>` : ""}<small>Today ${esc(amount("pnl", row.today, row.currency))} · drawdown today ${row.drawdown.toFixed(1)}% · balance at midnight ${esc(amount("balance", row.midnight, row.currency))}</small></div>
    <label>Daily loss limit (${esc(row.currency)})<input name="daily_loss" type="number" inputmode="decimal" min="0" step="any" placeholder="Off" value="${row.daily_loss == null ? "" : esc(row.daily_loss)}" ${edit ? "" : "disabled"}/></label>
    <label>Drawdown today limit (%)<input name="drawdown_pct" type="number" inputmode="decimal" min="0" max="100" step="any" placeholder="Off" value="${row.drawdown_pct == null ? "" : esc(row.drawdown_pct)}" ${edit ? "" : "disabled"}/></label>
    ${edit ? `<button type="submit" class="btn filled">Save</button>` : ""}
  </form>`).join("") + (edit ? "" : `<p class="sub">Only an admin can change the limits.</p>`);
}

async function saveRisk(form) {
  const login = form.dataset.riskLogin;
  const read = (name) => {
    const text = form.elements[name].value.trim();
    return text === "" ? null : Number(text);
  };
  const body = { daily_loss: read("daily_loss"), drawdown_pct: read("drawdown_pct") };
  const msg = $("risk-msg");
  if ([body.daily_loss, body.drawdown_pct].some((value) => value !== null && !(value > 0))) { msg.textContent = "Limits must be more than 0, or empty for off."; return; }
  msg.textContent = "Saving…";
  try {
    riskState = await api("PUT", `/api/risk/${encodeURIComponent(login)}`, body);
    riskLoadedAt = Date.now();
    msg.textContent = `Saved for ${login}.`;
    document.activeElement.blur();
    renderRiskSettings();
    renderRiskCard();
  } catch (error) {
    if (error.status === 401) return signedOut();
    msg.textContent = error.message;
  }
}

// ---------------------------------------------------------------------------------------------
// More notifications: risk alerts, daily and weekly reports, and a heads-up before big news.
// ---------------------------------------------------------------------------------------------
const NEWS_ALERT_CURRENCIES = ["USD", "EUR", "GBP", "JPY", "CNY", "CAD", "AUD", "NZD", "CHF"];
function renderNotifyExtra() {
  if (!notifyPrefs || !$("nt-risk")) return;
  setToggle("nt-risk", notifyPrefs.risk !== false);
  setToggle("nt-daily", notifyPrefs.daily_report);
  setToggle("nt-weekly", notifyPrefs.weekly_report);
  setToggle("nt-news", notifyPrefs.news_alert);
  const time = $("nt-report-time");
  if (document.activeElement !== time) time.value = notifyPrefs.report_time || "00:00";
  time.disabled = !notifyPrefs.daily_report;
  const weekly = $("nt-weekly-time");
  if (document.activeElement !== weekly) weekly.value = notifyPrefs.weekly_time || "18:00";
  weekly.disabled = !notifyPrefs.weekly_report;
  $("nt-news-more").hidden = !notifyPrefs.news_alert;
  $("nt-news-minutes").value = String(notifyPrefs.news_minutes || 15);
  const picked = new Set(notifyPrefs.news_currencies || ["USD"]);
  $("nt-news-cur").innerHTML = NEWS_ALERT_CURRENCIES.map((code) => `<button type="button" class="chip filter${picked.has(code) ? " on" : ""}" data-news-alert-cur="${code}" aria-pressed="${picked.has(code)}">${code}</button>`).join("");
}
async function saveNotifyExtra(values) {
  const msg = $("nt-extra-msg");
  msg.textContent = "";
  try { notifyPrefs = await api("PUT", "/api/notifications/prefs", values); renderNotifySettings(); }
  catch (error) {
    if (error.status === 401) return signedOut();
    msg.textContent = error.message;
    renderNotifyExtra();
  }
}

// ---------------------------------------------------------------------------------------------
// Backup and restore (admins).
// ---------------------------------------------------------------------------------------------
function renderBackup(status) {
  const pending = status && status.pending;
  $("backup-pending").hidden = !pending;
  const daily = (status && status.daily) || null;
  if (daily) $("backup-daily").textContent = daily.count ? `Last one ${new Date(daily.last * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}. ${daily.count} kept in data\\backups on the PC.` : "The first one is saved a minute after the Journal starts.";
  if (pending) {
    const when = pending.created ? ` made ${new Date(pending.created * 1000).toLocaleString()}` : "";
    $("backup-pending-text").textContent = `A backup${when} is ready to restore. It finishes the next time the Journal starts: on the PC, double-click restart-journal.bat in the Journal folder.`;
  }
}
async function loadBackupStatus() {
  if (!me || !me.admin) return;
  try { renderBackup(await api("GET", "/api/backup/status")); } catch (error) { if (error.status === 401) signedOut(); }
}
async function uploadBackup(file) {
  const msg = $("backup-msg");
  if (!file) return;
  msg.textContent = `Checking ${file.name}…`;
  try {
    const response = await fetch("/api/backup/restore", { method: "POST", headers: { "Content-Type": "application/zip" }, body: file });
    let data = null;
    try { data = await response.json(); } catch (error) {}
    if (response.status === 401) return signedOut();
    if (!response.ok) throw new Error((data && data.detail) || "The backup could not be read");
    msg.textContent = `${data.files} files checked. Your current data was saved as ${data.saved}.`;
    renderBackup(data);
  } catch (error) {
    msg.textContent = error.message;
  } finally { $("backup-file").value = ""; }
}

function bindExtras() {
  bindJournaling();
  $("trade-flags").addEventListener("click", (event) => {
    const chip = event.target.closest("[data-flag]");
    if (chip) toggleFlag(chip.dataset.flag);
  });
  $("review-queue").addEventListener("click", (event) => {
    const gap = event.target.closest("[data-queue-gap]");
    if (gap) { openQueueGap(gap.dataset.queueGap); showList(); return; }
    const row = event.target.closest("[data-queue-trade]");
    const trade = row && state.trades.find((item) => item.key === row.dataset.queueTrade);
    if (!trade) return;
    goTrade(trade, true);
    if (!isPhone()) showList(); // on a phone the trade opens in a sheet over the queue
  });
  $("review-next").addEventListener("click", nextInQueue);
  $("bot-rows").addEventListener("submit", (event) => { event.preventDefault(); saveBotName(event.target); });
  $("tag-filter").addEventListener("change", (event) => { filters.tag = event.target.value; tagFilterStamp = ""; renderTable(); renderReview(); });
  $("tags").addEventListener("input", renderTagSuggest);
  $("tag-suggest").addEventListener("click", (event) => {
    const button = event.target.closest("[data-add-tag]");
    if (!button) return;
    const tags = typedTags();
    tags.push(button.dataset.addTag);
    $("tags").value = tags.join(", ");
    markDirty();
    renderTagSuggest();
    $("tags").focus();
  });
  $("export-btn").addEventListener("click", (event) => { event.stopPropagation(); openExportMenu($("export-menu").hidden); });
  $("export-menu").addEventListener("click", (event) => {
    const item = event.target.closest("[data-export]");
    if (!item) return;
    openExportMenu(false);
    exportTrades(item.dataset.export);
  });
  document.addEventListener("click", (event) => { if (!$("export-menu").hidden && !event.target.closest(".export-wrap")) openExportMenu(false); });
  document.addEventListener("keydown", (event) => { if (event.key === "Escape" && !$("export-menu").hidden) { openExportMenu(false); $("export-btn").focus(); } });
  $("risk-rows").addEventListener("submit", (event) => { event.preventDefault(); saveRisk(event.target); });
  document.addEventListener("click", (event) => {
    if (!event.target.closest("[data-goto-risk]")) return;
    event.preventDefault();
    if (location.hash !== "#settings") location.hash = "settings"; else showPage("settings");
    setTimeout(() => $("settings-risk").scrollIntoView({ behavior: "smooth", block: "start" }), 60);
  });
  $("nt-risk").addEventListener("click", () => saveNotifyExtra({ risk: !(notifyPrefs && notifyPrefs.risk !== false) }));
  $("nt-daily").addEventListener("click", () => saveNotifyExtra({ daily_report: !(notifyPrefs && notifyPrefs.daily_report) }));
  $("nt-weekly").addEventListener("click", () => saveNotifyExtra({ weekly_report: !(notifyPrefs && notifyPrefs.weekly_report) }));
  $("nt-news").addEventListener("click", () => saveNotifyExtra({ news_alert: !(notifyPrefs && notifyPrefs.news_alert) }));
  $("nt-report-time").addEventListener("change", (event) => { if (event.target.value) saveNotifyExtra({ report_time: event.target.value }); });
  $("nt-weekly-time").addEventListener("change", (event) => { if (event.target.value) saveNotifyExtra({ weekly_time: event.target.value }); });
  $("nt-news-minutes").addEventListener("change", (event) => saveNotifyExtra({ news_minutes: Number(event.target.value) }));
  $("nt-news-cur").addEventListener("click", (event) => {
    const chip = event.target.closest("[data-news-alert-cur]");
    if (!chip || !notifyPrefs) return;
    const picked = new Set(notifyPrefs.news_currencies || ["USD"]);
    const code = chip.dataset.newsAlertCur;
    if (picked.has(code)) picked.delete(code); else picked.add(code);
    if (!picked.size) { $("nt-extra-msg").textContent = "Keep at least one currency."; return; }
    saveNotifyExtra({ news_currencies: [...picked] });
  });
  $("backup-section").hidden = !(me && me.admin);
  $("backup-file").addEventListener("change", (event) => uploadBackup(event.target.files && event.target.files[0]));
  $("backup-cancel").addEventListener("click", async () => {
    try { renderBackup(await api("DELETE", "/api/backup/pending")); $("backup-msg").textContent = "Restore cancelled. Nothing was changed."; }
    catch (error) { $("backup-msg").textContent = error.message; }
  });
}

// With the bottom bar only the content area scrolls. Jumping to a section or closing the keyboard can
// still nudge the page itself, so put it back (but not while the keyboard is up).
function settlePage() {
  if (!window.scrollY || !matchMedia("(max-width: 999.98px)").matches) return;
  const view = window.visualViewport;
  if (view && (view.scale > 1.01 || window.innerHeight - view.height > 120)) return;
  window.scrollTo(0, 0);
}
window.addEventListener("scroll", settlePage, { passive: true });
if (window.visualViewport) window.visualViewport.addEventListener("resize", settlePage);

// ---------------------------------------------------------------------------------------------
// Pull to refresh (touch screens): pull down from the top of the page and let go to reload what the
// current page shows. Android-style: a round indicator follows your finger, a small buzz when it's
// far enough, and it spins until the new data is in.
// ---------------------------------------------------------------------------------------------
const PTR_ARM = 72; // pixels of pull (after resistance) that trigger a refresh
const PTR_MAX = 120;
const PTR_HOLD = 64; // where the indicator waits while refreshing
let ptr = null; // the gesture in progress
let ptrBusy = false;

// With the bottom bar (narrow screens) the content area scrolls; with the side rail the document does.
function pageScrollTop() {
  return Math.max(window.scrollY || 0, document.querySelector(".wrap").scrollTop);
}
function ptrScrolledAncestor(node) {
  for (let el = node; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    if (el.scrollTop > 0) {
      const style = getComputedStyle(el);
      if (/(auto|scroll)/.test(style.overflowY)) return true;
    }
  }
  return false;
}
function ptrBlocked(target) {
  if (document.documentElement.dataset.auth !== "ok") return true; // PIN or loading screen
  if (pageScrollTop() > 0) return true;
  if (!$("bell-panel").hidden || !$("export-menu").hidden) return true;
  if (target.closest("#pages, .sheet, .sheet-shade, .cmd, input, textarea, select, .session-track, svg, canvas, [data-no-ptr]")) return true;
  return ptrScrolledAncestor(target);
}
function ptrPaint(distance, armed, spinning) {
  const box = $("ptr");
  const shown = distance > 4 || spinning;
  box.hidden = !shown;
  if (!shown) return;
  const progress = Math.min(1, distance / PTR_ARM);
  box.style.transform = `translate(-50%, ${Math.round(distance - 52)}px)`;
  box.style.opacity = String(spinning ? 1 : Math.max(0.35, progress));
  box.dataset.armed = armed ? "1" : "0";
  box.dataset.spinning = spinning ? "1" : "0";
  const arc = box.querySelector(".ptr-arc");
  if (arc && !spinning) arc.style.strokeDashoffset = String(63 - 50 * progress);
  if (arc && !spinning) box.querySelector("svg").style.transform = `rotate(${Math.round(progress * 270)}deg)`;
}
async function refreshEverything() {
  const name = pageName();
  const jobs = [refresh(), loadRisk(true)];
  if (name === "news") jobs.push(loadNews(true));
  if (name === "portfolio") jobs.push(loadPortfolio().then(() => refreshPortPrices(true)));
  if (name === "settings") jobs.push(loadNotifySettings(), loadFriday(true), loadBackupStatus(), loadNetwork(), loadTelegram());
  if (name === "overview") jobs.push(loadFriday(true));
  if (name === "log") jobs.push(loadKill(true));
  dashStamp = "";
  tableStamp = "";
  reviewStamp = "";
  await Promise.allSettled(jobs);
}
async function ptrRun() {
  ptrBusy = true;
  const box = $("ptr");
  box.style.transition = "transform .35s var(--m-spring), opacity .2s";
  ptrPaint(PTR_HOLD, true, true);
  const began = Date.now();
  try { await refreshEverything(); } catch (error) {}
  const wait = 650 - (Date.now() - began);
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  box.style.transition = "transform .28s var(--m-ease), opacity .28s";
  box.style.opacity = "0";
  box.style.transform = "translate(-50%, -60px) scale(.6)";
  setTimeout(() => { box.hidden = true; box.style.transition = ""; box.dataset.spinning = "0"; ptrBusy = false; }, 300);
}
function bindPullToRefresh() {
  const touch = matchMedia("(pointer: coarse)").matches || "ontouchstart" in window;
  if (!touch) return;
  document.documentElement.classList.add("has-ptr");
  window.addEventListener("touchstart", (event) => {
    if (ptrBusy || event.touches.length !== 1 || ptrBlocked(event.target)) { ptr = null; return; }
    ptr = { x: event.touches[0].clientX, y: event.touches[0].clientY, distance: 0, armed: false, pulling: false };
  }, { passive: true });
  window.addEventListener("touchmove", (event) => {
    if (!ptr || ptrBusy) return;
    const dx = event.touches[0].clientX - ptr.x;
    const dy = event.touches[0].clientY - ptr.y;
    if (!ptr.pulling) {
      if (dy < 8 || Math.abs(dx) > dy || pageScrollTop() > 0) { if (dy < -4 || Math.abs(dx) > 12) ptr = null; return; }
      ptr.pulling = true;
      $("ptr").style.transition = "";
    }
    if (event.cancelable) event.preventDefault(); // the page itself doesn't move while you pull
    const distance = Math.min(PTR_MAX, (dy - 8) * 0.5);
    const armed = distance >= PTR_ARM;
    if (armed && !ptr.armed && navigator.vibrate) { try { navigator.vibrate(8); } catch (error) {} }
    ptr.distance = distance;
    ptr.armed = armed;
    ptrPaint(distance, armed, false);
  }, { passive: false });
  const end = () => {
    if (!ptr) return;
    const was = ptr;
    ptr = null;
    if (!was.pulling) return;
    if (was.armed) { ptrRun(); return; }
    const box = $("ptr");
    box.style.transition = "transform .25s var(--m-ease), opacity .25s";
    box.style.opacity = "0";
    box.style.transform = "translate(-50%, -60px)";
    setTimeout(() => { if (!ptr && !ptrBusy) { box.hidden = true; box.style.transition = ""; } }, 260);
  };
  window.addEventListener("touchend", end, { passive: true });
  window.addEventListener("touchcancel", end, { passive: true });
}

// ---------------------------------------------------------------------------------------------
// Effects: what moves, glows and pops when you hover, scroll, tap or do something.
// Three levels (Settings > Appearance): full, calm (no tilt or glow) and off.
// They live here rather than in a file of their own because the server only serves the files it knows by name.
// ---------------------------------------------------------------------------------------------
const FX_LEVELS = ["full", "calm", "off"];
const FX_ORDER = ["overview", "log", "watchlist", "portfolio", "insights", "news", "settings"];
const FX_PRESS = "button:not(.glance), .btn, .hbar, .icon-link, #pages a, .chip, .metric, tr[data-key], .watch-row";
const FX_REVEAL = ".metric, .friday-card, .risk-card, .session-panel, .dashboard, .dash-card, .review, .fx-stats, .split > div, .book, .editor, .watch-panel, .port-panel, .port-card, .insights-page, .insight-card, .news-page, .news-col, .settings-page";
const FX_TILES = ".metric, .insight-card, .theme-tile";
const FX_PANELS = ".session-panel, .risk-card, .dashboard, .review, .book, .watch-panel, .port-panel, .news-page, .settings-page";

function fxLevel() { return document.documentElement.dataset.fx || "full"; }
function motionOn() { return MOTION && fxLevel() !== "off"; }
function fullFx() { return fxLevel() === "full"; }

function setHtml(el, html) {
  if (el._html === html && el.childNodes.length) return;
  el._html = html;
  el.innerHTML = html;
}
function setEffects(level) {
  if (!FX_LEVELS.includes(level)) return;
  document.documentElement.dataset.fx = level;
  try { localStorage.setItem("journal-effects", level); } catch (error) {}
  syncEffects();
  placeNavBlob(false);
}
function syncEffects() {
  document.querySelectorAll("[data-fx-level]").forEach((button) => {
    const on = button.dataset.fxLevel === fxLevel();
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", String(on));
  });
  if (!MOTION) $("fx-note").textContent = "This device asks for less motion, so charts and pages stay still";
}

// ---- numbers ----
function rollTo(el, value, format) {
  const from = el._value;
  el._show = format;
  cancelAnimationFrame(el._frame);
  if (value == null) { el._value = undefined; el.textContent = format(value); return; }
  el._value = value;
  if (from === undefined || from === value || fxLevel() === "off") { el.textContent = format(value); return; }
  const began = performance.now();
  const step = (now) => {
    const t = Math.min(1, Math.max(0, (now - began) / 800));
    el.textContent = t < 1 ? format(from + (value - from) * (1 - Math.pow(1 - t, 4))) : format(value);
    if (t < 1) el._frame = requestAnimationFrame(step);
  };
  el._frame = requestAnimationFrame(step);
}
function rollFromZero() {
  document.querySelectorAll("#metrics strong").forEach((el) => {
    if (el._value === undefined) return;
    const value = el._value;
    el._value = 0;
    rollTo(el, value, el._show);
  });
}
function pop(el) {
  if (el && fxLevel() !== "off") el.animate([{ scale: 1 }, { scale: 1.18 }, { scale: 1 }], { duration: 360, easing: "ease-out" });
}
// The eye button: amounts come in or go out of focus instead of just switching.
function blurAmounts(page) {
  if (!page || fxLevel() === "off") return;
  const all = page.querySelectorAll(".metric strong, .hero-month b, .day .p, .month-net, .wk-cell b, .fx-row strong, .review-headline, .insight-value, td.num, .w-pl b, .port-list b");
  [...all].filter((el) => { const box = el.getBoundingClientRect(); return box.width && box.bottom > 0 && box.top < innerHeight; }).slice(0, 80)
    .forEach((el) => el.animate([{ filter: "blur(9px)", opacity: 0.2 }, { filter: "blur(0)", opacity: 1 }], { duration: 420, easing: "ease-out" }));
}
// The background leans green or red with today's closed result (neutral while amounts are hidden).
function setMood(today) {
  document.documentElement.dataset.mood = isHidden("pnl") || !today ? "" : today > 0 ? "up" : "down";
}

// ---- clicks and taps: a ripple from the exact spot ----
// Drawn on top of the page, so a list that redraws under it can't cut it short.
function ripple(el, x, y) {
  const box = el.getBoundingClientRect();
  if (!box.width) return;
  if (!x && !y) { x = box.left + box.width / 2; y = box.top + box.height / 2; }
  const style = getComputedStyle(el);
  const clip = document.createElement("span");
  clip.className = "fx-ripple";
  clip.style.cssText = `left:${box.left}px;top:${box.top}px;width:${box.width}px;height:${box.height}px;border-radius:${style.borderRadius};color:${style.color}`;
  const size = 2 * Math.hypot(Math.max(x - box.left, box.right - x), Math.max(y - box.top, box.bottom - y));
  const wave = document.createElement("i");
  wave.style.cssText = `width:${size}px;height:${size}px;left:${x - box.left - size / 2}px;top:${y - box.top - size / 2}px`;
  clip.appendChild(wave);
  document.body.appendChild(clip);
  setTimeout(() => clip.remove(), 620);
  if (!el.matches("tr, .day")) el.animate([{ scale: 1 }, { scale: 0.955 }, { scale: 1.015 }, { scale: 1 }], { duration: 340, easing: "ease-out" });
}
function bindRipples() {
  let mouse = false;
  const press = (event) => {
    if (fxLevel() === "off" || !event.isTrusted || !event.target.closest) return;
    const el = event.target.closest(FX_PRESS);
    if (el && !el.disabled && !el.matches(".toggle")) ripple(el, event.clientX, event.clientY);
  };
  // A mouse ripples on press. A finger ripples on the tap itself, so scrolling past a row doesn't set it off.
  document.addEventListener("pointerdown", (event) => { mouse = event.pointerType === "mouse"; if (mouse && event.button === 0) press(event); }, true);
  document.addEventListener("click", (event) => { if (!mouse || event.detail === 0) press(event); }, true);
  document.addEventListener("scroll", () => document.querySelectorAll(".fx-ripple").forEach((el) => el.remove()), { capture: true, passive: true });
}

// ---- a trade closes while you're watching: a note ----
let closedSeen = null;
function noticeClosedTrades() {
  const done = everything.trades.filter((trade) => trade.status === "closed" && trade.settled !== false);
  const before = closedSeen;
  closedSeen = new Set(done.map((trade) => trade.key));
  if (!before || fxLevel() === "off" || document.hidden) return;
  // Broker clocks can be hours off, so "just now" is generous. Older ones are history being loaded.
  const fresh = done.filter((trade) => !before.has(trade.key) && Math.abs(Date.now() / 1000 - trade.close_time) < 6 * 3600);
  for (const demo of [false, true]) announceClosed(fresh.filter((trade) => Boolean(trade.demo) === demo), demo);
}
function announceClosed(fresh, demo) {
  if (!fresh.length) return;
  const one = fresh.length === 1 ? fresh[0] : null;
  const net = fresh.reduce((sum, trade) => sum + (Number(trade.net) || 0), 0);
  const mixed = new Set(fresh.map((trade) => trade.currency)).size > 1;
  const toast = document.createElement("button");
  toast.type = "button";
  toast.className = "toast";
  toast.dataset.tone = net > 0 ? "gain" : net < 0 ? "loss" : "";
  toast.innerHTML = `<span>${demo ? "Demo: " : ""}${one ? `${esc(one.symbol)} ${esc(one.side)} closed` : `${fresh.length} trades closed`}</span> ${mixed ? "" : `<b class="${tone(net)}">${esc(amount("trades", net, fresh[0].currency))}</b>`}`;
  $("toasts").appendChild(toast);
  const leave = () => { toast.classList.add("out"); setTimeout(() => toast.remove(), 300); };
  toast.addEventListener("click", () => {
    leave();
    setBook(demo ? "demo" : "live");
    if (one) { clearTradeFilters(); filters.day = dayKey(one.close_time); renderDashboard(); selectTrade(one.key); }
    location.hash = "log";
  });
  setTimeout(leave, 6000);
}
function ringBell() {
  const icon = $("bell").querySelector("svg");
  if (fxLevel() !== "off") icon.animate([0, 16, -14, 10, -6, 0].map((deg) => ({ transform: `rotate(${deg}deg)` })), { duration: 800, easing: "ease-in-out" });
}

// ---- pages: slide in from the side you're heading to, and the tab marker glides across ----
let fxPage = null;
function pageScroller() {
  return matchMedia("(max-width: 999.98px)").matches ? document.querySelector(".wrap") : document.scrollingElement;
}
function enterPage(name) {
  const before = fxPage;
  fxPage = name;
  if (before !== null && before !== name) {
    document.documentElement.style.setProperty("--enter-x", FX_ORDER.indexOf(name) > FX_ORDER.indexOf(before) ? "24px" : "-24px");
    pageScroller().scrollTop = 0;
  }
  placeNavBlob(before !== null && before !== name);
  armReveal(name);
  if (name === "overview") waveCalendar(0);
  if (name === "log") wave($("table-scroll").querySelectorAll("tbody tr"), 24);
}
function placeNavBlob(glide) {
  const blob = $("nav-blob");
  const icon = document.querySelector("#pages a.on .nav-ic");
  if (!icon || !icon.offsetParent) { blob.style.opacity = "0"; blob._box = null; return; }
  const base = $("pages").getBoundingClientRect(), at = icon.getBoundingClientRect();
  const box = { left: at.left - base.left, top: at.top - base.top, width: at.width, height: at.height };
  const css = (b) => ({ transform: `translate(${b.left}px, ${b.top}px)`, width: `${b.width}px`, height: `${b.height}px` });
  const from = blob._box;
  blob._box = box;
  Object.assign(blob.style, css(box), { opacity: "1" });
  if (!glide || !from || !motionOn()) return;
  const left = Math.min(from.left, box.left), top = Math.min(from.top, box.top);
  const stretched = { left, top, width: Math.max(from.left, box.left) + box.width - left, height: Math.max(from.top, box.top) + box.height - top };
  blob.animate([css(from), { ...css(stretched), offset: 0.4 }, css(box)], { duration: 420, easing: "cubic-bezier(0.3, 0, 0.2, 1)" });
}

// ---- scrolling: cards rise in as you reach them, and their charts draw at that moment ----
let revealer = null;
function armReveal(name) {
  const page = $(`page-${name}`);
  if (revealer) revealer.disconnect();
  document.querySelectorAll(".fx-wait").forEach((el) => el.classList.remove("fx-wait"));
  if (!page || !motionOn() || !("IntersectionObserver" in window)) return;
  revealer = new IntersectionObserver((entries) => {
    entries.filter((entry) => entry.isIntersecting).forEach((entry) => {
      const el = entry.target;
      revealer.unobserve(el);
      el.classList.remove("fx-wait");
      el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease-out" });
      el.querySelectorAll("[data-anim]").forEach((box) => { if (!box.closest(".fx-wait")) animateChart(box); });
    });
  }, { rootMargin: "0px 0px -6% 0px" });
  page.querySelectorAll(FX_REVEAL).forEach((el) => { el.classList.add("fx-wait"); revealer.observe(el); });
}
function wave(items, step) {
  if (!motionOn()) return;
  [...items].slice(0, 45).forEach((el, index) => el.animate([{ opacity: 0, translate: "0 10px" }, { opacity: 1, translate: "0 0" }], { duration: 320, delay: index * step, easing: "ease-out", fill: "backwards" }));
}
function waveCalendar(direction) {
  if (!motionOn() || !direction) return;
  $("calendar").querySelectorAll(".day, .wk-cell").forEach((el) => el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: "ease-out" }));
}
function bindScroll() {
  let queued = false;
  const update = () => {
    queued = false;
    const box = pageScroller();
    showGlance(box.scrollTop > 220);
    const room = box.scrollHeight - box.clientHeight;
    $("nav-progress").style.setProperty("--done", String(room > 40 ? Math.min(1, Math.max(0, box.scrollTop / room)) : 0));
    if (fullFx()) $("ambient").style.setProperty("--sy", `${Math.max(-360, Math.round(box.scrollTop * -0.12))}px`);
  };
  const queue = () => { if (!queued) { queued = true; requestAnimationFrame(update); } };
  document.addEventListener("scroll", queue, { capture: true, passive: true });
  window.addEventListener("hashchange", queue);
  window.addEventListener("resize", () => { placeNavBlob(false); queue(); });
  // Tapping the page you're already on goes back to its top.
  $("pages").addEventListener("click", (event) => {
    const link = event.target.closest("a.on");
    if (link && link.getAttribute("href") === `#${pageName()}`) pageScroller().scrollTo({ top: 0, behavior: motionOn() ? "smooth" : "auto" });
  });
}

// ---- hover (mouse only): light follows the pointer, small cards tilt towards it, tabs swell like a dock ----
function bindHover() {
  if (!matchMedia("(hover: hover) and (pointer: fine)").matches) return;
  let last = null;
  const spot = (el, holder) => {
    const box = el.getBoundingClientRect();
    holder.style.setProperty("--mx", `${Math.round(last.x - box.left)}px`);
    holder.style.setProperty("--my", `${Math.round(last.y - box.top)}px`);
    return box;
  };
  const update = () => {
    const { target } = last;
    const tile = target.closest(FX_TILES);
    const panel = target.closest(FX_PANELS);
    if (panel) spot(panel, panel);
    if (tile) {
      // Kept on the parent, so a tile that is redrawn while you hover keeps its tilt.
      const box = spot(tile, tile.parentElement);
      const reach = Math.min(7, 1400 / box.width);
      tile.parentElement.style.setProperty("--ry", `${(((last.x - box.left) / box.width - 0.5) * 2 * reach).toFixed(2)}deg`);
      tile.parentElement.style.setProperty("--rx", `${(((last.y - box.top) / box.height - 0.5) * -2 * reach).toFixed(2)}deg`);
    }
    $("ambient").style.setProperty("--cx", `${Math.round((last.x / innerWidth - 0.5) * 60)}px`);
    $("ambient").style.setProperty("--cy", `${Math.round((last.y / innerHeight - 0.5) * 60)}px`);
    last = null;
  };
  document.addEventListener("pointermove", (event) => {
    if (!fullFx() || !event.target.closest) return;
    if (!last) requestAnimationFrame(update);
    last = { x: event.clientX, y: event.clientY, target: event.target };
  }, { passive: true });
  const nav = $("pages");
  const icons = [...nav.querySelectorAll(".nav-ic")];
  nav.addEventListener("pointermove", (event) => {
    if (!fullFx()) return;
    icons.forEach((icon) => {
      const box = icon.getBoundingClientRect();
      const away = Math.hypot(event.clientX - box.left - box.width / 2, event.clientY - box.top - box.height / 2);
      icon.style.setProperty("--swell", (1 + 0.32 * Math.max(0, 1 - away / 110)).toFixed(3));
    });
  });
  nav.addEventListener("pointerleave", () => icons.forEach((icon) => icon.style.removeProperty("--swell")));
}

// ---- themes: pick one from small previews; the new colours spread out from your tap ----
const THEMES = [["slate", "Slate"], ["scifi", "Sci-Fi"], ["dracula", "Dracula"], ["desk", "Desk"], ["nord", "Nord"], ["aurora", "Aurora"], ["amoled", "AMOLED Black"], ["material", "Lavender"], ["ocean", "Ocean"], ["forest", "Forest"], ["coral", "Coral"]];
function themeColors(theme, mode) {
  const key = theme === "amoled" ? `[data-theme="amoled"]` : `[data-theme="${theme}"][data-mode="${mode}"]`;
  for (const sheet of document.styleSheets) {
    if (!sheet.href || !sheet.href.includes("/styles.css")) continue;
    for (const rule of sheet.cssRules) {
      if (rule.selectorText && rule.selectorText.endsWith(key) && rule.style.getPropertyValue("--bg")) return rule.style;
    }
  }
  return null;
}
function renderThemeGrid() {
  const { theme, mode } = document.documentElement.dataset;
  setHtml($("theme-grid"), THEMES.map(([id, name]) => {
    const colors = themeColors(id, modePreference() || mode);
    const vars = ["--bg", "--paper", "--ink", "--brass", "--gain", "--loss"].map((key) => (colors ? `--t${key.slice(2)}:${colors.getPropertyValue(key).trim()}` : "")).join(";");
    return `<button type="button" class="theme-tile" data-theme-pick="${id}" aria-pressed="${id === theme}" style="${vars}"><span class="theme-art" aria-hidden="true"><i></i><i></i><i></i><i></i></span><span>${name}</span></button>`;
  }).join(""));
}
function spreadFrom(event, change) {
  if (!motionOn() || !document.startViewTransition) { change(); return; }
  let { clientX: x, clientY: y } = event;
  if (!x && !y) { const box = event.target.getBoundingClientRect(); x = box.left + box.width / 2; y = box.top + box.height / 2; }
  const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  document.documentElement.classList.add("fx-spread");
  const run = document.startViewTransition(change);
  run.ready.then(() => document.documentElement.animate({ clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] }, { duration: 620, easing: "cubic-bezier(0.3, 0, 0.2, 1)", pseudoElement: "::view-transition-new(root)" })).catch(() => {});
  run.finished.catch(() => {}).then(() => document.documentElement.classList.remove("fx-spread"));
}

// ---- calendar: swipe sideways to change month ----
function bindCalendarSwipe() {
  const box = $("calendar");
  let from = null;
  box.addEventListener("touchstart", (event) => {
    const touch = event.touches[0];
    from = event.touches.length === 1 && touch.clientX > 24 ? { x: touch.clientX, y: touch.clientY } : null; // the very edge is the phone's own back swipe
  }, { passive: true });
  box.addEventListener("touchend", (event) => {
    if (!from) return;
    const dx = event.changedTouches[0].clientX - from.x, dy = event.changedTouches[0].clientY - from.y;
    from = null;
    if (Math.abs(dx) < 55 || Math.abs(dy) > Math.abs(dx) * 0.6) return;
    if (dx > 0) shiftMonth(-1);
    else if (!$("month-next").disabled) shiftMonth(1);
  }, { passive: true });
}

function letters(text) {
  let index = -1; // each word is one box, so a narrow screen can only break the line between words
  return text.split(" ").map((word) => {
    index += 1;
    return `<span class="ltr-word">${Array.from(word).map((char) => `<span class="ltr" aria-hidden="true" style="--n:${index++}">${esc(char)}</span>`).join("")}</span>`;
  }).join(" ");
}
function bindTitle() {
  const title = document.querySelector("header h1");
  title.setAttribute("aria-label", title.textContent.trim());
  title.innerHTML = letters(title.textContent.trim());
  title.addEventListener("click", () => {
    if (fxLevel() === "off") return;
    title.querySelectorAll(".ltr").forEach((el, index) => el.animate([{ translate: "0 0" }, { translate: "0 -9px", color: paint("--brass") }, { translate: "0 0" }], { duration: 460, delay: index * 28, easing: "ease-in-out" }));
  });
}
function bindEffects() {
  bindTitle();
  bindHover();
  bindScroll();
  bindCalendarSwipe();
}
bindRipples(); // also on the PIN screen

async function startJournal() {
  let info;
  try { info = await api("GET", "/api/auth/me"); }
  catch (error) {
    document.documentElement.dataset.auth = "ok";
    $("status").textContent = "Journal server is not responding";
    setTimeout(startJournal, 5000);
    return;
  }
  if (!info.user) { showLock(info); return; }
  me = info.user;
  document.documentElement.dataset.auth = "loading"; // the loading screen stays up until the first data is drawn
  applyAccess();
  loadTradeView();
  bind();
  bindBell();
  bindNotifySettings();
  bindTelegram();
  bindFriday();
  bindKill();
  bindNews();
  bindAccountSettings();
  bindAutolock();
  bindExtras();
  bindPullToRefresh();
  syncBotsToggles();
  renderMe();
  loadUsers();
  loadNotifySettings();
  loadNetwork();
  loadTelegram();
  loadFriday(true);
  loadKill(true);
  renderSessionClocks();
  // Wait for the first data (and the fonts) before showing anything, so the page appears once, complete.
  const ready = Promise.all([refresh(), loadRisk(true), document.fonts ? document.fonts.ready.catch(() => {}) : null]);
  await Promise.race([ready, new Promise((resolve) => setTimeout(resolve, 10000))]);
  reveal();
  setInterval(renderSessionClocks, 1000);
  loadDays();
  setInterval(poll, 3000);
  setInterval(renderServerLive, 5000);
  setInterval(renderGreeting, 60000);
  setInterval(() => { if (!$("page-log").hidden) { loadRisk(false); loadKill(false); } }, 15000);
  if (deviceNotifyOn() && "serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
}

function tickDeskClock() {
  const clock = $("desk-clock");
  if (!clock) return;
  const now = new Date();
  clock.dateTime = now.toISOString();
  const label = clock.querySelector("span");
  if (label) label.textContent = now.toLocaleTimeString();
}

// Go to a page, or redraw it when you're already there (the address doesn't change then, so nothing else would).
function goPage(name) {
  if (pageName() !== name) location.hash = name;
  else showPage(name);
}
// Scroll to something on a page. The page itself opens first, and opening it goes to its top.
function goTo(page, selector) {
  if (pageName() !== page) location.hash = page;
  setTimeout(() => {
    const el = document.querySelector(selector);
    if (!el) return;
    el.scrollIntoView({ behavior: motionOn() ? "smooth" : "auto", block: "start" });
    if (motionOn()) el.animate([{ outline: `2px solid ${paint("--brass")}`, outlineOffset: "0px" }, { outline: "2px solid transparent", outlineOffset: "8px" }], { duration: 900, delay: 450, easing: "ease-out" });
  }, 60);
}
// The cards below the trade list lead back up to it.
function showList() { goTo("log", "#page-log .layout"); }
function goTrades({ day = "", status = "all", range = "", flags = [], tag = "" }) {
  clearTradeFilters();
  filters.day = day;
  filters.status = status;
  filters.tag = tag;
  setFlags(flags);
  if (range) { filters.range = range; $("range").value = range; }
  $("status-filter").value = status;
  renderDayChip();
  renderReview();
  goPage("log");
}
function jumpTo(name) {
  if (name === "today") return goTrades({ day: dayKey(Date.now() / 1000) });
  if (name === "open") return goTrades({ status: "open" });
  if (name === "day") return goTo("log", "#day-card"); // the day that is open, with anything unsaved
  if (name === "risk" || name === "queue") return goTo("log", { risk: "#risk-card", queue: "#review-queue" }[name]);
  goTo("overview", { calendar: ".dashboard", review: ".review", sessions: ".session-panel" }[name]);
}
function goTrade(trade, fromQueue = false) {
  setBook(trade.demo ? "demo" : "live");
  goTrades({ day: dayKey(trade.close_time || trade.open_time) });
  queueOpen = fromQueue;
  selectTrade(trade.key);
}

const CMD_ITEMS = [
  { q: "dashboard overview home", label: "Dashboard", hint: "1", go: () => goPage("overview") },
  { q: "trades log journal notes", label: "Trades", hint: "2", go: () => goPage("log") },
  { q: "watchlist prices symbols", label: "Watchlist", hint: "3", go: () => goPage("watchlist") },
  { q: "portfolio investments net worth", label: "Portfolio", hint: "4", go: () => goPage("portfolio") },
  { q: "insights stats edge", label: "Insights", hint: "5", go: () => goPage("insights") },
  { q: "profit loss by bot account ea expert", label: "Profit / loss by bot", hint: "", go: () => goTo("insights", "#bot-card") },
  { q: "news calendar headlines", label: "News", hint: "6", go: () => goPage("news") },
  { q: "settings appearance theme", label: "Settings", hint: "", go: () => goPage("settings") },
  { q: "today trades closed", label: "Today’s trades", hint: "", go: () => jumpTo("today") },
  { q: "open trades floating", label: "Open trades", hint: "", go: () => jumpTo("open") },
  { q: "calendar profit month", label: "Profit calendar", hint: "", go: () => jumpTo("calendar") },
  { q: "review stats growth", label: "Review", hint: "", go: () => jumpTo("review") },
  { q: "sessions london new york tokyo", label: "Market sessions", hint: "", go: () => jumpTo("sessions") },
  { q: "notifications alerts bell", label: "Notification settings", hint: "", go: () => goTo("settings", "#settings-notify") },
  { q: "kill switch stop pause resume restart close all emergency", label: "Kill switch", hint: "", go: () => goTo("log", "#kill-card") },
  { q: "review queue unreviewed no note tag rating", label: "Review queue", hint: "", go: () => goTo("log", "#review-queue") },
  { q: "risk today daily loss closed drawdown today", label: "Risk today", hint: "", go: () => goTo("log", "#risk-card") },
  { q: "day journal daily note plan review", label: "Day journal", hint: "", go: () => goDay(dayKey(Date.now() / 1000)) },
  { q: "setups mistakes lists template", label: "Setups, mistakes and template", hint: "", go: () => goTo("settings", "#set-writing") },
  { q: "bot names magic number ea expert", label: "Bot names", hint: "", go: () => goTo("settings", "#set-bots") },
  { q: "risk limits drawdown", label: "Risk alerts", hint: "", go: () => goTo("settings", "#settings-risk") },
];
let cmdIndex = 0;
let cmdFrom = null; // what had focus before the search opened
function commandMatches(query) {
  const q = query.trim().toLowerCase();
  const items = CMD_ITEMS.filter((item) => {
    if (item.label === "Portfolio" && me && !me.portfolio) return false;
    if (item.label === "Kill switch" && !(me && me.admin)) return false;
    return !q || item.q.includes(q) || item.label.toLowerCase().includes(q);
  });
  if (pageName() !== "portfolio") {
    const other = book === "demo" ? "live" : "demo";
    if (hasDemo() && (!q || `switch to ${other} accounts`.includes(q))) items.push({ label: `Switch to ${other} accounts`, hint: "D", go: () => setBook(other) });
    if (q) for (const account of state.accounts) {
      if (`account ${account.login} ${account.name}`.toLowerCase().includes(q)) items.push({ label: `Account ${account.login}`, hint: account.name || "", go: () => applyAccount(accountKey(account)) });
    }
  }
  const found = q.length >= 2
    ? state.trades.filter((trade) => `${trade.symbol} ${trade.account} ${trade.note || ""} ${(trade.tags || []).join(" ")} ${botName(trade.magic)}`.toLowerCase().includes(q)).slice(0, 6)
    : q ? [] : state.trades.slice(0, 3);
  found.forEach((trade) => items.push({
    label: `${trade.symbol} ${trade.side}`,
    hint: when(trade.close_time || trade.open_time),
    value: amount("trades", trade.net, trade.currency),
    tone: isHidden("trades") ? "" : tone(trade.net),
    go: () => goTrade(trade),
  }));
  return items;
}
function renderCommand() {
  const list = $("cmd-list");
  const items = commandMatches($("cmd-q").value);
  cmdIndex = Math.max(0, Math.min(cmdIndex, items.length - 1));
  list.innerHTML = items.map((item, index) => `<li><button type="button" data-cmd="${index}" aria-selected="${index === cmdIndex}"><span>${esc(item.label)}</span><small>${esc(item.hint || "")}${item.value ? ` · <b class="${item.tone || ""}">${esc(item.value)}</b>` : ""}</small></button></li>`).join("")
    || `<li><button type="button" disabled>Nothing matches</button></li>`;
  list._items = items;
  const on = list.querySelector('[aria-selected="true"]');
  if (on) on.scrollIntoView({ block: "nearest" });
}
function openCommand() {
  const box = $("cmd");
  if (!box) return;
  box.hidden = false;
  $("cmd-q").value = "";
  cmdIndex = 0;
  renderCommand();
  $("cmd-list").scrollTop = 0;
  cmdFrom = document.activeElement;
  $("cmd-q").focus();
}
function closeCommand() {
  const box = $("cmd");
  if (!box || box.hidden) return;
  box.hidden = true;
  if (cmdFrom && cmdFrom.isConnected) cmdFrom.focus({ preventScroll: true });
}
function runCommand(index) {
  const items = ($("cmd-list") && $("cmd-list")._items) || [];
  const item = items[index];
  closeCommand();
  if (item) item.go();
}

// ---- a slim bar once the header has scrolled away: the page, what matters now, and the way back up ----
const PAGE_TITLES = { overview: "Dashboard", log: "Trades", watchlist: "Watchlist", portfolio: "Portfolio", insights: "Insights", news: "News", settings: "Settings" };
function showGlance(on) {
  const bar = $("glance");
  bar.classList.toggle("on", on);
  bar.tabIndex = on ? 0 : -1;
  $("glance-page").textContent = PAGE_TITLES[pageName()];
}
function renderGlance(tiles) {
  const short = { Equity: "Equity", Floating: "Floating", "Closed today": "Today" };
  const several = tiles.filter((tile) => tile.hero).length > 1; // two currencies: only today's result fits
  setHtml($("glance-figures"), tiles.filter((tile) => short[tile.label] && (!several || tile.id === "today")).map((tile) =>
    `<span data-fig="${esc(short[tile.label])}">${short[tile.label]} <b class="${tile.tone || ""}">${esc(tile.show(tile.value))}</b></span>`).join(""));
}
// A figure that moved between refreshes glows green or red for a moment.
function flashMove(el, value) {
  const before = el._seen;
  el._seen = value;
  if (before == null || value == null || Math.abs(value - before) < 0.005 || !motionOn() || document.hidden || isHidden("balance")) return;
  const colour = paint(value > before ? "--gain" : "--loss");
  el.animate([{ textShadow: `0 0 18px ${colour}` }, { textShadow: "0 0 18px transparent" }], { duration: 1100, easing: "ease-out" });
}

// ---- phones: a trade opens in a sheet that slides up over the list; swipe it down to put it away ----
function isPhone() { return matchMedia("(max-width: 720px)").matches; }
let sheetHome = null; // where the trade panel sits on wide screens
function openSheet() {
  const sheet = $("editor");
  if (sheetHome || !selectedTrade()) return;
  sheetHome = sheet.parentElement;
  const shade = document.createElement("div");
  shade.id = "sheet-shade";
  shade.className = "sheet-shade";
  shade.addEventListener("click", closeSheet);
  document.body.append(shade, sheet); // out of the scrolling page, so it can sit over the bottom bar
  sheet.classList.add("sheet");
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-label", "Trade details");
  sheet.scrollTop = 0;
  $("sheet-close").focus({ preventScroll: true });
}
async function closeSheet() {
  if (!sheetHome) return;
  if (dirty) {
    try { await saveNote(); } catch (error) { $("save-state").textContent = "Save failed"; }
    if (dirty) return; // not saved: stay open, so nothing typed is lost
  }
  const sheet = $("editor"), shade = $("sheet-shade"), home = sheetHome;
  if (!home) return;
  sheetHome = null;
  const done = () => {
    if (shade) shade.remove();
    sheet.classList.remove("sheet");
    sheet.removeAttribute("role");
    sheet.removeAttribute("aria-label");
    sheet.style.translate = "";
    home.appendChild(sheet);
  };
  if (!motionOn()) return done();
  if (shade) shade.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 220, fill: "forwards" });
  sheet.animate([{ translate: sheet.style.translate || "0 0" }, { translate: "0 100%" }], { duration: 220, easing: "cubic-bezier(0.4, 0, 1, 1)" }).finished.then(done, done);
}
function bindSheet() {
  const sheet = $("editor");
  let from = null;
  $("sheet-close").addEventListener("click", closeSheet);
  sheet.addEventListener("touchstart", (event) => {
    from = sheetHome && sheet.scrollTop <= 0 && !event.target.closest("input, textarea") ? { x: event.touches[0].clientX, y: event.touches[0].clientY, move: 0 } : null;
  }, { passive: true });
  sheet.addEventListener("touchmove", (event) => {
    if (!from) return;
    const dy = event.touches[0].clientY - from.y;
    if (!from.move && (dy <= 0 || Math.abs(event.touches[0].clientX - from.x) > dy)) { from = null; return; }
    if (event.cancelable) event.preventDefault();
    from.move = Math.max(0, dy);
    sheet.style.translate = `0 ${from.move}px`;
  }, { passive: false });
  const release = () => {
    if (!from) return;
    const { move } = from;
    from = null;
    if (move > 110) { closeSheet().then(() => { if (sheetHome) sheet.style.translate = ""; }); return; }
    sheet.style.translate = "";
    if (move && motionOn()) sheet.animate([{ translate: `0 ${move}px` }, { translate: "0 0" }], { duration: 260, easing: "cubic-bezier(0.2, 0.9, 0.3, 1.1)" });
  };
  sheet.addEventListener("touchend", release);
  sheet.addEventListener("touchcancel", release);
  window.addEventListener("hashchange", () => { if (pageName() !== "log") closeSheet(); });
  matchMedia("(max-width: 720px)").addEventListener("change", (event) => { if (!event.matches) closeSheet(); });
}

// The coloured pill of a small switch ($ / %, calendar views, review charts) glides to the new choice.
function bindSlidingPill() {
  const tracks = ".mr-unit, .mr-views, .review-views";
  document.addEventListener("click", (event) => {
    const track = event.target.closest(tracks), pick = event.target.closest("button");
    const before = track && pick && motionOn() && track.querySelector("button.on");
    if (!before || before === pick) return;
    const from = before.getBoundingClientRect();
    requestAnimationFrame(() => {
      const now = track.querySelector("button.on");
      if (!now || now === before || !now.offsetParent) return;
      const to = now.getBoundingClientRect(), box = track.getBoundingClientRect();
      const pill = document.createElement("i");
      pill.className = "slide-pill";
      pill.style.cssText = `left:${to.left - box.left}px;top:${to.top - box.top}px;width:${to.width}px;height:${to.height}px`;
      track.querySelectorAll(".slide-pill").forEach((old) => old.remove());
      track.append(pill);
      track.classList.add("sliding");
      const done = () => { pill.remove(); if (!track.querySelector(".slide-pill")) track.classList.remove("sliding"); };
      pill.animate([{ translate: `${from.left - to.left}px ${from.top - to.top}px`, width: `${from.width}px` }, { translate: "0 0", width: `${to.width}px` }], { duration: 300, easing: "cubic-bezier(0.2, 0.9, 0.3, 1.15)" }).finished.then(done, done);
    });
  }, true);
}

function bindFeel() {
  bindSlidingPill();
  bindSheet();
  $("find").addEventListener("click", openCommand);
  $("glance").addEventListener("click", () => pageScroller().scrollTo({ top: 0, behavior: motionOn() ? "smooth" : "auto" }));
  // Day by day and the calendar point at each other; a bar opens what it stands for.
  const pair = (day) => {
    document.querySelectorAll(".echo").forEach((el) => el.classList.remove("echo"));
    if (!day) return;
    document.querySelectorAll(`#calendar [data-day="${day}"], #daily-bars [data-bar-day="${day}"]`).forEach((el) => el.classList.add("echo"));
  };
  for (const box of [$("daily-bars"), $("calendar")]) {
    box.addEventListener("pointerover", (event) => {
      if (event.pointerType !== "mouse") return;
      const el = event.target.closest("[data-bar-day], [data-day]");
      pair(el && (el.dataset.barDay || el.dataset.day));
    });
    box.addEventListener("pointerleave", () => pair(""));
  }
  $("daily-bars").addEventListener("click", (event) => {
    const bar = event.target.closest("[data-bar-day]");
    if (bar) goTrades({ day: bar.dataset.barDay });
  });
  const symbols = $("symbol-bars");
  symbols.addEventListener("click", (event) => {
    const row = event.target.closest("[data-bar-symbol]");
    if (row) openSymbolTrades(row.dataset.barSymbol);
  });
  symbols.addEventListener("keydown", (event) => {
    const row = event.target.closest("[data-bar-symbol]");
    if (row && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); openSymbolTrades(row.dataset.barSymbol); }
  });
  // Settings: the section you're reading is marked in the list.
  const links = [...document.querySelectorAll(".settings-jump a")];
  let marked = null, waiting = false;
  const mark = () => {
    waiting = false;
    if ($("page-settings").hidden) return;
    const box = pageScroller();
    const shown = links.filter((link) => !link.hidden);
    const atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 4;
    const line = innerHeight * 0.3;
    const now = atEnd ? shown[shown.length - 1] : shown.filter((link) => document.getElementById(link.getAttribute("href").slice(1)).getBoundingClientRect().top <= line).pop() || shown[0];
    if (!now || now === marked) return;
    marked = now;
    links.forEach((link) => { link.classList.toggle("on", link === now); if (link === now) link.setAttribute("aria-current", "true"); else link.removeAttribute("aria-current"); });
    const strip = now.parentElement;
    if (strip.scrollWidth > strip.clientWidth) strip.scrollTo({ left: now.offsetLeft - strip.clientWidth / 2 + now.offsetWidth / 2, behavior: motionOn() ? "smooth" : "auto" });
  };
  const queue = () => { if (!waiting) { waiting = true; requestAnimationFrame(mark); } };
  document.addEventListener("scroll", queue, { capture: true, passive: true });
  window.addEventListener("hashchange", () => setTimeout(queue, 80));
  queue();
}

function bindPlay() {
  tickDeskClock();
  setInterval(tickDeskClock, 1000);
  document.querySelectorAll(".jump-strip [data-jump]").forEach((button) => {
    button.addEventListener("click", () => jumpTo(button.dataset.jump));
  });
  const metrics = $("metrics");
  if (metrics) {
    metrics.addEventListener("click", (event) => {
      const tile = event.target.closest(".metric");
      if (!tile || event.target.closest("button")) return;
      const id = tile.dataset.tile || "";
      if (id === "open" || id.startsWith("floating")) jumpTo("open");
      else if (id === "today") jumpTo("today");
      else jumpTo("review");
    });
    metrics.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      const tile = event.target.closest(".metric");
      if (!tile || event.target !== tile) return;
      event.preventDefault();
      tile.click();
    });
  }
  const paintMetricButtons = () => {
    document.querySelectorAll("#metrics .metric").forEach((tile) => {
      tile.tabIndex = 0;
      if (!tile.classList.contains("hero")) tile.setAttribute("role", "button"); // Equity holds buttons of its own
      const id = tile.dataset.tile || "";
      tile.title = id === "open" || id.startsWith("floating") ? "Open trades" : id === "today" ? "Today’s trades" : "Review";
    });
  };
  paintMetricButtons();
  new MutationObserver(paintMetricButtons).observe($("metrics"), { childList: true });

  const cmd = $("cmd");
  if (cmd) {
    $("cmd-q").addEventListener("input", () => { cmdIndex = 0; renderCommand(); });
    $("cmd-list").addEventListener("click", (event) => {
      const button = event.target.closest("[data-cmd]");
      if (button) runCommand(Number(button.dataset.cmd));
    });
    cmd.addEventListener("click", (event) => { if (event.target === cmd) closeCommand(); });
  }
  document.addEventListener("keydown", (event) => {
    const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName);
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      if ($("cmd") && !$("cmd").hidden) closeCommand();
      else openCommand();
      return;
    }
    if (event.key === "Escape") {
      if (!$("cmd").hidden) { closeCommand(); return; }
      closeSheet();
      if ($("help-pop")) $("help-pop").hidden = true;
      return;
    }
    if ($("cmd") && !$("cmd").hidden) {
      const items = $("cmd-list")._items || [];
      if (event.key === "ArrowDown") { event.preventDefault(); cmdIndex = Math.min(items.length - 1, cmdIndex + 1); renderCommand(); }
      if (event.key === "ArrowUp") { event.preventDefault(); cmdIndex = Math.max(0, cmdIndex - 1); renderCommand(); }
      if (event.key === "Enter") { event.preventDefault(); runCommand(cmdIndex); }
      return;
    }
    if (typing) return;
    if (event.key === "?" || (event.shiftKey && event.key === "/")) {
      event.preventDefault();
      const help = $("help-pop");
      if (help) help.hidden = !help.hidden;
      return;
    }
    if (event.key.toLowerCase() === "d" && !event.ctrlKey && !event.metaKey && !event.altKey && !document.querySelector("dialog[open]") && !$("book-switch").hidden) {
      setBook(book === "demo" ? "live" : "demo");
      return;
    }
    const pages = { 1: "overview", 2: "log", 3: "watchlist", 4: "portfolio", 5: "insights", 6: "news" };
    if (pages[event.key] && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (pages[event.key] === "portfolio" && me && !me.portfolio) return;
      location.hash = pages[event.key];
    }
  });

  document.querySelectorAll(".settings-jump a").forEach((link) => {
    link.addEventListener("click", (event) => {
      const id = link.getAttribute("href").slice(1);
      const target = document.getElementById(id);
      if (!target) return;
      event.preventDefault();
      target.scrollIntoView({ behavior: motionOn() ? "smooth" : "auto", block: "start" });
    });
  });
  bindFeel();
  const syncSettingsJump = () => {
    const wraps = { "set-devices": "network-section", "set-users": "users-section", "set-friday": "friday-section", "set-backup": "backup-section" };
    document.querySelectorAll(".settings-jump a").forEach((link) => {
      const wrap = wraps[link.getAttribute("href").slice(1)];
      link.hidden = Boolean(wrap && $(wrap) && $(wrap).hidden);
    });
  };
  syncSettingsJump();
  ["network-section", "users-section", "friday-section", "backup-section", "page-settings"].forEach((id) => {
    const el = $(id);
    if (el) new MutationObserver(syncSettingsJump).observe(el, { attributes: true, attributeFilter: ["hidden"] });
  });
}

startJournal();
