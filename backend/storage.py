from __future__ import annotations

import base64
import copy
import json
import math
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
    NOTES_CHART_CARDS_DIR,
    NOTES_DIR,
    NOTES_INDEX_FILE,
    NOTES_SNAPSHOTS_DIR,
    PREFERENCES_FILE,
    SKILLS_DIR,
    SKILLS_INDEX_FILE,
    TERMINAL_SETTINGS_FILE,
    WATCHLIST_FILE,
    ensure_data_dirs,
)
from timeframes import (
    DEFAULT_TOOLBAR_TIMEFRAMES,
    normalize_timeframe,
    sanitize_timeframe_list,
)

_lock = threading.RLock()
_watchlist_state_cache: dict[str, Any] | None = None
_watchlist_cache_path: Path | None = None
_preferences_cache: tuple[Path, dict[str, Any]] | None = None
_ai_settings_cache: tuple[Path, dict[str, Any]] | None = None
_news_settings_cache: tuple[Path, dict[str, Any]] | None = None
_terminal_settings_cache: tuple[Path, dict[str, Any]] | None = None
WATCHLIST_FLAG_COLORS = frozenset({"red", "orange", "yellow", "green", "cyan", "blue", "purple"})
DEFAULT_WATCHLIST_SYMBOLS = ("EURUSD", "GBPUSD", "USDJPY", "XAUUSD")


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


def _normalize_preferences(data: Any) -> dict[str, Any]:
    raw = data if isinstance(data, dict) else {}
    chart_config = raw.get("chart_config")
    return {
        "symbol": str(raw.get("symbol") or "EURUSD"),
        "timeframe": normalize_timeframe(str(raw.get("timeframe") or "1h")) or "1h",
        "toolbar_timeframes": sanitize_timeframe_list(
            raw.get("toolbar_timeframes"),
            fallback=DEFAULT_TOOLBAR_TIMEFRAMES,
            max_items=32,
        ),
        "custom_timeframes": sanitize_timeframe_list(
            raw.get("custom_timeframes"),
            fallback=[],
            max_items=32,
            custom_only=True,
        ),
        "watchlist_open": bool(raw.get("watchlist_open", True)),
        "volume_visible": bool(raw.get("volume_visible", True)),
        "trade_history_visible": bool(raw.get("trade_history_visible", False)),
        "theme": _normalize_theme(raw.get("theme")),
        "timezone": _sanitize_timezone(raw.get("timezone")),
        "custom_timezones": _sanitize_custom_timezones(raw.get("custom_timezones")),
        "chart_config": copy.deepcopy(chart_config) if isinstance(chart_config, dict) else None,
        "native_indicators": _sanitize_native_indicators(raw.get("native_indicators")),
    }


def _get_preferences_cached() -> dict[str, Any]:
    global _preferences_cache
    with _lock:
        if _preferences_cache is not None and _preferences_cache[0] == PREFERENCES_FILE:
            return _preferences_cache[1]
        data = _read_json(
            PREFERENCES_FILE,
            {
                "symbol": "EURUSD",
                "timeframe": "1h",
                "toolbar_timeframes": list(DEFAULT_TOOLBAR_TIMEFRAMES),
                "custom_timeframes": [],
                "watchlist_open": True,
                "volume_visible": True,
                "trade_history_visible": False,
                "theme": "light",
                "timezone": None,
                "custom_timezones": [],
                "chart_config": None,
                "native_indicators": None,
            },
        )
        normalized = _normalize_preferences(data)
        _preferences_cache = (PREFERENCES_FILE, normalized)
        return normalized


def get_preferences() -> dict[str, Any]:
    with _lock:
        return copy.deepcopy(_get_preferences_cached())


def save_preferences(
    symbol: str,
    timeframe: str,
    watchlist_open: bool | None = None,
    volume_visible: bool | None = None,
    trade_history_visible: bool | None = None,
    theme: str | None = None,
    timezone: str | None = None,
    custom_timezones: list[str] | None = None,
    chart_config: dict[str, Any] | None = None,
    native_indicators: list[dict[str, Any]] | None = None,
    toolbar_timeframes: list[str] | None = None,
    custom_timeframes: list[str] | None = None,
) -> dict[str, Any]:
    global _preferences_cache
    with _lock:
        current = _get_preferences_cached()
        sanitized_native = (
            copy.deepcopy(current["native_indicators"])
            if native_indicators is None
            else _sanitize_native_indicators(native_indicators)
        )
        sanitized_tz = current["timezone"] if timezone is None else _sanitize_timezone(timezone)
        sanitized_custom_tzs = (
            list(current["custom_timezones"])
            if custom_timezones is None
            else _sanitize_custom_timezones(custom_timezones)
        )
        sanitized_toolbar_tfs = (
            list(current["toolbar_timeframes"])
            if toolbar_timeframes is None
            else sanitize_timeframe_list(
                toolbar_timeframes,
                fallback=DEFAULT_TOOLBAR_TIMEFRAMES,
                max_items=32,
            )
        )
        sanitized_custom_tfs = (
            list(current["custom_timeframes"])
            if custom_timeframes is None
            else sanitize_timeframe_list(
                custom_timeframes,
                fallback=[],
                max_items=32,
                custom_only=True,
            )
        )
        payload = {
            "symbol": symbol,
            "timeframe": normalize_timeframe(timeframe) or current["timeframe"],
            "toolbar_timeframes": sanitized_toolbar_tfs,
            "custom_timeframes": sanitized_custom_tfs,
            "watchlist_open": current["watchlist_open"] if watchlist_open is None else bool(watchlist_open),
            "volume_visible": current["volume_visible"] if volume_visible is None else bool(volume_visible),
            "trade_history_visible": (
                current["trade_history_visible"]
                if trade_history_visible is None
                else bool(trade_history_visible)
            ),
            "theme": current["theme"] if theme is None else _normalize_theme(theme),
            "timezone": sanitized_tz,
            "custom_timezones": sanitized_custom_tzs,
            "chart_config": copy.deepcopy(current["chart_config"] if chart_config is None else chart_config),
            "native_indicators": sanitized_native,
        }
        _preferences_cache = (PREFERENCES_FILE, payload)
        _write_json(PREFERENCES_FILE, payload)
        return copy.deepcopy(payload)


def _sanitize_watchlist_flag(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    val = raw.strip().lower()
    return val if val in WATCHLIST_FLAG_COLORS else None


def _sanitize_watchlist_label(raw: Any) -> str:
    if raw is None:
        return ""
    return str(raw).strip()[:48]


def _sanitize_watchlist_flag_names(raw: Any) -> dict[str, str]:
    if not isinstance(raw, dict):
        return {}
    result: dict[str, str] = {}
    for color, name in raw.items():
        c = _sanitize_watchlist_flag(color)
        if not c:
            continue
        cleaned = str(name or "").strip()[:32]
        if cleaned:
            result[c] = cleaned
    return result


def _sanitize_watchlist_items(raw_items: Any) -> list[dict[str, Any]]:
    if not isinstance(raw_items, list):
        return []
    seen_symbols: set[str] = set()
    seen_sections: set[str] = set()
    items: list[dict[str, Any]] = []
    for raw in raw_items:
        if isinstance(raw, str):
            sym = raw.strip()
            if sym and sym not in seen_symbols:
                seen_symbols.add(sym)
                items.append({
                    "type": "symbol",
                    "symbol": sym,
                    "flag": None,
                    "label": "",
                })
            continue
        if not isinstance(raw, dict):
            continue
        item_type = str(raw.get("type") or "").strip().lower()
        if item_type == "section":
            raw_id = re.sub(r"[^A-Za-z0-9_-]", "", str(raw.get("id") or ""))
            sec_id = raw_id or f"sec_{uuid.uuid4().hex[:10]}"
            while sec_id in seen_sections:
                sec_id = f"sec_{uuid.uuid4().hex[:10]}"
            seen_sections.add(sec_id)
            title = str(raw.get("title") or "").strip()[:60] or "Section"
            items.append({
                "type": "section",
                "id": sec_id,
                "title": title,
                "collapsed": bool(raw.get("collapsed", False)),
            })
            continue

        if item_type in ("symbol", "") and raw.get("symbol") is not None:
            sym = str(raw.get("symbol") or "").strip()
            if not sym or sym in seen_symbols:
                continue
            seen_symbols.add(sym)
            items.append({
                "type": "symbol",
                "symbol": sym,
                "flag": _sanitize_watchlist_flag(raw.get("flag")),
                "label": _sanitize_watchlist_label(raw.get("label")),
            })
    return items


def _extract_watchlist_symbols(items: list[dict[str, Any]]) -> list[str]:
    return [item["symbol"] for item in items if item.get("type") == "symbol" and item.get("symbol")]


def _clone_watchlist_state(state: dict[str, Any]) -> dict[str, Any]:
    return copy.deepcopy(state)


def _normalize_watchlist_state(raw: Any) -> dict[str, Any]:
    data = raw if isinstance(raw, dict) else {}
    raw_lists = data.get("lists")
    lists: list[dict[str, Any]] = []
    seen_list_ids: set[str] = set()

    if isinstance(raw_lists, list) and len(raw_lists) > 0:
        for idx, raw_list in enumerate(raw_lists):
            if not isinstance(raw_list, dict):
                continue
            raw_id = re.sub(r"[^A-Za-z0-9_-]", "", str(raw_list.get("id") or ""))
            lid = raw_id or ("default" if idx == 0 else f"wl_{uuid.uuid4().hex[:8]}")
            while lid in seen_list_ids:
                lid = f"wl_{uuid.uuid4().hex[:8]}"
            seen_list_ids.add(lid)
            name = str(raw_list.get("name") or "").strip()[:48] or (
                "Watchlist" if idx == 0 else f"Watchlist {idx + 1}"
            )
            items = _sanitize_watchlist_items(raw_list.get("items"))
            lists.append({
                "id": lid,
                "name": name,
                "items": items,
            })

    if not lists:
        legacy_symbols = data.get("symbols")
        if not isinstance(legacy_symbols, list):
            legacy_symbols = list(DEFAULT_WATCHLIST_SYMBOLS)
        lists = [{
            "id": "default",
            "name": "Watchlist",
            "items": _sanitize_watchlist_items(legacy_symbols),
        }]

    raw_active = str(data.get("active_id") or "").strip()
    active_list = next((lst for lst in lists if lst["id"] == raw_active), lists[0])
    flag_names = _sanitize_watchlist_flag_names(data.get("flag_names"))
    return {
        "active_id": active_list["id"],
        "lists": lists,
        "flag_names": flag_names,
        "symbols": _extract_watchlist_symbols(active_list["items"]),
    }


def _get_watchlist_state_cached() -> dict[str, Any]:
    global _watchlist_state_cache, _watchlist_cache_path
    with _lock:
        if _watchlist_state_cache is None or _watchlist_cache_path != WATCHLIST_FILE:
            raw = _read_json(WATCHLIST_FILE, {"symbols": list(DEFAULT_WATCHLIST_SYMBOLS)})
            _watchlist_state_cache = _normalize_watchlist_state(raw)
            _watchlist_cache_path = WATCHLIST_FILE
        return _watchlist_state_cache


def get_watchlist_state() -> dict[str, Any]:
    with _lock:
        return _clone_watchlist_state(_get_watchlist_state_cached())


def save_watchlist_state(
    *,
    active_id: str | None = None,
    lists: list[dict[str, Any]] | None = None,
    flag_names: dict[str, str] | None = None,
    symbols: list[str] | None = None,
) -> dict[str, Any]:
    global _watchlist_state_cache, _watchlist_cache_path
    with _lock:
        current = get_watchlist_state()
        next_lists = current["lists"] if lists is None else lists
        next_active = current["active_id"] if active_id is None else active_id
        next_flag_names = current["flag_names"] if flag_names is None else flag_names

        if lists is None and symbols is not None:
            # Preserve section headers and symbol flags/labels when legacy callers send symbols[]
            cleaned_syms: list[str] = []
            seen: set[str] = set()
            for s in symbols:
                sym = str(s).strip()
                if sym and sym not in seen:
                    seen.add(sym)
                    cleaned_syms.append(sym)

            target_list = next(
                (lst for lst in next_lists if lst["id"] == next_active),
                next_lists[0],
            )
            existing_items = target_list.get("items", [])
            meta_by_sym = {
                it["symbol"]: it
                for it in existing_items
                if it.get("type") == "symbol"
            }
            old_order = [
                it["symbol"] for it in existing_items if it.get("type") == "symbol"
            ]

            if cleaned_syms[: len(old_order)] == old_order:
                # Pure append at end
                new_items = list(existing_items)
                for sym in cleaned_syms[len(old_order) :]:
                    new_items.append({
                        "type": "symbol",
                        "symbol": sym,
                        "flag": None,
                        "label": "",
                    })
            elif set(cleaned_syms).issubset(set(old_order)) and cleaned_syms == [
                s for s in old_order if s in seen
            ]:
                # Pure removal preserving relative order and sections
                new_items = [
                    it
                    for it in existing_items
                    if it.get("type") == "section" or it.get("symbol") in seen
                ]
            else:
                new_items = [
                    {
                        "type": "symbol",
                        "symbol": sym,
                        "flag": meta_by_sym.get(sym, {}).get("flag"),
                        "label": meta_by_sym.get(sym, {}).get("label", ""),
                    }
                    for sym in cleaned_syms
                ]
            target_list["items"] = new_items

        normalized = _normalize_watchlist_state({
            "active_id": next_active,
            "lists": next_lists,
            "flag_names": next_flag_names,
        })
        _watchlist_state_cache = normalized
        _watchlist_cache_path = WATCHLIST_FILE
        _write_json(WATCHLIST_FILE, normalized)
        return _clone_watchlist_state(normalized)


def get_watchlist() -> list[str]:
    with _lock:
        return list(_get_watchlist_state_cached()["symbols"])


def save_watchlist(symbols: list[str]) -> list[str]:
    return save_watchlist_state(symbols=symbols)["symbols"]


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
        if not drawings and not groups:
            path.unlink(missing_ok=True)
            return {
                "symbol": symbol,
                "drawings": [],
                "updated_at": int(time.time()),
            }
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


def _get_persisted_ai_settings() -> dict[str, Any]:
    global _ai_settings_cache
    with _lock:
        if _ai_settings_cache is not None and _ai_settings_cache[0] == AI_SETTINGS_FILE:
            return _ai_settings_cache[1]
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
        level = str(data.get("thinking_level") or "XHIGH").strip().upper()
        if level not in {"LOW", "MEDIUM", "HIGH", "XHIGH"}:
            level = "XHIGH"
        normalized = {
            "api_key": str(data.get("api_key") or "").strip(),
            "model": str(data.get("model") or "gemini-4-hydrogen"),
            "thinking_level": level,
            "active_skill_ids": [str(x).strip() for x in data.get("active_skill_ids", []) if str(x).strip()],
            "panel_open": bool(data.get("panel_open", False)),
        }
        _ai_settings_cache = (AI_SETTINGS_FILE, normalized)
        return normalized


def get_ai_settings(include_secret: bool = False) -> dict[str, Any]:
    with _lock:
        persisted = _get_persisted_ai_settings()
        # Env fallback is resolved at read time without leaking into persisted JSON.
        raw_key = persisted["api_key"] or str(os.environ.get("GEMINI_API_KEY") or "").strip()
        result: dict[str, Any] = {
            "has_api_key": bool(raw_key),
            "api_key_masked": _mask_api_key(raw_key),
            "model": persisted["model"],
            "thinking_level": persisted["thinking_level"],
            "active_skill_ids": list(persisted["active_skill_ids"]),
            "panel_open": persisted["panel_open"],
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
    global _ai_settings_cache
    with _lock:
        current = _get_persisted_ai_settings()
        next_key = current["api_key"]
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
                else list(current["active_skill_ids"])
            ),
            "panel_open": current["panel_open"] if panel_open is None else bool(panel_open),
        }
        if payload != current or not AI_SETTINGS_FILE.exists():
            _write_json(AI_SETTINGS_FILE, payload)
        _ai_settings_cache = (AI_SETTINGS_FILE, payload)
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
        settings = _get_persisted_ai_settings()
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
        settings = _get_persisted_ai_settings()
        active = [x for x in settings.get("active_skill_ids", []) if x != sid]
        save_ai_settings(active_skill_ids=active)
        return deleted


MAX_NOTE_TITLE_LEN = 160
MAX_NOTE_HTML_LEN = 524288
MAX_SNAPSHOT_BYTES = 12 * 1024 * 1024
_SNAPSHOT_DATA_URL_RE = re.compile(
    r"^data:image/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$",
    re.IGNORECASE,
)
_SNAPSHOT_FILENAME_RE = re.compile(r"^[A-Za-z0-9_-]{4,64}\.(?:png|jpg|jpeg|webp)$")
_SNAPSHOT_SRC_RE = re.compile(
    r"/api/storage/notes/snapshots/([A-Za-z0-9_-]{4,64}\.(?:png|jpg|jpeg|webp))"
)


def _extract_snapshot_filenames(html: str) -> set[str]:
    if not html:
        return set()
    return set(_SNAPSHOT_SRC_RE.findall(html))


def _is_snapshot_referenced(filename: str, *, ignore_note_id: str = "") -> bool:
    if not _SNAPSHOT_FILENAME_RE.match(filename):
        return False
    token = f"/api/storage/notes/snapshots/{filename}"
    if NOTES_DIR.is_dir():
        for path in NOTES_DIR.glob("*.json"):
            if path.name == "index.json":
                continue
            if ignore_note_id and path.stem == ignore_note_id:
                continue
            try:
                if token in path.read_text(encoding="utf-8", errors="ignore"):
                    return True
            except OSError:
                continue
    if NOTES_CHART_CARDS_DIR.is_dir():
        for path in NOTES_CHART_CARDS_DIR.glob("*.json"):
            try:
                if token in path.read_text(encoding="utf-8", errors="ignore"):
                    return True
            except OSError:
                continue
    return False


def _prune_unused_snapshots(candidates: set[str], *, ignore_note_id: str = "") -> None:
    remaining = {f for f in candidates if _SNAPSHOT_FILENAME_RE.match(f)}
    if not remaining:
        return

    def _scan_dir(directory: Path, skip_stem: str = "", skip_index: bool = False) -> None:
        if not remaining or not directory.is_dir():
            return
        for path in directory.glob("*.json"):
            if skip_index and path.name == "index.json":
                continue
            if skip_stem and path.stem == skip_stem:
                continue
            try:
                text = path.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            still_unused = {
                fn for fn in remaining
                if f"/api/storage/notes/snapshots/{fn}" not in text
            }
            remaining.intersection_update(still_unused)
            if not remaining:
                return

    _scan_dir(NOTES_DIR, skip_stem=ignore_note_id, skip_index=True)
    _scan_dir(NOTES_CHART_CARDS_DIR)
    if not remaining:
        return

    snap_root = NOTES_SNAPSHOTS_DIR.resolve()
    for fname in remaining:
        target = (NOTES_SNAPSHOTS_DIR / fname).resolve()
        if snap_root in target.parents and target.is_file():
            try:
                target.unlink()
            except OSError:
                pass


def save_note_snapshot(image_data_url: str) -> dict[str, Any]:
    """Decode and save a user note chart snapshot PNG/JPEG/WebP under `data/notes/snapshots/`."""
    raw_url = str(image_data_url or "").strip()
    match = _SNAPSHOT_DATA_URL_RE.match(raw_url)
    if not match:
        raise ValueError("Invalid image data URL; expected PNG, JPEG, or WebP base64 payload")
    fmt = match.group(1).lower()
    ext = "jpg" if fmt in ("jpeg", "jpg") else fmt
    b64_data = re.sub(r"\s+", "", match.group(2))
    try:
        img_bytes = base64.b64decode(b64_data, validate=True)
    except Exception as exc:
        raise ValueError(f"Invalid base64 image payload: {exc}") from exc

    if not img_bytes or len(img_bytes) > MAX_SNAPSHOT_BYTES:
        raise ValueError("Snapshot image size out of allowed bounds")

    if ext == "png" and not img_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ValueError("Invalid PNG signature")
    if ext == "jpg" and not img_bytes.startswith(b"\xff\xd8\xff"):
        raise ValueError("Invalid JPEG signature")
    if ext == "webp" and not (len(img_bytes) >= 12 and img_bytes[:4] == b"RIFF" and img_bytes[8:12] == b"WEBP"):
        raise ValueError("Invalid WebP signature")

    with _lock:
        ensure_data_dirs()
        snap_id = uuid.uuid4().hex[:16]
        filename = f"{snap_id}.{ext}"
        target = NOTES_SNAPSHOTS_DIR / filename
        tmp_path = NOTES_SNAPSHOTS_DIR / f".{filename}.{os.getpid()}.tmp"
        try:
            tmp_path.write_bytes(img_bytes)
            os.replace(tmp_path, target)
        finally:
            if tmp_path.exists():
                try:
                    tmp_path.unlink()
                except OSError:
                    pass
        return {
            "filename": filename,
            "url": f"/api/storage/notes/snapshots/{filename}",
            "bytes": len(img_bytes),
        }


def get_note_snapshot_path(filename: str) -> Path | None:
    clean = str(filename or "").strip()
    if not _SNAPSHOT_FILENAME_RE.match(clean):
        return None
    snap_root = NOTES_SNAPSHOTS_DIR.resolve()
    candidate = (NOTES_SNAPSHOTS_DIR / clean).resolve()
    if snap_root not in candidate.parents or not candidate.is_file():
        return None
    return candidate


def delete_note_snapshot(filename: str) -> bool:
    clean = str(filename or "").strip()
    if not _SNAPSHOT_FILENAME_RE.match(clean):
        return False
    with _lock:
        if _is_snapshot_referenced(clean):
            return False
        path = get_note_snapshot_path(clean)
        if not path:
            return False
        path.unlink()
        return True


def _read_notes_index() -> list[dict[str, Any]]:
    data = _read_json(NOTES_INDEX_FILE, {"notes": []})
    items = data.get("notes", []) if isinstance(data, dict) else []
    return list(items) if isinstance(items, list) else []


def _write_notes_index(items: list[dict[str, Any]]) -> None:
    _write_json(NOTES_INDEX_FILE, {"notes": items})


def _sanitize_note_id(raw_id: str | None) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_-]", "", str(raw_id or ""))
    return cleaned[:48]


def _clamp_non_neg_int(val: Any) -> int:
    try:
        return max(0, int(val))
    except (TypeError, ValueError):
        return 0


def list_notes() -> list[dict[str, Any]]:
    """Load all user-created notes from local user storage (`data/notes/`)."""
    with _lock:
        items = _read_notes_index()
        result: list[dict[str, Any]] = []
        for meta in items:
            if not isinstance(meta, dict):
                continue
            nid = _sanitize_note_id(meta.get("id"))
            if not nid:
                continue
            note_path = NOTES_DIR / f"{nid}.json"
            body = _read_json(note_path, {}) if note_path.exists() else {}
            if not isinstance(body, dict):
                body = {}
            title = str(body.get("title", meta.get("title", "")) or "")[:MAX_NOTE_TITLE_LEN]
            content_html = str(body.get("content_html", "") or "")[:MAX_NOTE_HTML_LEN]
            todos_total = _clamp_non_neg_int(body.get("todos_total", meta.get("todos_total", 0)))
            todos_done = min(
                todos_total,
                _clamp_non_neg_int(body.get("todos_done", meta.get("todos_done", 0))),
            )
            created_at = _clamp_non_neg_int(body.get("created_at", meta.get("created_at", 0)))
            updated_at = _clamp_non_neg_int(body.get("updated_at", meta.get("updated_at", created_at)))
            result.append({
                "id": nid,
                "title": title,
                "content_html": content_html,
                "todos_total": todos_total,
                "todos_done": todos_done,
                "created_at": created_at,
                "updated_at": updated_at,
            })
        result.sort(key=lambda n: n.get("updated_at", 0), reverse=True)
        return result


def save_note(
    title: str,
    content_html: str,
    note_id: str | None = None,
    todos_total: int = 0,
    todos_done: int = 0,
) -> dict[str, Any]:
    """Create or update a user note inside local user storage (`data/notes/`)."""
    with _lock:
        ensure_data_dirs()
        now_ms = int(time.time() * 1000)
        items = _read_notes_index()
        nid = _sanitize_note_id(note_id) or uuid.uuid4().hex[:12]

        clean_title = str(title or "").strip()[:MAX_NOTE_TITLE_LEN]
        clean_html = str(content_html or "")[:MAX_NOTE_HTML_LEN]
        total_count = _clamp_non_neg_int(todos_total)
        done_count = min(total_count, _clamp_non_neg_int(todos_done))

        existing_idx = next(
            (i for i, item in enumerate(items) if isinstance(item, dict) and item.get("id") == nid),
            None,
        )
        existing_meta = items[existing_idx] if existing_idx is not None else {}
        created_at = _clamp_non_neg_int(existing_meta.get("created_at")) or now_ms

        note_file = NOTES_DIR / f"{nid}.json"
        old_body = _read_json(note_file, {}) if note_file.exists() else {}
        old_html = str(old_body.get("content_html", "") or "") if isinstance(old_body, dict) else ""

        meta = {
            "id": nid,
            "title": clean_title,
            "todos_total": total_count,
            "todos_done": done_count,
            "created_at": created_at,
            "updated_at": now_ms,
        }
        full_note = {
            **meta,
            "content_html": clean_html,
        }
        _write_json(note_file, full_note)

        if existing_idx is not None:
            items[existing_idx] = meta
        else:
            items.append(meta)
        items.sort(key=lambda n: _clamp_non_neg_int(n.get("updated_at")), reverse=True)
        _write_notes_index(items)

        removed_snaps = _extract_snapshot_filenames(old_html) - _extract_snapshot_filenames(clean_html)
        _prune_unused_snapshots(removed_snaps, ignore_note_id=nid)
        return full_note


def delete_note(note_id: str) -> bool:
    """Delete a user note from local user storage (`data/notes/`)."""
    with _lock:
        nid = _sanitize_note_id(note_id)
        if not nid:
            return False
        items = _read_notes_index()
        filtered = [item for item in items if not isinstance(item, dict) or item.get("id") != nid]
        deleted = len(filtered) != len(items)
        if deleted:
            _write_notes_index(filtered)
        note_path = NOTES_DIR / f"{nid}.json"
        old_snaps: set[str] = set()
        if note_path.exists():
            old_body = _read_json(note_path, {})
            if isinstance(old_body, dict):
                old_snaps = _extract_snapshot_filenames(str(old_body.get("content_html", "") or ""))
            note_path.unlink()
            deleted = True
        _prune_unused_snapshots(old_snaps, ignore_note_id=nid)
        return deleted


def _sanitize_chart_cards(raw_cards: Any) -> list[dict[str, Any]]:
    if not isinstance(raw_cards, list):
        return []
    out: list[dict[str, Any]] = []
    for raw in raw_cards[:120]:
        if not isinstance(raw, dict):
            continue
        cid = _sanitize_note_id(raw.get("id")) or uuid.uuid4().hex[:12]
        pane_id = str(raw.get("paneId") or "price")[:32] or "price"
        try:
            t_val = float(raw.get("time"))
            p_val = float(raw.get("price"))
        except (TypeError, ValueError):
            continue
        if not (math.isfinite(t_val) and math.isfinite(p_val)):
            continue
        w_val = max(210, min(680, _clamp_non_neg_int(raw.get("w") or 290)))
        h_val = max(145, min(560, _clamp_non_neg_int(raw.get("h") or 220)))
        note_id = _sanitize_note_id(raw.get("noteId"))
        title = str(raw.get("title") or "")[:MAX_NOTE_TITLE_LEN]
        content_html = str(raw.get("contentHtml") or "")[:MAX_NOTE_HTML_LEN]
        out.append({
            "id": cid,
            "paneId": pane_id,
            "time": t_val,
            "price": p_val,
            "w": w_val,
            "h": h_val,
            "noteId": note_id,
            "title": title,
            "contentHtml": content_html,
            "toolbarCollapsed": bool(raw.get("toolbarCollapsed", False)),
        })
    return out


def get_chart_note_cards(symbol: str) -> dict[str, Any]:
    with _lock:
        path = NOTES_CHART_CARDS_DIR / f"{_safe_symbol_filename(symbol)}.json"
        data = _read_json(path, {"symbol": symbol, "cards": []})
        return {
            "symbol": data.get("symbol", symbol),
            "cards": _sanitize_chart_cards(data.get("cards", [])),
            "updated_at": data.get("updated_at"),
        }


def save_chart_note_cards(symbol: str, cards: list[dict[str, Any]]) -> dict[str, Any]:
    with _lock:
        ensure_data_dirs()
        path = NOTES_CHART_CARDS_DIR / f"{_safe_symbol_filename(symbol)}.json"
        old_data = _read_json(path, {"cards": []}) if path.exists() else {}
        old_snaps: set[str] = set()
        if isinstance(old_data, dict):
            for c in old_data.get("cards", []):
                if isinstance(c, dict):
                    old_snaps |= _extract_snapshot_filenames(str(c.get("contentHtml") or ""))

        sanitized = _sanitize_chart_cards(cards)
        new_snaps: set[str] = set()
        for c in sanitized:
            new_snaps |= _extract_snapshot_filenames(c["contentHtml"])

        payload = {
            "symbol": symbol,
            "cards": sanitized,
            "updated_at": int(time.time()),
        }
        if not sanitized:
            if path.exists():
                try:
                    path.unlink()
                except OSError:
                    _write_json(path, payload)
        else:
            _write_json(path, payload)
        _prune_unused_snapshots(old_snaps - new_snaps)
        return payload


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
    {
        "id": "actionforex",
        "name": "ActionForex",
        "url": "https://www.actionforex.com",
        "description": "Daily technical outlooks, Action Insight research and contributor chart analysis",
        "enabled": True,
    },
    {
        "id": "marketpulse",
        "name": "MarketPulse (OANDA)",
        "url": "https://www.marketpulse.com",
        "description": "Institutional macro commentary, central bank playbooks and multi-asset charts",
        "enabled": True,
    },
    {
        "id": "fxempire",
        "name": "FX Empire",
        "url": "https://www.fxempire.com",
        "description": "Frequent FX, Gold, Oil, Indices and Crypto forecasts with annotated TradingView charts",
        "enabled": True,
    },
)

DEFAULT_NEWS_HOURS = 48
ALLOWED_NEWS_HOURS = (6, 12, 24, 48, 168, 720)


def _normalize_news_hours(raw: Any) -> int:
    try:
        val = int(raw)
    except (TypeError, ValueError):
        return DEFAULT_NEWS_HOURS
    return val if val in ALLOWED_NEWS_HOURS else DEFAULT_NEWS_HOURS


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


def _format_news_settings(cached: dict[str, Any]) -> dict[str, Any]:
    builtin_map = cached["builtin_enabled"]
    builtins = [
        {
            **b,
            "enabled": bool(builtin_map.get(b["id"], b["enabled"])),
        }
        for b in DEFAULT_NEWS_BUILTINS
    ]
    return {
        "builtins": builtins,
        "custom_sources": copy.deepcopy(cached["custom_sources"]),
        "panel_open": cached["panel_open"],
        "default_hours": cached["default_hours"],
        "pair_only": cached["pair_only"],
        "category": cached["category"],
    }


def _get_news_settings_cached() -> dict[str, Any]:
    global _news_settings_cache
    with _lock:
        if _news_settings_cache is not None and _news_settings_cache[0] == NEWS_SETTINGS_FILE:
            return _news_settings_cache[1]
        data = _read_json(
            NEWS_SETTINGS_FILE,
            {
                "builtin_enabled": {b["id"]: bool(b["enabled"]) for b in DEFAULT_NEWS_BUILTINS},
                "custom_sources": [],
                "panel_open": True,
                "default_hours": DEFAULT_NEWS_HOURS,
                "pair_only": True,
                "category": "all",
            },
        )
        raw_builtin = data.get("builtin_enabled")
        raw_map = raw_builtin if isinstance(raw_builtin, dict) else {}
        builtin_enabled = {
            b["id"]: bool(raw_map.get(b["id"], b["enabled"]))
            for b in DEFAULT_NEWS_BUILTINS
        }
        normalized = {
            "builtin_enabled": builtin_enabled,
            "custom_sources": _sanitize_custom_sources(data.get("custom_sources")),
            "panel_open": bool(data.get("panel_open", True)),
            "default_hours": _normalize_news_hours(data.get("default_hours", DEFAULT_NEWS_HOURS)),
            "pair_only": bool(data.get("pair_only", True)),
            "category": _normalize_news_category(data.get("category", "all")),
        }
        _news_settings_cache = (NEWS_SETTINGS_FILE, normalized)
        return normalized


def get_news_settings() -> dict[str, Any]:
    with _lock:
        return _format_news_settings(_get_news_settings_cached())


def save_news_settings(
    *,
    builtin_enabled: dict[str, bool] | None = None,
    custom_sources: list[dict[str, Any]] | None = None,
    panel_open: bool | None = None,
    default_hours: int | None = None,
    pair_only: bool | None = None,
    category: str | None = None,
) -> dict[str, Any]:
    global _news_settings_cache
    with _lock:
        current = _get_news_settings_cached()
        cur_builtin = dict(current["builtin_enabled"])
        if isinstance(builtin_enabled, dict):
            for b in DEFAULT_NEWS_BUILTINS:
                bid = b["id"]
                if bid in builtin_enabled:
                    cur_builtin[bid] = bool(builtin_enabled[bid])

        next_custom = (
            _sanitize_custom_sources(custom_sources)
            if custom_sources is not None
            else copy.deepcopy(current["custom_sources"])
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
        _news_settings_cache = (NEWS_SETTINGS_FILE, payload)
        _write_json(NEWS_SETTINGS_FILE, payload)
        return _format_news_settings(payload)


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


def _normalize_terminal_settings(data: Any) -> dict[str, Any]:
    raw = data if isinstance(data, dict) else {}
    default_path = raw.get("default_terminal_path")
    clean_default = (
        os.path.normcase(os.path.abspath(default_path))
        if isinstance(default_path, str) and default_path.strip()
        else None
    )
    known = raw.get("known_terminals")
    offsets = raw.get("server_offsets")
    return {
        "default_terminal_path": clean_default,
        "default_terminal_display_path": str(default_path).strip()
        if isinstance(default_path, str) and default_path.strip()
        else None,
        "known_terminals": copy.deepcopy(known) if isinstance(known, dict) else {},
        "server_offsets": {
            str(k): int(v)
            for k, v in (offsets.items() if isinstance(offsets, dict) else ())
            if isinstance(v, (int, float))
        },
    }


def _get_terminal_settings_cached() -> dict[str, Any]:
    global _terminal_settings_cache
    with _lock:
        if _terminal_settings_cache is not None and _terminal_settings_cache[0] == TERMINAL_SETTINGS_FILE:
            return _terminal_settings_cache[1]
        data = _read_json(
            TERMINAL_SETTINGS_FILE,
            {
                "default_terminal_path": None,
                "known_terminals": {},
                "server_offsets": {},
            },
        )
        normalized = _normalize_terminal_settings(data)
        _terminal_settings_cache = (TERMINAL_SETTINGS_FILE, normalized)
        return normalized


def get_terminal_settings() -> dict[str, Any]:
    with _lock:
        return copy.deepcopy(_get_terminal_settings_cached())


def save_terminal_settings(
    *,
    default_terminal_path: str | None | object = ...,
    known_terminals: dict[str, Any] | None = None,
    server_offsets: dict[str, int] | None = None,
) -> dict[str, Any]:
    global _terminal_settings_cache
    with _lock:
        current = _get_terminal_settings_cached()
        if default_terminal_path is ...:
            next_default = current["default_terminal_display_path"]
        elif isinstance(default_terminal_path, str) and default_terminal_path.strip():
            next_default = os.path.abspath(default_terminal_path.strip())
        else:
            next_default = None

        payload = {
            "default_terminal_path": next_default,
            "known_terminals": copy.deepcopy(current["known_terminals"])
            if known_terminals is None
            else copy.deepcopy(dict(known_terminals)),
            "server_offsets": dict(current["server_offsets"])
            if server_offsets is None
            else {str(k): int(v) for k, v in server_offsets.items()},
        }
        normalized = _normalize_terminal_settings(payload)
        if normalized != current or not TERMINAL_SETTINGS_FILE.exists():
            _write_json(TERMINAL_SETTINGS_FILE, payload)
        _terminal_settings_cache = (TERMINAL_SETTINGS_FILE, normalized)
        return copy.deepcopy(normalized)


def upsert_terminal_metadata(path: str, meta: dict[str, Any]) -> None:
    if not path.strip():
        return
    abs_path = os.path.abspath(path)
    key = os.path.normcase(abs_path)
    with _lock:
        current = _get_terminal_settings_cached()
        prev = current["known_terminals"].get(key)
        merged = dict(prev) if isinstance(prev, dict) else {}
        merged.update(meta)
        merged["path"] = abs_path
        if isinstance(prev, dict) and prev == merged:
            return
        known = dict(current["known_terminals"])
        known[key] = merged
        save_terminal_settings(known_terminals=known)


def save_server_offset(server_name: str, offset_sec: int) -> None:
    clean = server_name.strip()
    if not clean:
        return
    next_offset = int(offset_sec)
    with _lock:
        current = _get_terminal_settings_cached()
        if current["server_offsets"].get(clean) == next_offset:
            return
        offsets = dict(current["server_offsets"])
        offsets[clean] = next_offset
        save_terminal_settings(server_offsets=offsets)
