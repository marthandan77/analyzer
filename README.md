---
title: Volatility Harvesting Quantile Forecaster
emoji: 📈
colorFrom: blue
colorTo: indigo
sdk: static
pinned: false
---

# Volatility Quantile Analyzer

Gradio Lite frontend for Hugging Face Spaces, with Python data preparation run by GitHub Actions. The frontend reads a published JSON snapshot. It does not contain provider credentials or perform data scraping.

## Data flow

1. Place OHLCV data in `data/ohlcv.csv` using the schema below.
2. Run **Build forecast snapshot** in the GitHub Actions tab, or push an updated CSV.
3. The workflow validates and analyzes the data, then commits `data/latest.json`.
4. The Hugging Face Static Space reads the public snapshot from this repository.

This initial collector accepts CSV only. Connect a market data provider only when its terms permit automated retrieval, publication, and machine-learning use. TradingView scraping is intentionally not implemented.

## CSV schema

Required columns:

```csv
ticker,timestamp,open,high,low,close,volume
S68.SI,2026-01-02,19.80,20.10,19.65,19.95,123456
```

Use daily bars, one row per completed trading session. Keep enough history for the model and holdout evaluation, ideally at least 2 years. Prices and volume must be positive. Rows with invalid OHLC values are rejected with a useful error.

## Setup

1. Push this repository to GitHub.
2. Upload `data/ohlcv.csv` (market data you are authorized to use).
3. In repository settings, allow GitHub Actions to create and update repository contents.
4. Add this repository's `index.html` and Gradio Lite configuration to the HF Static Space, or point the Space at this repository if you prefer one repo for both.
5. Update `DATA_URL` in `index.html` to the public raw URL for `data/latest.json`.

The snapshot is public. Do not place private data, account credentials, or provider keys in it. Provider keys belong in GitHub Actions Secrets if a permitted provider is added later.

## Forecast interpretation

The model predicts the next completed session's high-low range as a percentage of its open. The displayed price band is a symmetric illustration centered on the latest close because a range-width target does not separately estimate the future low and high. P15/P50/P85 are fitted quantiles and are not guaranteed probabilities. The JSON includes training and holdout diagnostics.

GitHub scheduled workflows are not real-time services. This project currently runs on CSV changes and manual dispatch. Add a provider-backed schedule only after choosing a data source whose terms allow the intended use.
