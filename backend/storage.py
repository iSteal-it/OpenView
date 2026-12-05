from __future__ import annotations

import json
import os
import re
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from config import (
    AI_SETTINGS_FILE,
    DRAWINGS_DIR,
    INDICATORS_DIR,
    INDICATORS_INDEX_FILE,
    NEWS_SETTINGS_FILE,
    PREFERENCES_FILE,
    SKILLS_DIR,
    SKILLS_INDEX_FILE,
    TERMINAL_SETTINGS_FILE,
    WATCHLIST_FILE,
    ensure_data_dirs,
)

_lock = threading.RLock()
_watchlist_cache: list[str] | None = None


def _read_json(path: Path, default: Any) -> Any:
    if not path.exists():
        return default
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def _write_json(path: Path, data: Any) -> None:
    ensure_data_dirs()
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
    tmp.replace(path)


def _safe_symbol_filename(symbol: str) -> str:
    # Preserve readability while remaining safe on Windows filesystems.
    cleaned = re.sub(r"[^A-Za-z0-9._-]", "_", symbol.strip())
    return cleaned or "UNKNOWN"


def _normalize_theme(raw: Any) -> str:
    return "dark" if str(raw or "").lower() == "dark" else "light"


def _sanitize_native_indicators(raw: Any) -> list[dict[str, Any]] | None:
    if raw is None:
        return None
    if not isinstance(raw, list):
        return None
    result: list[dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        ind_type = str(item.get("type") or "").strip()
        if not ind_type:
            continue
        inputs = item.get("inputs")
        entry: dict[str, Any] = {
            "type": ind_type,
            "visible": bool(item.get("visible", True)),
        }
        if isinstance(inputs, dict) and inputs:
            entry["inputs"] = inputs
        result.append(entry)
    return result


def _sanitize_timezone(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip()
    if not cleaned or len(cleaned) > 64:
        return None
    return cleaned


def _sanitize_custom_timezones(raw: Any) -> list[str]:
    if not isinstance(raw, list):
        return []
    seen: set[str] = set()
    result: list[str] = []
    for item in raw:
        tz = _sanitize_timezone(item)
        if tz and tz not in seen:
            seen.add(tz)
            result.append(tz)
        if len(result) >= 12:
            break
    return result


def get_preferences() -> dict[str, Any]:
    with _lock:
        data = _read_json(
            PREFERENCES_FILE,
            {
                "symbol": "EURUSD",
                "timeframe": "1h",
                "watchlist_open": True,
                "volume_visible": True,
                "theme": "light",
                "timezone": None,
                "custom_timezones": [],
                "chart_config": None,
                "native_indicators": None,
            },
        )
        chart_config = data.get("chart_config")
        return {
            "symbol": str(data.get("symbol") or "EURUSD"),
            "timeframe": str(data.get("timeframe") or "1h"),
            "watchlist_open": bool(data.get("watchlist_open", True)),
            "volume_visible": bool(data.get("volume_visible", True)),
            "theme": _normalize_theme(data.get("theme")),
            "timezone": _sanitize_timezone(data.get("timezone")),
            "custom_timezones": _sanitize_custom_timezones(data.get("custom_timezones")),
            "chart_config": chart_config if isinstance(chart_config, dict) else None,
            "native_indicators": _sanitize_native_indicators(data.get("native_indicators")),
        }


def save_preferences(
    symbol: str,
    timeframe: str,
    watchlist_open: bool | None = None,
    volume_visible: bool | None = None,
    theme: str | None = None,
    timezone: str | None = None,
    custom_timezones: list[str] | None = None,
    chart_config: dict[str, Any] | None = None,
    native_indicators: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    with _lock:
        current = get_preferences()
        sanitized_native = (
            current["native_indicators"]
            if native_indicators is None
            else _sanitize_native_indicators(native_indicators)
        )
        sanitized_tz = current["timezone"] if timezone is None else _sanitize_timezone(timezone)
        sanitized_custom_tzs = (
            current["custom_timezones"]
            if custom_timezones is None
            else _sanitize_custom_timezones(custom_timezones)
        )
        payload = {
            "symbol": symbol,
            "timeframe": timeframe,
            "watchlist_open": current["watchlist_open"] if watchlist_open is None else bool(watchlist_open),
            "volume_visible": current["volume_visible"] if volume_visible is None else bool(volume_visible),
            "theme": current["theme"] if theme is None else _normalize_theme(theme),
            "timezone": sanitized_tz,
            "custom_timezones": sanitized_custom_tzs,
            "chart_config": current["chart_config"] if chart_config is None else chart_config,
            "native_indicators": sanitized_native,
        }
        _write_json(PREFERENCES_FILE, payload)
        return payload


def get_watchlist() -> list[str]:
    global _watchlist_cache
    with _lock:
        if _watchlist_cache is None:
            data = _read_json(WATCHLIST_FILE, {"symbols": ["EURUSD", "GBPUSD", "USDJPY", "XAUUSD"]})
            raw = data.get("symbols", [])
            seen: set[str] = set()
            cleaned: list[str] = []
            for s in raw:
                sym = str(s).strip()
                if sym and sym not in seen:
                    seen.add(sym)
                    cleaned.append(sym)
            _watchlist_cache = cleaned
        return list(_watchlist_cache)


def save_watchlist(symbols: list[str]) -> list[str]:
    global _watchlist_cache
    with _lock:
        seen: set[str] = set()
        cleaned: list[str] = []
        for s in symbols:
            sym = str(s).strip()
            if sym and sym not in seen:
                seen.add(sym)
                cleaned.append(sym)
        _watchlist_cache = cleaned
        _write_json(WATCHLIST_FILE, {"symbols": cleaned})
        return list(cleaned)


def get_drawings(symbol: str) -> dict[str, Any]:
    with _lock:
        path = DRAWINGS_DIR / f"{_safe_symbol_filename(symbol)}.json"
        data = _read_json(path, {"symbol": symbol, "drawings": [], "groups": []})
        return {
            "symbol": data.get("symbol", symbol),
            "drawings": data.get("drawings", []),
            "groups": data.get("groups", []),
            "updated_at": data.get("updated_at"),
        }


def save_drawings(
    symbol: str,
    drawings: list[dict[str, Any]],
    groups: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    with _lock:
        path = DRAWINGS_DIR / f"{_safe_symbol_filename(symbol)}.json"
        payload: dict[str, Any] = {
            "symbol": symbol,
            "drawings": drawings,
            "updated_at": int(time.time()),
        }
        if groups:
            payload["groups"] = groups
        _write_json(path, payload)
        return payload


def _read_indicator_index() -> list[dict[str, Any]]:
    data = _read_json(INDICATORS_INDEX_FILE, {"indicators": []})
    return list(data.get("indicators", []))


def _write_indicator_index(items: list[dict[str, Any]]) -> None:
    _write_json(INDICATORS_INDEX_FILE, {"indicators": items})


def list_indicators() -> list[dict[str, Any]]:
    with _lock:
        items = _read_indicator_index()
        result: list[dict[str, Any]] = []
        for meta in items:
            ind_id = str(meta.get("id", ""))
            pine_path = INDICATORS_DIR / f"{ind_id}.pine"
            code = ""
            if pine_path.exists():
                code = pine_path.read_text(encoding="utf-8")
            result.append({
                "id": ind_id,
                "name": meta.get("name", "Untitled Indicator"),
                "code": code,
                "active": bool(meta.get("active", True)),
                "visible": bool(meta.get("visible", True)),
                "inputs": meta.get("inputs", {}),
                "props": meta.get("props", {}),
                "created_at": meta.get("created_at"),
                "updated_at": meta.get("updated_at"),
            })
        return result


def save_indicator(
    name: str,
    code: str,
    indicator_id: str | None = None,
    active: bool | None = None,
    visible: bool = True,
    inputs: dict[str, Any] | None = None,
    props: dict[str, Any] | None = None,
) -> dict[str, Any]:
    with _lock:
        ensure_data_dirs()
        now = int(time.time())
        items = _read_indicator_index()
        ind_id = re.sub(r"[^A-Za-z0-9_-]", "", indicator_id or "") or uuid.uuid4().hex[:12]

        pine_path = INDICATORS_DIR / f"{ind_id}.pine"
        pine_path.write_text(code, encoding="utf-8")

        existing_idx = next((i for i, item in enumerate(items) if item.get("id") == ind_id), None)
        existing_meta = items[existing_idx] if existing_idx is not None else {}
        created_at = existing_meta.get("created_at", now)
        meta = {
            "id": ind_id,
            "name": name.strip() or "Untitled Indicator",
            "active": bool(existing_meta.get("active", True) if active is None else active),
            "visible": bool(visible),
            "inputs": inputs if inputs is not None else existing_meta.get("inputs", {}),
            "props": props if props is not None else existing_meta.get("props", {}),
            "created_at": created_at,
            "updated_at": now,
        }
        if existing_idx is not None:
            items[existing_idx] = meta
        else:
            items.append(meta)
        _write_indicator_index(items)

        return {
            **meta,
            "code": code,
        }


def delete_indicator(indicator_id: str) -> bool:
    with _lock:
        ind_id = re.sub(r"[^A-Za-z0-9_-]", "", indicator_id)
        if not ind_id:
            return False
        items = _read_indicator_index()
        filtered = [item for item in items if item.get("id") != ind_id]
        deleted = len(filtered) != len(items)
        _write_indicator_index(filtered)
        pine_path = INDICATORS_DIR / f"{ind_id}.pine"
        if pine_path.exists():
            pine_path.unlink()
            deleted = True
        return deleted


def _mask_api_key(key: str) -> str:
    clean = key.strip()
    if not clean:
        return ""
    if len(clean) <= 6:
        return "•" * len(clean)
    return f"...{clean[-4:]}"


def get_ai_settings(include_secret: bool = False) -> dict[str, Any]:
    with _lock:
        data = _read_json(
            AI_SETTINGS_FILE,
            {
                "api_key": "",
                "model": "gemini-4-hydrogen",
                "thinking_level": "XHIGH",
                "active_skill_ids": [],
                "panel_open": False,
            },
        )
        raw_key = str(data.get("api_key") or os.environ.get("GEMINI_API_KEY") or "").strip()
        result: dict[str, Any] = {
            "has_api_key": bool(raw_key),
            "api_key_masked": _mask_api_key(raw_key),
            "model": str(data.get("model") or "gemini-4-hydrogen"),
            "thinking_level": str(data.get("thinking_level") or "XHIGH").upper(),
            "active_skill_ids": [str(x) for x in data.get("active_skill_ids", []) if str(x).strip()],
            "panel_open": bool(data.get("panel_open", False)),
        }
        if include_secret:
            result["api_key"] = raw_key
        return result


def save_ai_settings(
    api_key: str | None = None,
    clear_api_key: bool = False,
    model: str | None = None,
    thinking_level: str | None = None,
    active_skill_ids: list[str] | None = None,
    panel_open: bool | None = None,
) -> dict[str, Any]:
    with _lock:
        current = get_ai_settings(include_secret=True)
        next_key = current.get("api_key", "")
        if clear_api_key:
            next_key = ""
        elif api_key is not None:
            next_key = api_key.strip()

        next_level = (
            str(thinking_level).strip().upper()
            if thinking_level is not None and str(thinking_level).strip()
            else current["thinking_level"]
        )
        if next_level not in {"LOW", "MEDIUM", "HIGH", "XHIGH"}:
            next_level = "XHIGH"

        payload = {
            "api_key": next_key,
            "model": (str(model).strip() if model is not None and str(model).strip() else current["model"]),
            "thinking_level": next_level,
            "active_skill_ids": (
                [str(x).strip() for x in active_skill_ids if str(x).strip()]
                if active_skill_ids is not None
                else current["active_skill_ids"]
            ),
            "panel_open": current["panel_open"] if panel_open is None else bool(panel_open),
        }
        _write_json(AI_SETTINGS_FILE, payload)
        return get_ai_settings(include_secret=False)


def _read_skills_index() -> list[dict[str, Any]]:
    data = _read_json(SKILLS_INDEX_FILE, {"skills": []})
    return list(data.get("skills", []))


def _write_skills_index(items: list[dict[str, Any]]) -> None:
    _write_json(SKILLS_INDEX_FILE, {"skills": items})


def list_skills() -> list[dict[str, Any]]:
    with _lock:
        items = _read_skills_index()
        result: list[dict[str, Any]] = []
        for meta in items:
            skill_id = str(meta.get("id", ""))
            md_path = SKILLS_DIR / f"{skill_id}.md"
            instructions = ""
            if md_path.exists():
                instructions = md_path.read_text(encoding="utf-8")
            result.append({
                "id": skill_id,
                "name": meta.get("name", "Untitled Skill"),
                "description": meta.get("description", ""),
                "instructions": instructions,
                "enabled": bool(meta.get("enabled", True)),
                "created_at": meta.get("created_at"),
                "updated_at": meta.get("updated_at"),
            })
        return result


def save_skill(
    name: str,
    instructions: str,
    description: str = "",
    skill_id: str | None = None,
    enabled: bool | None = None,
) -> dict[str, Any]:
    with _lock:
        ensure_data_dirs()
        now = int(time.time())
        items = _read_skills_index()
        sid = re.sub(r"[^A-Za-z0-9_-]", "", skill_id or "") or uuid.uuid4().hex[:12]

        md_path = SKILLS_DIR / f"{sid}.md"
        md_path.write_text(instructions, encoding="utf-8")

        existing_idx = next((i for i, item in enumerate(items) if item.get("id") == sid), None)
        existing_meta = items[existing_idx] if existing_idx is not None else {}
        created_at = existing_meta.get("created_at", now)
        meta = {
            "id": sid,
            "name": name.strip() or "Untitled Skill",
            "description": description.strip(),
            "enabled": bool(existing_meta.get("enabled", True) if enabled is None else enabled),
            "created_at": created_at,
            "updated_at": now,
        }
        if existing_idx is not None:
            items[existing_idx] = meta
        else:
            items.append(meta)
        _write_skills_index(items)

        # Keep active_skill_ids in ai_settings synced when creating/toggling
        settings = get_ai_settings(include_secret=True)
        active = set(settings.get("active_skill_ids", []))
        if meta["enabled"]:
            active.add(sid)
        else:
            active.discard(sid)
        save_ai_settings(active_skill_ids=list(active))

        return {
            **meta,
            "instructions": instructions,
        }


def delete_skill(skill_id: str) -> bool:
    with _lock:
        sid = re.sub(r"[^A-Za-z0-9_-]", "", skill_id)
        if not sid:
            return False
        items = _read_skills_index()
        filtered = [item for item in items if item.get("id") != sid]
        deleted = len(filtered) != len(items)
        _write_skills_index(filtered)
        md_path = SKILLS_DIR / f"{sid}.md"
        if md_path.exists():
            md_path.unlink()
            deleted = True
        settings = get_ai_settings(include_secret=True)
        active = [x for x in settings.get("active_skill_ids", []) if x != sid]
        save_ai_settings(active_skill_ids=active)
        return deleted


DEFAULT_NEWS_BUILTINS: tuple[dict[str, Any], ...] = (
    {
        "id": "economies",
        "name": "Economies.com",
        "url": "https://www.economies.com",
        "description": "Forex, Commodities & Crypto technical analysis with charts and market news",
        "enabled": True,
    },
    {
        "id": "fxstreet",
        "name": "FXStreet",
        "url": "https://www.fxstreet.com",
        "description": "Real-time FX news, central bank insights, forecasts and chart analysis",
        "enabled": True,
    },
)

ALLOWED_NEWS_HOURS = (6, 12, 24, 48, 168, 720)


def _normalize_news_hours(raw: Any) -> int:
    try:
        val = int(raw)
    except (TypeError, ValueError):
        return 24
    return val if val in ALLOWED_NEWS_HOURS else 24


def _normalize_news_category(raw: Any) -> str:
    val = str(raw or "all").strip().lower()
    return val if val in {"all", "analysis", "news"} else "all"


def _sanitize_custom_sources(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    seen_urls: set[str] = set()
    result: list[dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        url = str(item.get("url") or "").strip()
        if not re.match(r"^https?://", url, flags=re.IGNORECASE):
            continue
        url_key = url.rstrip("/").lower()
        if url_key in seen_urls:
            continue
        seen_urls.add(url_key)
        sid = re.sub(r"[^A-Za-z0-9_-]", "", str(item.get("id") or "")) or uuid.uuid4().hex[:10]
        name = str(item.get("name") or "").strip() or url
        result.append({
            "id": sid,
            "name": name[:80],
            "url": url,
            "category": _normalize_news_category(item.get("category")),
            "enabled": bool(item.get("enabled", True)),
            "created_at": item.get("created_at") or int(time.time()),
        })
    return result


def get_news_settings() -> dict[str, Any]:
    with _lock:
        data = _read_json(
            NEWS_SETTINGS_FILE,
            {
                "builtin_enabled": {"economies": True, "fxstreet": True},
                "custom_sources": [],
                "panel_open": True,
                "default_hours": 24,
                "pair_only": True,
                "category": "all",
            },
        )
        raw_builtin = data.get("builtin_enabled")
        builtin_map = raw_builtin if isinstance(raw_builtin, dict) else {}
        builtins = [
            {
                **b,
                "enabled": bool(builtin_map.get(b["id"], b["enabled"])),
            }
            for b in DEFAULT_NEWS_BUILTINS
        ]
        custom = _sanitize_custom_sources(data.get("custom_sources"))
        return {
            "builtins": builtins,
            "custom_sources": custom,
            "panel_open": bool(data.get("panel_open", True)),
            "default_hours": _normalize_news_hours(data.get("default_hours", 24)),
            "pair_only": bool(data.get("pair_only", True)),
            "category": _normalize_news_category(data.get("category", "all")),
        }


def save_news_settings(
    *,
    builtin_enabled: dict[str, bool] | None = None,
    custom_sources: list[dict[str, Any]] | None = None,
    panel_open: bool | None = None,
    default_hours: int | None = None,
    pair_only: bool | None = None,
    category: str | None = None,
) -> dict[str, Any]:
    with _lock:
        current = get_news_settings()
        cur_builtin = {b["id"]: bool(b["enabled"]) for b in current["builtins"]}
        if isinstance(builtin_enabled, dict):
            for b in DEFAULT_NEWS_BUILTINS:
                bid = b["id"]
                if bid in builtin_enabled:
                    cur_builtin[bid] = bool(builtin_enabled[bid])

        next_custom = (
            _sanitize_custom_sources(custom_sources)
            if custom_sources is not None
            else current["custom_sources"]
        )
        payload = {
            "builtin_enabled": cur_builtin,
            "custom_sources": next_custom,
            "panel_open": current["panel_open"] if panel_open is None else bool(panel_open),
            "default_hours": (
                current["default_hours"]
                if default_hours is None
                else _normalize_news_hours(default_hours)
            ),
            "pair_only": current["pair_only"] if pair_only is None else bool(pair_only),
            "category": (
                current["category"]
                if category is None
                else _normalize_news_category(category)
            ),
        }
        _write_json(NEWS_SETTINGS_FILE, payload)
        return get_news_settings()


def add_custom_news_source(
    *,
    name: str,
    url: str,
    category: str = "all",
    enabled: bool = True,
) -> dict[str, Any]:
    with _lock:
        clean_url = url.strip()
        if not re.match(r"^https?://", clean_url, flags=re.IGNORECASE):
            raise ValueError("Source URL must start with http:// or https://")
        current = get_news_settings()
        custom = list(current["custom_sources"])
        url_key = clean_url.rstrip("/").lower()
        existing = next((c for c in custom if c["url"].rstrip("/").lower() == url_key), None)
        if existing is not None:
            existing["name"] = name.strip()[:80] or existing["name"]
            existing["category"] = _normalize_news_category(category)
            existing["enabled"] = bool(enabled)
            target = existing
        else:
            target = {
                "id": uuid.uuid4().hex[:10],
                "name": (name.strip()[:80] or clean_url),
                "url": clean_url,
                "category": _normalize_news_category(category),
                "enabled": bool(enabled),
                "created_at": int(time.time()),
            }
            custom.append(target)
        saved = save_news_settings(custom_sources=custom)
        return {"source": target, "settings": saved}


def toggle_custom_news_source(source_id: str, enabled: bool) -> dict[str, Any] | None:
    with _lock:
        current = get_news_settings()
        custom = list(current["custom_sources"])
        found = False
        for item in custom:
            if item["id"] == source_id:
                item["enabled"] = bool(enabled)
                found = True
                break
        if not found:
            return None
        return save_news_settings(custom_sources=custom)


def delete_custom_news_source(source_id: str) -> dict[str, Any] | None:
    with _lock:
        current = get_news_settings()
        custom = [item for item in current["custom_sources"] if item["id"] != source_id]
        if len(custom) == len(current["custom_sources"]):
            return None
        return save_news_settings(custom_sources=custom)


def get_terminal_settings() -> dict[str, Any]:
    with _lock:
        data = _read_json(
            TERMINAL_SETTINGS_FILE,
            {
                "default_terminal_path": None,
                "known_terminals": {},
                "server_offsets": {},
            },
        )
        default_path = data.get("default_terminal_path")
        clean_default = (
            os.path.normcase(os.path.abspath(default_path))
            if isinstance(default_path, str) and default_path.strip()
            else None
        )
        known = data.get("known_terminals")
        offsets = data.get("server_offsets")
        return {
            "default_terminal_path": clean_default,
            "default_terminal_display_path": str(default_path).strip()
            if isinstance(default_path, str) and default_path.strip()
            else None,
            "known_terminals": dict(known) if isinstance(known, dict) else {},
            "server_offsets": {
                str(k): int(v)
                for k, v in (offsets.items() if isinstance(offsets, dict) else ())
                if isinstance(v, (int, float))
            },
        }


def save_terminal_settings(
    *,
    default_terminal_path: str | None | object = ...,
    known_terminals: dict[str, Any] | None = None,
    server_offsets: dict[str, int] | None = None,
) -> dict[str, Any]:
    with _lock:
        current = get_terminal_settings()
        if default_terminal_path is ...:
            next_default = current["default_terminal_display_path"]
        elif isinstance(default_terminal_path, str) and default_terminal_path.strip():
            next_default = os.path.abspath(default_terminal_path.strip())
        else:
            next_default = None

        payload = {
            "default_terminal_path": next_default,
            "known_terminals": current["known_terminals"]
            if known_terminals is None
            else dict(known_terminals),
            "server_offsets": current["server_offsets"]
            if server_offsets is None
            else {str(k): int(v) for k, v in server_offsets.items()},
        }
        _write_json(TERMINAL_SETTINGS_FILE, payload)
        return get_terminal_settings()


def upsert_terminal_metadata(path: str, meta: dict[str, Any]) -> None:
    if not path.strip():
        return
    key = os.path.normcase(os.path.abspath(path))
    with _lock:
        current = get_terminal_settings()
        known = dict(current["known_terminals"])
        prev = known.get(key)
        merged = dict(prev) if isinstance(prev, dict) else {}
        merged.update(meta)
        merged["path"] = os.path.abspath(path)
        known[key] = merged
        save_terminal_settings(known_terminals=known)


def save_server_offset(server_name: str, offset_sec: int) -> None:
    clean = server_name.strip()
    if not clean:
        return
    with _lock:
        current = get_terminal_settings()
        offsets = dict(current["server_offsets"])
        offsets[clean] = int(offset_sec)
        save_terminal_settings(server_offsets=offsets)
