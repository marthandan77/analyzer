---
title: Universal Stock Analyzer
emoji: 📈
colorFrom: blue
colorTo: indigo
sdk: static
app_file: index.html
pinned: false
short_description: Global ticker range forecasts with provider-aware history and quote routing
---

# Volatility Quantile Analyzer

The HF Static Space serves a Gradio Lite results page. A GitHub Actions workflow fetches a requested ticker, trains the daily quantile model, and publishes a compact forecast snapshot to `data/latest.json`.

## Provider routing

- Yahoo Finance through `yfinance` supplies the maximum available daily history. The collector requests it once per scan and validates timestamps and OHLCV values.
- EODHD is called only if Yahoo returns fewer than 252 valid daily bars. Its free tier provides global end-of-day data with one year of history and a 20-call daily quota. Use `SYMBOL.EXCHANGE` in the optional workflow input when fallback symbol mapping cannot be inferred.
- Finnhub is called only for its current US quote endpoint. It does not supply candles, historical features, or model-training data. The optional quote symbol can be entered in the workflow input.
- Google Finance is not called. Google Sheets' `GOOGLEFINANCE` function is not a supported automated historical-data API for this Python workflow.

Provider keys are read only by the GitHub Actions runner through repository secrets. Never put them in `index.html` or HF Static Space variables.

## Run a ticker scan

1. In GitHub, open **Actions → Scan ticker and build forecast → Run workflow**.
2. Enter a Yahoo Finance ticker (examples: `AAPL`, `7203.T`, `BMW.DE`).
3. If EODHD fallback is needed for a non-US ticker, enter its EODHD `SYMBOL.EXCHANGE` form. Optionally enter a Finnhub US quote symbol.
4. The workflow writes the forecast to `data/latest.json` and commits the snapshot.
5. Open the HF Static Space and refresh the results page.

GitHub credentials are not exposed to the browser. For that reason, the Static Space cannot dispatch the GitHub workflow directly. A public, one-click arbitrary-ticker scan requires a server-side app/backend rather than a Static Space.

## Required GitHub secrets

- `EODHD_API_KEY`
- `FINNHUB_API_KEY`

The scan still works without either secret when Yahoo provides enough valid daily history. EODHD is skipped if its key is absent. Finnhub is skipped if its key or quote symbol is absent.

## Forecast method

The daily model uses the supplied GKYZ-style daily variance features (`gkyz_1d`, `gkyz_5d`, `gkyz_20d`) and fits P15, P50, and P85 gradient-boosting quantile regressors to the next-session high-low percentage range. Results include a chronological holdout MAE, pinball losses, and empirical quantile coverage.

The model predicts range width, not direction. Displayed low/high values are symmetric illustrations around the latest close. Provider and bar coverage are reported with each result. This initial pipeline does not yet calculate intraday BPV, diurnal weights, or OU half-life.
