---
title: Universal Stock Analyzer
emoji: 📈
colorFrom: blue
colorTo: indigo
sdk: static
app_file: index.html
pinned: false
short_description: Three on-demand next-session range models for global tickers
---

# Universal Stock Analyzer

A browser-only static terminal. Enter a Yahoo Finance compatible ticker, choose the history range, and click **SCAN TICKER**. One daily Yahoo Finance Chart response feeds all three models. The browser caches that response for 15 minutes.

## Forecast models

1. **GKYZ + quantile ML** — GKYZ-style daily volatility features (1, 5, and 20 sessions) feed three quantile gradient-boosting models for next-session high-low percentage range. Shows chronological holdout MAE and P15/P85 coverage.
2. **ATR quantile** — Wilder ATR(14) scaled by quantiles of historical session range divided by prior ATR.
3. **GARCH(1,1)** — conditional close-return volatility calibrated against historical high-low range ratios.

Every card reports P15/P50/P85 range-width estimates, rendered as low/high illustrations around the latest close. These models estimate range, not price direction, and their historical quantiles do not guarantee future outcomes.

## Data and deployment

- The interface and calculations run in the visitor's browser. It uses no Gradio Lite or Python runtime.
- Daily OHLCV is fetched from Yahoo Finance Chart through the `r.jina.ai` browser relay. Ticker coverage and history depend on Yahoo Finance and relay availability.
- Ticker examples: `AAPL`, `SPY`, `7203.T`, `BMW.DE`, and `S68.SI`.
- Deploy `index.html` as a Hugging Face **Static** Space. GitHub remains the source repository and can host optional server-side workflows.
- Never put EODHD or Finnhub secret keys in this static page. Browser code is public. If scans later need those keys, add a server backend; Finnhub remains limited to quote endpoints, not historical candles.
