const filters = {
  range: "30",
  status: "all",
  account: localStorage.getItem("journal-account") || "all",
  q: "",
  day: "",
};

const view = (() => {
  const now = new Date();
  const saved = (localStorage.getItem("journal-view") || "").split("-").map(Number);
  return saved.length === 2 && saved[0] >= 2000 && saved[0] <= 2100 && saved[1] >= 0 && saved[1] <= 11
    ? { year: saved[0], month: saved[1] } : { year: now.getFullYear(), month: now.getMonth() };
})();
let reviewPeriod = ["day","week","month","d90","year","custom"].includes(localStorage.getItem("journal-review-period")) ? localStorage.getItem("journal-review-period") : "month";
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
  const select = $("theme-select");
  if (!select) return;
  const theme = document.documentElement.dataset.theme || "dracula";
  select.value = theme;
  const fontSelect = $("font-select");
  if (fontSelect) fontSelect.value = document.documentElement.dataset.font || "manrope";
  document.querySelectorAll("#mode-switch button").forEach((button) => {
    const on = button.dataset.mode === (document.documentElement.dataset.mode || "dark");
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", on ? "true" : "false");
    button.disabled = theme === "amoled" && button.dataset.mode === "light";
  });
  syncThemeColor();
}

function setAppearance(theme, mode) {
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.mode = theme === "amoled" ? "dark" : mode;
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
  log: ["trades"],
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

let state = { terminals: [], accounts: [], trades: [], as_of: 0 };
let selectedKey = null;
let dirty = false;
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

function accountTrades() {
  return state.trades.filter((trade) => {
    if (filters.account === "all") return true;
    return `${trade.login}@${trade.server}` === filters.account;
  });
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
    if (!query) return true;
    const haystack = [trade.symbol, trade.comment, trade.note, trade.account, trade.magic, ...(trade.tags || [])]
      .join(" ")
      .toLowerCase();
    return haystack.includes(query);
  });
}

function renderStatus() {
  const live = state.terminals.filter((item) => item.connected).length;
  const whenText = state.as_of ? new Date(state.as_of * 1000).toLocaleTimeString() : "—";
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
    ? `${accounts} account${accounts === 1 ? "" : "s"} · ${live} terminal${live === 1 ? "" : "s"} live · ${whenText}`
    : "Terminals found, waiting for a logged-in session";
}

// Gold trades from Sunday 6:00 PM to Friday 5:00 PM New York time (Windows and the browser handle daylight saving).
// The weekend schedule closes MetaTrader at 4:50 PM Friday and reopens it at 6:05 PM Sunday; give it until 6:25 PM.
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
  return [...new Set(Object.keys(known).filter((path) => present.has(path) && !live.has(path)).map((path) => known[path]))];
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
  let closedToday = 0;
  let openCount = 0;
  for (const trade of accountTrades()) {
    if (trade.status === "open") openCount += 1;
    if (trade.status === "closed" && trade.close_time >= startUnix) closedToday += trade.net;
  }
  const bits = [];
  if (groups.size === 0) {
    bits.push(metric("Equity", "—"), metric("Balance", "—"), metric("Floating", "—"));
  } else {
    for (const [currency, row] of groups) {
      bits.push(
        metric("Equity", amount("balance", row.equity, currency), shownCurrency(currency)),
        metric("Balance", amount("balance", row.balance, currency), shownCurrency(currency)),
        metric("Floating", amount("balance", row.floating, currency), shownCurrency(currency), tone(row.floating)),
      );
    }
  }
  bits.push(metric("Closed today", amount("pnl", closedToday), showXcd ? shownCurrency() : "", tone(closedToday)));
  bits.push(metric("Open trades", String(openCount)));
  $("metrics").innerHTML = bits.join("");
}

function metric(label, value, extra = "", className = "") {
  return `<article class="metric"><span>${esc(label)}</span><strong class="${className}">${esc(value)}</strong>${extra ? `<em>${esc(extra)}</em>` : ""}</article>`;
}

function instancesFor(account) {
  const matched = state.terminals.filter((terminal) => {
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
  $("settings-terminals").innerHTML = cards.join("");
}

function renderAccountSwitch() {
  const el = $("account-switch");
  const keys = ["all", ...state.accounts.map(accountKey)];
  if (!keys.includes(filters.account)) filters.account = "all";
  const stamp = keys.join("|");
  if (el.dataset.stamp !== stamp) {
    el.dataset.stamp = stamp;
    const buttons = [`<button type="button" class="switch-btn" data-account="all" aria-pressed="false">All accounts</button>`];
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
  return ["#log", "#watchlist", "#portfolio", "#insights", "#news", "#settings"].includes(location.hash) ? location.hash.slice(1) : "overview";
}

function showPage(name) {
  const log = name === "log";
  const settings = name === "settings";
  const insights = name === "insights";
  const watchlist = name === "watchlist";
  const portfolio = name === "portfolio";
  $("page-overview").hidden = log || settings || insights || watchlist || portfolio;
  $("page-log").hidden = !log;
  $("page-watchlist").hidden = !watchlist;
  $("page-portfolio").hidden = !portfolio;
  // Manual investments are separate from the MetaTrader accounts, so the account buttons do not apply.
  $("account-switch").hidden = portfolio;
  $("page-insights").hidden = !insights;
  $("page-settings").hidden = !settings;
  document.querySelectorAll("#pages a, #settings-link").forEach((link) => {
    const on = link.getAttribute("href") === `#${name}`;
    link.classList.toggle("on", on);
    if (on) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  });
  if (log) {
    renderTable();
    renderEditor();
  }
  if (insights) renderInsights();
  if (settings) renderTerminals();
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
  localStorage.setItem("journal-account", key);
  filters.day = "";
  dashStamp = "";
  tableStamp = "";
  renderAccountSwitch();
  syncCurrencySwitch();
  renderMetrics();
  renderTerminals();
  renderInsights();
  renderDashboard();
  renderTable();
  renderReview();
}

function renderTable() {
  const scroller = $("table-scroll");
  const top = scroller.scrollTop;
  const trades = filteredTrades();
  $("count").textContent = `${trades.length} trade${trades.length === 1 ? "" : "s"}`;
  const showAccount = filters.account === "all";
  const stamp = `${hiddenStamp()}|${filters.account}|${selectedKey}|${trades.map((trade) => `${trade.key}:${trade.net}:${trade.status}:${trade.note}:${trade.rating}`).join("|")}`;
  if (stamp === tableStamp && scroller.querySelector("tbody")) return;
  tableStamp = stamp;
  if (!trades.length) {
    scroller.innerHTML = `<p class="empty" style="padding:16px">No trades in this filter yet.</p>`;
    return;
  }
  const rows = trades.map((trade) => {
    const marked = trade.note || (trade.tags && trade.tags.length) || trade.rating ? `<span class="mark">●</span>` : "";
    const exit = trade.status === "open" ? `<span class="pill open">open</span>` : esc(trade.exit || "closed");
    const label = `${trade.account} ${trade.symbol} ${trade.side} ${amount("trades", trade.net, trade.currency)}`;
    return `<tr data-key="${esc(trade.key)}" class="${trade.key === selectedKey ? "selected" : ""}" tabindex="0" role="button" aria-label="${esc(label)}">
      <td>${when(trade.close_time || trade.open_time)}</td>
      ${showAccount ? `<td>${esc(trade.account)}</td>` : ""}
      <td>${esc(trade.symbol)} ${marked}</td>
      <td><span class="pill ${trade.side === "short" ? "short" : ""}">${esc(trade.side)}</span></td>
      <td class="num">${trade.volume.toFixed(2)}</td>
      <td class="num ${tone(trade.net)}">${amount("trades", trade.net, trade.currency)}</td>
      <td>${exit}</td>
    </tr>`;
  }).join("");
  scroller.innerHTML = `<table>
    <thead><tr><th>When</th>${showAccount ? "<th>Account</th>" : ""}<th>Symbol</th><th>Side</th><th class="num">Vol</th><th class="num">Net</th><th>Exit</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
  scroller.scrollTop = top;
  scroller.querySelectorAll("tr[data-key]").forEach((row) => {
    row.addEventListener("click", () => selectTrade(row.dataset.key));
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
    ["Magic", trade.magic || "—"],
    ["Entry", price(trade.open_price)],
    ["Exit", price(trade.close_price)],
    ["Realized", amount("trades", trade.realized, trade.currency)],
    ["Floating", amount("trades", trade.floating, trade.currency)],
    ["Commission", amount("trades", trade.commission, trade.currency)],
    ["Swap", amount("trades", trade.swap, trade.currency)],
    ["Net", amount("trades", trade.net, trade.currency) + (trade.currency ? ` ${shownCurrency(trade.currency)}` : "")],
    ["Exit reason", trade.exit || "—"],
  ];
  if (trade.sl) rows.push(["Stop", price(trade.sl)]);
  if (trade.tp) rows.push(["Target", price(trade.tp)]);
  $("ed-facts").innerHTML = rows.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd class="${label === "Net" ? tone(trade.net) : ""}">${esc(value)}</dd></div>`).join("");
}

function renderEditor() {
  const trade = selectedTrade();
  $("editor-empty").hidden = Boolean(trade);
  $("editor-form").hidden = !trade;
  if (!trade) return;
  if (dirty) {
    paintFacts(trade);
    return;
  }
  const stamp = [hiddenStamp(), trade.key, trade.note, trade.rating, (trade.tags || []).join("|"), trade.net, trade.status, trade.close_price, trade.floating].join("~");
  if (stamp === editorStamp) return;
  editorStamp = stamp;
  rating = trade.rating || null;
  $("ed-kicker").textContent = `${trade.account} · ${trade.login}`;
  $("ed-title").textContent = `${trade.symbol} ${trade.side}`;
  $("ed-sub").textContent = trade.comment || "No entry comment";
  paintFacts(trade);
  $("tags").value = (trade.tags || []).join(", ");
  $("note").value = trade.note || "";
  $("save-state").textContent = "";
  renderStars();
}

function renderStars() {
  $("stars").innerHTML = [1, 2, 3, 4, 5].map((value) => {
    return `<button type="button" data-star="${value}" class="${rating >= value ? "on" : ""}" aria-label="${value} star">${value}</button>`;
  }).join("");
  $("stars").querySelectorAll("button").forEach((button) => {
    button.addEventListener("click", () => {
      const value = Number(button.dataset.star);
      rating = rating === value ? null : value;
      dirty = true;
      $("save-state").textContent = "Unsaved";
      renderStars();
    });
  });
}

async function selectTrade(key) {
  if (dirty) await saveNote();
  selectedKey = key;
  dirty = false;
  renderTable();
  renderEditor();
}

async function saveNote() {
  const trade = selectedTrade();
  if (!trade) return;
  const body = {
    note: $("note").value,
    tags: $("tags").value.split(",").map((tag) => tag.trim()).filter(Boolean),
    rating,
  };
  $("save-state").textContent = "Saving…";
  const response = await fetch(`/api/notes/${trade.login}/${trade.position_id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    $("save-state").textContent = "Save failed";
    return;
  }
  trade.note = body.note;
  trade.tags = body.tags;
  trade.rating = body.rating;
  dirty = false;
  $("save-state").textContent = "Saved";
  renderTable();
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

function ensureCustomDates() {
  const today = new Date();
  const from = new Date();
  from.setDate(today.getDate() - 29);
  if (!$("review-from").value) $("review-from").value = isoDate(from);
  if (!$("review-to").value) $("review-to").value = isoDate(today);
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

function periodBounds() {
  const now = Date.now() / 1000;
  if (reviewPeriod !== "custom") return { start: periodStart(reviewPeriod), end: now };
  ensureCustomDates();
  let start = dayStamp($("review-from").value, false);
  let end = dayStamp($("review-to").value, true);
  if (start == null || end == null) return { start: periodStart("month"), end: now };
  if (start > end) {
    start = dayStamp($("review-to").value, false);
    end = dayStamp($("review-from").value, true);
  }
  return { start, end: Math.min(end, now) };
}

function periodLabel(period) {
  if (period === "day") return "Today";
  if (period === "week") return "the past 7 days";
  if (period === "month") return "the past 30 days";
  if (period === "d90") return "the past 90 days";
  if (period === "year") return "the past year";
  const start = dayStamp($("review-from").value, false);
  const end = dayStamp($("review-to").value, false);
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
  const points = [{ growth: 0, drawdown: 0, time: startTime }];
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
    points.push({ growth, drawdown, time: event.time });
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

function growthChart(points) {
  chartModel = null;
  if (points.length < 2) return `<p class="sub">This view needs at least one closed trade before the growth line can be drawn.</p>`;
  const width = 760, height = 250, padL = 58, padR = 14, padT = 16, padB = 28;
  chartModel = { points, width, height, padL, padR, padT, padB };
  const lows = points.map((point) => -point.drawdown), highs = points.map((point) => point.growth);
  const scale = niceScale(Math.min(0, ...lows, ...highs) - 5, Math.max(0, ...highs) + 5);
  const { min, max, step, ticks } = scale;
  const x = (index) => padL + (index / (points.length - 1)) * (width - padL - padR);
  const y = (value) => padT + (1 - (value - min) / (max - min)) * (height - padT - padB);
  const growthCoords = points.map((point,index) => [x(index),y(point.growth)]);
  const ddCoords = points.map((point,index) => [x(index),y(-point.drawdown)]);
  const growth = smoothPath(growthCoords), drawdown = smoothPath(ddCoords), zeroY = y(0);
  const fill = `${drawdown} L${x(points.length-1).toFixed(1)},${zeroY.toFixed(1)} L${x(0).toFixed(1)},${zeroY.toFixed(1)} Z`;
  const ink = chartInk();
  const horizontal = ticks.map(tick => `<line x1="${padL}" x2="${width-padR}" y1="${y(tick).toFixed(1)}" y2="${y(tick).toFixed(1)}" stroke="${ink.line}" stroke-width="1"></line>`).join("");
  const labels = ticks.map(tick => `<text x="${padL-8}" y="${(y(tick)+4).toFixed(1)}" text-anchor="end" fill="${ink.muted}" font-size="11">${axisTick(tick,step,true)}</text>`).join("");
  const marks=[], stride=Math.max(1,Math.ceil((points.length-1)/6));
  for(let i=0;i<points.length;i+=stride) marks.push(i);
  if(marks[marks.length-1]!==points.length-1) marks.push(points.length-1);
  const vertical=marks.map(i=>`<line x1="${x(i).toFixed(1)}" x2="${x(i).toFixed(1)}" y1="${padT}" y2="${height-padB}" stroke="${ink.line}" stroke-width="1"></line>`).join("");
  const xLabels=marks.map(i=>`<text x="${x(i).toFixed(1)}" y="${height-7}" text-anchor="middle" fill="${ink.muted}" font-size="10">${esc(new Date(points[i].time*1000).toLocaleDateString(undefined,{month:"short",day:"numeric"}))}</text>`).join("");
  return `<svg class="chart growth-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="Growth and drawdown">
    <rect x="${padL}" y="${padT}" width="${width-padL-padR}" height="${height-padT-padB}" fill="${ink.flat}" fill-opacity="0.18"></rect>
    ${horizontal}${vertical}<line x1="${padL}" x2="${width-padR}" y1="${zeroY}" y2="${zeroY}" stroke="${ink.muted}" stroke-opacity="0.7" stroke-dasharray="4 3"></line>
    ${labels}${xLabels}<path d="${fill}" fill="${ink.loss}" opacity="0.22"></path>
    <path d="${drawdown}" fill="none" stroke="${ink.loss}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"></path>
    <path d="${growth}" fill="none" stroke="${ink.growth}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"></path>
    <line id="chart-guide" visibility="hidden" stroke="${ink.accent}" stroke-width="1" y1="${padT}" y2="${height-padB}"></line>
  </svg>`;
}

function chartPointer(event) {
  return (event.touches && event.touches[0]) || event;
}

function onChartMove(event) {
  const tip = $("chart-tip");
  const svg = event.currentTarget.querySelector("svg");
  const pointer = chartPointer(event);
  if (!svg || !chartModel || chartModel.points.length < 2 || pointer.clientX == null) {
    tip.hidden = true;
    return;
  }
  const rect = svg.getBoundingClientRect();
  const viewX = ((pointer.clientX - rect.left) / rect.width) * chartModel.width;
  const plot = chartModel.width - chartModel.padL - chartModel.padR;
  let index = Math.round(((viewX - chartModel.padL) / plot) * (chartModel.points.length - 1));
  index = Math.max(0, Math.min(chartModel.points.length - 1, index));
  const point = chartModel.points[index];
  const x = chartModel.padL + (index / (chartModel.points.length - 1)) * plot;
  const guide = svg.querySelector("#chart-guide");
  guide.setAttribute("x1", x.toFixed(1));
  guide.setAttribute("x2", x.toFixed(1));
  guide.setAttribute("visibility", "visible");
  tip.hidden = false;
  tip.innerHTML = `<strong>${esc(chartWhen(point.time))}</strong><span>Growth ${esc(signedPct(point.growth))}</span><span>Drawdown ${esc(signedPct(-point.drawdown))}</span>`;
  const wrap = event.currentTarget.parentElement.getBoundingClientRect();
  let left = pointer.clientX - wrap.left + 14;
  let top = pointer.clientY - wrap.top - 28;
  if (left + tip.offsetWidth > wrap.width) left = Math.max(8, left - tip.offsetWidth - 28);
  tip.style.left = `${left}px`;
  tip.style.top = `${Math.max(4, top)}px`;
}

function hideChartTip() {
  $("chart-tip").hidden = true;
  const guide = document.querySelector("#chart-guide");
  if (guide) guide.setAttribute("visibility", "hidden");
}

function renderReview() {
  document.querySelectorAll("#review-period button").forEach((button) => {
    const on = button.dataset.period === reviewPeriod;
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", on ? "true" : "false");
  });
  $("custom-period").hidden = reviewPeriod !== "custom";
  const chosen = state.accounts.find((account) => accountKey(account) === filters.account);
  const who = chosen ? chosen.name : "All accounts";
  $("review-note").textContent = `${who} · ${periodLabel(reviewPeriod)}. Gain excludes deposits. Drawdown is the drop from the high of this view.`;
  const { start, end } = periodBounds();
  const closedSince = accountTrades().filter((trade) => trade.status === "closed" && trade.close_time >= start);
  const flowsSince = scopedCashflows(start);
  const trades = closedSince.filter((trade) => trade.close_time <= end).sort((a, b) => a.close_time - b.close_time);
  const flows = flowsSince.filter((flow) => flow.time <= end);
  const balance = scopedAccounts().reduce((sum, account) => sum + account.balance, 0);
  const equity = scopedAccounts().reduce((sum, account) => sum + account.equity, 0);
  const flowNet = flowsSince.reduce((sum, flow) => sum + flow.amount, 0);
  const tradingNet = closedSince.reduce((sum, trade) => sum + trade.net, 0);
  const startBalance = balance - tradingNet - flowNet;
  const stamp = [
    reviewPeriod,
    start.toFixed(0),
    end.toFixed(0),
    filters.account,
    balance.toFixed(2),
    hiddenStamp(),
    trades.map((trade) => `${trade.key}:${trade.net.toFixed(2)}`).join(","),
    flows.map((flow) => `${flow.time}:${flow.amount.toFixed(2)}`).join(","),
  ].join("|");
  if (stamp === reviewStamp && $("growth-chart").childElementCount) return;
  reviewStamp = stamp;
  const curve = buildCurve(trades, flows, startBalance, start);
  const stats = myfxbookStats(trades, flows, curve);
  const R = (value) => amount("review", value);
  const B = (value) => amount("balance", value);
  const won = (count, rate) => (count ? `${count} (${rate == null ? "—" : `${rate.toFixed(0)}%`} won)` : "—");
  $("growth-chart").innerHTML = growthChart(curve.points);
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
  $("by-magic").innerHTML = breakdown(trades, (trade) => String(trade.magic || "none"));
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

function renderDashboard() {
  const days = monthDays();
  const nowDate = new Date();
  const chartDays = view.year === nowDate.getFullYear() && view.month === nowDate.getMonth()
    ? days.slice(0, nowDate.getDate()) : days;
  const stamp = `${view.year}-${view.month}|${filters.account}|${filters.day}|${curveMode}|${hiddenStamp()}|${days.map((day) => `${day.net.toFixed(2)}:${day.count}`).join(",")}`;
  if (stamp === dashStamp) return;
  dashStamp = stamp;
  const monthNet = days.reduce((sum, day) => sum + day.net, 0);
  const label = new Date(view.year, view.month, 1).toLocaleDateString(undefined, { month: "long", year: "numeric" });
  $("month-label").textContent = label;
  $("month-net").textContent = amount("pnl", monthNet);
  $("month-net").className = `month-net ${tone(monthNet)}`;
  const now = new Date();
  $("month-next").disabled = view.year > now.getFullYear() || (view.year === now.getFullYear() && view.month >= now.getMonth());
  $("calendar").innerHTML = calendarHtml(days);
  $("daily-bars").innerHTML = dailyBars(chartDays);
  $("curve").innerHTML = curveSvg(chartDays);
  $("symbol-bars").innerHTML = symbolBars(days);
  renderDayChip();
}

function calendarHtml(days) {
  const headers = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
    .map((name) => `<div class="dow">${name}</div>`)
    .join("");
  const lead = new Date(view.year, view.month, 1).getDay();
  const pads = Array.from({ length: lead }, () => `<div class="day-pad"></div>`).join("");
  const maxAbs = Math.max(...days.map((day) => Math.abs(day.net)), 1);
  const today = dayKey(Date.now() / 1000);
  const cells = days.map((day) => {
    const traded = day.count > 0;
    const alpha = traded ? (0.22 + 0.62 * (Math.abs(day.net) / maxAbs)).toFixed(2) : "0";
    const classes = ["day", traded ? tone(day.net) : "", day.key === today ? "today" : "", day.key === filters.day ? "selected" : ""]
      .filter(Boolean)
      .join(" ");
    const profit = traded ? `<span class="p ${tone(day.net)}">${amount("calendar", day.net)}</span><span class="c">${day.count}<span class="cl"> trade${day.count === 1 ? "" : "s"}</span><span class="cs"> tr</span></span>` : "";
    const spoken = traded ? `${day.key} ${isHidden("calendar") ? "amount hidden" : money(day.net)}` : day.key;
    return `<button type="button" class="${classes}" data-day="${day.key}" style="--a:${alpha}" aria-label="${esc(spoken)}" ${traded ? "" : "disabled"}>${`<span class="d">${day.day}</span>`}${profit}</button>`;
  }).join("");
  return `<div class="cal">${headers}${pads}${cells}</div>`;
}

function runningTotal(days) {
  let equity = 0;
  return days.map((day) => {
    equity += day.net;
    return equity;
  });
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
  const { width, height } = chartSize(0.46);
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
    return `<g><title>${day.key}: ${isHidden("charts") ? "amount hidden" : money(day.net)}</title><rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${heightPx.toFixed(1)}" rx="2" fill="${color}"></rect>${tick}</g>`;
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
  const width = Math.max(300, Math.min(Math.round($("curve").clientWidth) || 360, 1000));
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
  curveModel = { days: dayValues, points, rawPoints, width, height, padL, padR, padT, padB, divisor, mode: curveMode };
  return `<svg class="chart" viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="Cumulative closed ${percent ? "percentage" : "profit"}, ending at ${spoken}">
    <rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="${ink.flat}" fill-opacity="0.4"></rect>
    ${horizontal}
    ${vertical}
    <line x1="${padL}" x2="${width - padR}" y1="${y(0).toFixed(1)}" y2="${y(0).toFixed(1)}" stroke="${ink.muted}" stroke-opacity="0.65" stroke-dasharray="4 3"></line>
    ${yLabels}
    ${xLabels}
    <path d="${fill}" fill="${color}" opacity="0.18"></path>
    <path d="${line}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round"></path>
    <circle cx="${x(points.length - 1).toFixed(1)}" cy="${y(last).toFixed(1)}" r="3.5" fill="${color}"></circle>
    <rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="none" stroke="${ink.muted}" stroke-opacity="0.6" stroke-width="1.25"></rect>
    <line id="curve-guide" visibility="hidden" stroke="${ink.accent}" stroke-width="1" y1="${padT}" y2="${padT + plotH}"></line>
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
    return `<div class="hbar"><span>${esc(name)}</span><span class="track"><span class="fill ${tone(row.net)}" style="width:${width.toFixed(1)}%"></span></span><span class="num ${tone(row.net)}">${amount("charts", row.net)}</span></div>`;
  }).join("");
}

function renderDayChip() {
  const button = $("clear-day");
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
  { name: "New York", zone: "America/New_York", open: 9.5, close: 16, city: "New York, USA", kind: "equity" },
  { name: "London", zone: "Europe/London", open: 8, close: 17, city: "London, UK", kind: "forex" },
  { name: "Asia · Tokyo", zone: "Asia/Tokyo", open: 9, close: 18, city: "Tokyo, Japan", kind: "forex" },
  // Gold, NASDAQ and S&P 500 trade 24/5 (Sunday 17:00 to Friday 17:00 New York), not on COMEX or cash-exchange hours.
  { name: "Gold", zone: "America/New_York", open: 0, close: 24, city: "Gold", kind: "cfd" },
  { name: "NASDAQ", zone: "America/New_York", open: 0, close: 24, city: "NASDAQ", kind: "cfd" },
  { name: "S&P 500", zone: "America/New_York", open: 0, close: 24, city: "S&P 500", kind: "cfd" },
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
// Pre-market and post-market windows around a session (hours in the market's own time zone).
function extendedHours(def) {
  return def.kind === "equity" ? { pre: 4, post: 20 } : { pre: def.open - 1, post: def.close + 1 };
}
function sessionStatus(def, now) {
  const parts=zonedParts(now,def.zone);
  // Stocks are closed all day Saturday and Sunday. Forex and the 24/5 CFDs close on Friday at 17:00 New York
  // and reopen on Sunday night at 17:00 New York.
  if (def.kind === "equity" ? (parts.weekday === "Sat" || parts.weekday === "Sun") : forexWeekend(now)) return { status:"Weekend", parts };
  if (def.kind === "cfd") {
    const closedDay = (parts.month === 1 && parts.day === 1) || (parts.month === 12 && parts.day === 25);
    return closedDay ? { status:"Holiday", parts, note: parts.month === 1 ? "New Year's Day" : "Christmas Day" } : { status:"Open", parts };
  }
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
  if (dateLine) dateLine.textContent=new Intl.DateTimeFormat(undefined,{weekday:"long",month:"long",day:"numeric"}).format(now);
  const labelOffset=window.matchMedia("(max-width: 800px)").matches?95:118;
  $("session-market-status").textContent=forexWeekend(now)?`Forex market · Weekend closure · reopens ${forexReopenText(now)}`:`${openCount} of ${SESSION_DEFS.length} markets open`;
  const rows=SESSION_DEFS.map(def=>{
    const {status,parts,note,early}=sessionStatus(def,now);
    const zoneOffset=timezoneOffsetMinutes(now,def.zone);
    const shift=(localOffset-zoneOffset)/60;
    const colorClass = def.name==="New York"?"new-york":def.name==="London"?"london":def.name==="Asia · Tokyo"?"asia":def.name.startsWith("Gold")?"gold":def.name==="NASDAQ"?"nasdaq":"sp500";
    const always = def.kind === "cfd";
    // One segment of the 24h track; wraps past midnight into a second span.
    const segment=(from,to,extra="",title="")=>{
      const start=((from+shift)%24+24)%24, span=to-from, first=Math.min(span,24-start), second=span-first;
      const cls=`session-bar ${colorClass}${extra?` ${extra}`:""}`, tip=title?` title="${title}"`:"";
      return `<span class="${cls}"${tip} style="left:${start/24*100}%;width:${first/24*100}%"></span>`+(second>0?`<span class="${cls}"${tip} style="left:0;width:${second/24*100}%"></span>`:"");
    };
    const hours = sessionHours(def,parts);
    const bar = always
      ? `<span class="session-bar ${colorClass}" style="left:.4%;width:99.2%"></span>`
      : segment(hours.pre,hours.open,"ext pre","Pre-Market")+segment(hours.open,hours.close)+segment(hours.close,hours.post,"ext post","Post-Market");
    const state=status.toLowerCase().replace(/\s+/g,"-");
    const time=new Intl.DateTimeFormat(undefined,{timeZone:def.zone,hour:"2-digit",minute:"2-digit",hour12:true}).format(now);
    const city=def.name==="Asia · Tokyo"?"Tokyo":def.name;
    const marketLabel = city;
    return `<div class="session-row"><div class="session-city"><strong>${esc(marketLabel)}</strong><span class="session-pill ${state}">${esc(status)}</span>${always ? "" : `<small>${time}</small>`}${note?`<small class="note${early?" early":""}">${esc(note)}</small>`:""}</div><div class="session-track" data-state="${state}" aria-label="${esc(city)} ${esc(status)}, session hours on a 24 hour local timeline">${bar}</div></div>`;
  }).join("");
  $("session-clocks").innerHTML=`<div class="session-body"><div class="session-rows">${rows}</div><div class="session-now" style="left:calc(${localHour/24*100}% + ${labelOffset*(1-localHour/24)}px)" aria-hidden="true"><span>${esc(nowTime)}</span></div></div><div class="session-legend"><span><i class="legend-dot asia"></i>Asia / Tokyo</span><span><i class="legend-dot london"></i>London</span><span><i class="legend-dot new-york"></i>New York</span><span><i class="legend-dot gold"></i>Gold</span><span><i class="legend-dot nasdaq"></i>NASDAQ</span><span><i class="legend-dot sp500"></i>S&amp;P 500</span><span class="session-local-zone">${esc(Intl.DateTimeFormat().resolvedOptions().timeZone||"Local time")}</span></div><div class="session-legend session-key"><span><i class="key key-open"></i>Open</span><span><i class="key key-ext"></i>Pre-Market / Post-Market</span><span><i class="key key-closed"></i>Closed</span></div>`;
  // Place the line from the real track position (column widths change with screen size) and keep the time tag inside the card.
  const clocks=$("session-clocks"), body=clocks.querySelector(".session-body"), track=clocks.querySelector(".session-track"), line=clocks.querySelector(".session-now");
  if (track && line && body && body.clientWidth) {
    const frac=localHour/24, lineX=track.offsetLeft+track.offsetWidth*frac;
    line.style.left=`${lineX.toFixed(1)}px`;
    const tag=line.firstElementChild, half=tag.offsetWidth/2;
    const center=Math.min(Math.max(lineX,half-8),body.clientWidth-half+8);
    tag.style.left=`${(center-lineX).toFixed(1)}px`;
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
  return `<div class="insight-bars">${rows.map(row=>{const width=Math.max(1,Math.abs(row.net)/max*50);const left=row.net<0?50-width:50;return `<div class="insight-bar-row"><span class="insight-label">${esc(row.label)}</span><div class="insight-track"><i class="insight-fill ${tone(row.net)}" style="left:${left.toFixed(1)}%;width:${width.toFixed(1)}%"></i></div><strong class="insight-value ${tone(row.net)}">${formatter(row.net)}</strong><small>${row.count} trade${row.count===1?"":"s"}</small></div>`;}).join("")}</div>`;
}
function renderInsights() {
  const closed=accountTrades().filter(t=>t.status==="closed"&&t.close_time);
  $("insights-count").textContent=`${closed.length} closed trades`;
  const weekdays=["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"].map(label=>({label,net:0,count:0}));
  const sessions=["Asia","London","New York","Off-hours"].map(label=>({label,net:0,count:0}));
  const buckets=Array.from({length:6},(_,i)=>({label:`${String(i*4).padStart(2,"0")}:00–${String(i*4+4).padStart(2,"0")}:00`,net:0,count:0}));
  for(const trade of closed){
    const close=new Date(trade.close_time*1000); const weekday=weekdays[close.getDay()]; weekday.net+=Number(trade.net||0);weekday.count++;
    const session=sessions.find(row=>row.label===sessionForTrade(trade.open_time||trade.close_time));session.net+=Number(trade.net||0);session.count++;
    const hour=new Date(trade.open_time*1000).getHours();const bucket=buckets[Math.min(5,Math.floor(hour/4))];bucket.net+=Number(trade.net||0);bucket.count++;
  }
  $("weekday-insight").innerHTML=insightBarChart(weekdays);
  $("session-insight").innerHTML=insightBarChart(sessions);
  $("time-insight").innerHTML=insightBarChart(buckets);
  renderMoreInsights(closed);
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
    return `<div class="insight-bar-row"><span class="insight-label">${esc(row.label)}</span><div class="insight-track"><i class="insight-fill ${tone(row.net)}" style="left:${left.toFixed(1)}%;width:${width.toFixed(1)}%"></i></div><strong class="insight-value ${tone(row.net)}">${insMoney(row.net)}</strong><small>${row.count} trade${row.count === 1 ? "" : "s"}${rate}</small></div>`;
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
function insEmpty(id) { $(id).innerHTML = `<p class="sub">No closed trades yet.</p>`; }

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
    const slow = server.ms > 2000;
    state_ = slow ? "slow" : "live";
    const up = server.startedAt ? ` · up ${serverAgo(now / 1000 - server.startedAt)}` : "";
    text = `${slow ? "Server slow" : "Server online"}${up}`;
    const live = (state.terminals || []).filter((terminal) => terminal.connected).length;
    title = `Journal server answered in ${server.ms} ms.` +
      (server.startedAt ? ` Running since ${new Date(server.startedAt * 1000).toLocaleString()}.` : "") +
      ` MetaTrader: ${live} of ${(state.terminals || []).length} terminals live.`;
  }
  pill.dataset.state = state_;
  pill.title = title;
  $("server-live-text").textContent = text;
}

async function refresh() {
  try {
    const began = performance.now();
    const response = await fetch("/api/state");
    if (!response.ok) throw new Error(String(response.status));
    state = await response.json();
    server.ms = Math.round(performance.now() - began);
    server.lastOk = Date.now();
    server.startedAt = (state.server && state.server.started_at) || 0;
    renderServerLive();
    if (filters.account !== "all" && !state.accounts.some(a => accountKey(a) === filters.account)) {
      filters.account = "all";
      localStorage.setItem("journal-account", "all");
    }
    renderStatus();
    renderAccountSwitch();
    syncCurrencySwitch();
    renderMetrics();
    renderTerminals();
    renderSessionClocks();
    renderInsights();
    renderTable();
    renderEditor();
    renderDashboard();
    renderReview();
    renderWatchlist();
    renderPortTrading();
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
    if (filters.account === "all") return true;
    return terminal.account ? accountKey(terminal.account) === filters.account : false;
  });
}

function watchModel() {
  const trades = accountTrades();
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
  const suggest = [...new Set(accountTrades().map((trade) => trade.symbol).filter(Boolean))]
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
  filters.q = symbol;
  filters.status = "all";
  filters.day = "";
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
// Every account the journal sees (the account buttons do not apply here). US cent accounts count as dollars.
function portAccounts() {
  return (state.accounts || []).map((account) => {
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
      live: instancesFor(account).some((instance) => instance.connected),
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
  return { currency, value: 0, cost: 0, realized: 0, fees: 0, count: 0, unrealized: 0, unrealized_pct: null };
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
  const values = series.map((point) => point.value * k);
  const costs = series.map((point) => point.cost * k);
  const scale = portTicks(Math.min(...values, ...costs), Math.max(...values, ...costs));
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
  const line = series.map((point, i) => `${i ? "L" : "M"}${x(point.t).toFixed(1)},${y(point.value * k).toFixed(1)}`).join(" ");
  const area = `${line} L${x(t1).toFixed(1)},${(height - padB).toFixed(1)} L${x(t0).toFixed(1)},${(height - padB).toFixed(1)} Z`;
  let cost = `M${x(t0).toFixed(1)},${y(series[0].cost * k).toFixed(1)}`;
  for (let i = 1; i < series.length; i++) cost += ` H${x(series[i].t).toFixed(1)} V${y(series[i].cost * k).toFixed(1)}`;
  const last = series[series.length - 1];
  box.innerHTML = `<svg class="chart port-svg" viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="Portfolio value over time">
    ${grid}${yText}${xText}
    <path d="${area}" fill="${ink.growth}" opacity="0.12"></path>
    <path d="${cost}" fill="none" stroke="${ink.muted}" stroke-width="1.6" stroke-dasharray="5 4" stroke-linejoin="round"></path>
    <path class="p-line" d="${line}" fill="none" stroke="${ink.growth}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"></path>
    <circle cx="${x(t1).toFixed(1)}" cy="${y(last.value * k).toFixed(1)}" r="3.5" fill="${ink.growth}"></circle>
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
  dot.setAttribute("cy", model.y(point.value * model.k).toFixed(1));
  dot.setAttribute("visibility", "visible");
  const gain = point.value - point.cost;
  const pct = point.cost > 1e-9 ? (gain / point.cost) * 100 : null;
  tip.hidden = false;
  tip.innerHTML = `<strong>${esc(chartWhen(point.t))}</strong><span>Value ${esc(portMoney(point.value, model.currency))}</span><span>Cost ${esc(portMoney(point.cost, model.currency))}</span><span class="${tone(gain)}">Profit ${esc(portSigned(gain, model.currency))}${pct == null ? "" : ` (${esc(signedPct(pct))})`}</span>`;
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
  if (trading.count) {
    box.dataset.cards = "6";
    box.innerHTML = [
      card("Net Worth", portMoney(total.value + trading.balance, currency), `${shown} · investments + trading`),
      card("Investments", portMoney(total.value, currency), `${total.count} holding${total.count === 1 ? "" : "s"}`),
      card("Trading balance", portMoney(trading.balance, currency), `${trading.count} account${trading.count === 1 ? "" : "s"} · equity ${portMoney(trading.equity, currency)}`),
      card("Unrealized profit", portSigned(total.unrealized, currency), total.unrealized_pct == null ? "On open holdings" : signedPct(total.unrealized_pct), tone(total.unrealized)),
      card("Realized profit", portSigned(total.realized, currency), "From completed sales", tone(total.realized)),
      card("Cost", portMoney(total.cost, currency), "Paid, fees included"),
    ].join("");
    return;
  }
  box.dataset.cards = "4";
  box.innerHTML = [
    card("Value", portMoney(total.value, currency), `${shown} · ${total.count} holding${total.count === 1 ? "" : "s"}`),
    card("Cost", portMoney(total.cost, currency), "Paid, fees included"),
    card("Unrealized profit", portSigned(total.unrealized, currency), total.unrealized_pct == null ? "On open holdings" : signedPct(total.unrealized_pct), tone(total.unrealized)),
    card("Realized profit", portSigned(total.realized, currency), "From completed sales", tone(total.realized)),
  ].join("");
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
    <div class="p-avg" data-label="Avg cost">${esc(portPrivateUnit(item.avg_cost, cur))}</div>
    <div class="p-price" data-label="Price">${priceCell}</div>
    <div class="p-value" data-label="Value"><b>${esc(portMoney(item.value, cur))}</b><small>${esc(shownCurrency(cur))}</small></div>
    <div class="p-pl" data-label="Profit / loss"><b class="${tone(item.unrealized)}">${esc(portSigned(item.unrealized, cur))}</b><small class="${tone(item.unrealized)}">${esc(item.unrealized_pct == null ? "—" : signedPct(item.unrealized_pct))}</small></div>
    <div class="p-share" data-label="Share"><span class="p-bar"><i style="width:${share.toFixed(1)}%"></i></span><small>${share.toFixed(1)}%</small></div>
    <div class="p-act"><button type="button" class="ghost" data-pa="price">Price</button><button type="button" class="ghost" data-pa="buy">Buy</button><button type="button" class="ghost" data-pa="sell">Sell</button></div>
  </div>`;
}

function renderPortPositions(positions) {
  if (portPriceEdit && !positions.some((item) => item.symbol === portPriceEdit)) portPriceEdit = "";
  const box = $("port-positions");
  // A lookup can finish while a price is being typed: remember the fields, redraw, then put them back.
  const open = box.querySelector(".p-price-form");
  const draft = open && open.dataset.symbol === portPriceEdit
    ? { symbol: portPriceEdit, price: open.elements.price.value, auto: open.elements.auto.checked, ticker: open.elements.ticker.value, focus: document.activeElement && open.contains(document.activeElement) ? document.activeElement.name : "" }
    : null;
  box.innerHTML = positions.length ? positions.map(portRow).join("") : `<p class="sub port-none">No open holdings in this currency.</p>`;
  if (draft) {
    const form = box.querySelector(".p-price-form");
    if (form && form.dataset.symbol === draft.symbol) {
      form.elements.price.value = draft.price;
      form.elements.auto.checked = draft.auto;
      form.elements.ticker.value = draft.ticker;
      if (draft.focus && form.elements[draft.focus]) form.elements[draft.focus].focus();
    }
  }
  if (portPriceEdit && portFocusPrice) {
    const input = box.querySelector(".p-price-form input");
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
  renderPortPositions(positions);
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
    if (event.target.id === "port-symbol") syncPortHold();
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
    savePortPrice(form);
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
  $("theme-select").addEventListener("change", (event) => {
    setAppearance(event.target.value, modePreference());
  });
  $("font-select").addEventListener("change", (event) => setFont(event.target.value));
  $("mode-switch").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-mode]");
    if (!button || button.disabled) return;
    setAppearance(document.documentElement.dataset.theme || "dracula", button.dataset.mode);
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
  $("month-prev").addEventListener("click", () => shiftMonth(-1));
  $("month-next").addEventListener("click", () => shiftMonth(1));
  $("calendar").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-day]");
    if (!button || button.disabled) return;
    filters.day = button.dataset.day;
    renderDashboard();
    renderTable();
    if (location.hash !== "#log") location.hash = "log";
    else showPage("log");
  });
  $("page-insights").addEventListener("click", (event) => {
    const button = event.target.closest("[data-ins-trade]");
    if (!button) return;
    const trade = accountTrades().find((item) => item.key === button.dataset.insTrade);
    if (!trade) return;
    filters.day = dayKey(trade.close_time);
    renderDashboard();
    selectTrade(trade.key);
    location.hash = "log";
  });
  bindWatchlist();
  bindPortfolio();
  window.addEventListener("hashchange", () => showPage(pageName()));
  // A fresh open of the app always starts on Overview, even if the browser restored
  // an old #settings link. Reloading the same tab keeps the page you were on.
  let opened = false;
  try { opened = sessionStorage.getItem("journal-opened") === "1"; sessionStorage.setItem("journal-opened", "1"); } catch (error) {}
  if (!opened && location.hash && location.hash !== "#overview") {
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
  $("account-switch").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-account]");
    if (!button) return;
    applyAccount(button.dataset.account);
  });
  $("search").addEventListener("input", (event) => { filters.q = event.target.value; renderTable(); renderReview(); });
  $("note").addEventListener("input", () => { dirty = true; $("save-state").textContent = "Unsaved"; });
  $("tags").addEventListener("input", () => { dirty = true; $("save-state").textContent = "Unsaved"; });
  $("editor-form").addEventListener("submit", (event) => { event.preventDefault(); saveNote(); });
  document.addEventListener("keydown", (event) => {
    const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName);
    if (typing || !state.trades.length) return;
    const trades = filteredTrades();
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

bind();
refresh();
renderSessionClocks();
setInterval(renderSessionClocks, 1000);
setInterval(refresh, 3000);
setInterval(renderServerLive, 5000);
