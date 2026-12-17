---
title: Universal Stock Analyzer
emoji: 📈
colorFrom: blue
colorTo: indigo
sdk: static
app_file: index.html
pinned: false
short_description: Three next-session range models for global tickers
---

# Universal Stock Analyzer

The HF Static Space provides a ticker field, history-range selector, and scan button. One daily Yahoo Finance Chart response feeds all three models. The page caches the response in the browser for 15 minutes to avoid duplicate calls.

The page loads Gradio Lite from the maintainer-patched build that pins a Pyodide-compatible `huggingface-hub`, avoiding a known dependency-resolution failure in the unpatched jsDelivr build.

## The three forecast cards

1. **GKYZ + Quantile ML** — the specified overnight/intraday GKYZ-style variance at 1, 5, and 20 sessions feeds P15/P50/P85 gradient-boosting regressors for next-session high-low range percentage.
2. **ATR Quantile** — Wilder ATR(14), calibrated by historical high-low-to-prior-ATR quantiles.
3. **GARCH(1,1)** — conditional close-return volatility, scaled by empirical high-low range ratios.

Each card shows P15/P50/P85 low-high illustrations, forecast width, and calculation diagnostics. The models forecast range width, not direction, so the displayed price bands are symmetric around the latest close.

## Scan behavior

- Enter a Yahoo-compatible ticker such as `AAPL`, `7203.T`, or `BMW.DE`.
- Select `1y`, `2y`, `5y`, `10y`, or maximum available history.
- Press **SCAN TICKER**. The page fetches one daily OHLCV history and calculates all three cards from the same completed-bar snapshot.
- Browser fetches use `corsproxy.io` with `allorigins.win` as fallback. The ticker and request pass through that proxy. Data availability and ticker support depend on Yahoo Finance.

The in-page static scan does not expose API keys. It uses Yahoo's chart feed directly from the browser rather than running the `yfinance` Python package in Pyodide. Google Finance has no supported programmatic historical-data interface for this flow.

## GitHub workflow keys

The optional GitHub Actions workflow remains available for server-side scans. Its EODHD and Finnhub secrets are used only by that workflow. They do not power the Static page's scan button. The Static page cannot safely send those secrets or trigger a credentialed GitHub workflow from the browser. A scan that must call EODHD or Finnhub needs a server-side app/backend.

Required repository secrets for the optional workflow:

- `EODHD_API_KEY`
- `FINNHUB_API_KEY`

Finnhub is used only for the current US quote endpoint in that workflow, never for historical candles or model training.
