"""Orders the journal sends to MetaTrader on your behalf (the Friday close-out and the kill switch).

The server drops a command file in data/commands/<terminal id>/; that terminal's worker - the process that
is attached to MetaTrader - picks it up, runs it and writes a .result file next to it. Commands:

  {"id": ..., "action": "remove_orders"}                    delete every pending order
  {"id": ..., "action": "close_profitable"}                 close positions whose profit + swap > 0 right now
  {"id": ..., "action": "close_positions", "tickets": [..]}  close these positions (after you approved them)
  {"id": ..., "action": "kill", "expires": ..., ...}         the kill switch, after you confirmed it (killswitch.py)

MetaTrader only accepts these while the terminal's "Algo Trading" button is on.
"""

from __future__ import annotations

import json
import time
from pathlib import Path

COMMENT = "Journal Friday close"
DEVIATION = 30  # points of slippage accepted on a close
COMMAND_MAX_AGE = 600  # a command older than this is stale (the moment has passed): it is not run


def commands_dir(snap_path: Path) -> Path:
    return snap_path.parent.parent / "commands" / snap_path.stem


def process_commands(mt5, folder: Path, clock=time.time, kill=None) -> int:
    """Run waiting commands (called by the worker on every pass while it is attached). Returns how many ran."""
    if not folder.exists():
        return 0
    ran = 0
    for path in sorted(folder.glob("*.json")):
        try:
            command = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if command.get("action") == "kill":
            # Taken by renaming it, so the server can tell "not started" (it withdraws the file) from "running".
            try:
                path = path.replace(path.with_suffix(".running"))
            except OSError:
                continue  # withdrawn just now
        if clock() - float(command.get("created", 0)) > COMMAND_MAX_AGE or clock() > float(command.get("expires") or clock()):
            result = {"ok": False, "error": "Not run: the command was too old", "items": []}
        else:
            try:
                result = kill(command) if kill and command.get("action") == "kill" else run_command(mt5, command)
            except Exception as error:  # noqa: BLE001 - report it rather than crash the worker
                result = {"ok": False, "error": str(error), "items": []}
        result.update(id=command.get("id"), action=command.get("action"), finished=clock())
        _write(path.with_suffix(".result"), result)
        try:
            path.unlink()
        except OSError:
            pass
        ran += 1
    return ran


def run_command(mt5, command: dict) -> dict:
    action = command.get("action")
    if action == "remove_orders":
        items = [remove_order(mt5, order) for order in (mt5.orders_get() or [])]
    elif action == "close_profitable":
        items = []
        for position in mt5.positions_get() or []:
            if float(position.profit) + float(position.swap) > 0:
                items.append(close_position(mt5, position))
    elif action == "close_positions":
        wanted = {int(ticket) for ticket in command.get("tickets") or []}
        found = [p for p in (mt5.positions_get() or []) if int(p.ticket) in wanted]
        items = [close_position(mt5, position) for position in found]
        for ticket in wanted - {int(p.ticket) for p in found}:
            items.append({"ticket": ticket, "ok": False, "error": "Already closed"})
    else:
        return {"ok": False, "error": f"Unknown action {action!r}", "items": []}
    return {"ok": all(item["ok"] for item in items), "error": None, "items": items}


def remove_order(mt5, order, comment: str = COMMENT) -> dict:
    request = {"action": mt5.TRADE_ACTION_REMOVE, "order": int(order.ticket), "comment": comment}
    result = mt5.order_send(request)
    item = {"ticket": int(order.ticket), "symbol": order.symbol, "volume": float(order.volume_current), "price": float(order.price_open)}
    return _outcome(mt5, item, result)


def close_position(mt5, position, comment: str = COMMENT) -> dict:
    buy = int(position.type) == mt5.POSITION_TYPE_BUY
    tick = mt5.symbol_info_tick(position.symbol)
    item = {
        "ticket": int(position.ticket),
        "symbol": position.symbol,
        "side": "long" if buy else "short",
        "volume": float(position.volume),
        "profit": round(float(position.profit) + float(position.swap), 2),
    }
    if tick is None:
        item.update(ok=False, error="No price for this symbol right now")
        return item
    request = {
        "action": mt5.TRADE_ACTION_DEAL,
        "symbol": position.symbol,
        "volume": float(position.volume),
        "type": mt5.ORDER_TYPE_SELL if buy else mt5.ORDER_TYPE_BUY,
        "position": int(position.ticket),
        "price": float(tick.bid if buy else tick.ask),
        "deviation": DEVIATION,
        "magic": int(position.magic),
        "comment": comment,
        "type_time": mt5.ORDER_TIME_GTC,
    }
    result = None
    for filling in _fillings(mt5, position.symbol):  # brokers accept different fill types; try each
        request["type_filling"] = filling
        result = mt5.order_send(request)
        if result is None or result.retcode != getattr(mt5, "TRADE_RETCODE_INVALID_FILL", 10030):
            break
    return _outcome(mt5, item, result)


def _fillings(mt5, symbol: str) -> list[int]:
    info = mt5.symbol_info(symbol)
    mode = int(getattr(info, "filling_mode", 0) or 0)
    order = []
    if mode & 1:
        order.append(mt5.ORDER_FILLING_FOK)
    if mode & 2:
        order.append(mt5.ORDER_FILLING_IOC)
    for filling in (mt5.ORDER_FILLING_FOK, mt5.ORDER_FILLING_IOC, mt5.ORDER_FILLING_RETURN):
        if filling not in order:
            order.append(filling)
    return order


def _outcome(mt5, item: dict, result) -> dict:
    done = getattr(mt5, "TRADE_RETCODE_DONE", 10009)
    if result is None:
        error = mt5.last_error()
        item.update(ok=False, error=str(error[1] if isinstance(error, tuple) and len(error) > 1 else error))
    elif result.retcode != done:
        item.update(ok=False, error=f"{result.comment or 'Refused'} ({result.retcode})")
    else:
        item.update(ok=True, error=None)
    return item


def _write(path: Path, payload: dict) -> None:
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(payload), encoding="utf-8")
    temporary.replace(path)
