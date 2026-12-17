from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import re
import threading
import time
from datetime import datetime, timezone
from typing import Any
from urllib.parse import quote

import requests
import websockets
from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware

LOG = logging.getLogger("analyzer.live")
SYMBOLS = ("XAUT-USD", "XAGX-USD")
VENUES = {
    "XAUT-USD": {"name": "Kraken Spot", "symbol": "XAUT/USD", "currency": "USD"},
    "XAGX-USD": {"name": "XT Spot", "symbol": "xagx_usdt", "currency": "USDT"},
}
HISTORY_TTL_SECONDS = 45
HISTORY_CACHE: dict[str, Any] = {"at": 0.0, "value": None}
HISTORY_LOCK = threading.Lock()
ORIGINS = {
    origin.strip().rstrip("/")
    for origin in os.getenv(
        "ALLOWED_ORIGINS",
        "https://marthandan77-analyzer.static.hf.space,https://marthandan77-analyzer.hf.space,http://localhost:8000,http://127.0.0.1:8000",
    ).split(",")
    if origin.strip()
}

app = FastAPI(title="Analyzer Live Market API", version="1.2.0")
app.add_middleware(CORSMiddleware, allow_origins=sorted(ORIGINS), allow_methods=["GET"], allow_headers=["*"])


def _history_payload() -> dict[str, Any]:
    now = time.monotonic()
    with HISTORY_LOCK:
        cached = HISTORY_CACHE["value"]
        if cached is not None and now - HISTORY_CACHE["at"] < HISTORY_TTL_SECONDS:
            return cached
        symbols: dict[str, list[dict[str, Any]]] = {}
        metadata: dict[str, dict[str, Any]] = {}
        errors: dict[str, str] = {}
        for symbol in SYMBOLS:
            venue = VENUES[symbol]
            try:
                if symbol == "XAUT-USD":
                    response = requests.get("https://api.kraken.com/0/public/OHLC", params={"pair": "XAUTUSD", "interval": 15}, timeout=18)
                else:
                    response = requests.get("https://sapi.xt.com/v4/public/kline", params={"symbol": venue["symbol"], "interval": "15m", "limit": 500}, timeout=18)
                response.raise_for_status()
                payload = response.json()
                if symbol == "XAUT-USD":
                    result = payload.get("result") or {}
                    result_key = next((key for key, value in result.items() if key != "last" and isinstance(value, list)), None)
                    if payload.get("error") or not result_key:
                        raise ValueError(f"No 15-minute bars were returned for {symbol}.")
                    values_list = [{"time": row[0], "open": row[1], "high": row[2], "low": row[3], "close": row[4], "volume": row[6]} for row in result[result_key] if isinstance(row, list) and len(row) >= 8]
                else:
                    if payload.get("rc") != 0 or not isinstance(payload.get("result"), list):
                        raise ValueError(f"{venue['name']} has no 15-minute bars for {symbol}.")
                    values_list = [{"time": row.get("t"), "open": row.get("o"), "high": row.get("h"), "low": row.get("l"), "close": row.get("c"), "volume": row.get("q")} for row in payload["result"] if isinstance(row, dict)]
                by_time: dict[int, dict[str, Any]] = {}
                for values in values_list:
                    try:
                        stamp = int(values["time"])
                        if stamp > 10_000_000_000:
                            stamp //= 1000
                        o, h, l, c = (float(values[name]) for name in ("open", "high", "low", "close"))
                        volume = max(0.0, float(values["volume"] or 0))
                    except (TypeError, ValueError, KeyError):
                        continue
                    if not all(math.isfinite(value) and value > 0 for value in (o, h, l, c)) or not math.isfinite(volume) or h < max(o, c, l) or l > min(o, c, h):
                        continue
                    by_time[stamp] = {"time": stamp, "open": o, "high": h, "low": l, "close": c, "volume": volume}
                rows = [by_time[key] for key in sorted(by_time)]
                if len(rows) < 64:
                    raise ValueError(f"Only {len(rows)} valid 15-minute bars are available for {symbol}; signal calculations need more history.")
                symbols[symbol] = rows
                metadata[symbol] = {"currency": venue["currency"], "exchange_timezone": "UTC", "exchange": venue["name"], "venue_symbol": venue["symbol"], "instrument_name": symbol, "last_bar_time": rows[-1]["time"], "bars": len(rows)}
            except requests.HTTPError as exc:
                status = exc.response.status_code if exc.response is not None else "unknown"
                errors[symbol] = f"{venue['name']} history HTTP {status}."
            except (requests.RequestException, ValueError, TypeError) as exc:
                errors[symbol] = f"{venue['name']} history unavailable: {exc}"
        value = {"status": "ok" if symbols else "error", "source": "Kraken Spot (XAUT/USD) + XT Spot (XAGX/USDT)", "interval": "15m", "fetched_at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "symbols": symbols, "metadata": metadata, "errors": errors, "spread_available": False}
        HISTORY_CACHE["at"] = time.monotonic()
        HISTORY_CACHE["value"] = value
        if not symbols:
            raise HTTPException(status_code=503, detail={"message": "No venue history is currently available.", "errors": errors})
        return value


@app.get("/")
def root():
    return {"service": "analyzer-live-api", "status": "ready"}


@app.get("/health")
def health():
    return {"status": "ok", "service": "analyzer-live-api", "symbols": list(SYMBOLS)}


@app.get("/api/v1/history")
def history():
    """Return one cached, venue-matched 15-minute snapshot for both assets."""
    return _history_payload()


@app.get("/api/v1/daily/{ticker}")
def daily_history(ticker: str, range: str = "5y"):
    """Fetch Yahoo daily chart data server-side for the CORS-restricted static client."""
    symbol = ticker.strip().upper()
    if not re.fullmatch(r"[A-Z0-9^=._-]{1,32}", symbol):
        raise HTTPException(status_code=400, detail="Ticker contains unsupported characters.")
    if range not in {"1y", "2y", "5y", "10y", "max"}:
        raise HTTPException(status_code=400, detail="History range must be 1y, 2y, 5y, 10y, or max.")
    chart_url = f"https://query1.finance.yahoo.com/v8/finance/chart/{quote(symbol, safe='')}?interval=1d&range={range}&events=div%2Csplits&includeAdjustedClose=true"
    errors: list[str] = []
    urls = (
        ("Yahoo Finance", chart_url),
        ("Yahoo Finance via server relay", f"https://r.jina.ai/{chart_url}"),
    )
    for provider, url in urls:
        try:
            response = requests.get(
                url,
                headers={"User-Agent": "Mozilla/5.0 AnalyzerResearch/1.0", "Accept": "application/json,text/plain,*/*"},
                timeout=22,
            )
            if response.status_code == 429:
                errors.append(f"{provider} rate limited the request.")
                continue
            response.raise_for_status()
            if provider == "Yahoo Finance":
                payload = response.json()
            else:
                body = response.text
                start = body.find("{")
                if start < 0:
                    raise ValueError("Relay response did not contain chart JSON.")
                payload, _ = json.JSONDecoder().raw_decode(body[start:])
            chart = payload.get("chart", {})
            if chart.get("error"):
                errors.append(str(chart["error"].get("description") or "Yahoo chart error."))
                continue
            result = chart.get("result") or []
            if not result or not result[0].get("timestamp"):
                errors.append("No daily bars were returned for this ticker and range.")
                continue
            payload["_data_provider"] = provider
            return payload
        except (requests.RequestException, ValueError, json.JSONDecodeError) as exc:
            errors.append(f"{provider}: {exc}")
    raise HTTPException(status_code=502, detail="Daily history could not be loaded. " + " ".join(errors[-2:]))


@app.websocket("/ws/v1/market")
async def market_stream(browser: WebSocket):
    """Relay direct venue prices from Kraken and XT to the live chart."""
    origin = browser.headers.get("origin", "").rstrip("/")
    if origin and origin not in ORIGINS:
        await browser.close(code=1008, reason="Origin not allowed")
        return
    await browser.accept()
    send_lock = asyncio.Lock()

    async def send(payload: dict[str, Any]):
        async with send_lock:
            await browser.send_json(payload)

    async def relay(symbol: str, price: Any, timestamp: Any, volume: Any, venue_name: str, currency: str, spread: Any = None, kind: str = "trade", bid: Any = None, ask: Any = None):
        try:
            value = float(price)
            stamp = int(timestamp)
            if stamp > 10_000_000_000:
                stamp //= 1000
            qty = float(volume or 0)
        except (TypeError, ValueError):
            return
        if symbol not in SYMBOLS or not math.isfinite(value) or value <= 0:
            return
        try:
            spread_value = float(spread) if spread is not None else None
            if spread_value is not None and (not math.isfinite(spread_value) or spread_value < 0):
                spread_value = None
        except (TypeError, ValueError):
            spread_value = None
        try:
            bid_value = float(bid) if bid is not None else None
            ask_value = float(ask) if ask is not None else None
            if bid_value is not None and (not math.isfinite(bid_value) or bid_value <= 0):
                bid_value = None
            if ask_value is not None and (not math.isfinite(ask_value) or ask_value <= 0):
                ask_value = None
        except (TypeError, ValueError):
            bid_value, ask_value = None, None
        await send({"type": "quote" if kind == "quote" else "tick", "kind": kind, "symbol": symbol, "price": value, "time": stamp, "received_at": int(time.time()), "currency": currency, "exchange": venue_name, "volume": qty if kind == "trade" else 0, "bid": bid_value, "ask": ask_value, "spread": spread_value, "spread_source": "websocket bid/ask" if spread_value is not None else None})

    async def kraken_stream():
        uri = "wss://ws.kraken.com/v2"
        delay = 1
        while True:
            try:
                async with websockets.connect(uri, open_timeout=18, ping_interval=20, ping_timeout=20, max_size=1_000_000) as upstream:
                    await upstream.send(json.dumps({"method": "subscribe", "params": {"channel": "ticker", "symbol": ["XAUT/USD"], "event_trigger": "bbo"}, "req_id": 1}))
                    await upstream.send(json.dumps({"method": "subscribe", "params": {"channel": "trade", "symbol": ["XAUT/USD"]}, "req_id": 2}))
                    acknowledged = set()
                    delay = 1
                    async for raw in upstream:
                        message = json.loads(raw)
                        if message.get("method") == "subscribe" and message.get("success"):
                            acknowledged.add(message.get("req_id"))
                            if acknowledged == {1, 2}:
                                await send({"type": "source", "source": "Kraken Spot", "status": "connected"})
                        channel = message.get("channel")
                        for item in message.get("data") or []:
                            if item.get("symbol") != "XAUT/USD":
                                continue
                            try:
                                stamp = datetime.fromisoformat(str(item.get("timestamp")).replace("Z", "+00:00")).timestamp()
                            except (TypeError, ValueError):
                                stamp = time.time()
                            if channel == "ticker":
                                bid, ask = item.get("bid"), item.get("ask")
                                spread = float(ask) - float(bid) if bid is not None and ask is not None else None
                                price = ((float(bid) + float(ask)) / 2) if bid is not None and ask is not None else item.get("last")
                                await relay("XAUT-USD", price, stamp, 0, "Kraken Spot", "USD", spread, "quote", bid, ask)
                            elif channel == "trade":
                                await relay("XAUT-USD", item.get("price"), stamp, item.get("qty"), "Kraken Spot", "USD", None, "trade")
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                LOG.warning("Kraken XAUT stream reconnecting: %s", exc)
                try:
                    await send({"type": "source", "source": "Kraken Spot", "status": "reconnecting"})
                except (RuntimeError, WebSocketDisconnect):
                    return
                await asyncio.sleep(delay)
                delay = min(delay * 2, 30)

    async def xt_stream():
        uri = "wss://stream.xt.com/public"
        delay = 1
        while True:
            try:
                async with websockets.connect(uri, open_timeout=18, ping_interval=None, compression="deflate", max_size=1_000_000) as upstream:
                    await upstream.send(json.dumps({"method": "subscribe", "params": ["trade@xagx_usdt", "depth@xagx_usdt,5"], "id": "analyzer-xagx"}))
                    delay = 1
                    while True:
                        try:
                            raw = await asyncio.wait_for(upstream.recv(), timeout=20)
                        except asyncio.TimeoutError:
                            await upstream.send("ping")
                            continue
                        if raw == "ping":
                            await upstream.send("pong")
                            continue
                        try:
                            message = json.loads(raw)
                        except (TypeError, ValueError):
                            continue
                        if message.get("id") == "analyzer-xagx":
                            if message.get("code") == 0:
                                await send({"type": "source", "source": "XT Spot", "status": "connected"})
                            else:
                                raise RuntimeError("XT rejected the XAGX market-data subscription")
                        data = message.get("data") or {}
                        if message.get("topic") == "trade" and data.get("s") == "xagx_usdt":
                            await relay("XAGX-USD", data.get("p"), data.get("t"), data.get("q"), "XT Spot", "USDT")
                        elif message.get("topic") == "depth" and data.get("s") == "xagx_usdt":
                            bids, asks = data.get("b") or [], data.get("a") or []
                            try:
                                bid = float(bids[0][0])
                                ask = float(asks[0][0])
                            except (IndexError, TypeError, ValueError):
                                continue
                            if bid > 0 and ask >= bid:
                                midpoint = (bid + ask) / 2
                                spread = ask - bid
                                await relay("XAGX-USD", midpoint, data.get("i"), 0, "XT Spot Order Book", "USDT", spread, "quote", bid, ask)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                LOG.warning("XT XAGX stream reconnecting: %s", exc)
                try:
                    await send({"type": "source", "source": "XT Spot", "status": "reconnecting"})
                except (RuntimeError, WebSocketDisconnect):
                    return
                await asyncio.sleep(delay)
                delay = min(delay * 2, 30)

    await send({"type": "ready", "symbols": list(SYMBOLS), "source": "Kraken Spot XAUT/USD + XT Spot XAGX/USDT"})
    tasks = [asyncio.create_task(kraken_stream()), asyncio.create_task(xt_stream())]
    try:
        while True:
            message = await browser.receive_json()
            if message.get("type") == "ping":
                await send({"type": "pong", "time": int(time.time())})
    except WebSocketDisconnect:
        pass
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
