from __future__ import annotations

import asyncio
import logging
import math
import os
import threading
import time
from datetime import datetime, timezone
from typing import Any
from urllib.parse import quote

import requests
import yfinance as yf
from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware

LOG = logging.getLogger("analyzer.live")
SYMBOLS = ("XAUT-USD", "XAGX-USD")
CHART_URL = "https://query1.finance.yahoo.com/v8/finance/chart/{}"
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

app = FastAPI(title="Analyzer Live Market API", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=sorted(ORIGINS),
    allow_methods=["GET"],
    allow_headers=["*"],
)


def _history_payload() -> dict[str, Any]:
    now = time.monotonic()
    with HISTORY_LOCK:
        cached = HISTORY_CACHE["value"]
        if cached is not None and now - HISTORY_CACHE["at"] < HISTORY_TTL_SECONDS:
            return cached

        symbols: dict[str, list[dict[str, Any]]] = {}
        metadata: dict[str, dict[str, Any]] = {}
        for symbol in SYMBOLS:
            url = CHART_URL.format(quote(symbol, safe=""))
            try:
                response = requests.get(
                    url,
                    params={"range": "5d", "interval": "15m", "events": "div,splits"},
                    headers={"User-Agent": "Mozilla/5.0 AnalyzerResearch/1.0"},
                    timeout=18,
                )
                if response.status_code == 429:
                    raise HTTPException(
                        status_code=503,
                        detail="Yahoo Finance is temporarily rate limiting intraday history. Try again later.",
                        headers={"Retry-After": "60"},
                    )
                response.raise_for_status()
                payload = response.json()
            except HTTPException:
                raise
            except requests.RequestException as exc:
                raise HTTPException(status_code=502, detail=f"Intraday history fetch failed for {symbol}: {exc}") from exc
            except ValueError as exc:
                raise HTTPException(status_code=502, detail=f"Yahoo returned invalid chart JSON for {symbol}.") from exc

            error = (payload.get("chart") or {}).get("error")
            result_list = (payload.get("chart") or {}).get("result") or []
            if error or not result_list:
                message = (error or {}).get("description") or f"No 15-minute bars were returned for {symbol}."
                raise HTTPException(status_code=503, detail=f"{symbol}: {message}")

            result = result_list[0]
            timestamps = result.get("timestamp") or []
            quote_data = ((result.get("indicators") or {}).get("quote") or [{}])[0]
            rows = []
            for index, stamp in enumerate(timestamps):
                values = {name: (quote_data.get(name) or [None] * len(timestamps))[index]
                          for name in ("open", "high", "low", "close", "volume")}
                try:
                    o, h, l, c = (float(values[name]) for name in ("open", "high", "low", "close"))
                except (TypeError, ValueError):
                    continue
                if not all(math.isfinite(value) and value > 0 for value in (o, h, l, c)):
                    continue
                if h < max(o, c, l) or l > min(o, c, h):
                    continue
                try:
                    volume = max(0, int(values["volume"] or 0))
                except (TypeError, ValueError):
                    volume = 0
                rows.append({"time": int(stamp), "open": o, "high": h, "low": l,
                             "close": c, "volume": volume})
            if len(rows) < 64:
                raise HTTPException(
                    status_code=503,
                    detail=f"Only {len(rows)} valid 15-minute bars are available for {symbol}; signal calculations need more history.",
                )
            symbols[symbol] = rows
            meta = result.get("meta") or {}
            metadata[symbol] = {
                "currency": meta.get("currency", "USD"),
                "exchange_timezone": meta.get("exchangeTimezoneName", "UTC"),
                "instrument_name": meta.get("longName") or meta.get("shortName") or symbol,
                "last_bar_time": rows[-1]["time"],
            }

        value = {
            "status": "ok",
            "source": "Yahoo Finance Chart",
            "interval": "15m",
            "fetched_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "symbols": symbols,
            "metadata": metadata,
            "spread_available": False,
        }
        HISTORY_CACHE["at"] = time.monotonic()
        HISTORY_CACHE["value"] = value
        return value


@app.get("/")
def root():
    return {"service": "analyzer-live-api", "status": "ready"}


@app.get("/health")
def health():
    return {"status": "ok", "service": "analyzer-live-api", "symbols": list(SYMBOLS)}


@app.get("/api/v1/history")
def history():
    """Return one cached 15-minute snapshot for both supported instruments."""
    return _history_payload()


@app.websocket("/ws/v1/market")
async def market_stream(browser: WebSocket):
    """Relay Yahoo live-price updates for both instruments to the chart."""
    origin = browser.headers.get("origin", "").rstrip("/")
    if origin and origin not in ORIGINS:
        await browser.close(code=1008, reason="Origin not allowed")
        return

    await browser.accept()
    upstream = yf.AsyncWebSocket(verbose=False)
    try:
        await upstream.subscribe(list(SYMBOLS))
        await browser.send_json({"type": "ready", "symbols": list(SYMBOLS),
                                 "source": "yfinance Yahoo price stream"})

        async def forward(message: dict[str, Any]):
            symbol = str(message.get("id") or "").upper()
            try:
                price = float(message.get("price"))
            except (TypeError, ValueError):
                return
            if symbol not in SYMBOLS or not math.isfinite(price) or price <= 0:
                return
            raw_time = message.get("time")
            try:
                stamp = int(raw_time)
                if stamp > 10_000_000_000:
                    stamp //= 1000
            except (TypeError, ValueError):
                stamp = int(time.time())
            bid, ask = message.get("bid"), message.get("ask")
            spread = None
            try:
                bid, ask = float(bid), float(ask)
                if 0 < bid <= ask:
                    spread = ask - bid
            except (TypeError, ValueError):
                pass
            try:
                await browser.send_json({
                    "type": "tick", "symbol": symbol, "price": price,
                    "time": stamp, "received_at": int(time.time()),
                    "currency": message.get("currency", "USD"),
                    "exchange": message.get("exchange"),
                    "volume": message.get("last_size"), "spread": spread,
                    "spread_source": "websocket bid/ask" if spread is not None else None,
                })
            except (RuntimeError, WebSocketDisconnect):
                raise

        listen_task = asyncio.create_task(upstream.listen(forward))
        try:
            while True:
                message = await browser.receive_json()
                if message.get("type") == "ping":
                    await browser.send_json({"type": "pong", "time": int(time.time())})
        finally:
            listen_task.cancel()
            try:
                await listen_task
            except (asyncio.CancelledError, WebSocketDisconnect):
                pass
    except WebSocketDisconnect:
        pass
    except Exception as exc:
        LOG.exception("Yahoo live stream failed")
        try:
            await browser.send_json({"type": "error", "message": f"Yahoo live stream unavailable: {str(exc)[:180]}"})
        except Exception:
            pass
    finally:
        try:
            await upstream.close()
        except Exception:
            pass
