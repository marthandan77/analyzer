(() => {
  "use strict";
  const API_DEFAULT = "https://analyzer-live-api.onrender.com";
  const ALLOWED = new Set(["XAUT-USD", "XAGX-USD"]);
  const MODES = ["SMC", "ORB", "KRM", "ICT"];
  const STORE_KEY = "analyzer-terminal-journal-v2";
  const $ = (id) => document.getElementById(id);
  const state = {
    api: null, chart: null, candles: null, bars: {}, metadata: {}, socket: null,
    ticker: null, mode: null, sources: {}, connected: false, ping: null, staleTimer: null, socketOpenedAt: 0, lastMarketMessageAt: 0,
    lastBucket: 0, lastPrice: null, lastTickAt: 0, lastQuoteAt: 0, hasInitialLive: false,
    spread: null, priceLines: [], quoteLine: null, plans: {}, journal: loadJournal(), reconnect: 0,
    lastMessageKind: "", lastMessageVenue: "", liveClockTimer: null, streamStartedAt: 0,
    bid: null, ask: null, liveVolume: 0, liveVolumeBucket: null, liveVolumeCurrency: "",
    quotes: Object.fromEntries([...ALLOWED].map(symbol => [symbol, { price: null, bid: null, ask: null, spread: null, lastAt: 0, kind: "", venue: "", volume: 0, volumeBucket: null }])),
    stopped: false, historySync: null, strategyTimer: null, livePlanStates: {}, developingPlans: {}, developingDirty: false, staleEvaluationAt: 0, sessionLevelsSignature: "",
    strategyStats: Object.fromEntries(MODES.map(mode => [mode, { evaluations: 0, priceChecks: 0, lastEvaluationAt: 0, lastPriceAt: 0 }]))
  };
  const fmt = (v, digits = 4) => Number.isFinite(v) ? v.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits }) : "-";
  const escapeText = (v) => String(v ?? "");

  function loadJournal() {
    try { return JSON.parse(localStorage.getItem(STORE_KEY) || "[]").filter(x => x && x.id); }
    catch { return []; }
  }
  function saveJournal() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(state.journal.slice(-1000))); }
    catch { /* Keep the live terminal usable if storage is unavailable. */ }
  }
  function setSocket(label, kind = "") {
    const e = $("socketState");
    if (e) { e.textContent = label; e.className = `socket-state ${kind}`; }
    const stamp = $("liveTime");
    if (stamp && !state.lastTickAt) stamp.textContent = `STREAM - ${label}`;
  }
  function updateSources(source, status) {
    state.sources[source] = status;
    const needed = ["Kraken Spot", "XT Spot"];
    const ready = needed.every(x => state.sources[x] === "connected");
    const degraded = needed.some(x => state.sources[x] === "reconnecting");
    setSocket(ready ? "LIVE - KRAKEN + XT" : degraded ? "FEED RECOVERING" : "CONNECTING VENUES", ready ? "ok" : degraded ? "bad" : "");
    const rows = MODES.map(mode => {
      const plan = state.plans[mode];
      return `<tr><td>${mode}</td><td>${plan ? plan.state : "SCANNING"}</td><td>${plan?.side || "-"}</td><td>${plan ? fmt(plan.entry) : "-"}</td></tr>`;
    }).join("");
    const body = $("strategyMonitorBody");
    if (body) body.innerHTML = rows;
  }
  function liveAgeLabel() {
    const latest = Math.max(state.lastTickAt, state.lastQuoteAt);
    if (!latest) return "WAITING FOR LIVE MESSAGE";
    const age = Math.max(0, Math.floor((Date.now() - latest) / 1000));
    if (age < 5) return "UPDATED JUST NOW";
    if (age < 60) return `UPDATED ${age}s AGO`;
    if (age < 180) return `QUIET ${age}s`;
    return `STALE ${Math.floor(age / 60)}m`;
  }
  function formatMarketPrice(value) {
    const n = Number(value), digits = Math.abs(n) < 10 ? 4 : Math.abs(n) < 100 ? 3 : 2;
    return Number.isFinite(n) ? n.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits }) : "-";
  }
  function renderQuoteStrip() {
    const bid = $("liveBid"), ask = $("liveAsk"), spread = $("liveSpread"), volume = $("liveVolume");
    if (bid) bid.textContent = Number.isFinite(state.bid) ? formatMarketPrice(state.bid) : "Not supplied";
    if (ask) ask.textContent = Number.isFinite(state.ask) ? formatMarketPrice(state.ask) : "Not supplied";
    if (spread) spread.textContent = Number.isFinite(state.spread) ? formatMarketPrice(state.spread) : "Not supplied";
    if (volume) volume.textContent = `${state.liveVolume.toLocaleString(undefined, { maximumFractionDigits: 6 })} ${state.liveVolumeCurrency}`.trim();
  }
  function refreshLiveClock() {
    renderQuoteBoard();
  }
  function quoteKey(symbol) { return String(symbol).replace("-USD", "").toLowerCase(); }
  function quoteAge(q) {
    if (!q.lastAt) return "WAITING FOR FEED";
    const age = Math.max(0, Math.floor((Date.now() - q.lastAt) / 1000));
    return age < 5 ? "LIVE · JUST UPDATED" : age < 60 ? `LIVE · ${age}s AGO` : age < 180 ? `QUIET · ${age}s` : `STALE · ${Math.floor(age / 60)}m`;
  }
  function renderQuoteBoard() {
    for (const symbol of ALLOWED) {
      const q = state.quotes[symbol], key = quoteKey(symbol);
      if (!q) continue;
      const put = (suffix, value) => { const el = $(`quote-${suffix}-${key}`); if (el) el.textContent = value; };
      put("price", Number.isFinite(q.price) ? `${formatMarketPrice(q.price)} ${symbol === "XAUT-USD" ? "USD" : "USDT"}` : "WAITING FOR PRICE");
      put("bid", Number.isFinite(q.bid) ? formatMarketPrice(q.bid) : "—");
      put("ask", Number.isFinite(q.ask) ? formatMarketPrice(q.ask) : "—");
      put("spread", Number.isFinite(q.spread) ? formatMarketPrice(q.spread) : "—");
      put("volume", `${q.volume.toLocaleString(undefined, { maximumFractionDigits: 6 })} ${symbol === "XAUT-USD" ? "XAUT" : "XAGX"}`);
      put("time", `${q.kind || "STREAM"} · ${q.venue || "VENUE"} · ${quoteAge(q)}`);
    }
  }
  function updateQuoteLine(price) {
    if (!state.candles || !Number.isFinite(price)) return;
    if (state.quoteLine?.applyOptions) { state.quoteLine.applyOptions({ price }); return; }
    if (state.quoteLine) state.candles.removePriceLine(state.quoteLine);
    state.quoteLine = state.candles.createPriceLine({ price, color: "#ffc45c", lineWidth: 2, lineStyle: 2, axisLabelVisible: true, title: "LIVE MID" });
  }
  function restoreSocketLabel() {
    if (["Kraken Spot", "XT Spot"].every(name => state.sources[name] === "connected")) setSocket("LIVE - KRAKEN + XT", "ok");
  }
  function atr(bars, n = 14) {
    if (bars.length < n + 1) return NaN;
    const values = [];
    for (let i = Math.max(1, bars.length - n); i < bars.length; i++) {
      const b = bars[i], prev = bars[i - 1].close;
      values.push(Math.max(b.high - b.low, Math.abs(b.high - prev), Math.abs(b.low - prev)));
    }
    return values.length === n ? values.reduce((a, b) => a + b, 0) / n : NaN;
  }
  function zoned(t, zone) {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(t * 1000));
    return Object.fromEntries(parts.map(p => [p.type, p.value]));
  }
  function sessionMap(bars) {
    const days = new Map();
    for (const b of bars) {
      const p = zoned(b.time, "Asia/Singapore");
      const day = days.get(p.year + p.month + p.day) || { key: p.year + p.month + p.day, date: `${p.year}-${p.month}-${p.day}`, bars: [], asian: [], london: [] };
      day.bars.push(b);
      const hour = Number(p.hour), minute = Number(p.minute), hm = hour * 60 + minute;
      if (hm >= 8 * 60 && hm < 15 * 60) day.asian.push(b);
      const london = zoned(b.time, "Europe/London"), londonMinute = Number(london.hour) * 60 + Number(london.minute);
      if (londonMinute >= 8 * 60 && londonMinute < 11 * 60) day.london.push(b);
      days.set(day.key, day);
    }
    return [...days.values()].sort((a, b) => a.key.localeCompare(b.key));
  }
  function dayLiquidity(bars, targetTime = bars.at(-1)?.time) {
    const days = sessionMap(bars);
    const target = targetTime ? zoned(targetTime, "Asia/Singapore") : null;
    const targetDate = target ? `${target.year}-${target.month}-${target.day}` : days.at(-1)?.date;
    const cur = days.find(day => day.date === targetDate) || { date: targetDate, bars: [], asian: [], london: [] };
    const prev = days.filter(day => day.date < targetDate).at(-1);
    const levels = [];
    if (prev?.bars.length) {
      levels.push({ name: "PDH", price: Math.max(...prev.bars.map(b => b.high)), side: "SHORT" });
      levels.push({ name: "PDL", price: Math.min(...prev.bars.map(b => b.low)), side: "LONG" });
    }
    if (cur.asian.length) {
      levels.push({ name: "ASIAN HIGH", price: Math.max(...cur.asian.map(b => b.high)), side: "SHORT" });
      levels.push({ name: "ASIAN LOW", price: Math.min(...cur.asian.map(b => b.low)), side: "LONG" });
    }
    if (cur.london.length) {
      levels.push({ name: "LONDON HIGH", price: Math.max(...cur.london.map(b => b.high)), side: "SHORT" });
      levels.push({ name: "LONDON LOW", price: Math.min(...cur.london.map(b => b.low)), side: "LONG" });
    }
    return { days, prev, cur, levels };
  }
  function swings(bars, left = 2, right = 2) {
    const out = [];
    for (let i = left; i < bars.length - right; i++) {
      let high = true, low = true;
      for (let j = i - left; j <= i + right; j++) if (j !== i) {
        if (bars[j].high >= bars[i].high) high = false;
        if (bars[j].low <= bars[i].low) low = false;
      }
      if (high) out.push({ i, type: "HIGH", price: bars[i].high, time: bars[i].time });
      if (low) out.push({ i, type: "LOW", price: bars[i].low, time: bars[i].time });
    }
    return out;
  }
  function closedBars(symbol = state.ticker) {
    const now = Math.floor(Date.now() / 1000);
    return (state.bars[symbol] || []).filter(b => b.time + 900 <= now);
  }
  function isExpectedMarketBreak(previous, next, symbol) {
    if (symbol !== "XAGX-USD") return false;
    const prior = zoned(previous.time, "America/New_York"), following = zoned(next.time, "America/New_York");
    const priorMinute = Number(prior.hour) * 60 + Number(prior.minute), nextMinute = Number(following.hour) * 60 + Number(following.minute);
    if (priorMinute !== 16 * 60 + 45 || nextMinute !== 18 * 60) return false;
    const priorDay = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short" }).format(new Date(previous.time * 1000));
    const nextDay = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short" }).format(new Date(next.time * 1000));
    if (["Mon", "Tue", "Wed", "Thu"].includes(priorDay)) return prior.year === following.year && prior.month === following.month && prior.day === following.day;
    return priorDay === "Fri" && nextDay === "Sun";
  }
  function barIntegrity(bars, symbol) {
    if (bars.length < 70) return { ok: false, reason: `Need 70 completed candles. Have ${bars.length}.` };
    const gaps = [];
    for (let i = 1; i < bars.length; i++) {
      const delta = bars[i].time - bars[i - 1].time;
      if (delta > 900 && bars[i].time > Date.now() / 1000 - 6 * 86400 && !isExpectedMarketBreak(bars[i - 1], bars[i], symbol)) gaps.push(delta);
    }
    if (gaps.length) return { ok: false, reason: `Recent history has ${gaps.length} unexplained candle gap(s). Strategy signals are paused until the feed is checked.` };
    return { ok: true, reason: "" };
  }
  function findPattern(mode, bars, symbol) {
    const min = mode === "SMC" ? 60 : 100, volatility = atr(bars);
    if (!Number.isFinite(volatility) || bars.length < min) return { wait: `Need ${min} completed candles for ${mode}.` };
    const end = bars.length - 1, swingsFound = swings(bars);
    const searchFrom = Math.max(35, end - 18);
    for (let si = end - 8; si >= searchFrom; si--) {
      const sweep = bars[si], prior = bars.slice(Math.max(0, si - (mode === "ICT" ? 60 : 30)), si);
      if (prior.length < 20) continue;
      const poolHi = Math.max(...prior.map(b => b.high)), poolLo = Math.min(...prior.map(b => b.low));
      const sweepLiquidity = dayLiquidity(bars.slice(0, si), sweep.time);
      let side = sweep.low < poolLo && sweep.close > poolLo ? "LONG" : sweep.high > poolHi && sweep.close < poolHi ? "SHORT" : null;
      let sweptLevel = side === "LONG" ? poolLo : poolHi, sweptName = side ? "RECENT SWING POOL" : "";
      if (mode === "ICT") {
        const matching = sweepLiquidity.levels.filter(x => x.side === "LONG" ? sweep.low < x.price && sweep.close > x.price : sweep.high > x.price && sweep.close < x.price);
        if (!matching.length) continue;
        side = matching[0].side;
        sweptLevel = matching[0].price;
        sweptName = matching[0].name;
      }
      if (!side) continue;
      const sweepExtreme = side === "LONG" ? sweep.low : sweep.high;
      const pivot = swingsFound.filter(x => x.i < si && x.type === (side === "LONG" ? "HIGH" : "LOW")).at(-1);
      if (!pivot) continue;
      for (let ci = si + 1; ci <= Math.min(end, si + 6); ci++) {
        const c = bars[ci], range = c.high - c.low, body = Math.abs(c.close - c.open), directionalBody = side === "LONG" ? c.close - c.open : c.open - c.close;
        const bodyAtr = directionalBody / volatility, bodyFrac = body / Math.max(range, 1e-12);
        const minBody = mode === "ICT" ? 1.3 : mode === "KRM" ? 1.2 : 1.0;
        const minFrac = mode === "ICT" ? 0.65 : 0.50;
        if (bodyAtr < minBody || bodyFrac < minFrac || directionalBody <= 0) continue;
        const gap = side === "LONG" ? c.low - bars[ci - 2].high : bars[ci - 2].low - c.high;
        const minGap = mode === "ICT" ? 0.25 * volatility : mode === "KRM" ? 0.10 * volatility : 0.05 * volatility;
        if (gap < minGap) continue;
        const broke = side === "LONG" ? c.close > pivot.price : c.close < pivot.price;
        if (!broke) continue;
        if (mode === "ICT") {
          const ny = zoned(c.time, "America/New_York"), london = zoned(c.time, "Europe/London");
          const nyMinute = Number(ny.hour) * 60 + Number(ny.minute), lonMinute = Number(london.hour) * 60 + Number(london.minute);
          const sweepNY = zoned(sweep.time, "America/New_York"), sweepLondon = zoned(sweep.time, "Europe/London");
          const sweepNYMinute = Number(sweepNY.hour) * 60 + Number(sweepNY.minute), sweepLondonMinute = Number(sweepLondon.hour) * 60 + Number(sweepLondon.minute);
          const confirmActive = (nyMinute >= 510 && nyMinute < 690) || (lonMinute >= 480 && lonMinute < 660);
          const sweepActive = (sweepNYMinute >= 510 && sweepNYMinute < 690) || (sweepLondonMinute >= 480 && sweepLondonMinute < 660);
          if (!confirmActive || !sweepActive) return { wait: "ICT sweep and displacement must both occur in the London or New York kill zone." };
        }
        const targetLiquidity = dayLiquidity(bars.slice(0, ci), c.time);
        const fvg = side === "LONG" ? { low: bars[ci - 2].high, high: c.low } : { low: c.high, high: bars[ci - 2].low };
        const entry = (fvg.low + fvg.high) / 2;
        const buffer = volatility * (symbol === "XAGX-USD" ? 0.3 : 0.2) + (symbol === "XAUT-USD" ? state.spread || 0 : 0);
        const stop = side === "LONG" ? sweepExtreme - buffer : sweepExtreme + buffer;
        const direction = side === "LONG" ? 1 : -1;
        const external = swings(bars.slice(Math.max(0, ci - 120), ci));
        const targetCandidates = external.filter(x => x.type === (side === "LONG" ? "HIGH" : "LOW") && (side === "LONG" ? x.price > entry : x.price < entry)).map(x => x.price);
        if (mode === "ICT" || mode === "KRM") targetCandidates.push(...targetLiquidity.levels.filter(x => x.side === (side === "LONG" ? "SHORT" : "LONG") && (side === "LONG" ? x.price > entry : x.price < entry)).map(x => x.price));
        const liquidityTarget = side === "LONG" ? Math.min(...targetCandidates, Infinity) : Math.max(...targetCandidates, -Infinity);
        const risk = Math.abs(entry - stop);
        const targetR = Number.isFinite(liquidityTarget) && risk > 0 ? direction * (liquidityTarget - entry) / risk : 0;
        const minR = mode === "KRM" ? 3 : mode === "ICT" ? 3.5 : mode === "SMC" ? 1.5 : 0;
        if (mode !== "SMC" && mode !== "ICT" && mode !== "KRM") continue;
        if (mode === "KRM" && targetR < 3) return { wait: `KRM filtered. Opposing liquidity offers ${targetR.toFixed(2)}R, below 3R.` };
        if (mode === "ICT" && targetR < 3.5) return { wait: `ICT filtered. External liquidity offers ${targetR.toFixed(2)}R, below 3.5R.` };
        if (mode === "SMC" && targetR < minR) return { wait: `SMC filtered. The opposing swing offers less than ${minR}R.` };
        let tp1, tp2;
        if (mode === "ICT") { tp1 = entry + direction * Math.min(risk * 2, targetR * risk * 0.55); tp2 = liquidityTarget; }
        else if (mode === "KRM") { tp1 = entry + direction * Math.min(risk * 2, targetR * risk * 0.65); tp2 = liquidityTarget; }
        else { tp1 = entry + direction * risk; tp2 = liquidityTarget; }
        const smt = mode === "ICT" ? "SMT unavailable: token-pair correlation and synchronized divergence are not validated." : "Not applicable.";
        const checks = [
          `${sweptName} swept and reclaimed at ${fmt(sweptLevel)}`,
          `Structure shift above/below confirmed swing ${fmt(pivot.price)}`,
          `Body ${bodyAtr.toFixed(2)} ATR, body/range ${bodyFrac.toFixed(2)}, FVG ${fmt(gap)}`,
          `Entry is the FVG midpoint. ATR buffer is ${symbol === "XAGX-USD" ? "0.3" : "0.2"} plus available spread.`,
          mode === "ICT" ? smt : `${mode} rule set applied independently.`
        ];
        return { id: `${symbol}|${mode}|${c.time}`, mode, symbol, side, state: "PENDING ENTRY", entry, stop, tp1, tp2, targetR, confirmTime: c.time, confirmIndex: ci, expiresAfter: 6, note: mode === "KRM" ? "KRM reversal: sweep, MSS, displacement and FVG midpoint." : mode === "ICT" ? `ICT liquidity reversal in an active kill zone. ${smt}` : "SMC structure reversal with confirmed swing break and imbalance.", reasons: checks, levels: targetLiquidity.levels, invalidation: sweepExtreme, currency: state.metadata[symbol]?.currency || "USD" };
      }
    }
    return { wait: mode === "ICT" ? "Waiting for PDH, PDL or Asian liquidity sweep in a kill zone." : "Waiting for sweep, confirmed structure shift, directional body displacement and FVG." };
  }
  function orbSetup(bars, symbol) {
    if (bars.length < 20) return { wait: "Need recent candles to build the New York opening range." };
    const byDate = new Map();
    for (const b of bars) { const p = zoned(b.time, "America/New_York"), key = `${p.year}-${p.month}-${p.day}`; if (!byDate.has(key)) byDate.set(key, []); byDate.get(key).push({ ...b, ...p }); }
    const dates = [...byDate.keys()].sort(), day = byDate.get(dates.at(-1)) || [];
    const dateParts = dates.at(-1)?.split("-").map(Number) || [];
    const weekday = dateParts.length ? new Date(Date.UTC(dateParts[0], dateParts[1] - 1, dateParts[2])).getUTCDay() : 0;
    if (weekday === 0 || weekday === 6) return { wait: "ORB waits for a weekday New York session." };
    const openBar = day.find(b => b.hour === "09" && b.minute === "30");
    if (!openBar) return { wait: "Waiting for the 09:30-09:45 New York opening candle." };
    const completedRange = day.filter(b => b.time === openBar.time);
    if (!completedRange.length || bars.at(-1).time < openBar.time + 900) return { wait: "Waiting for the 09:30-09:45 New York opening candle to close." };
    const orHigh = Math.max(...completedRange.map(b => b.high)), orLow = Math.min(...completedRange.map(b => b.low));
    const current = day.filter(b => b.time > openBar.time).at(-1);
    if (!current) return { wait: `Opening range formed. ORH ${fmt(orHigh)}, ORL ${fmt(orLow)}.` };
    if (current.hour > "16" || (current.hour === "16" && current.minute >= "00")) return { wait: "ORB session expired at the New York cash close." };
    const a = atr(bars), buffer = a * 0.1;
    const width = orHigh - orLow;
    if (!Number.isFinite(a) || width < a * 0.3 || width > a * 2.0) return { wait: "Opening range filtered by the 0.3-2.0 ATR width rule." };
    const side = current.close > orHigh + buffer ? "LONG" : current.close < orLow - buffer ? "SHORT" : null;
    if (!side) return { wait: `ORB armed. ORH ${fmt(orHigh)}, ORL ${fmt(orLow)}. Waiting for a buffered close.` };
    const entry = current.close, stop = side === "LONG" ? orLow : orHigh, direction = side === "LONG" ? 1 : -1, risk = Math.abs(entry - stop);
    const id = `${symbol}|ORB|${dates.at(-1)}|${side}`;
    return { id, mode: "ORB", symbol, side, state: "PENDING ENTRY", entry, stop, tp1: entry + direction * risk, tp2: entry + direction * risk * 2, targetR: 2, confirmTime: current.time, confirmIndex: bars.findIndex(b => b.time === current.time), expiresAfter: 26, note: "New York 15-minute opening range breakout with a 0.1 ATR buffer.", reasons: [`ORH ${fmt(orHigh)}, ORL ${fmt(orLow)}, width ${fmt(width)}.`, `Breakout close cleared the range by ${fmt(buffer)}.`, "Targets are 1R and 2R. Stop is at the opposite opening-range edge.", "NY timing is a research window for this 24/7 token market."], currency: state.metadata[symbol]?.currency || "USD" };
  }
  function lifecycle(plan, bars) {
    if (!plan?.id || !Number.isFinite(plan.confirmIndex)) return plan;
    const later = bars.slice(plan.confirmIndex + 1);
    let status = "PENDING ENTRY", filled = false, tp1Hit = false, stateAt = plan.confirmTime;
    for (const b of later) {
      const long = plan.side === "LONG", hitEntry = long ? b.low <= plan.entry : b.high >= plan.entry;
      const hitStop = long ? b.low <= plan.stop : b.high >= plan.stop;
      const hitTp1 = long ? b.high >= plan.tp1 : b.low <= plan.tp1;
      const hitTp2 = long ? b.high >= plan.tp2 : b.low <= plan.tp2;
      if (!filled && hitEntry && (hitStop || hitTp1 || hitTp2)) return { ...plan, state: "AMBIGUOUS BAR", note: "Entry and an exit level were both inside one candle. Tick order is unavailable, so outcome is ambiguous." };
      if (!filled && hitEntry) { filled = true; status = "ENTRY TOUCHED"; stateAt = b.time; }
      if (!filled && !hitEntry && hitStop) return { ...plan, state: "INVALIDATED", stateAt: b.time };
      if (filled) {
        if (hitStop && (hitTp1 || hitTp2)) return { ...plan, state: "AMBIGUOUS BAR", note: "Stop and target were inside the same candle. Tick order is unavailable." };
        if (hitStop) return { ...plan, state: "SL HIT", stateAt: b.time };
        if (hitTp2) return { ...plan, state: "TP2 HIT", stateAt: b.time, rResult: plan.targetR };
        if (hitTp1) { tp1Hit = true; status = "TP1 HIT"; stateAt = b.time; }
      }
      if (b.time > plan.confirmTime + plan.expiresAfter * 900) {
        if (!filled) return { ...plan, state: "EXPIRED", stateAt: b.time };
        const direction = plan.side === "LONG" ? 1 : -1;
        return { ...plan, state: "TIME EXIT", stateAt: b.time, rResult: direction * (b.close - plan.entry) / Math.abs(plan.entry - plan.stop) };
      }
    }
    if (bars.at(-1)?.time > plan.confirmTime + plan.expiresAfter * 900) {
      const last = bars.at(-1);
      if (!filled) return { ...plan, state: "EXPIRED", stateAt: last.time };
      const direction = plan.side === "LONG" ? 1 : -1;
      return { ...plan, state: "TIME EXIT", stateAt: last.time, rResult: direction * (last.close - plan.entry) / Math.abs(plan.entry - plan.stop) };
    }
    return { ...plan, state: tp1Hit ? "TP1 HIT" : status, stateAt };
  }
  function isTerminal(s) { return ["TP2 HIT", "SL HIT", "INVALIDATED", "EXPIRED", "AMBIGUOUS BAR", "TIME EXIT"].includes(s?.state); }
  function recordPlan(plan) {
    if (!plan?.id) return;
    const existing = state.journal.find(x => x.id === plan.id);
    if (!existing) state.journal.push({ ...plan, createdAt: Date.now(), updatedAt: Date.now(), status: plan.state });
    else { Object.assign(existing, plan, { updatedAt: Date.now(), status: plan.state }); }
    state.journal = state.journal.slice(-1000);
    saveJournal();
  }
  function validateSignal(p) {
    if (!p || !p.side || ![p.entry,p.stop,p.tp1,p.tp2].every(Number.isFinite)) return false;
    return p.side === "LONG" ? p.stop < p.entry && p.entry < p.tp1 && p.tp1 <= p.tp2 : p.stop > p.entry && p.entry > p.tp1 && p.tp1 >= p.tp2;
  }
  function renderReasons(items) {
    const root = $("signalReasons"); if (!root) return;
    root.replaceChildren();
    for (const item of items || []) { const li = document.createElement("li"); li.textContent = escapeText(item); root.append(li); }
  }
  function renderSignal(mode, plan, tickFresh = false) {
    const key = mode.toLowerCase(), card = $(`signalCard-${mode}`);
    if (!card) return;
    card.className = `signal-card strategy-result-card ${plan?.side?.toLowerCase() || ""} mode-${key}`;
    const shown = plan && validateSignal(plan) ? plan : null;
    $(`signalState-${mode}`).textContent = plan?.state || "NO SETUP";
    $(`signalTitle-${mode}`).textContent = shown ? `${shown.side} | ${shown.state}` : plan?.title || (plan?.state === "REJECTED" ? "SETUP REJECTED" : "WAITING");
    $(`signalNote-${mode}`).textContent = shown ? plan.note : plan?.wait || plan?.note || "No valid setup is active.";
    const fields = shown ? [["ENTRY", shown.entry],["STOP LOSS",shown.stop],["TARGET 1",shown.tp1],["TARGET 2",shown.tp2],["RISK / REWARD",`${Math.abs((shown.tp2-shown.entry)/(shown.entry-shown.stop)).toFixed(2)}R`],["VALID UNTIL",new Date((shown.confirmTime+shown.expiresAfter*900)*1000).toLocaleTimeString()]] : [];
    const levels = $(`signalLevels-${mode}`); levels.replaceChildren();
    for (const [label,value] of fields) { const box=document.createElement("div"), title=document.createElement("span"), text=document.createElement("strong");box.className="level";title.textContent=label;text.textContent=typeof value==="number"?fmt(value):String(value);box.append(title,text);levels.append(box); }
    const reasons = $(`signalReasons-${mode}`); reasons.replaceChildren();
    for (const item of plan?.reasons || []) { const li=document.createElement("li");li.textContent=escapeText(item);reasons.append(li); }
    const developing = state.developingPlans[mode], developingEl = $(`signalDeveloping-${mode}`);
    if (developingEl) developingEl.textContent = developing?.id ? `${developing.side} SETUP DEVELOPING · CONFIRMATION PENDING` : "NO DEVELOPING SETUP";
    updateStrategyHeartbeat(mode);
    const signalKey = shown ? `${shown.id}|${shown.state}` : "";
    state.lastSignal ||= {};
    if (tickFresh && signalKey && signalKey !== state.lastSignal[mode] && !matchMedia("(prefers-reduced-motion: reduce)").matches) { card.classList.add("flash");setTimeout(()=>card.classList.remove("flash"),1200); }
    state.lastSignal[mode] = signalKey;
  }
  function evaluateMode(mode, bars, symbol) {
    const integrity = barIntegrity(bars, symbol);
    if (!state.connected) return { state: "CONNECTING", wait: "Connecting to the selected asset feed." };
    if (!integrity.ok) return { state: "DATA CHECK", wait: integrity.reason };
    if (!state.lastTickAt) return { state: "WAITING FOR TRADE", wait: "History loaded. Waiting for the first live exchange trade before evaluating this strategy." };
    if (Date.now() - state.lastTickAt > 180000) return { state: "STALE", wait: "No recent exchange price. Signals are suppressed until the feed is current." };
    const candidate = mode === "ORB" ? orbSetup(bars, symbol) : findPattern(mode, bars, symbol);
    if (!candidate?.id) return { state: candidate?.wait?.includes("filtered") ? "FILTERED" : "WAITING", wait: candidate?.wait || "No setup." };
    return lifecycle(candidate, bars);
  }
  function calculateAll(tickFresh = false) {
    const symbol = state.ticker, bars = closedBars(symbol);
    if (!ALLOWED.has(symbol)) return;
    for (const mode of MODES) {
      const stats = state.strategyStats[mode]; stats.evaluations++; stats.lastEvaluationAt = Date.now();
      const previous = state.plans[mode], next = evaluateMode(mode, bars, symbol);
      state.plans[mode] = next;
      if (!next.id) delete state.livePlanStates[mode];
      else if (state.livePlanStates[mode]?.id !== next.id) state.livePlanStates[mode] = { id: next.id, state: next.state };
      else if (next.state !== "PENDING ENTRY" && next.state !== previous?.state) state.livePlanStates[mode].state = next.state;
      if (next.id) recordPlan(next);
      if (previous?.id && previous.id !== next.id && !isTerminal(previous)) recordPlan({ ...previous, state: "SUPERSEDED", updatedAt: Date.now() });
      renderSignal(mode, next, tickFresh);
    }
    renderMonitor();
    renderSessionLevels(bars);
  }
  function calculateDevelopingAll() {
    const symbol = state.ticker, liveBars = state.bars[symbol] || [], currentBar = liveBars.at(-1);
    state.developingDirty = false;
    for (const mode of MODES) {
      const next = state.plans[mode];
      let developing = null;
      if (currentBar && currentBar.time + 900 > Date.now() / 1000 && !["DATA CHECK", "STALE", "CONNECTING", "WAITING FOR TRADE"].includes(next?.state)) {
        const candidate = mode === "ORB" ? orbSetup(liveBars, symbol) : findPattern(mode, liveBars, symbol);
        if (candidate?.id && candidate.id !== next?.id) developing = candidate;
      }
      state.developingPlans[mode] = developing;
      const stats = state.strategyStats[mode]; stats.evaluations++; stats.lastEvaluationAt = Date.now();
      const el = $(`signalDeveloping-${mode}`);
      if (el) el.textContent = developing?.id ? `${developing.side} SETUP DEVELOPING | CONFIRMATION PENDING` : "NO DEVELOPING SETUP";
      updateStrategyHeartbeat(mode);
    }
  }
  function updateLiveStrategyMonitor(symbol, price) {
    if (symbol !== state.ticker || !Number.isFinite(price)) return;
    const now = Date.now();
    for (const mode of MODES) {
      const stats = state.strategyStats[mode], plan = state.plans[mode];
      stats.priceChecks++; stats.lastPriceAt = now;
      const live = $(`signalLive-${mode}`); if (!live) continue;
      let message = `LIVE ${fmt(price)} | MONITORING FOR SETUP`;
      if (!plan?.id && state.developingPlans[mode]?.id) {
        const developing = state.developingPlans[mode];
        message = `LIVE ${fmt(price)} | ${developing.side} SETUP DEVELOPING | CONFIRMATION AT BAR CLOSE`;
      }
      if (plan?.id && validateSignal(plan)) {
        const entryGap = Math.abs((price - plan.entry) / plan.entry) * 100;
        const long = plan.side === "LONG";
        const entryReached = long ? price <= plan.entry : price >= plan.entry;
        const stopReached = long ? price <= plan.stop : price >= plan.stop;
        const tp1Reached = long ? price >= plan.tp1 : price <= plan.tp1;
        const tp2Reached = long ? price >= plan.tp2 : price <= plan.tp2;
        const tracker = state.livePlanStates[mode] || (state.livePlanStates[mode] = { id: plan.id, state: plan.state });
        const terminal = ["SL HIT", "TP2 HIT", "INVALIDATED", "EXPIRED", "TIME EXIT", "AMBIGUOUS BAR"];
        if (terminal.includes(plan.state)) tracker.state = plan.state;
        else if (tracker.state === "PENDING ENTRY" && entryReached) tracker.state = "ENTRY LEVEL REACHED";
        else if (tracker.state !== "PENDING ENTRY" && stopReached) tracker.state = "STOP LEVEL REACHED";
        else if (tracker.state !== "PENDING ENTRY" && tp2Reached) tracker.state = "TARGET 2 REACHED";
        else if (tracker.state !== "PENDING ENTRY" && tp1Reached) tracker.state = "TARGET 1 REACHED";
        if (terminal.includes(tracker.state)) message = `LIVE ${fmt(price)} | ${tracker.state}`;
        else if (tracker.state === "PENDING ENTRY") message = `LIVE ${fmt(price)} | ENTRY ${entryGap.toFixed(3)}% AWAY`;
        else if (tracker.state === "ENTRY LEVEL REACHED") message = `LIVE ${fmt(price)} | ENTRY REACHED | INTRABAR CHECK`;
        else if (tracker.state === "STOP LEVEL REACHED") message = `LIVE ${fmt(price)} | STOP LEVEL REACHED | INTRABAR CHECK`;
        else if (tracker.state === "TARGET 2 REACHED") message = `LIVE ${fmt(price)} | TARGET 2 REACHED | INTRABAR CHECK`;
        else if (tracker.state === "TARGET 1 REACHED") message = `LIVE ${fmt(price)} | TARGET 1 REACHED | INTRABAR CHECK`;
        else message = `LIVE ${fmt(price)} | ${tracker.state} | STOP ${Math.abs((price-plan.stop)/price*100).toFixed(3)}% | TP1 ${Math.abs((plan.tp1-price)/price*100).toFixed(3)}%`;
      }
      live.textContent = message;
      updateStrategyHeartbeat(mode);
    }
  }
  function updateStrategyHeartbeat(mode) {
    const el = $(`signalHeartbeat-${mode}`), stats = state.strategyStats[mode];
    if (!el || !stats) return;
    const ago = stamp => stamp ? `${Math.max(0, Math.floor((Date.now() - stamp) / 1000))}s ago` : "waiting";
    el.textContent = `CALC ${stats.evaluations} | LAST EVAL ${ago(stats.lastEvaluationAt)} | PRICE CHECKS ${stats.priceChecks} | LAST PRICE ${ago(stats.lastPriceAt)}`;
  }
  function updateAllHeartbeats() { for (const mode of MODES) updateStrategyHeartbeat(mode); }
  function renderMonitor() {
    const body = $("strategyMonitorBody"); if (!body) return;
    body.replaceChildren();
    for (const mode of MODES) {
      const plan = state.plans[mode] || { state: "SCANNING", wait: "Waiting for the shared scan." };
      const row = document.createElement("tr");
      for (const text of [mode, plan.state, plan.side || "-", plan.entry ? fmt(plan.entry) : plan.wait || "-"]) { const td=document.createElement("td");td.textContent=text;row.append(td); }
      body.append(row);
    }
  }
  function renderSessionLevels(bars) {
    const root = $("sessionLevels"); if (!root) return;
    const latest = bars.at(-1), signature = `${state.ticker}|${latest?.time || 0}|${bars.length}`;
    if (signature === state.sessionLevelsSignature) return;
    state.sessionLevelsSignature = signature;
    const map = dayLiquidity(bars);
    root.textContent = [...map.levels, ...(map.prev?.bars?.length ? [{name:"PDL/PDH",price:`${fmt(Math.min(...map.prev.bars.map(b=>b.low)))} / ${fmt(Math.max(...map.prev.bars.map(b=>b.high)))}`} ] : [])].map(x=>`${x.name} ${typeof x.price === "number" ? fmt(x.price) : x.price}`).join(" | ") || "Session levels build as data arrives.";
  }
  function initChart() {
    if(state.chart||!window.LightweightCharts)return;
    const L=window.LightweightCharts,el=$("liveChart");
    state.chart=L.createChart(el,{layout:{background:{type:"solid",color:"#0b121d"},textColor:"#aab9ca",fontFamily:"ui-monospace,monospace"},grid:{vertLines:{color:"#172638"},horzLines:{color:"#172638"}},rightPriceScale:{borderColor:"#26384c"},timeScale:{borderColor:"#26384c",timeVisible:true,secondsVisible:false},crosshair:{mode:L.CrosshairMode.Normal},width:el.clientWidth,height:el.clientHeight});
    state.candles=state.chart.addSeries(L.CandlestickSeries,{upColor:"#00e5a0",downColor:"#ff526d",borderVisible:false,wickUpColor:"#00e5a0",wickDownColor:"#ff526d"});
    new ResizeObserver(()=>{if(el.clientWidth)state.chart.applyOptions({width:el.clientWidth,height:el.clientHeight});}).observe(el);
  }
  function normalizeBars(rows) {
    const map=new Map();
    for(const b of rows||[]){if(!b||![b.time,b.open,b.high,b.low,b.close].every(Number.isFinite))continue;if(b.high<Math.max(b.open,b.close,b.low)||b.low>Math.min(b.open,b.close,b.high))continue;map.set(b.time,{...b,volume:Number(b.volume)||0});}
    return [...map.values()].sort((a,b)=>a.time-b.time);
  }
  function mergeBars(symbol,incoming) {
    state.bars[symbol]=normalizeBars([...(state.bars[symbol]||[]),...(incoming||[])]).slice(-1500);
    if(symbol===state.ticker&&state.candles)state.candles.setData(state.bars[symbol]);
  }
  function upsertCandle(m) {
    const symbol=m.symbol, bars=state.bars[symbol]||(state.bars[symbol]=[]), slot=Math.floor(m.time/900)*900;
    let last=bars.at(-1);
    if(!last||slot>last.time){
      if(last&&slot>last.time+900){state.dataGap=true;syncHistory();}
      last={time:slot,open:m.price,high:m.price,low:m.price,close:m.price,volume:0};bars.push(last);
    }else if(slot===last.time){last.high=Math.max(last.high,m.price);last.low=Math.min(last.low,m.price);last.close=m.price;if(m.kind==="trade")last.volume+=Number(m.volume)||0;}
    else return;
    while(bars.length>1500)bars.shift();
    if(symbol===state.ticker&&state.candles){try{state.candles.update(last);}catch{state.candles.setData(bars);}}
    if(symbol===state.ticker&&m.kind==="trade")state.developingDirty=true;
  }
  async function syncHistory() {
    if(state.historySync||!state.api)return state.historySync;
    state.historySync=(async()=>{try{const r=await fetch(`${state.api}/api/v1/history`,{cache:"no-store"});const data=await r.json();if(!r.ok)throw Error(data.detail||`History HTTP ${r.status}`);for(const s of ALLOWED)mergeBars(s,data.symbols?.[s]);state.metadata=data.metadata||state.metadata;state.dataGap=false;state.developingDirty=true;calculateAll();}catch(e){setSocket("HISTORY RECOVERY FAILED","bad");}finally{state.historySync=null;}})();
    return state.historySync;
  }
  function connect() {
    if(state.stopped||!state.api)return;
    const ws=new WebSocket(state.api.replace(/^http/,"ws")+"/ws/v1/market");state.socket=ws;
    ws.onopen=()=>{const recovering=state.reconnect>0;state.connected=true;state.socketOpenedAt=Date.now();state.lastMarketMessageAt=0;state.streamStartedAt=Math.floor(Date.now()/1000);state.reconnect=0;setSocket("CONNECTING VENUES");clearInterval(state.ping);state.ping=setInterval(()=>{if(ws.readyState===1)ws.send(JSON.stringify({type:"ping"}));},20000);calculateAll();if(recovering)syncHistory();};
    ws.onmessage=e=>{
      let m;try{m=JSON.parse(e.data);}catch{return;}
      if(m.type==="ready"){state.sources={};setSocket("CONNECTING VENUES");return;}
      if(m.type==="source"){updateSources(m.source,m.status);if(Object.values(state.sources).filter(x=>x==="connected").length===2&&state.dataGap)syncHistory();return;}
      if(m.type==="quote"){
        state.lastMarketMessageAt=Date.now();
        const symbol=String(m.symbol||"").toUpperCase(), q=state.quotes[symbol];
        if(q&&Number.isFinite(Number(m.price))){q.price=Number(m.price);q.lastAt=Date.now();q.kind=String(m.exchange||"").includes("XT")?"BOOK MID":"BBO MID";q.venue=m.exchange||"VENUE";q.bid=m.bid==null?null:Number(m.bid);q.ask=m.ask==null?null:Number(m.ask);q.spread=m.spread!=null&&Number.isFinite(Number(m.spread))?Number(m.spread):null;}
        if(symbol===state.ticker){state.lastQuoteAt=Date.now();state.lastPrice=Number(m.price);state.lastMessageKind="BBO MID";state.lastMessageVenue=m.exchange||"VENUE";state.bid=m.bid==null?null:Number(m.bid);state.ask=m.ask==null?null:Number(m.ask);state.spread=Number.isFinite(m.spread)?Number(m.spread):null;updateQuoteLine(Number(m.price));updateLiveStrategyMonitor(symbol,Number(m.price));}
        restoreSocketLabel();renderQuoteBoard();
        return;
      }
      if(m.type!=="tick")return;
      const symbol=String(m.symbol||"").toUpperCase();
      if(!ALLOWED.has(symbol)||!Number.isFinite(Number(m.price))||!Number.isFinite(Number(m.time)))return;
      state.lastMarketMessageAt=Date.now();
      if(m.kind==="trade"&&state.streamStartedAt&&Number(m.time)<state.streamStartedAt)return;
      if(m.kind==="trade"){
        const q=state.quotes[symbol], bucket=Math.floor(Number(m.time)/900);
        if(q){q.lastAt=Date.now();q.kind="TRADE";q.venue=m.exchange||"VENUE";if(q.volumeBucket!==bucket){q.volumeBucket=bucket;q.volume=0;}q.volume+=Number(m.volume)||0;if(!Number.isFinite(q.bid)||!Number.isFinite(q.ask))q.price=Number(m.price);}
        if(symbol===state.ticker){
          state.lastTickAt=Date.now();state.staleEvaluationAt=0;state.currentPrice=Number(m.price);state.lastMessageKind="TRADE";state.lastMessageVenue=m.exchange||"VENUE";state.liveVolumeCurrency=symbol==="XAGX-USD"?"XAGX":"XAUT";
          if(state.liveVolumeBucket!==bucket){state.liveVolumeBucket=bucket;state.liveVolume=0;}state.liveVolume+=Number(m.volume)||0;
          if((!Number.isFinite(state.bid)||!Number.isFinite(state.ask))&&state.candles)updateQuoteLine(Number(m.price));
          updateLiveStrategyMonitor(symbol,Number(m.price));
        }
        renderQuoteBoard();restoreSocketLabel();
      }
      if(m.spread!=null&&symbol===state.ticker)state.spread=Number(m.spread);
      upsertCandle({...m,symbol,price:Number(m.price),volume:Number(m.volume)||0});
      if(symbol===state.ticker){refreshLiveClock();const bucket=Math.floor(m.time/900);if(m.kind==="trade"&&(!state.hasInitialLive||bucket>state.lastBucket)){state.hasInitialLive=true;state.lastBucket=bucket;calculateAll(true);}}
    };
    ws.onclose=()=>{if(ws!==state.socket)return;clearInterval(state.ping);state.connected=false;state.lastTickAt=0;state.hasInitialLive=false;setSocket("RECONNECTING","bad");calculateAll();if(!state.stopped){const delay=Math.min(30000,1500*2**state.reconnect++);setTimeout(()=>{if(!state.stopped)connect();},delay);}};
    ws.onerror=()=>setSocket("CONNECTION ERROR","bad");
  }
  async function start(ticker = $("marketSymbol")?.value) {
    const button = $("scanStrategy");
    if (!ticker || button?.disabled) return;
    if (button) { button.disabled = true; button.textContent = "LOADING SHARED FEED..."; }
    state.stopped=true;const old=state.socket;state.socket=null;if(old)old.close();clearInterval(state.ping);state.connected=false;state.stopped=false;
    state.ticker=ticker.toUpperCase();state.mode=null;state.bars={};state.plans={};state.livePlanStates={};state.developingPlans={};state.developingDirty=false;state.staleEvaluationAt=0;state.sessionLevelsSignature="";state.strategyStats=Object.fromEntries(MODES.map(mode=>[mode,{evaluations:0,priceChecks:0,lastEvaluationAt:0,lastPriceAt:0}]));state.sources={};state.lastTickAt=0;state.lastQuoteAt=0;state.lastMarketMessageAt=0;state.socketOpenedAt=0;state.spread=null;state.bid=null;state.ask=null;state.liveVolume=0;state.liveVolumeBucket=null;state.liveVolumeCurrency=state.ticker==="XAGX-USD"?"XAGX":"XAUT";state.streamStartedAt=0;state.lastMessageKind="";state.lastMessageVenue="";state.dataGap=false;state.hasInitialLive=false;renderQuoteBoard();refreshLiveClock();
    if($("chartInstrument"))$("chartInstrument").textContent=state.ticker;
    if($("strategyAssetLabel"))$("strategyAssetLabel").textContent=`${state.ticker} / FOUR MODELS`;
    if(state.quoteLine&&state.candles){state.candles.removePriceLine(state.quoteLine);state.quoteLine=null;}
    if(state.staleTimer)clearInterval(state.staleTimer);if(state.liveClockTimer)clearInterval(state.liveClockTimer);if(state.strategyTimer)clearInterval(state.strategyTimer);
    state.liveClockTimer=setInterval(refreshLiveClock,1000);
    state.strategyTimer=setInterval(()=>{if(state.connected&&ALLOWED.has(state.ticker)&&state.developingDirty)calculateDevelopingAll();updateAllHeartbeats();},5000);
    state.staleTimer=setInterval(()=>{if(!state.connected)return;const last=state.lastMarketMessageAt||state.socketOpenedAt;if(last&&Date.now()-last>30000)setSocket("NO MARKET UPDATES","bad");else if(state.lastTickAt&&Date.now()-state.lastTickAt>180000&&Date.now()-state.staleEvaluationAt>60000){state.staleEvaluationAt=Date.now();calculateAll();}else restoreSocketLabel();},10000);
    initChart();
    if(!ALLOWED.has(state.ticker)){if(state.candles)state.candles.setData([]);for(const mode of MODES)renderSignal(mode,{state:"SYMBOL REQUIRED",wait:"Choose XAUT-USD or XAGX-USD for strategy calculations."});if(button){button.disabled=false;button.textContent="SCAN ALL 4 STRATEGIES";}return;}
    const param=new URLSearchParams(location.search).get("api"),hf=window.huggingface?.variables?.ANALYZER_API_URL;
    state.api=(hf||param||API_DEFAULT).replace(/\/$/,"");setSocket("LOADING HISTORY");
    try{
      const r=await fetch(`${state.api}/api/v1/history`,{cache:"no-store"}),data=await r.json();
      if(!r.ok)throw Error(typeof data.detail==="string"?data.detail:`History HTTP ${r.status}`);
      state.metadata=data.metadata||{};for(const symbol of ALLOWED)state.bars[symbol]=normalizeBars(data.symbols?.[symbol]);
      if(!state.bars[state.ticker]?.length){setSocket("HISTORY DEGRADED","bad");for(const mode of MODES)renderSignal(mode,{state:"DATA RECOVERY",wait:data.errors?.[state.ticker]||`No initial history for ${state.ticker}.`});connect();return;}
      if(state.candles)state.candles.setData(state.bars[state.ticker]);state.lastBucket=Math.floor(Date.now()/900);calculateAll();connect();
    }catch(e){setSocket("HISTORY ERROR","bad");for(const mode of MODES)renderSignal(mode,{state:"OFFLINE",wait:e.message});}
    finally{if(button){button.disabled=false;button.textContent="SCAN ALL 4 STRATEGIES";}}
  }
  function renderPerformance() {
    const body=$("strategyJournalBody");if(!body)return;
    const rows=MODES.map(mode=>{const items=state.journal.filter(x=>x.mode===mode),resolved=items.filter(x=>["TP2 HIT","SL HIT","TIME EXIT"].includes(x.status)),wins=resolved.filter(x=>x.status==="TP2 HIT").length,avg=resolved.length?resolved.reduce((s,x)=>s+(x.status==="TP2 HIT"?Number(x.rResult)||0:x.status==="SL HIT"?-1:Number(x.rResult)||0),0)/resolved.length:NaN;return {mode,signals:items.length,resolved:resolved.length,win:resolved.length?`${(wins/resolved.length*100).toFixed(1)}%`:"-",avg:Number.isFinite(avg)?`${avg.toFixed(2)}R`:"-"};});
    body.replaceChildren();for(const x of rows){const tr=document.createElement("tr");for(const v of [x.mode,x.signals,x.resolved,x.win,x.avg]){const td=document.createElement("td");td.textContent=String(v);tr.append(td);}body.append(tr);}
    const journal=$("journalRows");if(journal){journal.replaceChildren();for(const x of state.journal.slice(-100).reverse()){const tr=document.createElement("tr");for(const v of [new Date(x.createdAt).toLocaleString(),x.symbol,x.mode,x.side,x.state,fmt(x.entry),fmt(x.stop),fmt(x.tp1),fmt(x.tp2)]){const td=document.createElement("td");td.textContent=String(v);tr.append(td);}journal.append(tr);}}
  }
  window.StrategyTerminal={start,calculate:calculateAll,renderPerformance};
  $("scanStrategy")?.addEventListener("click",()=>start($("marketSymbol").value));
  document.querySelectorAll("[data-terminal-tab]").forEach(btn=>btn.addEventListener("click",()=>{document.querySelectorAll("[data-terminal-tab]").forEach(x=>x.classList.toggle("active",x===btn));document.querySelectorAll("[data-terminal-panel]").forEach(x=>x.hidden=x.dataset.terminalPanel!==btn.dataset.terminalTab);if(btn.dataset.terminalTab==="performance"){renderPerformance();window.renderRangePerformance?.();}}));
})();
