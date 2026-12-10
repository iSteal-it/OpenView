from __future__ import annotations

import json
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
CONFIG_PATH = ROOT_DIR / "config.json"
VERSION_PATH = ROOT_DIR / "version.json"
DATA_DIR = ROOT_DIR / "data"
DRAWINGS_DIR = DATA_DIR / "drawings"
INDICATORS_DIR = DATA_DIR / "indicators"
INDICATORS_INDEX_FILE = INDICATORS_DIR / "index.json"
SKILLS_DIR = DATA_DIR / "skills"
SKILLS_INDEX_FILE = SKILLS_DIR / "index.json"
NOTES_DIR = DATA_DIR / "notes"
NOTES_INDEX_FILE = NOTES_DIR / "index.json"
NOTES_SNAPSHOTS_DIR = NOTES_DIR / "snapshots"
NOTES_CHART_CARDS_DIR = NOTES_DIR / "chart_cards"
UPDATES_DIR = DATA_DIR / "updates"
PREFERENCES_FILE = DATA_DIR / "preferences.json"
WATCHLIST_FILE = DATA_DIR / "watchlist.json"
AI_SETTINGS_FILE = DATA_DIR / "ai_settings.json"
NEWS_SETTINGS_FILE = DATA_DIR / "news_settings.json"
TERMINAL_SETTINGS_FILE = DATA_DIR / "terminal_settings.json"

DEFAULT_CONFIG: dict[str, Any] = {
    "mt5_terminal_path": "",
    "backend_host": "127.0.0.1",
    "backend_port": 8765,
    "frontend_port": 5173,
    "github_repo": "",
    "check_updates_on_launch": True,
}


def load_config() -> dict[str, Any]:
    cfg = dict(DEFAULT_CONFIG)
    if CONFIG_PATH.exists():
        try:
            raw = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                cfg.update(raw)
        except Exception:
            pass
    return cfg


def load_version_info() -> dict[str, Any]:
    info: dict[str, Any] = {
        "version": "1.0.0",
        "github_repo": "",
        "channel": "releases",
    }
    if VERSION_PATH.exists():
        try:
            raw = json.loads(VERSION_PATH.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                info.update(raw)
        except Exception:
            pass
    return info


def ensure_data_dirs() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    DRAWINGS_DIR.mkdir(parents=True, exist_ok=True)
    INDICATORS_DIR.mkdir(parents=True, exist_ok=True)
    SKILLS_DIR.mkdir(parents=True, exist_ok=True)
    NOTES_DIR.mkdir(parents=True, exist_ok=True)
    NOTES_SNAPSHOTS_DIR.mkdir(parents=True, exist_ok=True)
    NOTES_CHART_CARDS_DIR.mkdir(parents=True, exist_ok=True)
    UPDATES_DIR.mkdir(parents=True, exist_ok=True)
