---
title: Universal Stock Analyzer
emoji: 📈
colorFrom: blue
colorTo: indigo
sdk: static
app_file: index.html
pinned: false
short_description: Daily range models with live XAUT/XAGX scenarios
---

# Universal Stock Analyzer

Browser based research terminal with three daily range models, live XAUT/XAGX strategy scenarios, and separate performance journals. It is display-only and never places orders.

## Daily range models

1. **GKYZ + quantile ML** - daily volatility features feed three quantile gradient-boosting models, with chronological holdout metrics.
2. **ATR quantile** - Wilder ATR(14), calibrated against historical session range ratios.
3. **GARCH(1,1)** - conditional close-return volatility calibrated against observed high-low ranges.

Daily history uses Yahoo Finance Chart through the browser relay and is cached in memory for 15 minutes. The universal daily ticker is independent from the live asset selector. Forecast bands are asymmetric, using close-to-high upside and close-to-low downside quantiles. The quantile booster uses quantile gradient boosting and chronological holdout metrics.

## Live strategy terminal

The terminal has Live, Forecast, Performance and System views. On Live, choose XAUT-USD or XAGX-USD, then press **Scan All 4 Strategies**. Each click evaluates SMC, ORB, KRM, and ICT once using the latest live price and available candle history. The live feed continues updating the chart and quote strip between scans; strategies do not recalculate in the background. The first scan completes when its first live price arrives. This workflow is independent of the universal ticker scanner. One shared API response loads both 15-minute series. Kraken trade messages update XAUT candles and volume. Kraken BBO quotes update the live midpoint, bid, ask and spread strip beneath the chart. Trade quantity is accumulated from stream events for the current 15-minute bucket after the scan starts. XT does not currently supply bid/ask on this subscribed trade feed, so those fields show as unavailable for XAGX. XT trade messages update XAGX candles. Reconnects synchronize history. Switching instruments reconnects the shared market feed.

- The backend uses public Kraken and XT market-data endpoints for history and WebSockets. No exchange API keys are needed.
- ORB uses the 09:30 New York 15-minute opening range, with 1R/2R scenario targets.
- SMC, KRM, and ICT use explicit rule-based sweep, structure-break, displacement, and fair-value-gap conditions. KRM applies a 3R minimum gate. ICT is gated to London and New York local-time sessions. SMT remains marked unavailable until synchronized cross-asset correlation is validated.
- Stops add a 0.2 ATR buffer for XAUT-USD or 0.3 ATR for XAGX-USD. Kraken spread is included when available. XT spread is unavailable. Prices are quoted in USDT, which can differ slightly from USD.
- Stale/disconnected streams suppress the scenario levels. Entries, exits and expiry are journaled from completed candles. A candle containing both entry and exit levels is marked ambiguous. Strategy and daily forecast journals persist in browser local storage. Daily MAE is scored against the next completed session when the ticker is scanned again. These are forward observations, not a strategy backtest.
- XAUT-USD and XAGX-USD are tokenized assets, not spot XAU/USD or XAG/USD. The scenarios are research references and can differ from spot-metal behavior.

## Deploy the live backend

1. Deploy this repository using its `render.yaml` Blueprint. It creates a separate free Render service called `analyzer-live-api`; it does not reuse the Stockscanner service.
2. The expected service URL is `https://analyzer-live-api.onrender.com`. If Render assigns a different URL, open the Static Space with `?api=https://YOUR-SERVICE.onrender.com`, or provide the `ANALYZER_API_URL` browser value if your Space wrapper exposes variables.
3. Render Free services can sleep when idle. The browser sends a small WebSocket heartbeat while the live terminal is open; the first connection after an idle period may take time to wake.
4. Verify `https://YOUR-SERVICE.onrender.com/health`, then open the Space, select XAUT-USD or XAGX-USD, and scan. The connection indicator should show `LIVE - KRAKEN + XT`.

## Local preview

Run `python -m http.server 8000` from this folder and open `http://localhost:8000`. Set `?api=https://YOUR-SERVICE.onrender.com` after deploying the backend. The static page alone cannot run Python/yfinance or create the exchange WebSocket connections.

Yahoo Finance remains the source for the separate daily range-model panel. Kraken and XT are third-party sources for the live strategy terminal. Data availability, delays, history and live updates depend on their service and symbol coverage. TradingView Lightweight Charts is used for chart rendering and linked attribution is shown in the page.
