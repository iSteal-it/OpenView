# OpenView

OpenView is a local Windows charting, replay simulator, market news, and Gemini AI copilot desktop web app connected directly to your running MetaTrader 5 terminal.

---

## Quick Install (For End Users)

### Requirements
- **Windows 10 / 11 (64-bit)** with internet access during first-time setup
- **MetaTrader 5** (any broker — Pepperstone, IC Markets, FTMO, XM, MetaQuotes Demo, etc.)
- *(Automatic)* `setup.bat` detects 64-bit Python 3.10+ or automatically downloads & installs official Python 3.13.3 + all dependencies cleanly.
- *(Only needed if cloning raw source code instead of downloading a Release ZIP)* **Node.js LTS** ([nodejs.org](https://nodejs.org/))

### Setup & Launch (Zero Manual Prerequisites)
1. Download the latest `OpenView-v*-win64.zip` from [GitHub Releases](https://github.com/iSteal-it/OpenView/releases/latest) and extract it.
2. Double-click **`setup.bat`** once — if 64-bit Python isn't installed yet, it automatically downloads & installs it along with all required Python packages (Node.js is not needed for Release ZIPs).
3. Open **MetaTrader 5** and log into your trading account as usual.
4. Double-click **`Launch_Chart.bat`** to start OpenView in your browser.
5. Double-click **`stopchart.bat`** (or press `ENTER` in the launcher window) to stop OpenView cleanly.

---

## Connecting MetaTrader 5 (No Complicated Auth)

OpenView uses MetaQuotes' official local Python `MetaTrader5` IPC bridge:
- **No broker passwords** are stored in OpenView.
- **No MQL5 Expert Advisor (EA)**, DLLs, or WebRequest configuration required.
- Just keep MT5 open and logged in on the same Windows user privilege level (do not run MT5 "As Administrator" unless OpenView is also elevated).
- If you run multiple MT5 terminals, click the connection status pill in the top-right bar to switch terminals or set a startup default.

*(Optional)* For the **Gemini AI Copilot**, open the Gemini icon in the right sidebar, click **Key**, and paste your Google AI Studio API key.

---

## Automatic GitHub Updates

- On every launch, OpenView checks GitHub **once** in the background (configured via `github_repo` in `version.json`).
- **If no update is available**, the update button below the AI icon on the right sidebar stays disabled/unclickable.
- **If a newer release is available**, OpenView automatically downloads and stages it in `data/updates/`.
  - The right-rail update button turns green and becomes clickable so you can view release notes and click **Restart & Update Now**, or simply close and reopen OpenView on your next launch to apply it automatically.
- Updates **never overwrite** your `data/` folder (drawings, custom indicators, Gemini skills, API key, saved preferences, terminal settings) or your local `config.json`.

---

## Publishing a Release (For Maintainers)

1. Verify `version.json` points to your repository:
   ```json
   {
     "version": "1.0.0",
     "github_repo": "iSteal-it/OpenView",
     "channel": "releases"
   }
   ```
2. For each new release:
   - Bump `"version"` in `version.json` (e.g. `"1.0.1"`).
   - Run **`build_release.bat`** to build `frontend/dist/` and create `release/OpenView-v1.0.1-win64.zip` (cleanly excluding `data/`, `config.json`, `.venv/`, and `node_modules/`).
   - Create a GitHub Release tagged **`v1.0.1`** and attach `OpenView-v1.0.1-win64.zip`.

---

## Repository Separation (Code vs User Data)

All user-generated and machine-local data is excluded via `.gitignore`:
- `data/` — Gemini API key (`ai_settings.json`), MT5 account metadata (`terminal_settings.json`), drawings, custom `.pine` indicators, Gemini `.md` skills, watchlist, chart preferences, news sources, and update staging.
- `config.json` — Optional local configuration overrides (use `config.example.json` as reference).
- `backend/.venv/` & `frontend/node_modules/` & `frontend/dist/`.
