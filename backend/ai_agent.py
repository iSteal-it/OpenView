from __future__ import annotations

import asyncio
import base64
from dataclasses import dataclass, field
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import logging
import math
import os
import random
import re
import threading
import time
import uuid
from typing import Any, Awaitable, Callable

from google import genai
from google.genai import errors as genai_errors
from google.genai import types

from mt5_bridge import RawChartingMT5Bridge, RawChartingMT5Error
import news_service
import storage

logger = logging.getLogger("rawcharting.ai_agent")
if not logger.handlers:
    _log_handler = logging.StreamHandler()
    _log_handler.setFormatter(logging.Formatter("[%(asctime)s] %(levelname)s %(name)s: %(message)s"))
    logger.addHandler(_log_handler)
logger.setLevel(logging.INFO)
logger.propagate = False

AVAILABLE_MODELS: list[dict[str, Any]] = [
    {
        "id": "gemini-4-hydrogen",
        "label": "Gemini 4 Hydrogen",
        "tier": "Free Tier",
        "default_thinking": "XHIGH",
    },
    {
        "id": "gemini-4-neon",
        "label": "Gemini 4 Neon",
        "tier": "Paid / Credits",
        "default_thinking": "XHIGH",
    },
    {
        "id": "gemini-3.8-flash",
        "label": "Gemini 3.8 Flash",
        "tier": "Free Tier",
        "default_thinking": "HIGH",
    },
    {
        "id": "gemini-3.5-flash-lite",
        "label": "Gemini 3.5 Flash-Lite",
        "tier": "Free Tier",
        "default_thinking": "MEDIUM",
    },
]

THINKING_LEVELS: list[str] = ["LOW", "MEDIUM", "HIGH", "XHIGH"]
MAX_SESSIONS = 20
MAX_TOOL_ROUNDS = 12
BACKEND_TOOL_NAMES = {"search_symbols", "get_candles", "fetch_market_news", "read_news_article"}
CANDLE_TOOL_NAMES = {"get_candles", "inspect_timeframe"}
_CONTEXT_MARKER = "[Live Chart Context]"

_RATE_LIMIT_LOCKS: dict[int, asyncio.Lock] = {}
_LAST_GEMINI_REQUEST_TS: float = 0.0

StatusCallback = Callable[[str], Awaitable[None] | None]


def _env_float(name: str, default: float, minimum: float = 0.0) -> float:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        val = float(raw)
        return val if math.isfinite(val) and val >= minimum else default
    except ValueError:
        return default


def _env_int(name: str, default: int, minimum: int = 0) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        val = int(raw)
        return val if val >= minimum else default
    except ValueError:
        return default


def _get_min_request_interval() -> float:
    return _env_float("GEMINI_MIN_REQUEST_INTERVAL_SEC", 7.0, minimum=0.0)


def _get_max_429_retries() -> int:
    return _env_int("GEMINI_MAX_429_RETRIES", 3, minimum=0)


def _get_max_tool_rounds() -> int:
    return _env_int("GEMINI_MAX_TOOL_ROUNDS", MAX_TOOL_ROUNDS, minimum=1)


def _get_media_resolution() -> str:
    raw = os.environ.get("GEMINI_MEDIA_RESOLUTION", "MEDIUM").strip().upper()
    return raw if raw in {"LOW", "MEDIUM", "HIGH"} else "MEDIUM"


def _get_fallback_model() -> str:
    return os.environ.get("GEMINI_FALLBACK_MODEL", "").strip()


def _get_rate_limit_lock() -> asyncio.Lock:
    try:
        loop_id = id(asyncio.get_running_loop())
    except RuntimeError:
        loop_id = 0
    lock = _RATE_LIMIT_LOCKS.get(loop_id)
    if lock is None:
        lock = asyncio.Lock()
        _RATE_LIMIT_LOCKS[loop_id] = lock
    return lock


async def _pace_gemini_request() -> None:
    """Enforce global per-request pacing across all sessions."""
    global _LAST_GEMINI_REQUEST_TS
    min_interval = _get_min_request_interval()
    async with _get_rate_limit_lock():
        if min_interval > 0.0 and _LAST_GEMINI_REQUEST_TS > 0.0:
            elapsed = time.monotonic() - _LAST_GEMINI_REQUEST_TS
            remaining = min_interval - elapsed
            if remaining > 0.0:
                await asyncio.sleep(remaining)
        _LAST_GEMINI_REQUEST_TS = time.monotonic()


async def _emit_status(on_status: StatusCallback | None, message: str) -> None:
    if on_status is None:
        return
    try:
        maybe = on_status(message)
        if asyncio.iscoroutine(maybe) or hasattr(maybe, "__await__"):
            await maybe  # type: ignore[misc]
    except Exception:
        pass

_DRAWING_ITEM_SCHEMA: dict[str, Any] = {
    "type": "object",
    "required": ["type", "points"],
    "properties": {
        "type": {
            "type": "string",
            "enum": [
                "hline",
                "vline",
                "hray",
                "trendline",
                "ray",
                "extendedline",
                "box",
                "fibretracement",
                "parallelchannel",
                "text",
                "callout",
                "arrow",
                "arrowmarkup",
                "arrowmarkdown",
                "datepricerange",
            ],
            "description": "Vela drawing tool type.",
        },
        "points": {
            "type": "array",
            "minItems": 1,
            "maxItems": 4,
            "items": {
                "type": "object",
                "required": ["price"],
                "properties": {
                    "time_ms": {
                        "type": "integer",
                        "description": "Anchor bar timestamp in UTC epoch ms (defaults to latest bar if omitted for hline).",
                    },
                    "price": {
                        "type": "number",
                        "description": "Anchor price level.",
                    },
                },
            },
        },
        "color": {
            "type": "string",
            "description": "Line/stroke hex color (e.g. #2962ff, #e11d48, #089981, #d97706).",
        },
        "line_width": {
            "type": "integer",
            "minimum": 1,
            "maximum": 5,
        },
        "line_style": {
            "type": "string",
            "enum": ["solid", "dashed", "dotted"],
        },
        "fill_color": {
            "type": "string",
            "description": "Optional fill hex color for box/zone drawings.",
        },
        "fill_opacity": {
            "type": "number",
            "minimum": 0,
            "maximum": 1,
            "description": "Optional fill opacity 0..1 (e.g. 0.18).",
        },
        "text": {
            "type": "string",
            "description": "Optional label/annotation text on the drawing or text tool.",
        },
        "extend_left": {"type": "boolean"},
        "extend_right": {"type": "boolean"},
    },
}


FUNCTION_DECLARATIONS: list[types.FunctionDeclaration] = [
    types.FunctionDeclaration(
        name="get_chart_state",
        description=(
            "Inspect the active chart's current state: symbol, timeframe, MT5 connection status, "
            "visible time range, loaded bar count/range, latest bar OHLCV, active Pine indicators, "
            "drawing count, watchlist symbols, and replay state."
        ),
        parameters_json_schema={
            "type": "object",
            "properties": {},
        },
    ),
    types.FunctionDeclaration(
        name="switch_market",
        description=(
            "Switch the open chart to another MT5 broker symbol and/or timeframe. "
            "Supports all 21 MT5 timeframes (1m, 2m, 3m, 4m, 5m, 6m, 10m, 12m, 15m, 20m, 30m, "
            "1h, 2h, 3h, 4h, 6h, 8h, 12h, 1D, 1W, 1M) as well as MT5 notation (M2, H6, MN1) "
            "and custom timeframes (e.g. 15s, 45m, 90m, 5h, 2D, 3M). Use whenever the user asks "
            "to open a symbol or change timeframe."
        ),
        parameters_json_schema={
            "type": "object",
            "properties": {
                "symbol": {
                    "type": "string",
                    "description": "Broker symbol name, e.g. EURUSD, GBPJPY, XAUUSD. Omit to keep current symbol.",
                },
                "timeframe": {
                    "type": "string",
                    "description": (
                        "Target timeframe: any MT5 timeframe (1m, 2m, 3m, 4m, 5m, 6m, 10m, 12m, 15m, 20m, 30m, "
                        "1h, 2h, 3h, 4h, 6h, 8h, 12h, 1D, 1W, 1M) or custom timeframe (e.g. 10s, 45m, 2D, 3M). "
                        "Omit to keep current timeframe."
                    ),
                },
            },
        },
    ),
    types.FunctionDeclaration(
        name="search_symbols",
        description="Search active MT5 Market Watch and all broker symbols by ticker or description.",
        parameters_json_schema={
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Search text such as GBPJPY, GOLD, US500. Empty string lists visible Market Watch symbols.",
                },
            },
        },
    ),
    types.FunctionDeclaration(
        name="fetch_market_news",
        description=(
            "Access the app's News & Analysis section (defaulting to Economies.com and FXStreet plus any custom sources "
            "the user added). Returns recent news and technical analysis filtered to the target chart pair (or all markets) "
            "within the selected time window (default last 24 hours), including `id`, `url`, `category`, `summary`, and "
            "whether technical charts are attached (`has_charts`, `charts`)."
        ),
        parameters_json_schema={
            "type": "object",
            "properties": {
                "symbol": {
                    "type": "string",
                    "description": "Symbol/pair (e.g. EURUSD, XAUUSD, USDJPY). Defaults to the active chart symbol.",
                },
                "category": {
                    "type": "string",
                    "enum": ["all", "analysis", "news"],
                    "description": "Filter by 'analysis', 'news', or 'all' (default 'all').",
                },
                "pair_only": {
                    "type": "boolean",
                    "description": "True (default) to strictly match the selected pair/instrument; false for broader all-market feed.",
                },
                "query": {
                    "type": "string",
                    "description": "Optional keyword filter (e.g. CPI, Fed, ECB, NFP).",
                },
                "hours": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 720,
                    "description": "Lookback window in hours (default 24, e.g. 168 for 1 week).",
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 30,
                    "description": "Maximum number of items to return (default 12, max 30).",
                },
            },
        },
    ),
    types.FunctionDeclaration(
        name="read_news_article",
        description=(
            "Read full details of a specific article from the News & Analysis section (by `article_id` or `url`) "
            "and attach its technical analysis chart image(s) visually when available so you can inspect the analyst's chart."
        ),
        parameters_json_schema={
            "type": "object",
            "properties": {
                "article_id": {
                    "type": "string",
                    "description": "Article ID returned by `fetch_market_news`.",
                },
                "url": {
                    "type": "string",
                    "description": "Article URL (can be used instead of or alongside `article_id`).",
                },
                "include_chart_images": {
                    "type": "boolean",
                    "description": "Set true (default) to attach any chart images from the analysis for visual inspection.",
                },
            },
        },
    ),
    types.FunctionDeclaration(
        name="get_candles",
        description=(
            "Fetch raw OHLCV candle data directly from the connected MetaTrader 5 terminal for any symbol and timeframe. "
            "Returns compact columnar arrays (`columns`: [\"time_ms\", \"o\", \"h\", \"l\", \"c\"] and `rows`) "
            "plus top-level period high/low/UTC summary metadata. Use `time_ms` and prices to anchor drawings."
        ),
        parameters_json_schema={
            "type": "object",
            "properties": {
                "symbol": {
                    "type": "string",
                    "description": "Symbol to fetch (defaults to active chart symbol if omitted).",
                },
                "timeframe": {
                    "type": "string",
                    "description": (
                        "Timeframe to fetch: any MT5 timeframe (1m, 2m, 3m, 4m, 5m, 6m, 10m, 12m, 15m, 20m, 30m, "
                        "1h, 2h, 3h, 4h, 6h, 8h, 12h, 1D, 1W, 1M) or custom timeframe (e.g. 10s, 45m, 2D, 3M). "
                        "Defaults to active chart timeframe if omitted."
                    ),
                },
                "count": {
                    "type": "integer",
                    "minimum": 10,
                    "maximum": 500,
                    "description": "Number of bars to fetch (default 120, max 500).",
                },
                "end_time_ms": {
                    "type": "integer",
                    "description": "Optional UTC epoch milliseconds upper bound to inspect older historical bars.",
                },
                "include_volume": {
                    "type": "boolean",
                    "description": "Set true to include per-bar volume column `v` (default false to save tokens).",
                },
            },
        },
    ),
    types.FunctionDeclaration(
        name="inspect_timeframe",
        description=(
            "Switch the chart to a target symbol/timeframe, wait for candles and active indicators to finish rendering, "
            "fetch compact columnar OHLC data (`columns`: [\"time_ms\", \"o\", \"h\", \"l\", \"c\"], `rows`, and summary metadata), "
            "and optionally capture a compressed chart snapshot—all in one call. Strongly prefer this over calling "
            "`switch_market`, `get_candles`, and `take_chart_snapshot` separately."
        ),
        parameters_json_schema={
            "type": "object",
            "required": ["timeframe"],
            "properties": {
                "timeframe": {
                    "type": "string",
                    "description": (
                        "Target timeframe to inspect: any MT5 timeframe (1m..30m, 1h..12h, 1D, 1W, 1M) "
                        "or custom timeframe (e.g. 10s, 45m, 2D, 3M)."
                    ),
                },
                "symbol": {
                    "type": "string",
                    "description": "Optional symbol (defaults to active chart symbol).",
                },
                "count": {
                    "type": "integer",
                    "minimum": 10,
                    "maximum": 500,
                    "description": "Number of OHLC candles to return (default 150, max 500).",
                },
                "include_snapshot": {
                    "type": "boolean",
                    "description": "Whether to capture and attach a compressed chart snapshot (default true).",
                },
                "include_volume": {
                    "type": "boolean",
                    "description": "Set true to include per-bar volume column `v` (default false).",
                },
            },
        },
    ),
    types.FunctionDeclaration(
        name="take_chart_snapshot",
        description=(
            "Capture a compressed live screenshot of the currently displayed chart (candlesticks, active overlays, "
            "drawings, and price/time axes) so you can inspect it visually."
        ),
        parameters_json_schema={
            "type": "object",
            "properties": {},
        },
    ),
    types.FunctionDeclaration(
        name="set_chart_viewport",
        description="Zoom, pan, apply a date range preset, set explicit visible range, or reset chart view.",
        parameters_json_schema={
            "type": "object",
            "properties": {
                "preset": {
                    "type": "string",
                    "enum": ["1D", "1W", "1M", "3M", "6M", "1Y", "YTD", "ALL"],
                    "description": "Optional TradingView-style date preset over loaded bars.",
                },
                "from_ms": {
                    "type": "integer",
                    "description": "Optional left edge timestamp in epoch ms.",
                },
                "to_ms": {
                    "type": "integer",
                    "description": "Optional right edge timestamp in epoch ms.",
                },
                "reset_view": {
                    "type": "boolean",
                    "description": "Set true to reset zoom & auto-scale back to default view.",
                },
            },
        },
    ),
    types.FunctionDeclaration(
        name="list_drawings",
        description="List all user drawings currently on the active chart (IDs, types, coordinates, text, and style).",
        parameters_json_schema={
            "type": "object",
            "properties": {},
        },
    ),
    types.FunctionDeclaration(
        name="add_drawing",
        description=(
            "Create a single drawing directly on the active chart and save it. "
            "Use 1 point for hline/vline/hray/text/arrowmarkup/arrowmarkdown; "
            "use 2 points for trendline/ray/extendedline/box/fibretracement/arrow/datepricerange; "
            "use 3 points for parallelchannel. Call get_candles first when you need exact bar timestamps and prices. "
            "Prefer `add_drawings` whenever adding 2 or more drawings."
        ),
        parameters_json_schema=_DRAWING_ITEM_SCHEMA,
    ),
    types.FunctionDeclaration(
        name="add_drawings",
        description=(
            "Create multiple drawings on the active chart in one batch call and save them together. "
            "Strongly prefer this over repeated single `add_drawing` calls whenever plotting multiple levels, "
            "zones, patterns, or trade plans on a timeframe."
        ),
        parameters_json_schema={
            "type": "object",
            "required": ["drawings"],
            "properties": {
                "drawings": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 50,
                    "items": _DRAWING_ITEM_SCHEMA,
                    "description": "Ordered list of drawing specifications to create on the active chart.",
                },
            },
        },
    ),
    types.FunctionDeclaration(
        name="update_drawing",
        description="Modify an existing drawing by ID (reposition points, recolor, rename label text, toggle visibility or lock).",
        parameters_json_schema={
            "type": "object",
            "required": ["id"],
            "properties": {
                "id": {"type": "string"},
                "visible": {"type": "boolean"},
                "locked": {"type": "boolean"},
                "color": {"type": "string"},
                "line_width": {"type": "integer"},
                "line_style": {"type": "string", "enum": ["solid", "dashed", "dotted"]},
                "text": {"type": "string"},
                "points": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "required": ["time_ms", "price"],
                        "properties": {
                            "time_ms": {"type": "integer"},
                            "price": {"type": "number"},
                        },
                    },
                },
            },
        },
    ),
    types.FunctionDeclaration(
        name="remove_drawings",
        description="Delete specific drawings by ID, or clear all drawings on the current chart symbol.",
        parameters_json_schema={
            "type": "object",
            "properties": {
                "ids": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Specific drawing IDs to delete.",
                },
                "clear_all": {
                    "type": "boolean",
                    "description": "Set true to delete all drawings on the current chart symbol.",
                },
            },
        },
    ),
    types.FunctionDeclaration(
        name="manage_watchlist",
        description=(
            "Inspect or modify the user's chart Watchlist (`list`, `add`, `remove`, `open`, "
            "`add_section`, `set_flag`, `set_label`, `move`)."
        ),
        parameters_json_schema={
            "type": "object",
            "required": ["action"],
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["list", "add", "remove", "open", "add_section", "set_flag", "set_label", "move"],
                },
                "symbol": {
                    "type": "string",
                    "description": "Symbol name (required for add, remove, open, set_flag, set_label, move).",
                },
                "section": {
                    "type": "string",
                    "description": "Optional section title (for add, add_section, or move).",
                },
                "title": {
                    "type": "string",
                    "description": "Section title (for add_section).",
                },
                "before_symbol": {
                    "type": "string",
                    "description": "Optional symbol name to insert before (for add_section or move).",
                },
                "flag": {
                    "type": "string",
                    "enum": ["none", "red", "orange", "yellow", "green", "cyan", "blue", "purple"],
                    "description": "Color flag for set_flag or add.",
                },
                "label": {
                    "type": "string",
                    "description": "Short custom text label for set_label or add (empty string clears).",
                },
            },
        },
    ),
    types.FunctionDeclaration(
        name="list_indicators",
        description="List all saved Pine Script indicators (and whether active/visible on chart) plus native indicators like Volume.",
        parameters_json_schema={
            "type": "object",
            "properties": {},
        },
    ),
    types.FunctionDeclaration(
        name="get_indicator_data",
        description="Read current plot values and execution variables from active Pine Script indicators on the chart.",
        parameters_json_schema={
            "type": "object",
            "properties": {
                "indicator_id": {
                    "type": "string",
                    "description": "Optional specific indicator ID. Omit to read all active Pine indicators.",
                },
            },
        },
    ),
    types.FunctionDeclaration(
        name="manage_indicator",
        description="Add, update, show/hide, or remove a custom Pine Script (v5/v6) indicator on the chart.",
        parameters_json_schema={
            "type": "object",
            "required": ["action"],
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["add", "update", "toggle_visibility", "remove"],
                },
                "id": {
                    "type": "string",
                    "description": "Saved indicator ID (for update, toggle_visibility, remove).",
                },
                "name": {
                    "type": "string",
                    "description": "Indicator display name (used when adding or updating).",
                },
                "code": {
                    "type": "string",
                    "description": "Valid Pine Script v5 or v6 source code (required for add/update code).",
                },
                "visible": {
                    "type": "boolean",
                    "description": "Target visibility (used for toggle_visibility).",
                },
            },
        },
    ),
    types.FunctionDeclaration(
        name="control_replay",
        description="Control Bar/Candle Replay (`start`, `play`, `pause`, `step`, `stop`).",
        parameters_json_schema={
            "type": "object",
            "required": ["action"],
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["start", "play", "pause", "step", "stop"],
                },
                "from_time_ms": {
                    "type": "integer",
                    "description": "Timestamp in epoch ms to cut & start replay from (required for action='start').",
                },
                "step_count": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 50,
                    "description": "Optional number of candles to step forward for action='step' (default 1).",
                },
                "speed_ms": {
                    "type": "integer",
                    "minimum": 100,
                    "maximum": 5000,
                    "description": "Optional playback interval in ms (e.g. 1000 for 1x, 500 for 2x).",
                },
            },
        },
    ),
]


class _QuotaBlockedError(RuntimeError):
    """Non-recoverable quota/limit exhaustion (e.g. RPD or limit: 0)."""


def _decode_image_data(raw: str) -> tuple[bytes, str]:
    cleaned = raw.strip()
    mime_type = "image/png"
    if cleaned.startswith("data:") and "," in cleaned:
        header, cleaned = cleaned.split(",", 1)
        semi = header[5:].split(";", 1)[0].strip().lower()
        if semi.startswith("image/"):
            mime_type = semi
    return base64.b64decode(cleaned), mime_type


def _is_rate_limit_error(exc: Exception) -> bool:
    code = getattr(exc, "code", None)
    status = str(getattr(exc, "status", "") or "").upper()
    if code == 429 or status == "RESOURCE_EXHAUSTED":
        return True
    low = str(exc).lower()
    return "429" in low and ("resource_exhausted" in low or "quota" in low or "rate" in low)


def _parse_retry_after_header(exc: Exception) -> float | None:
    resp = getattr(exc, "response", None)
    headers = getattr(resp, "headers", None)
    if not headers:
        return None
    raw = None
    try:
        raw = headers.get("retry-after") or headers.get("Retry-After")
    except Exception:
        return None
    if not raw:
        return None
    raw_str = str(raw).strip()
    try:
        val = float(raw_str)
        return val if math.isfinite(val) and val > 0 else None
    except ValueError:
        pass
    try:
        dt = parsedate_to_datetime(raw_str)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        delta = (dt - datetime.now(timezone.utc)).total_seconds()
        return delta if delta > 0 else None
    except Exception:
        return None


def _parse_duration_seconds(raw: Any) -> float | None:
    if raw is None:
        return None
    text = str(raw).strip()
    if not text:
        return None
    m = re.fullmatch(r"(\d+(?:\.\d+)?)s?", text, flags=re.IGNORECASE)
    if m:
        val = float(m.group(1))
        return val if math.isfinite(val) and val > 0 else None
    return None


def _classify_429_error(exc: Exception) -> tuple[bool, str, float | None]:
    """Return (non_recoverable, reason, retry_delay_sec) for a 429 error."""
    details = getattr(exc, "details", None)
    msg_text = str(exc)
    low_all = msg_text.lower()

    non_recoverable = False
    reason = "Rate limit exceeded"
    delays: list[float] = []

    header_delay = _parse_retry_after_header(exc)
    if header_delay is not None:
        delays.append(header_delay)

    # Walk structured error payload (QuotaFailure & RetryInfo)
    stack: list[Any] = [details] if details is not None else []
    while stack:
        cur = stack.pop()
        if isinstance(cur, dict):
            if "retryDelay" in cur:
                d = _parse_duration_seconds(cur.get("retryDelay"))
                if d is not None:
                    delays.append(d)
            if "violations" in cur and isinstance(cur["violations"], list):
                for v in cur["violations"]:
                    if not isinstance(v, dict):
                        continue
                    q_id = str(v.get("quotaId", "") or "")
                    q_metric = str(v.get("quotaMetric", "") or "")
                    q_desc = str(v.get("description", "") or "")
                    q_val = str(v.get("quotaValue", "") or "").strip()
                    combo = f"{q_id} {q_metric} {q_desc}".lower()
                    if q_val == "0":
                        non_recoverable = True
                        reason = "Model quota limit is 0 on the active tier"
                    if "requestsperday" in combo or "perday" in combo or "per day" in combo or "daily" in combo:
                        non_recoverable = True
                        reason = "Daily API quota (RPD) exhausted"
            for val in cur.values():
                if isinstance(val, (dict, list)):
                    stack.append(val)
        elif isinstance(cur, list):
            stack.extend(cur)

    # Fallback text checks
    if re.search(r"\blimit\s*:\s*0\b", low_all) or "quota limit is 0" in low_all:
        non_recoverable = True
        reason = "Model quota limit is 0 on the active tier"
    if (
        "requestsperday" in low_all
        or "perday" in low_all
        or "per day" in low_all
        or "daily limit" in low_all
        or "daily quota" in low_all
    ):
        non_recoverable = True
        reason = "Daily API quota (RPD) exhausted"

    for pat in (
        r"retry\s+in\s+(\d+(?:\.\d+)?)s?\b",
        r"retry(?:Delay|_delay)['\"]?\s*[:=]\s*['\"]?(\d+(?:\.\d+)?)s?",
    ):
        for match in re.finditer(pat, msg_text, flags=re.IGNORECASE):
            val = float(match.group(1))
            if math.isfinite(val) and val > 0:
                delays.append(val)

    best_delay = max(delays) if delays else None
    return non_recoverable, reason, best_delay


def _resolve_media_resolution(level: str) -> Any:
    enum_cls = getattr(types, "MediaResolution", None)
    if enum_cls is None:
        return None
    mapping = {
        "LOW": "MEDIA_RESOLUTION_LOW",
        "MEDIUM": "MEDIA_RESOLUTION_MEDIUM",
        "HIGH": "MEDIA_RESOLUTION_HIGH",
    }
    attr = mapping.get(level.upper(), "MEDIA_RESOLUTION_MEDIUM")
    return getattr(enum_cls, attr, None)


def _format_chart_context_block(chart_context: dict[str, Any]) -> str:
    parts = [
        f"Symbol={chart_context.get('symbol', 'EURUSD')}",
        f"TF={chart_context.get('timeframe', '1h')}",
        f"MT5={chart_context.get('mt5_status', 'unknown')}",
    ]
    if chart_context.get("timezone"):
        parts.append(f"TZ={chart_context['timezone']}")
    if chart_context.get("visible_from_utc") and chart_context.get("visible_to_utc"):
        parts.append(f"Viewport={chart_context['visible_from_utc']}..{chart_context['visible_to_utc']}")
    if chart_context.get("latest_bar"):
        b = chart_context["latest_bar"]
        parts.append(f"Latest=O:{b.get('open')} H:{b.get('high')} L:{b.get('low')} C:{b.get('close')}")
    if chart_context.get("indicators"):
        parts.append("Indicators=" + ", ".join(str(x) for x in chart_context["indicators"]))
    if chart_context.get("news"):
        n = chart_context["news"]
        parts.append(
            f"NewsSection={','.join(n.get('active_sources') or [])} ({n.get('hours', 24)}h, pair_only={n.get('pair_only', True)})"
        )
    parts.append(f"Drawings={chart_context.get('drawing_count', 0)}")
    return f"{_CONTEXT_MARKER} " + " | ".join(parts)


def _log_usage_telemetry(model: str, tool_round: int, response: Any) -> None:
    meta = getattr(response, "usage_metadata", None)
    if meta is None:
        return
    prompt_tok = getattr(meta, "prompt_token_count", None)
    cand_tok = getattr(meta, "candidates_token_count", None)
    cached_tok = getattr(meta, "cached_content_token_count", None)
    total_tok = getattr(meta, "total_token_count", None)
    logger.info(
        "Gemini usage | model=%s tool_round=%d prompt_tokens=%s candidates_tokens=%s cached_tokens=%s total_tokens=%s",
        model,
        tool_round,
        prompt_tok,
        cand_tok,
        cached_tok if cached_tok is not None else 0,
        total_tok,
    )


def _format_utc(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc).strftime("%Y-%m-%d %H:%M")


def _extract_response_parts(response: Any) -> tuple[str, str, list[Any], Any]:
    """Return (answer_text, thought_text, function_calls, candidate_content)."""
    candidate = None
    if getattr(response, "candidates", None):
        candidate = response.candidates[0]
    content = getattr(candidate, "content", None)

    answer_chunks: list[str] = []
    thought_chunks: list[str] = []
    if content is not None and getattr(content, "parts", None):
        for part in content.parts:
            text_val = getattr(part, "text", None)
            if not text_val:
                continue
            if getattr(part, "thought", False):
                thought_chunks.append(text_val)
            else:
                answer_chunks.append(text_val)

    fcalls = list(getattr(response, "function_calls", None) or [])
    return ("\n".join(answer_chunks).strip(), "\n".join(thought_chunks).strip(), fcalls, content)


def _match_mentioned_skills(message: str, skills: list[dict[str, Any]]) -> list[str]:
    """Detect `@SkillName` mentions cleanly in user prompt."""
    matched: list[str] = []
    low = message.lower()
    for sk in skills:
        name = str(sk.get("name", "")).strip()
        if not name:
            continue
        slug = re.sub(r"\s+", "-", name.lower())
        if f"@{name.lower()}" in low or f"@{slug}" in low:
            matched.append(str(sk["id"]))
    return matched


def _round_price(val: Any, digits: int | None) -> float:
    num = float(val)
    if isinstance(digits, int) and 0 <= digits <= 10:
        return round(num, digits)
    return num


def _part_has_inline_image(part: types.Part) -> bool:
    if getattr(part, "inline_data", None) is not None:
        return True
    fr = getattr(part, "function_response", None)
    return fr is not None and bool(getattr(fr, "parts", None))


def _part_has_candle_rows(part: types.Part) -> bool:
    fr = getattr(part, "function_response", None)
    if fr is None or getattr(fr, "name", None) not in CANDLE_TOOL_NAMES:
        return False
    resp = getattr(fr, "response", None) or {}
    return "rows" in resp or "candles" in resp


def _part_has_news_items(part: types.Part) -> bool:
    fr = getattr(part, "function_response", None)
    if fr is None:
        return False
    fname = getattr(fr, "name", None)
    resp = getattr(fr, "response", None) or {}
    if fname == "fetch_market_news":
        return "items" in resp
    if fname == "read_news_article":
        return "paragraphs" in resp
    return False


def _prune_heavy_history(
    contents: list[types.Content],
    *,
    keep_images: int = 1,
    keep_candles: int = 1,
    keep_news: int = 1,
    protect_last_unseen: bool = True,
) -> None:
    """Strip earlier snapshot bytes, raw candle rows, and news item lists from history once inspected."""
    if not contents:
        return

    unseen_idx = (
        len(contents) - 1
        if (protect_last_unseen and getattr(contents[-1], "role", None) == "user")
        else -1
    )

    unseen_has_image = False
    unseen_has_candles = False
    unseen_has_news = False
    if unseen_idx >= 0:
        for p in getattr(contents[unseen_idx], "parts", None) or []:
            if _part_has_inline_image(p):
                unseen_has_image = True
            if _part_has_candle_rows(p):
                unseen_has_candles = True
            if _part_has_news_items(p):
                unseen_has_news = True

    images_left = 0 if unseen_has_image else max(0, keep_images)
    candles_left = 0 if unseen_has_candles else max(0, keep_candles)
    news_left = 0 if unseen_has_news else max(0, keep_news)

    for idx in range(len(contents) - 1, -1, -1):
        if idx == unseen_idx:
            continue
        content = contents[idx]
        if getattr(content, "role", None) != "user":
            continue
        parts = list(getattr(content, "parts", None) or [])
        if not parts:
            continue

        new_parts_rev: list[types.Part] = []
        changed = False
        has_fr_in_turn = any(getattr(p, "function_response", None) is not None for p in parts)
        for part in reversed(parts):
            if getattr(part, "inline_data", None) is not None:
                if images_left > 0:
                    images_left -= 1
                    new_parts_rev.append(part)
                else:
                    changed = True
                    new_parts_rev.append(
                        types.Part.from_text(text="[Earlier attached image omitted from history]")
                    )
                continue

            # Drop superseded dynamic chart-context notes inside earlier tool-response turns.
            txt = getattr(part, "text", None)
            if has_fr_in_turn and isinstance(txt, str) and txt.startswith(_CONTEXT_MARKER):
                changed = True
                continue

            fr = getattr(part, "function_response", None)
            if fr is not None:
                resp = dict(getattr(fr, "response", None) or {})
                fr_parts = getattr(fr, "parts", None)
                part_changed = False

                if fr_parts:
                    if images_left > 0:
                        images_left -= 1
                    else:
                        fr_parts = None
                        resp["image_pruned"] = True
                        resp["note"] = "Earlier chart snapshot pruned after inspection."
                        part_changed = True

                if getattr(fr, "name", None) in CANDLE_TOOL_NAMES and ("rows" in resp or "candles" in resp):
                    if candles_left > 0:
                        candles_left -= 1
                    else:
                        resp.pop("rows", None)
                        resp.pop("candles", None)
                        resp.pop("columns", None)
                        resp["rows_pruned"] = True
                        part_changed = True

                if getattr(fr, "name", None) == "fetch_market_news" and "items" in resp:
                    if news_left > 0:
                        news_left -= 1
                    else:
                        resp.pop("items", None)
                        resp["items_pruned"] = True
                        part_changed = True

                if getattr(fr, "name", None) == "read_news_article" and "paragraphs" in resp:
                    if news_left > 0:
                        news_left -= 1
                    else:
                        resp.pop("paragraphs", None)
                        resp["paragraphs_pruned"] = True
                        part_changed = True

                if part_changed:
                    changed = True
                    new_parts_rev.append(
                        types.Part(
                            function_response=types.FunctionResponse(
                                id=fr.id,
                                name=fr.name,
                                response=resp,
                                parts=fr_parts,
                            )
                        )
                    )
                    continue

            new_parts_rev.append(part)

        if changed:
            new_parts_rev.reverse()
            contents[idx] = types.Content(role="user", parts=new_parts_rev)


def _finalize_interrupted_tool_turn(sess: AISession) -> None:
    """Close any dangling model function_call turn before a new user prompt arrives."""
    if not sess.contents:
        sess.pending_backend_parts = []
        sess.last_pending_calls = []
        return
    last = sess.contents[-1]
    if getattr(last, "role", None) != "model":
        return
    fcalls = [
        p.function_call
        for p in (getattr(last, "parts", None) or [])
        if getattr(p, "function_call", None) is not None
    ]
    if not fcalls:
        return

    parts: list[types.Part] = list(sess.pending_backend_parts)
    handled_keys: list[tuple[str | None, str | None]] = []
    for p in parts:
        fr = getattr(p, "function_response", None)
        if fr is not None:
            handled_keys.append((fr.id, fr.name))

    for fc in fcalls:
        key = (fc.id, fc.name)
        if key in handled_keys:
            handled_keys.remove(key)
            continue
        parts.append(
            types.Part(
                function_response=types.FunctionResponse(
                    id=fc.id,
                    name=fc.name,
                    response={"ok": False, "error": "Tool execution interrupted before completion."},
                )
            )
        )
    sess.contents.append(types.Content(role="user", parts=parts))
    sess.pending_backend_parts = []
    sess.last_pending_calls = []
    sess.pending_call_id_map = {}


@dataclass
class AISession:
    session_id: str
    active_symbol: str
    active_tf: str
    contents: list[types.Content] = field(default_factory=list)
    updated_at: float = field(default_factory=time.time)
    last_pending_calls: list[dict[str, Any]] = field(default_factory=list)
    pending_call_id_map: dict[str, str | None] = field(default_factory=dict)
    pending_backend_parts: list[types.Part] = field(default_factory=list)
    turn_rounds_used: int = 0
    turn_model: str | None = None
    turn_fallback_from: str | None = None
    turn_skill_ids: list[str] = field(default_factory=list)


class GeminiChartAgent:
    """Manages Gemini multi-turn sessions, ThinkingConfig, Skills, and backend/frontend tool execution."""

    def __init__(self, bridge: RawChartingMT5Bridge) -> None:
        self._bridge = bridge
        self._sessions: dict[str, AISession] = {}
        self._clients_lock = threading.Lock()
        self._clients_by_key: dict[str, genai.Client] = {}

    def _get_client(self, api_key: str) -> genai.Client:
        with self._clients_lock:
            client = self._clients_by_key.get(api_key)
            if client is None:
                if len(self._clients_by_key) >= 4:
                    oldest_key = next(iter(self._clients_by_key))
                    self._clients_by_key.pop(oldest_key, None)
                client = genai.Client(api_key=api_key)
                self._clients_by_key[api_key] = client
            return client

    def reset_session(self, session_id: str | None = None) -> None:
        if session_id:
            self._sessions.pop(session_id, None)
        else:
            self._sessions.clear()

    def _get_or_create_session(
        self,
        session_id: str | None,
        symbol: str,
        tf: str,
    ) -> AISession:
        if session_id and session_id in self._sessions:
            sess = self._sessions[session_id]
            sess.active_symbol = symbol
            sess.active_tf = tf
            sess.updated_at = time.time()
            return sess

        # Evict oldest sessions when over capacity.
        while len(self._sessions) >= MAX_SESSIONS:
            oldest_id = min(self._sessions.items(), key=lambda kv: kv[1].updated_at)[0]
            self._sessions.pop(oldest_id, None)

        new_id = session_id or uuid.uuid4().hex[:16]
        sess = AISession(session_id=new_id, active_symbol=symbol, active_tf=tf)
        self._sessions[new_id] = sess
        return sess

    def _build_system_instruction(
        self,
        active_skill_ids: list[str],
    ) -> str:
        """Build a static, cache-friendly system prompt with no per-turn dynamic values."""
        all_skills = storage.list_skills()
        active_set = set(active_skill_ids)
        selected_skills = [
            s for s in all_skills
            if s["id"] in active_set and str(s.get("instructions", "")).strip()
        ]

        base = (
            "You are the integrated AI Trading Chart Copilot, connected directly to the user's "
            "active MetaTrader 5 terminal and the @luxalgo/vela charting engine.\n\n"
            "Capabilities & Rules:\n"
            "1. You have full programmatic control of the chart via tools: inspect a timeframe in one step (`inspect_timeframe`), "
            "switch symbol/timeframe (`switch_market`), fetch MT5 OHLCV data (`get_candles`), search broker symbols (`search_symbols`), "
            "access the integrated News & Analysis section (`fetch_market_news` for Economies.com, FXStreet, and any user-added sources, "
            "plus `read_news_article` to read full analysis text and visually inspect attached analysis chart images), "
            "capture compressed chart snapshots (`take_chart_snapshot`), "
            "zoom/pan/reset (`set_chart_viewport`), read Pine indicator data "
            "(`get_indicator_data`), draw/edit/delete annotations (`add_drawing`, `add_drawings`, `update_drawing`, `remove_drawings`, "
            "`list_drawings`), manage watchlist (`manage_watchlist`), add/edit/toggle Pine Script v5/v6 indicators (`manage_indicator`), "
            "and control Candle Replay (`control_replay`).\n"
            "2. Tool Efficiency: Prefer `inspect_timeframe` over calling `switch_market`, `get_candles`, and `take_chart_snapshot` "
            "separately when analyzing a timeframe, and prefer `add_drawings` to place multiple annotations in one batch call. "
            "When the user asks about news, market outlook, or analyst charts for a pair, use `fetch_market_news` and then "
            "`read_news_article` on items with `has_charts: true` to inspect the actual chart images and full analysis.\n"
            "3. Visual & Price Accuracy: Use `inspect_timeframe` or `get_candles` (compact `columns` + `rows`: `[time_ms, o, h, l, c]`) "
            "BEFORE drawing sloped trendlines, boxes, or fibs so annotations anchor on exact candle `time_ms` and price levels.\n"
            "4. Truthfulness: Never invent prices, indicator values, or timestamps. Read them with tools.\n"
            "5. Scope: Never suggest placing trades directly—there is no order execution in RawCharting.\n"
            "6. Keep responses crisp, structured, and trader-focused."
        )

        if selected_skills:
            skill_blocks = []
            for sk in selected_skills:
                desc = f"\nDescription: {sk['description']}" if sk.get("description") else ""
                skill_blocks.append(
                    f"=== ACTIVE SKILL: {sk['name']} ==={desc}\n{sk['instructions'].strip()}"
                )
            base += "\n\nActive User Skills / Rules (Follow Strictly):\n\n" + "\n\n".join(skill_blocks)

        return base

    async def _execute_backend_tool(
        self,
        name: str,
        args: dict[str, Any],
        sess: AISession,
    ) -> tuple[dict[str, Any], list[types.FunctionResponsePart] | None]:
        try:
            if name == "search_symbols":
                query = str(args.get("query") or "")
                res = await self._bridge.run(self._bridge.get_symbols_sync, query)
                return {
                    "ok": True,
                    "scope": res.get("scope"),
                    "count": len(res.get("symbols", [])),
                    "symbols": res.get("symbols", [])[:40],
                }, None

            if name == "fetch_market_news":
                news_cfg = storage.get_news_settings()
                query = str(args.get("query") or "").strip()
                raw_sym = args.get("symbol")
                symbol = (
                    str(raw_sym).strip()
                    if raw_sym is not None
                    else ("" if query else sess.active_symbol)
                )
                category = str(args.get("category") or news_cfg.get("category") or "all").strip().lower()
                if category not in {"all", "analysis", "news"}:
                    category = "all"
                pair_only = (
                    bool(args["pair_only"])
                    if "pair_only" in args
                    else (False if (query and raw_sym is None) else bool(news_cfg.get("pair_only", True)))
                )
                hours = int(args.get("hours") or news_cfg.get("default_hours") or 48)
                hours = max(1, min(hours, 720))
                limit = int(args.get("limit") or 12)
                limit = max(1, min(limit, 30))

                symbol_meta = (
                    await self._bridge.get_symbol_meta_for_news(
                        symbol,
                        allow_ipc=news_service.needs_broker_metadata(symbol),
                    )
                    if (pair_only and symbol)
                    else None
                )
                feed = await news_service.get_news_feed(
                    symbol=symbol,
                    hours=hours,
                    category=category,
                    pair_only=pair_only,
                    query=query,
                    limit=limit,
                    symbol_meta=symbol_meta,
                )
                compact_items = [
                    {
                        "article_id": it["id"],
                        "source": it["source"],
                        "category": it["category"],
                        "published_utc": it.get("published_utc") or "unknown",
                        "title": it["title"],
                        "url": it["url"],
                        "match": it.get("match_label") or "",
                        "has_charts": bool(it.get("has_charts")),
                        "chart_count": len(it.get("charts") or []),
                        **({"summary": it["summary"]} if it.get("summary") else {}),
                    }
                    for it in feed.get("items") or []
                ]
                return {
                    "ok": True,
                    "symbol": feed.get("symbol"),
                    "category": feed.get("category"),
                    "pair_only": feed.get("pair_only"),
                    "hours": feed.get("hours"),
                    "active_sources": feed.get("active_sources"),
                    "fetched_utc": feed.get("fetched_utc"),
                    "total_matched": feed.get("total_matched"),
                    "count": len(compact_items),
                    "items": compact_items,
                    **({"errors": feed["errors"]} if feed.get("errors") else {}),
                }, None

            if name == "read_news_article":
                article_id = str(args.get("article_id") or "").strip()
                url = str(args.get("url") or "").strip()
                include_charts = bool(args.get("include_chart_images", True))
                detail = await news_service.get_article_detail(url=url, article_id=article_id)

                fr_parts: list[types.FunctionResponsePart] = []
                attached_captions: list[str] = []
                if include_charts:
                    for ch in (detail.get("charts") or [])[:2]:
                        c_url = str(ch.get("url") or "").strip()
                        if not c_url:
                            continue
                        try:
                            img_bytes, img_mime = await news_service.fetch_news_image(
                                c_url,
                                str(ch.get("fallback_url") or ""),
                            )
                            fr_parts.append(
                                types.FunctionResponsePart.from_bytes(data=img_bytes, mime_type=img_mime)
                            )
                            attached_captions.append(str(ch.get("caption") or "Analysis Chart"))
                        except Exception:
                            continue

                return {
                    "ok": True,
                    "article_id": detail.get("id"),
                    "source": detail.get("source"),
                    "category": detail.get("category"),
                    "title": detail.get("title"),
                    "published_utc": detail.get("published_utc"),
                    "url": detail.get("url"),
                    "summary": detail.get("summary"),
                    "paragraphs": detail.get("paragraphs") or [],
                    "chart_count": len(detail.get("charts") or []),
                    "attached_chart_images": len(fr_parts),
                    "attached_chart_captions": attached_captions,
                    **({"note": detail["external_note"]} if detail.get("external_note") else {}),
                }, (fr_parts or None)

            if name == "get_candles":
                symbol = str(args.get("symbol") or sess.active_symbol).strip()
                tf = str(args.get("timeframe") or sess.active_tf).strip()
                count = int(args.get("count") or 120)
                count = max(10, min(count, 500))
                include_volume = bool(args.get("include_volume", False))
                end_time_ms = args.get("end_time_ms")
                to_ms = int(end_time_ms) if end_time_ms is not None else None

                res = await self._bridge.run(
                    self._bridge.get_bars_sync,
                    symbol,
                    tf,
                    count,
                    to_ms,
                )
                bars = res.get("bars", [])
                if not bars:
                    return {"ok": True, "symbol": symbol, "timeframe": tf, "columns": [], "rows": [], "count": 0}, None

                digits = res.get("digits")
                high_bar = max(bars, key=lambda b: b["high"])
                low_bar = min(bars, key=lambda b: b["low"])
                columns = ["time_ms", "o", "h", "l", "c"]
                if include_volume:
                    columns.append("v")

                rows = []
                for b in bars:
                    row: list[Any] = [
                        b["time"],
                        _round_price(b["open"], digits),
                        _round_price(b["high"], digits),
                        _round_price(b["low"], digits),
                        _round_price(b["close"], digits),
                    ]
                    if include_volume:
                        row.append(b.get("volume", 0))
                    rows.append(row)

                return {
                    "ok": True,
                    "symbol": res.get("symbol", symbol),
                    "timeframe": res.get("tf", tf),
                    "digits": digits,
                    "count": len(rows),
                    "oldest_ms": bars[0]["time"],
                    "oldest_utc": _format_utc(bars[0]["time"]),
                    "newest_ms": bars[-1]["time"],
                    "newest_utc": _format_utc(bars[-1]["time"]),
                    "period_high": _round_price(high_bar["high"], digits),
                    "period_high_ms": high_bar["time"],
                    "period_high_utc": _format_utc(high_bar["time"]),
                    "period_low": _round_price(low_bar["low"], digits),
                    "period_low_ms": low_bar["time"],
                    "period_low_utc": _format_utc(low_bar["time"]),
                    "latest_close": _round_price(bars[-1]["close"], digits),
                    "columns": columns,
                    "rows": rows,
                }, None
        except RawChartingMT5Error as exc:
            return {"ok": False, "error": exc.message, "code": exc.code}, None
        except Exception as exc:
            return {"ok": False, "error": str(exc)}, None

        return {"ok": False, "error": f"Unknown backend tool: {name}"}, None

    def _call_model_sync(
        self,
        api_key: str,
        model: str,
        thinking_level: str,
        system_instruction: str,
        contents: list[types.Content],
        *,
        media_resolution: str = "MEDIUM",
        include_tools: bool = True,
    ) -> Any:
        client = self._get_client(api_key)
        all_tools = [types.Tool(function_declarations=FUNCTION_DECLARATIONS)]
        resolved_media = _resolve_media_resolution(media_resolution)

        def make_config(
            level: str | None,
            use_media: bool,
            use_mode_none: bool,
        ) -> types.GenerateContentConfig:
            thinking_cfg = (
                types.ThinkingConfig(thinking_level=level, include_thoughts=True)
                if level is not None
                else None
            )
            kwargs: dict[str, Any] = {
                "system_instruction": system_instruction,
                "thinking_config": thinking_cfg,
                "temperature": 0.3,
            }
            if include_tools:
                kwargs["tools"] = all_tools
            elif use_mode_none:
                kwargs["tools"] = all_tools
                kwargs["tool_config"] = types.ToolConfig(
                    function_calling_config=types.FunctionCallingConfig(mode="NONE")
                )
            if use_media and resolved_media is not None:
                kwargs["media_resolution"] = resolved_media
            return types.GenerateContentConfig(**kwargs)

        levels_to_try: list[str | None] = [thinking_level]
        if thinking_level == "XHIGH":
            levels_to_try.append("HIGH")
        levels_to_try.append(None)

        level_idx = 0
        use_media = resolved_media is not None
        use_mode_none = False
        while True:
            level = levels_to_try[level_idx]
            try:
                return client.models.generate_content(
                    model=model,
                    contents=contents,
                    config=make_config(level, use_media, use_mode_none),
                )
            except genai_errors.ClientError as exc:
                if getattr(exc, "code", None) != 400:
                    raise
                msg_low = str(exc).lower()
                if ("thinking" in msg_low or "thinking_level" in msg_low) and level_idx < len(levels_to_try) - 1:
                    level_idx += 1
                    continue
                if use_media and ("media_resolution" in msg_low or "mediaresolution" in msg_low or "media resolution" in msg_low):
                    use_media = False
                    continue
                if not include_tools and not use_mode_none and ("tool" in msg_low or "function" in msg_low):
                    use_mode_none = True
                    continue
                raise

    async def _call_model_with_guard(
        self,
        sess: AISession,
        *,
        api_key: str,
        model: str,
        thinking_level: str,
        system_instruction: str,
        media_resolution: str,
        include_tools: bool,
        tool_round: int,
        on_status: StatusCallback | None = None,
    ) -> tuple[Any, str]:
        """Pace requests globally, retry transient 429s, fail fast on RPD/limit:0, and apply fallback if configured."""
        max_retries = _get_max_429_retries()
        fallback_model = _get_fallback_model()
        active_model = model
        fallback_attempted = bool(sess.turn_fallback_from)
        attempt = 0

        while True:
            await _pace_gemini_request()
            try:
                response = await asyncio.to_thread(
                    self._call_model_sync,
                    api_key,
                    active_model,
                    thinking_level,
                    system_instruction,
                    sess.contents,
                    media_resolution=media_resolution,
                    include_tools=include_tools,
                )
                _log_usage_telemetry(active_model, tool_round, response)
                return response, active_model
            except Exception as exc:
                if not _is_rate_limit_error(exc):
                    raise

                non_recoverable, reason, retry_delay = _classify_429_error(exc)
                if non_recoverable:
                    if fallback_model and fallback_model != active_model and not fallback_attempted:
                        sess.turn_fallback_from = sess.turn_fallback_from or active_model
                        await _emit_status(
                            on_status,
                            f"{reason} on {active_model} — switching to fallback model {fallback_model}...",
                        )
                        active_model = fallback_model
                        sess.turn_model = active_model
                        fallback_attempted = True
                        attempt = 0
                        continue
                    raise _QuotaBlockedError(
                        f"{reason} for model '{active_model}'. Check your Google AI Studio plan/quota or switch models."
                    ) from exc

                if attempt < max_retries:
                    attempt += 1
                    wait_sec = (
                        max(1.0, retry_delay)
                        if retry_delay is not None
                        else (10.0 * (2 ** (attempt - 1))) + random.uniform(0.0, 3.0)
                    )
                    await _emit_status(
                        on_status,
                        f"Rate limit reached — waiting {int(math.ceil(wait_sec))}s before retrying ({attempt}/{max_retries})...",
                    )
                    await asyncio.sleep(wait_sec)
                    continue

                if fallback_model and fallback_model != active_model and not fallback_attempted:
                    sess.turn_fallback_from = sess.turn_fallback_from or active_model
                    await _emit_status(
                        on_status,
                        f"Rate limit retries exhausted on {active_model} — switching to fallback model {fallback_model}...",
                    )
                    active_model = fallback_model
                    sess.turn_model = active_model
                    fallback_attempted = True
                    attempt = 0
                    continue

                raise RuntimeError(
                    f"Rate limit retries exhausted ({max_retries}/{max_retries}) on '{active_model}': {exc}"
                ) from exc

    async def _drive_turn(
        self,
        sess: AISession,
        api_key: str,
        model: str,
        thinking_level: str,
        active_skill_ids: list[str],
        on_status: StatusCallback | None = None,
    ) -> dict[str, Any]:
        backend_actions: list[dict[str, Any]] = []
        accumulated_thoughts: list[str] = []
        max_rounds = _get_max_tool_rounds()
        media_resolution = _get_media_resolution()
        sys_prompt = self._build_system_instruction(active_skill_ids)
        active_model = sess.turn_model or model

        while True:
            _prune_heavy_history(
                sess.contents,
                keep_images=1,
                keep_candles=1,
                keep_news=1,
                protect_last_unseen=True,
            )
            round_num = sess.turn_rounds_used + 1
            is_final_round = round_num >= max_rounds
            include_tools = not is_final_round

            response, active_model = await self._call_model_with_guard(
                sess,
                api_key=api_key,
                model=active_model,
                thinking_level=thinking_level,
                system_instruction=sys_prompt,
                media_resolution=media_resolution,
                include_tools=include_tools,
                tool_round=round_num,
                on_status=on_status,
            )
            sess.turn_rounds_used = round_num

            answer_text, thought_text, fcalls, candidate_content = _extract_response_parts(response)
            if thought_text:
                accumulated_thoughts.append(thought_text)
            if candidate_content is not None:
                sess.contents.append(candidate_content)

            if not fcalls or is_final_round:
                sess.last_pending_calls = []
                sess.updated_at = time.time()
                result: dict[str, Any] = {
                    "status": "done",
                    "session_id": sess.session_id,
                    "text": answer_text or "(Done)",
                    "thoughts": "\n\n".join(accumulated_thoughts).strip(),
                    "model": active_model,
                    "thinking_level": thinking_level,
                    "actions": backend_actions,
                }
                if sess.turn_fallback_from:
                    result["fallback_from"] = sess.turn_fallback_from
                    result["notice"] = (
                        f"Handled by fallback model: {active_model} (primary {sess.turn_fallback_from} unavailable/rate-limited)"
                    )
                return result

            backend_calls = [fc for fc in fcalls if fc.name in BACKEND_TOOL_NAMES]
            frontend_calls = [fc for fc in fcalls if fc.name not in BACKEND_TOOL_NAMES]

            if frontend_calls:
                # Hold any companion backend FunctionResponses so all parts for this model
                # turn are submitted together in one user Content turn.
                precomputed_parts: list[types.Part] = []
                for fc in backend_calls:
                    res, fr_parts = await self._execute_backend_tool(fc.name, dict(fc.args or {}), sess)
                    backend_actions.append({"name": fc.name, "args": dict(fc.args or {}), "ok": bool(res.get("ok", True))})
                    precomputed_parts.append(
                        types.Part(
                            function_response=types.FunctionResponse(
                                id=fc.id,
                                name=fc.name,
                                response=res,
                                parts=fr_parts,
                            )
                        )
                    )
                sess.pending_backend_parts = precomputed_parts

                pending_id_map: dict[str, str | None] = {}
                pending_payload: list[dict[str, Any]] = []
                for fc in frontend_calls:
                    call_id = fc.id or uuid.uuid4().hex[:10]
                    pending_id_map[call_id] = fc.id
                    pending_payload.append({
                        "id": call_id,
                        "name": fc.name,
                        "args": dict(fc.args or {}),
                    })
                sess.last_pending_calls = pending_payload
                sess.pending_call_id_map = pending_id_map
                sess.updated_at = time.time()
                return {
                    "status": "tool_calls",
                    "session_id": sess.session_id,
                    "pending_tool_calls": pending_payload,
                    "thoughts": "\n\n".join(accumulated_thoughts).strip(),
                    "actions": backend_actions,
                    "model": active_model,
                    **(
                        {"fallback_from": sess.turn_fallback_from}
                        if sess.turn_fallback_from
                        else {}
                    ),
                }

            # All tool calls in this round were backend-only (`get_candles`, `search_symbols`, news tools): execute & continue loop!
            response_parts: list[types.Part] = []
            for fc in backend_calls:
                res, fr_parts = await self._execute_backend_tool(fc.name, dict(fc.args or {}), sess)
                backend_actions.append({"name": fc.name, "args": dict(fc.args or {}), "ok": bool(res.get("ok", True))})
                response_parts.append(
                    types.Part(
                        function_response=types.FunctionResponse(
                            id=fc.id,
                            name=fc.name,
                            response=res,
                            parts=fr_parts,
                        )
                    )
                )
            sess.contents.append(types.Content(role="user", parts=response_parts))

    async def start_chat(
        self,
        *,
        session_id: str | None,
        message: str,
        model: str | None,
        thinking_level: str | None,
        active_skill_ids: list[str] | None,
        chart_context: dict[str, Any],
        snapshot_base64: str | None = None,
        on_status: StatusCallback | None = None,
    ) -> dict[str, Any]:
        settings = storage.get_ai_settings(include_secret=True)
        api_key = str(settings.get("api_key") or "").strip()
        if not api_key:
            raise ValueError("Gemini API key is not configured. Add your API key in Gemini Settings.")

        chosen_model = (model or settings["model"] or "gemini-4-hydrogen").strip()
        chosen_thinking = (thinking_level or settings["thinking_level"] or "XHIGH").strip().upper()
        if chosen_thinking not in THINKING_LEVELS:
            chosen_thinking = "XHIGH"

        all_skills = storage.list_skills()
        base_skills = list(
            active_skill_ids if active_skill_ids is not None else settings.get("active_skill_ids", [])
        )
        mentioned = _match_mentioned_skills(message, all_skills)
        effective_skills = list(dict.fromkeys([*base_skills, *mentioned]))

        symbol = str(chart_context.get("symbol") or "EURUSD")
        tf = str(chart_context.get("timeframe") or "1h")
        sess = self._get_or_create_session(session_id, symbol, tf)

        _finalize_interrupted_tool_turn(sess)
        _prune_heavy_history(
            sess.contents,
            keep_images=0,
            keep_candles=0,
            keep_news=0,
            protect_last_unseen=False,
        )

        prev_len = len(sess.contents)
        prev_rounds = sess.turn_rounds_used
        prev_turn_model = sess.turn_model
        prev_fallback_from = sess.turn_fallback_from
        prev_turn_skills = list(sess.turn_skill_ids)
        sess.turn_rounds_used = 0
        sess.turn_model = None
        sess.turn_fallback_from = None
        sess.turn_skill_ids = list(effective_skills)

        user_parts: list[types.Part] = []
        if snapshot_base64:
            img_bytes, img_mime = _decode_image_data(snapshot_base64)
            user_parts.append(types.Part.from_bytes(data=img_bytes, mime_type=img_mime))
        ctx_block = _format_chart_context_block(chart_context)
        user_text = f"{message}\n\n{ctx_block}" if ctx_block else message
        user_parts.append(types.Part.from_text(text=user_text))
        sess.contents.append(types.Content(role="user", parts=user_parts))

        try:
            return await self._drive_turn(
                sess=sess,
                api_key=api_key,
                model=chosen_model,
                thinking_level=chosen_thinking,
                active_skill_ids=effective_skills,
                on_status=on_status,
            )
        except BaseException:
            del sess.contents[prev_len:]
            sess.turn_rounds_used = prev_rounds
            sess.turn_model = prev_turn_model
            sess.turn_fallback_from = prev_fallback_from
            sess.turn_skill_ids = prev_turn_skills
            raise

    async def submit_tool_results(
        self,
        *,
        session_id: str,
        results: list[dict[str, Any]],
        model: str | None,
        thinking_level: str | None,
        active_skill_ids: list[str] | None,
        chart_context: dict[str, Any],
        on_status: StatusCallback | None = None,
    ) -> dict[str, Any]:
        sess = self._sessions.get(session_id)
        if sess is None:
            raise KeyError("Gemini chat session expired or was reset.")

        settings = storage.get_ai_settings(include_secret=True)
        api_key = str(settings.get("api_key") or "").strip()
        if not api_key:
            raise ValueError("Gemini API key is not configured.")

        chosen_model = (model or settings["model"] or "gemini-4-hydrogen").strip()
        chosen_thinking = (thinking_level or settings["thinking_level"] or "XHIGH").strip().upper()
        if chosen_thinking not in THINKING_LEVELS:
            chosen_thinking = "XHIGH"

        effective_skills = (
            list(sess.turn_skill_ids)
            if sess.turn_skill_ids
            else list(active_skill_ids if active_skill_ids is not None else settings.get("active_skill_ids", []))
        )

        sess.active_symbol = str(chart_context.get("symbol") or sess.active_symbol)
        sess.active_tf = str(chart_context.get("timeframe") or sess.active_tf)

        prev_len = len(sess.contents)
        prev_pending = list(sess.pending_backend_parts)
        prev_pending_calls = list(sess.last_pending_calls)
        prev_pending_map = dict(sess.pending_call_id_map)
        prev_rounds = sess.turn_rounds_used
        prev_turn_model = sess.turn_model
        prev_fallback_from = sess.turn_fallback_from

        parts: list[types.Part] = list(sess.pending_backend_parts)
        sess.pending_backend_parts = []
        sess.last_pending_calls = []
        sess.pending_call_id_map = {}
        for item in results:
            ui_id = item.get("id")
            fc_id = prev_pending_map[ui_id] if ui_id in prev_pending_map else ui_id
            name = str(item.get("name") or "")
            payload = dict(item.get("response") or {})
            img_b64 = item.get("image_base64")
            fr_parts = None
            if img_b64:
                img_bytes, img_mime = _decode_image_data(str(img_b64))
                fr_parts = [types.FunctionResponsePart.from_bytes(data=img_bytes, mime_type=img_mime)]
            parts.append(
                types.Part(
                    function_response=types.FunctionResponse(
                        id=fc_id,
                        name=name,
                        response=payload,
                        parts=fr_parts,
                    )
                )
            )
        ctx_block = _format_chart_context_block(chart_context)
        if ctx_block:
            parts.append(types.Part.from_text(text=ctx_block))
        sess.contents.append(types.Content(role="user", parts=parts))

        try:
            return await self._drive_turn(
                sess=sess,
                api_key=api_key,
                model=chosen_model,
                thinking_level=chosen_thinking,
                active_skill_ids=effective_skills,
                on_status=on_status,
            )
        except BaseException:
            del sess.contents[prev_len:]
            sess.pending_backend_parts = prev_pending
            sess.last_pending_calls = prev_pending_calls
            sess.pending_call_id_map = prev_pending_map
            sess.turn_rounds_used = prev_rounds
            sess.turn_model = prev_turn_model
            sess.turn_fallback_from = prev_fallback_from
            raise
