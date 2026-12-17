from __future__ import annotations

import json
import math
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.ensemble import GradientBoostingRegressor
from sklearn.metrics import mean_absolute_error, mean_pinball_loss


ROOT = Path(__file__).resolve().parents[1]
INPUT = ROOT / "data" / "ohlcv.csv"
OUTPUT = ROOT / "data" / "latest.json"
FEATURES = ["gkyz_1d", "gkyz_5d", "gkyz_20d"]
QUANTILES = (0.15, 0.50, 0.85)


def load_bars() -> pd.DataFrame:
    if not INPUT.exists():
        raise SystemExit("Missing data/ohlcv.csv. Add authorized daily OHLCV data first.")
    frame = pd.read_csv(INPUT)
    required = {"ticker", "timestamp", "open", "high", "low", "close", "volume"}
    missing = sorted(required - set(frame.columns))
    if missing:
        raise SystemExit(f"CSV is missing required columns: {', '.join(missing)}")
    frame["ticker"] = frame["ticker"].astype(str).str.strip().str.upper()
    frame["timestamp"] = pd.to_datetime(frame["timestamp"], errors="coerce", utc=True)
    for col in ("open", "high", "low", "close", "volume"):
        frame[col] = pd.to_numeric(frame[col], errors="coerce")
    frame = frame.dropna(subset=list(required)).copy()
    valid = (
        frame["ticker"].ne("")
        & frame[["open", "high", "low", "close"]].gt(0).all(axis=1)
        & frame["volume"].ge(0)
        & frame["high"].ge(frame[["open", "close", "low"]].max(axis=1))
        & frame["low"].le(frame[["open", "close", "high"]].min(axis=1))
    )
    frame = frame.loc[valid].sort_values(["ticker", "timestamp"])
    frame = frame.drop_duplicates(["ticker", "timestamp"], keep="last")
    if frame.empty:
        raise SystemExit("No valid OHLCV rows found in data/ohlcv.csv.")
    return frame


def make_features(bars: pd.DataFrame) -> pd.DataFrame:
    x = bars.copy()
    prev_close = x["close"].shift(1)
    overnight = np.log(x["open"] / prev_close)
    intraday = np.log(x["close"] / x["open"])
    log_hl = np.log(x["high"] / x["low"])
    variance = overnight.pow(2) + 0.5 * log_hl.pow(2) - (2 * math.log(2) - 1) * intraday.pow(2)
    x["gkyz_var"] = variance.clip(lower=0)
    x["gkyz_1d"] = np.sqrt(x["gkyz_var"])
    for days in (5, 20):
        x[f"gkyz_{days}d"] = np.sqrt(x["gkyz_var"].rolling(days, min_periods=days).sum())
    x["target_range"] = (x["high"] - x["low"]) / x["open"]
    x["next_range"] = x["target_range"].shift(-1)
    return x.replace([np.inf, -np.inf], np.nan)


def analyze_ticker(ticker: str, bars: pd.DataFrame) -> dict:
    f = make_features(bars.reset_index(drop=True))
    usable = f.dropna(subset=FEATURES + ["next_range"]).copy()
    if len(usable) < 50:
        return {
            "ticker": ticker,
            "status": "insufficient_history",
            "bars": int(len(bars)),
            "usable_training_rows": int(len(usable)),
            "message": "At least 50 feature/target rows are required. More history is recommended.",
        }

    split = max(1, int(len(usable) * 0.8))
    if len(usable) - split < 10:
        split = len(usable) - 10
    train, holdout = usable.iloc[:split], usable.iloc[split:]
    models = {}
    predictions = {}
    for q in QUANTILES:
        model = GradientBoostingRegressor(
            loss="quantile", alpha=q, n_estimators=80, max_depth=3,
            learning_rate=0.05, random_state=42,
        )
        model.fit(train[FEATURES], train["next_range"])
        models[q] = model
        predictions[q] = model.predict(holdout[FEATURES])

    # Refit each quantile on all available observations for the live forecast.
    latest = f.dropna(subset=FEATURES).iloc[-1:]
    live = []
    for q in QUANTILES:
        final_model = GradientBoostingRegressor(
            loss="quantile", alpha=q, n_estimators=80, max_depth=3,
            learning_rate=0.05, random_state=42,
        ).fit(usable[FEATURES], usable["next_range"])
        live.append(float(final_model.predict(latest[FEATURES])[0]))
    live = np.maximum.accumulate(np.maximum(live, 0.0))

    actual = holdout["next_range"].to_numpy()
    metrics = {
        "holdout_rows": int(len(holdout)),
        "median_mae_pct_points": float(mean_absolute_error(actual, predictions[0.50]) * 100),
        "p15_pinball": float(mean_pinball_loss(actual, predictions[0.15], alpha=0.15)),
        "p50_pinball": float(mean_pinball_loss(actual, predictions[0.50], alpha=0.50)),
        "p85_pinball": float(mean_pinball_loss(actual, predictions[0.85], alpha=0.85)),
        "p15_empirical_coverage": float(np.mean(actual <= predictions[0.15])),
        "p85_empirical_coverage": float(np.mean(actual <= predictions[0.85])),
    }
    close = float(bars.iloc[-1]["close"])
    bands = []
    for label, width in zip(("P15", "P50", "P85"), live):
        half = close * float(width) / 2
        bands.append({
            "quantile": label,
            "range_pct": float(width * 100),
            "illustrative_low": close - half,
            "illustrative_high": close + half,
        })
    return {
        "ticker": ticker,
        "status": "ok",
        "last_bar_utc": bars.iloc[-1]["timestamp"].isoformat(),
        "reference_close": close,
        "bars": int(len(bars)),
        "training_rows": int(len(usable)),
        "features": {name: float(latest.iloc[0][name]) for name in FEATURES},
        "forecast": bands,
        "validation": metrics,
        "note": "Price bands are symmetric illustrations centered on the latest close, derived from predicted full-session range width.",
    }


def main() -> None:
    frame = load_bars()
    instruments = []
    for ticker, group in frame.groupby("ticker", sort=True):
        instruments.append(analyze_ticker(ticker, group.reset_index(drop=True)))
    payload = {
        "status": "ok",
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "source": "authorized_daily_ohlcv_csv",
        "instruments": instruments,
    }
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT.write_text(json.dumps(payload, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print(f"Wrote {OUTPUT.relative_to(ROOT)} for {len(instruments)} ticker(s)")


if __name__ == "__main__":
    main()
