from __future__ import annotations

import argparse
import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

import pandas as pd
import requests
import yfinance as yf

from build_snapshot import analyze_ticker


ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "data" / "latest.json"
OHLCV_COLUMNS = ("open", "high", "low", "close", "volume")


def validate_bars(frame: pd.DataFrame) -> pd.DataFrame:
    frame = frame.copy()
    frame["timestamp"] = pd.to_datetime(frame["timestamp"], errors="coerce", utc=True)
    for column in OHLCV_COLUMNS:
        frame[column] = pd.to_numeric(frame[column], errors="coerce")
    required = ["timestamp", *OHLCV_COLUMNS]
    frame = frame.dropna(subset=required)
    valid = (
        frame[["open", "high", "low", "close"]].gt(0).all(axis=1)
        & frame["volume"].ge(0)
        & frame["high"].ge(frame[["open", "close", "low"]].max(axis=1))
        & frame["low"].le(frame[["open", "close", "high"]].min(axis=1))
    )
    return (frame.loc[valid, required].sort_values("timestamp")
            .drop_duplicates("timestamp", keep="last").reset_index(drop=True))


def fetch_yfinance(ticker: str) -> pd.DataFrame:
    history = yf.Ticker(ticker).history(
        period="max", interval="1d", auto_adjust=True, actions=False,
        raise_errors=True, timeout=25,
    )
    if history is None or history.empty:
        return pd.DataFrame()
    history = history.rename(columns=lambda name: str(name).strip().lower().replace(" ", "_"))
    missing = [column for column in OHLCV_COLUMNS if column not in history.columns]
    if missing:
        raise ValueError(f"Yahoo response is missing fields: {', '.join(missing)}")
    # Preserve the exchange's daily session label instead of shifting it through UTC.
    session_dates = pd.to_datetime(history.index).date.astype(str)
    frame = history.loc[:, list(OHLCV_COLUMNS)].copy()
    frame.insert(0, "timestamp", pd.to_datetime(session_dates, utc=True))
    return validate_bars(frame)


def infer_eodhd_symbol(ticker: str) -> str | None:
    # Only infer the unambiguous standard US form. International symbols should
    # pass an explicit EODHD SYMBOL.EXCHANGE value through workflow_dispatch.
    if re.fullmatch(r"[A-Za-z][A-Za-z0-9.-]{0,14}", ticker) and "." not in ticker:
        return f"{ticker.upper()}.US"
    return None


def fetch_eodhd(ticker: str, symbol_override: str | None, token: str) -> pd.DataFrame:
    symbol = symbol_override or infer_eodhd_symbol(ticker)
    if not symbol:
        raise ValueError("Enter this ticker's EODHD SYMBOL.EXCHANGE format for fallback.")
    url = f"https://eodhd.com/api/eod/{quote(symbol, safe='.') }"
    response = requests.get(
        url, params={"api_token": token, "fmt": "json"}, timeout=30,
    )
    response.raise_for_status()
    payload = response.json()
    if not isinstance(payload, list):
        raise ValueError(f"EODHD returned an error payload: {payload}")
    if not payload:
        return pd.DataFrame()
    frame = pd.DataFrame(payload)
    required = {"date", *OHLCV_COLUMNS}
    if required - set(frame.columns):
        raise ValueError("EODHD response is missing daily OHLCV fields.")
    # Use adjusted OHLC where supplied to avoid split discontinuities.
    if "adjusted_close" in frame.columns:
        raw_close = pd.to_numeric(frame["close"], errors="coerce")
        adjusted_close = pd.to_numeric(frame["adjusted_close"], errors="coerce")
        factor = adjusted_close / raw_close
        for column in ("open", "high", "low", "close"):
            frame[column] = pd.to_numeric(frame[column], errors="coerce") * factor
    return validate_bars(frame.rename(columns={"date": "timestamp"}))


def fetch_finnhub_quote(symbol: str, token: str) -> dict:
    response = requests.get(
        "https://finnhub.io/api/v1/quote",
        params={"symbol": symbol, "token": token}, timeout=15,
    )
    response.raise_for_status()
    data = response.json()
    if not isinstance(data, dict) or not data.get("c"):
        raise ValueError("Finnhub returned no current quote for this symbol.")
    timestamp = data.get("t")
    return {
        "symbol": symbol,
        "price": data.get("c"),
        "change": data.get("d"),
        "change_pct": data.get("dp"),
        "day_high": data.get("h"),
        "day_low": data.get("l"),
        "day_open": data.get("o"),
        "previous_close": data.get("pc"),
        "timestamp_utc": datetime.fromtimestamp(timestamp, timezone.utc).isoformat() if timestamp else None,
    }


def run_scan(ticker: str, eodhd_symbol: str | None, finnhub_symbol: str | None) -> dict:
    ticker = ticker.strip()
    if not ticker:
        raise ValueError("Ticker is required.")

    warnings = []
    bars = pd.DataFrame()
    source = None
    try:
        bars = fetch_yfinance(ticker)
        if len(bars) >= 252:
            source = "yfinance"
        elif len(bars):
            warnings.append(f"Yahoo returned {len(bars)} valid daily bars; checking EODHD for up to one year of history.")
    except Exception as exc:
        warnings.append(f"Yahoo history unavailable: {type(exc).__name__}: {exc}")

    # Spend the EODHD free quota only if Yahoo has less than one year of bars.
    eodhd_token = os.getenv("EODHD_API_KEY", "").strip()
    if source is None and eodhd_token:
        try:
            candidate = fetch_eodhd(ticker, eodhd_symbol, eodhd_token)
            if len(candidate) > len(bars):
                bars, source = candidate, "EODHD"
            elif len(bars):
                source = "yfinance"
        except Exception as exc:
            warnings.append(f"EODHD fallback unavailable: {type(exc).__name__}: {exc}")

    if source is None and len(bars):
        source = "yfinance"
    if not len(bars):
        raise RuntimeError("No valid daily history returned. Check the ticker and provider coverage.")

    forecast = analyze_ticker(ticker.upper(), bars)
    forecast["source"] = source
    forecast["source_bars"] = int(len(bars))
    forecast["data_through"] = bars.iloc[-1]["timestamp"].date().isoformat()

    # Finnhub is deliberately limited to its US quote endpoint. It never feeds
    # the training set, feature calculations, or historical price series.
    quote = None
    token = os.getenv("FINNHUB_API_KEY", "").strip()
    # Require an explicit quote symbol so a global ticker is never silently
    # treated as a US listing with the same letters.
    quote_symbol = finnhub_symbol
    if token and quote_symbol:
        try:
            quote = fetch_finnhub_quote(quote_symbol, token)
        except Exception as exc:
            warnings.append(f"Finnhub quote unavailable: {type(exc).__name__}: {exc}")

    return {
        "status": "ok",
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "instrument": forecast,
        "finnhub_quote": quote,
        "warnings": warnings,
        "provider_policy": {
            "history": "yfinance maximum daily history; EODHD fallback if fewer than 252 valid bars",
            "finnhub": "current US quote endpoint only; excluded from history and model inputs",
            "google_finance": "not used; no supported automated historical-data API in this workflow",
        },
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Scan a ticker and publish a daily quantile forecast snapshot.")
    parser.add_argument("--ticker", required=True, help="Yahoo symbol, e.g. AAPL, 7203.T, BMW.DE")
    parser.add_argument("--eodhd-symbol", default="", help="Optional EODHD SYMBOL.EXCHANGE fallback symbol")
    parser.add_argument("--finnhub-symbol", default="", help="Optional US quote symbol for Finnhub")
    args = parser.parse_args()
    payload = run_scan(args.ticker, args.eodhd_symbol or None, args.finnhub_symbol or None)
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT.write_text(json.dumps(payload, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print(f"Wrote data/latest.json for {args.ticker.upper()} using {payload['instrument']['source']}")
    for warning in payload["warnings"]:
        print(f"WARNING: {warning}")


if __name__ == "__main__":
    main()
