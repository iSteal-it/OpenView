from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

import MetaTrader5 as mt5

# All 21 standard MetaTrader 5 timeframes in ascending duration order.
MT5_STANDARD_TIMEFRAMES: tuple[dict[str, Any], ...] = (
    {"id": "1m", "mt5": mt5.TIMEFRAME_M1, "mt5_label": "M1", "unit": "m", "count": 1, "seconds": 60, "group": "Minutes", "label": "1 minute"},
    {"id": "2m", "mt5": mt5.TIMEFRAME_M2, "mt5_label": "M2", "unit": "m", "count": 2, "seconds": 120, "group": "Minutes", "label": "2 minutes"},
    {"id": "3m", "mt5": mt5.TIMEFRAME_M3, "mt5_label": "M3", "unit": "m", "count": 3, "seconds": 180, "group": "Minutes", "label": "3 minutes"},
    {"id": "4m", "mt5": mt5.TIMEFRAME_M4, "mt5_label": "M4", "unit": "m", "count": 4, "seconds": 240, "group": "Minutes", "label": "4 minutes"},
    {"id": "5m", "mt5": mt5.TIMEFRAME_M5, "mt5_label": "M5", "unit": "m", "count": 5, "seconds": 300, "group": "Minutes", "label": "5 minutes"},
    {"id": "6m", "mt5": mt5.TIMEFRAME_M6, "mt5_label": "M6", "unit": "m", "count": 6, "seconds": 360, "group": "Minutes", "label": "6 minutes"},
    {"id": "10m", "mt5": mt5.TIMEFRAME_M10, "mt5_label": "M10", "unit": "m", "count": 10, "seconds": 600, "group": "Minutes", "label": "10 minutes"},
    {"id": "12m", "mt5": mt5.TIMEFRAME_M12, "mt5_label": "M12", "unit": "m", "count": 12, "seconds": 720, "group": "Minutes", "label": "12 minutes"},
    {"id": "15m", "mt5": mt5.TIMEFRAME_M15, "mt5_label": "M15", "unit": "m", "count": 15, "seconds": 900, "group": "Minutes", "label": "15 minutes"},
    {"id": "20m", "mt5": mt5.TIMEFRAME_M20, "mt5_label": "M20", "unit": "m", "count": 20, "seconds": 1200, "group": "Minutes", "label": "20 minutes"},
    {"id": "30m", "mt5": mt5.TIMEFRAME_M30, "mt5_label": "M30", "unit": "m", "count": 30, "seconds": 1800, "group": "Minutes", "label": "30 minutes"},
    {"id": "1h", "mt5": mt5.TIMEFRAME_H1, "mt5_label": "H1", "unit": "h", "count": 1, "seconds": 3600, "group": "Hours", "label": "1 hour"},
    {"id": "2h", "mt5": mt5.TIMEFRAME_H2, "mt5_label": "H2", "unit": "h", "count": 2, "seconds": 7200, "group": "Hours", "label": "2 hours"},
    {"id": "3h", "mt5": mt5.TIMEFRAME_H3, "mt5_label": "H3", "unit": "h", "count": 3, "seconds": 10800, "group": "Hours", "label": "3 hours"},
    {"id": "4h", "mt5": mt5.TIMEFRAME_H4, "mt5_label": "H4", "unit": "h", "count": 4, "seconds": 14400, "group": "Hours", "label": "4 hours"},
    {"id": "6h", "mt5": mt5.TIMEFRAME_H6, "mt5_label": "H6", "unit": "h", "count": 6, "seconds": 21600, "group": "Hours", "label": "6 hours"},
    {"id": "8h", "mt5": mt5.TIMEFRAME_H8, "mt5_label": "H8", "unit": "h", "count": 8, "seconds": 28800, "group": "Hours", "label": "8 hours"},
    {"id": "12h", "mt5": mt5.TIMEFRAME_H12, "mt5_label": "H12", "unit": "h", "count": 12, "seconds": 43200, "group": "Hours", "label": "12 hours"},
    {"id": "1D", "mt5": mt5.TIMEFRAME_D1, "mt5_label": "D1", "unit": "D", "count": 1, "seconds": 86400, "group": "Daily / Weekly / Monthly", "label": "Daily"},
    {"id": "1W", "mt5": mt5.TIMEFRAME_W1, "mt5_label": "W1", "unit": "W", "count": 1, "seconds": 604800, "group": "Daily / Weekly / Monthly", "label": "Weekly"},
    {"id": "1M", "mt5": mt5.TIMEFRAME_MN1, "mt5_label": "MN1", "unit": "M", "count": 1, "seconds": 2592000, "group": "Daily / Weekly / Monthly", "label": "Monthly"},
)

NATIVE_TIMEFRAME_MAP: dict[str, int] = {
    item["id"]: int(item["mt5"]) for item in MT5_STANDARD_TIMEFRAMES
}

DEFAULT_TOOLBAR_TIMEFRAMES: list[str] = [
    "1m", "5m", "15m", "30m", "1h", "4h", "1D", "1W", "1M"
]

# Native minute bases ordered largest -> smallest for optimal custom minute/hour aggregation.
_NATIVE_MINUTE_BASES: tuple[tuple[str, int, int], ...] = (
    ("12h", 720, mt5.TIMEFRAME_H12),
    ("8h", 480, mt5.TIMEFRAME_H8),
    ("6h", 360, mt5.TIMEFRAME_H6),
    ("4h", 240, mt5.TIMEFRAME_H4),
    ("3h", 180, mt5.TIMEFRAME_H3),
    ("2h", 120, mt5.TIMEFRAME_H2),
    ("1h", 60, mt5.TIMEFRAME_H1),
    ("30m", 30, mt5.TIMEFRAME_M30),
    ("20m", 20, mt5.TIMEFRAME_M20),
    ("15m", 15, mt5.TIMEFRAME_M15),
    ("12m", 12, mt5.TIMEFRAME_M12),
    ("10m", 10, mt5.TIMEFRAME_M10),
    ("6m", 6, mt5.TIMEFRAME_M6),
    ("5m", 5, mt5.TIMEFRAME_M5),
    ("4m", 4, mt5.TIMEFRAME_M4),
    ("3m", 3, mt5.TIMEFRAME_M3),
    ("2m", 2, mt5.TIMEFRAME_M2),
    ("1m", 1, mt5.TIMEFRAME_M1),
)

_NATIVE_HOUR_COUNTS = {1, 2, 3, 4, 6, 8, 12}
_NATIVE_MINUTE_COUNTS = {1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30}

_SUFFIX_RE = re.compile(r"^(\d+)\s*([a-zA-Z]+)$")
_PREFIX_RE = re.compile(r"^(MN|S|M|H|D|W|Y)(\d*)$", re.IGNORECASE)
_BARE_NUM_RE = re.compile(r"^(\d+)$")


@dataclass(frozen=True)
class TimeframeSpec:
    id: str
    unit: str  # "s", "m", "h", "D", "W", "M"
    count: int
    seconds: int
    is_native: bool
    is_intraday: bool
    mt5_timeframe: int | None
    base_tf: str | None
    base_mt5: int | None
    ratio: int


def _build_canonical_spec(unit: str, count: int) -> TimeframeSpec | None:
    if count < 1:
        return None

    if unit == "s":
        if count >= 60 and count % 60 == 0:
            return _build_canonical_spec("m", count // 60)
        if count > 3599:
            return None
        return TimeframeSpec(
            id=f"{count}s",
            unit="s",
            count=count,
            seconds=count,
            is_native=False,
            is_intraday=True,
            mt5_timeframe=None,
            base_tf="ticks",
            base_mt5=None,
            ratio=1,
        )

    if unit == "m":
        if count > 1440:
            if count % 1440 == 0:
                return _build_canonical_spec("D", count // 1440)
            return None
        if count == 1440:
            return _build_canonical_spec("D", 1)
        if count % 60 == 0 and (count // 60) in _NATIVE_HOUR_COUNTS:
            return _build_canonical_spec("h", count // 60)
        if count in _NATIVE_MINUTE_COUNTS:
            tf_id = f"{count}m"
            return TimeframeSpec(
                id=tf_id,
                unit="m",
                count=count,
                seconds=count * 60,
                is_native=True,
                is_intraday=True,
                mt5_timeframe=NATIVE_TIMEFRAME_MAP[tf_id],
                base_tf=None,
                base_mt5=None,
                ratio=1,
            )
        # Custom minute interval -> pick largest native divisor
        base_tf, base_mins, base_mt5 = next(
            (b for b in _NATIVE_MINUTE_BASES if count % b[1] == 0),
            ("1m", 1, mt5.TIMEFRAME_M1),
        )
        return TimeframeSpec(
            id=f"{count}m",
            unit="m",
            count=count,
            seconds=count * 60,
            is_native=False,
            is_intraday=True,
            mt5_timeframe=None,
            base_tf=base_tf,
            base_mt5=base_mt5,
            ratio=max(1, count // base_mins),
        )

    if unit == "h":
        if count > 24:
            if count % 24 == 0:
                return _build_canonical_spec("D", count // 24)
            return None
        if count == 24:
            return _build_canonical_spec("D", 1)
        if count in _NATIVE_HOUR_COUNTS:
            tf_id = f"{count}h"
            return TimeframeSpec(
                id=tf_id,
                unit="h",
                count=count,
                seconds=count * 3600,
                is_native=True,
                is_intraday=True,
                mt5_timeframe=NATIVE_TIMEFRAME_MAP[tf_id],
                base_tf=None,
                base_mt5=None,
                ratio=1,
            )
        total_minutes = count * 60
        base_tf, base_mins, base_mt5 = next(
            (b for b in _NATIVE_MINUTE_BASES if total_minutes % b[1] == 0),
            ("1h", 60, mt5.TIMEFRAME_H1),
        )
        return TimeframeSpec(
            id=f"{count}h",
            unit="h",
            count=count,
            seconds=total_minutes * 60,
            is_native=False,
            is_intraday=True,
            mt5_timeframe=None,
            base_tf=base_tf,
            base_mt5=base_mt5,
            ratio=max(1, total_minutes // base_mins),
        )

    if unit == "D":
        if count > 365:
            return None
        if count == 1:
            return TimeframeSpec(
                id="1D",
                unit="D",
                count=1,
                seconds=86400,
                is_native=True,
                is_intraday=False,
                mt5_timeframe=mt5.TIMEFRAME_D1,
                base_tf=None,
                base_mt5=None,
                ratio=1,
            )
        return TimeframeSpec(
            id=f"{count}D",
            unit="D",
            count=count,
            seconds=count * 86400,
            is_native=False,
            is_intraday=False,
            mt5_timeframe=None,
            base_tf="1D",
            base_mt5=mt5.TIMEFRAME_D1,
            ratio=count,
        )

    if unit == "W":
        if count > 52:
            return None
        if count == 1:
            return TimeframeSpec(
                id="1W",
                unit="W",
                count=1,
                seconds=604800,
                is_native=True,
                is_intraday=False,
                mt5_timeframe=mt5.TIMEFRAME_W1,
                base_tf=None,
                base_mt5=None,
                ratio=1,
            )
        return TimeframeSpec(
            id=f"{count}W",
            unit="W",
            count=count,
            seconds=count * 604800,
            is_native=False,
            is_intraday=False,
            mt5_timeframe=None,
            base_tf="1W",
            base_mt5=mt5.TIMEFRAME_W1,
            ratio=count,
        )

    if unit == "M":
        if count > 120:
            return None
        if count == 1:
            return TimeframeSpec(
                id="1M",
                unit="M",
                count=1,
                seconds=2592000,
                is_native=True,
                is_intraday=False,
                mt5_timeframe=mt5.TIMEFRAME_MN1,
                base_tf=None,
                base_mt5=None,
                ratio=1,
            )
        return TimeframeSpec(
            id=f"{count}M",
            unit="M",
            count=count,
            seconds=count * 2592000,
            is_native=False,
            is_intraday=False,
            mt5_timeframe=None,
            base_tf="1M",
            base_mt5=mt5.TIMEFRAME_MN1,
            ratio=count,
        )

    return None


def parse_timeframe(raw_tf: str | None) -> TimeframeSpec | None:
    """Parse native MT5, Vela/TradingView, or custom timeframe notations into a canonical TimeframeSpec."""
    if not isinstance(raw_tf, str):
        return None
    cleaned = raw_tf.strip()
    if not cleaned or len(cleaned) > 24:
        return None

    # Exact case-sensitive checks first ("1m" vs "1M", "D" vs "M").
    if cleaned in ("D", "d"):
        return _build_canonical_spec("D", 1)
    if cleaned in ("W", "w"):
        return _build_canonical_spec("W", 1)
    if cleaned == "M":
        return _build_canonical_spec("M", 1)

    bare = _BARE_NUM_RE.match(cleaned)
    if bare:
        return _build_canonical_spec("m", int(bare.group(1)))

    # Suffix notation: e.g. 15m, 2h, 1D, 1W, 1M, 30s, 1mo, 1y
    sm = _SUFFIX_RE.match(cleaned)
    if sm:
        count = int(sm.group(1))
        suffix_raw = sm.group(2)
        suffix_low = suffix_raw.lower()
        if suffix_raw == "M" or suffix_low in ("mo", "mos", "mon", "month", "months"):
            return _build_canonical_spec("M", count)
        if suffix_raw == "m" or suffix_low in ("min", "mins", "minute", "minutes"):
            return _build_canonical_spec("m", count)
        if suffix_low in ("s", "sec", "secs", "second", "seconds"):
            return _build_canonical_spec("s", count)
        if suffix_low in ("h", "hr", "hrs", "hour", "hours"):
            return _build_canonical_spec("h", count)
        if suffix_low in ("d", "day", "days"):
            return _build_canonical_spec("D", count)
        if suffix_low in ("w", "wk", "wks", "week", "weeks"):
            return _build_canonical_spec("W", count)
        if suffix_low in ("y", "yr", "yrs", "year", "years"):
            return _build_canonical_spec("M", count * 12)
        return None

    # Prefix notation (MT5 style): M1, M2, M45, H1, H6, D1, W1, MN1, MN, S15, Y1
    pm = _PREFIX_RE.match(cleaned)
    if pm:
        prefix = pm.group(1).upper()
        num_str = pm.group(2)
        count = int(num_str) if num_str else 1
        if prefix == "MN":
            return _build_canonical_spec("M", count)
        if prefix == "M":
            if not num_str:
                return _build_canonical_spec("M", 1)
            return _build_canonical_spec("m", count)
        if prefix == "S":
            if not num_str:
                return None
            return _build_canonical_spec("s", count)
        if prefix == "H":
            return _build_canonical_spec("h", count)
        if prefix == "D":
            return _build_canonical_spec("D", count)
        if prefix == "W":
            return _build_canonical_spec("W", count)
        if prefix == "Y":
            return _build_canonical_spec("M", count * 12)

    return None


def normalize_timeframe(raw_tf: str | None) -> str | None:
    spec = parse_timeframe(raw_tf)
    return spec.id if spec is not None else None


def is_native_timeframe(tf_id: str) -> bool:
    return tf_id in NATIVE_TIMEFRAME_MAP


def sanitize_timeframe_list(
    raw: Any,
    *,
    fallback: list[str] | None = None,
    max_items: int = 32,
    custom_only: bool = False,
) -> list[str]:
    if not isinstance(raw, list):
        return list(fallback) if fallback is not None else []
    seen: set[str] = set()
    out: list[str] = []
    for item in raw:
        if not isinstance(item, str):
            continue
        spec = parse_timeframe(item)
        if spec is None:
            continue
        if custom_only and spec.is_native:
            continue
        if spec.id in seen:
            continue
        seen.add(spec.id)
        out.append(spec.id)
        if len(out) >= max_items:
            break
    if not out and fallback is not None:
        return list(fallback)
    return out


def bucket_server_seconds(server_sec: int, spec: TimeframeSpec) -> int:
    """Compute the deterministic MT5 server-time bucket open (epoch seconds) for an aggregated rate."""
    if spec.unit in ("m", "h"):
        step_sec = spec.seconds
        # Anchor intraday bars to 00:00 MT5 server time each day so multi-hour / non-divisor
        # intervals (e.g. 45m, 90m, 5h, 7m) stay aligned with MT5 daily session rollover.
        day_start = (server_sec // 86400) * 86400
        return day_start + ((server_sec - day_start) // step_sec) * step_sec

    if spec.unit == "D":
        day_idx = server_sec // 86400
        if spec.count <= 5:
            # Anchor Monday..Sunday within each week (1970-01-01 was Thursday -> +3 aligns Monday=0).
            monday_idx = day_idx - ((day_idx + 3) % 7)
            dow = day_idx - monday_idx
            return (monday_idx + (dow // spec.count) * spec.count) * 86400
        return (day_idx // spec.count) * spec.count * 86400

    if spec.unit == "W":
        # MT5 weekly bars open on Sunday 00:00 (1970-01-04 was Sunday, day_idx=3).
        day_idx = server_sec // 86400
        week_idx = (day_idx - 3) // 7
        bucket_week = (week_idx // spec.count) * spec.count
        return (bucket_week * 7 + 3) * 86400

    if spec.unit == "M":
        dt = datetime.fromtimestamp(server_sec, tz=timezone.utc)
        m0 = dt.month - 1
        if 12 % spec.count == 0:
            bucket_m_idx = dt.year * 12 + (m0 // spec.count) * spec.count
        else:
            total_m = dt.year * 12 + m0
            bucket_m_idx = (total_m // spec.count) * spec.count
        by, bm = divmod(bucket_m_idx, 12)
        return int(datetime(by, bm + 1, 1, tzinfo=timezone.utc).timestamp())

    return server_sec
