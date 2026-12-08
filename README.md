# RawCharting

> **Lightweight, minimalist TradingView alternative—100% free. Includes AI chart analysis, bar/candle replay, backtesting, and all pro charting tools.**

**RawCharting** is a free, minimalist, lightweight TradingView alternative featuring built-in AI, candle & bar replay, and all pro charting tools unlocked. Built as a fast local Windows desktop web app powered by `@luxalgo/vela`, RawCharting connects directly to your running **MetaTrader 5 (MT5)** terminal for real-time market data, multi-timeframe technical analysis, strategy backtesting, market news, and Gemini AI chart analysis—with zero subscription paywalls.

---

## Why Choose RawCharting?

Most trading platforms lock candle replay, multiple indicators, multi-timeframe layouts, or custom scripts behind expensive monthly plans. **RawCharting** gives traders a clean, distraction-free charting workspace where everything runs locally on your PC:

- **100% Free & Open Source** — All pro charting tools unlocked with no subscription tiers or feature limits.
- **Minimalist & Lightweight** — Fast desktop charting UI with Light and Dark themes, custom timezones, and responsive layout controls.
- **Free Candle & Bar Replay + Backtesting** — Replay historical price action on any symbol and timeframe (`1m` to `1W`) from `0.5x` to `100x` speed with sub-timeframe intrabar ticks and simulated trade execution.
- **Built-in Gemini AI Chart Analysis** — Ask the integrated AI copilot to inspect chart snapshots, mark support/resistance zones, draw trendlines or Fibonacci retracements, write Pine Script indicators, and review market news.
- **Direct MetaTrader 5 (MT5) Live Feed** — Stream live broker quotes and deep candle history directly from any MT5 broker terminal without storing passwords or installing Expert Advisors.

---

## Key Features of RawCharting

### Pro Charting & Technical Analysis
- **10 Chart Styles**: Candles, Hollow Candles, Bars, Line, Line with Markers, Step Line, Area, Baseline, Columns, and Heikin Ashi.
- **8 Timeframes**: `1m`, `5m`, `15m`, `30m`, `1h`, `4h`, `1D`, and `1W` with progressive candle loading and deep history pagination.
- **Built-in Technical Indicators & Pine Script (v5 / v6)**: Full catalog of Moving Averages, Bollinger/Keltner/Donchian Channels, Supertrend, RSI, Stochastic, MACD, Ichimoku Cloud, Volume Profile (VPVR), VWAP, ATR, Pivot Points, and symbol correlation—plus a built-in **Pine Script v5 / v6** editor running on parallel worker threads.
- **Complete Drawing Toolkit**: Horizontal Lines, Vertical Lines, Horizontal Rays, Trendlines, Rays, Extended Lines, Supply/Demand Boxes, Fibonacci Retracements, Parallel Channels, Text, Callouts, Arrows, and Date & Price Ranges—with persistent per-symbol storage and undo/redo (`Ctrl+Z` / `Ctrl+Y`).
- **Custom Timezones & Broker Exchange Clock**: Switch seamlessly between broker server time, UTC, local timezones, or custom UTC offsets.

### Candle & Bar Replay + Backtesting Simulator
- **Historical Bar Replay**: Click any candle to jump back in time, rewind/step forward bar-by-bar, or play at `0.5x`–`100x` speed with deterministic intrabar tick synthesis.
- **Interactive Backtesting & Paper Trading**: Place BUY/SELL simulated orders directly on the chart in **Replay** or **Live Demo** mode using real broker symbol specifications (contract size, tick value, spread, swaps, leverage, and P&L in USD and pips).
- **Drag-and-Drop SL / TP on Chart**: Grab entry, Stop Loss, or Take Profit lines directly on the chart canvas to adjust risk levels with live pip and dollar impact readouts.

### Built-in Gemini AI Chart Copilot
- **Visual Chart Analysis**: Uses Google Gemini models (`Gemini 4 Hydrogen`, `Gemini 4 Neon`, `Gemini 3.8 Flash`, `Gemini 3.5 Flash-Lite` with configurable thinking levels) using your own Google AI Studio API key.
- **Autonomous Chart Control**: Switch markets, capture chart snapshots, place and update chart drawings at exact candle timestamps and prices, create Pine Script indicators, control Candle Replay, and organize your watchlist.
- **Reusable Gemini Skills**: Save custom trading playbooks (`SKILL.md` prompts) and invoke them anytime (e.g., `@YourSkillName on XAUUSD 4h`).

### Watchlist, Multi-Terminal MT5 & Market News
- **Advanced Watchlist**: Drag-and-drop symbol reordering, custom sections, color flags, custom labels, and **14 real-time MT5 columns** (Last, Bid, Ask, Spread, High, Low, Open, Prev Close, Change, Change %, Volume, Time, Swap Long, Swap Short).
- **Multi-Terminal MT5 Switcher**: Automatically detects running MT5 terminals (Pepperstone, IC Markets, FTMO, XM, HFM, MetaQuotes Demo, etc.) and lets you switch terminals from the top bar.
- **Integrated Market News & Analysis**: Live news and technical analysis charts from Economies.com, FXStreet, and any custom RSS/Atom feeds or websites you add, with one-click **Ask Gemini About This**.

---

## How to Download & Install RawCharting (Windows 64-bit)

### Requirements
- **Windows 10 / 11 (64-bit)** with internet access during first-time setup.
- **MetaTrader 5** installed and logged into any broker or demo account (Pepperstone, IC Markets, FTMO, XM, MetaQuotes Demo, etc.).
- *(Automatic)* `setup.bat` detects 64-bit Python 3.10+ or automatically downloads and installs official Python 3.13.3 plus all required Python packages.
- *(Only needed if cloning raw source code instead of downloading a Release ZIP)* **Node.js LTS** ([nodejs.org](https://nodejs.org/)).

### Step-by-Step Setup & Launch (Zero Manual Prerequisites)
1. Download the latest **`RawCharting-v*-win64.zip`** from [GitHub Releases](https://github.com/iSteal-it/RawCharting/releases/latest) and extract the folder anywhere on your PC.
2. Double-click **`setup.bat`** once — if 64-bit Python isn't installed yet, RawCharting automatically downloads and installs it along with all required backend dependencies (Node.js is not required for Release ZIPs).
3. Open **MetaTrader 5** and log into your trading account as usual.
4. Double-click **`Launch_Chart.bat`** to start **RawCharting** and open the charting workspace in your browser.
5. Double-click **`stopchart.bat`** (or press `ENTER` in the launcher window) anytime to stop **RawCharting** cleanly.

### Running from Source (For Developers)
If you cloned this repository directly instead of downloading a Release ZIP:
1. Install **Node.js LTS** ([nodejs.org](https://nodejs.org/)).
2. Double-click **`setup.bat`** — it will create `backend/.venv`, install Python packages, run `npm install` + `npm run build` inside `frontend/`, and initialize `config.json`.
3. Double-click **`Launch_Chart.bat`** to start both the FastAPI backend and Vite dev server.

---

## Connecting MetaTrader 5 (No Broker Passwords Needed)

RawCharting uses MetaQuotes' official local Python `MetaTrader5` IPC bridge:
- **No broker passwords** are stored in RawCharting.
- **No MQL5 Expert Advisor (EA)**, DLLs, or WebRequest configuration required.
- Keep **MetaTrader 5** open and logged in on the same Windows user privilege level (do not run MT5 "As Administrator" unless RawCharting is also elevated).
- If you run multiple MT5 terminals simultaneously, click the connection status pill in the top-right bar to switch terminals or set a startup default.

*(Optional)* To enable the **Gemini AI Copilot**, click the Gemini icon in the right sidebar, click **Key**, and paste your Google AI Studio API key.

---

## Automatic GitHub Updates

- On every launch, **RawCharting** checks GitHub **once** in the background (configured via `github_repo` in `version.json`).
- **If no update is available**, the update button below the AI icon on the right sidebar stays disabled/unclickable.
- **If a newer release is available**, RawCharting automatically downloads and stages it in `data/updates/`.
  - The right-rail update button turns green and becomes clickable so you can view release notes and click **Restart & Update Now**, or simply close and reopen RawCharting on your next launch to apply it automatically.
- Updates **never overwrite** your `data/` folder (drawings, custom indicators, Gemini skills, API key, saved preferences, terminal settings) or your local `config.json`.

---

## Publishing a Release (For Maintainers)

1. Verify `version.json` points to your repository:
   ```json
   {
     "version": "1.0.3",
     "github_repo": "iSteal-it/RawCharting",
     "channel": "releases"
   }
   ```
2. For each new release:
   - Bump `"version"` in `version.json` (e.g. `"1.0.4"`).
   - Run **`build_release.bat`** to build `frontend/dist/` and create `release/RawCharting-v1.0.4-win64.zip` (cleanly excluding `data/`, `config.json`, `.venv/`, and `node_modules/`).
   - Create a GitHub Release tagged **`v1.0.4`** and attach `RawCharting-v1.0.4-win64.zip`.

---

## Repository Structure (Code vs User Data)

All user-generated and machine-local data is excluded via `.gitignore`:
- `data/` — Gemini API key (`ai_settings.json`), MT5 account metadata (`terminal_settings.json`), per-symbol drawings, custom `.pine` indicators, Gemini `.md` skills, watchlist, chart preferences, news sources, and update staging.
- `config.json` — Optional local configuration overrides (use `config.example.json` as reference).
- `backend/.venv/` & `frontend/node_modules/` & `frontend/dist/`.

---

## Frequently Asked Questions (FAQ)

### Is RawCharting really a 100% free TradingView alternative?
Yes. RawCharting runs locally on your Windows machine with zero monthly fees, paywalls, or account tiers—giving you multi-indicator charts, custom Pine Script v5/v6 indicators, drawing tools, and bar/candle replay completely free.

### Does RawCharting support candle replay and backtesting?
Yes. RawCharting includes a built-in Candle & Bar Replay engine (`0.5x`–`100x` speed, step forward/rewind, sub-timeframe tick simulation) paired with a backtesting and Live Demo paper-trading simulator featuring draggable chart SL/TP lines.

### How does RawCharting get live market prices?
RawCharting connects locally to your running MetaTrader 5 terminal via MetaQuotes' official Python IPC bridge, supporting forex, indices, gold/commodities, and crypto symbols provided by your MT5 broker.

### Does RawCharting support Pine Script?
Yes. You can write, save, and apply Pine Script v5 and v6 indicators directly inside RawCharting, or ask the built-in Gemini AI Copilot to generate and apply Pine Script indicators for you.
