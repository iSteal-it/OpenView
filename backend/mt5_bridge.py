from __future__ import annotations

import asyncio
import os
import re
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Any

import MetaTrader5 as mt5
import numpy as np
import psutil

import storage
from timeframes import (
    NATIVE_TIMEFRAME_MAP,
    TimeframeSpec,
    bucket_server_seconds,
    parse_timeframe,
)

# MT4 uses 32-bit terminal.exe and does not support the MetaTrader5 Python IPC bridge.
MT5_EXE_NAMES = {"terminal64.exe"}


def _is_supported_mt5_exe(path: str | None) -> bool:
    if not path:
        return False
    return os.path.basename(path.strip()).lower() in MT5_EXE_NAMES


def _get_valid_default_terminal(settings: dict[str, Any]) -> tuple[str | None, str | None]:
    raw_default_norm = settings.get("default_terminal_path")
    if not _is_supported_mt5_exe(raw_default_norm):
        return None, None
    default_display = settings.get("default_terminal_display_path") or raw_default_norm
    return raw_default_norm, default_display


def _validate_terminal_path(terminal_path: str) -> tuple[str, str]:
    raw_path = str(terminal_path or "").strip()
    if not raw_path:
        raise RawChartingMT5Error("INVALID_TERMINAL", "Terminal path is required.")
    if not _is_supported_mt5_exe(raw_path):
        raise RawChartingMT5Error(
            "INVALID_TERMINAL",
            "Only MetaTrader 5 (terminal64.exe) terminals are supported.",
        )
    return raw_path, os.path.normcase(os.path.abspath(raw_path))

TIMEFRAME_MAP: dict[str, int] = dict(NATIVE_TIMEFRAME_MAP)

ACCOUNT_MODE_MAP: dict[int, str] = {
    0: "Demo",
    1: "Contest",
    2: "Real",
}

DEAL_REASON_MAP: dict[int, str] = {
    0: "Client",
    1: "Mobile",
    2: "Web",
    3: "Expert",
    4: "SL",
    5: "TP",
    6: "Stop Out",
    7: "Rollover",
    8: "Variation Margin",
    9: "Split",
}


_NY17_DST_BOUNDS_MS: dict[int, tuple[int, int]] = {}
_NY17_YEAR_SEGMENTS: dict[int, tuple[tuple[int, int, int, int], ...]] = {}
_DST_GUARD_MS = 4 * 3_600_000


def _ny17_dst_bounds_ms(year: int) -> tuple[int, int]:
    cached = _NY17_DST_BOUNDS_MS.get(year)
    if cached is not None:
        return cached
    mar1 = datetime(year, 3, 1, tzinfo=timezone.utc)
    dst_start_ms = int(
        datetime(year, 3, 1 + ((6 - mar1.weekday()) % 7) + 7, 7, 0, tzinfo=timezone.utc).timestamp() * 1000
    )
    nov1 = datetime(year, 11, 1, tzinfo=timezone.utc)
    dst_end_ms = int(
        datetime(year, 11, 1 + ((6 - nov1.weekday()) % 7), 6, 0, tzinfo=timezone.utc).timestamp() * 1000
    )
    bounds = (dst_start_ms, dst_end_ms)
    _NY17_DST_BOUNDS_MS[year] = bounds
    return bounds


def _ny17_year_segments(year: int) -> tuple[tuple[int, int, int, int], ...]:
    """Return safe server-ms segments (srv_lo, srv_hi, offset_ms, yr_end_utc_ms) away from DST edges."""
    cached = _NY17_YEAR_SEGMENTS.get(year)
    if cached is not None:
        return cached
    yr_start_ms = int(datetime(year, 1, 1, tzinfo=timezone.utc).timestamp() * 1000)
    yr_end_ms = int(datetime(year + 1, 1, 1, tzinfo=timezone.utc).timestamp() * 1000)
    dst_start_ms, dst_end_ms = _ny17_dst_bounds_ms(year)
    segs = (
        (yr_start_ms + _DST_GUARD_MS, dst_start_ms - _DST_GUARD_MS, 7_200_000, yr_end_ms),
        (dst_start_ms + _DST_GUARD_MS, dst_end_ms - _DST_GUARD_MS, 10_800_000, yr_end_ms),
        (dst_end_ms + _DST_GUARD_MS, yr_end_ms - _DST_GUARD_MS, 7_200_000, yr_end_ms),
    )
    _NY17_YEAR_SEGMENTS[year] = segs
    return segs


def _expected_ny17_offset_ms(utc_ms: float) -> int:
    """Return NY 17:00 rollover (EET/EEST) MT5 server UTC offset in ms (UTC+2/+3)."""
    year = time.gmtime(utc_ms / 1000.0).tm_year
    dst_start_ms, dst_end_ms = _ny17_dst_bounds_ms(year)
    return 10_800_000 if dst_start_ms <= utc_ms < dst_end_ms else 7_200_000


def _server_ms_to_utc_ms(server_ms: int, fixed_offset_ms: int | None = None) -> int:
    """Convert an MT5 server-shifted epoch ms timestamp to true UTC epoch ms."""
    if fixed_offset_ms is not None:
        return server_ms - fixed_offset_ms
    offset = _expected_ny17_offset_ms(server_ms - 2 * 3_600_000)
    utc_cand = server_ms - offset
    refined = _expected_ny17_offset_ms(utc_cand)
    if refined != offset:
        utc_cand = server_ms - refined
    return utc_cand


def _batch_server_times_to_utc_ms(
    server_times: list[int],
    fixed_offset_ms: int | None = None,
    *,
    unit_ms: int = 1000,
) -> list[int]:
    """Fast-path conversion for many sorted server timestamps with exact fallback near DST bounds."""
    if fixed_offset_ms is not None:
        if unit_ms == 1:
            return [t - fixed_offset_ms for t in server_times]
        return [t * unit_ms - fixed_offset_ms for t in server_times]
    out: list[int] = []
    seg_lo = 0
    seg_hi = -1
    seg_off = 7_200_000
    for t in server_times:
        srv_ms = t if unit_ms == 1 else t * unit_ms
        if seg_lo <= srv_ms < seg_hi:
            out.append(srv_ms - seg_off)
            continue
        utc_ms = _server_ms_to_utc_ms(srv_ms, None)
        out.append(utc_ms)
        yr = time.gmtime(utc_ms / 1000.0).tm_year
        for lo, hi, off, _ in _ny17_year_segments(yr):
            if lo <= srv_ms < hi:
                seg_lo, seg_hi, seg_off = lo, hi, off
                break
    return out


def _utc_ms_to_server_ms(utc_ms: int, fixed_offset_ms: int | None = None) -> int:
    """Convert a true UTC epoch ms timestamp to MT5 server-shifted epoch ms."""
    if fixed_offset_ms is not None:
        return utc_ms + fixed_offset_ms
    return utc_ms + _expected_ny17_offset_ms(utc_ms)


def _is_intraday_tf(tf: str) -> bool:
    """Daily/weekly/monthly bars in Vela are calendar dates anchored at 00:00 UTC across all timezones."""
    spec = parse_timeframe(tf)
    if spec is not None:
        return spec.is_intraday
    return tf not in ("1D", "1W", "1M")


def _extract_tick_ms(tick: Any) -> int:
    if tick is None:
        return 0
    msc = int(getattr(tick, "time_msc", 0) or 0)
    if msc > 0:
        return msc
    sec = int(getattr(tick, "time", 0) or 0)
    return sec * 1000 if sec > 0 else 0


_LEGAL_SUFFIX_RE = re.compile(
    r"(?:,?\s+(?:group|technologies|financial|securities|holdings|international|services|pty|limited|ltd|llc|inc|corp|co)\.?)+$",
    re.IGNORECASE,
)


def _derive_broker_name(
    company: str | None = None,
    terminal_name: str | None = None,
    server: str | None = None,
    terminal_path: str | None = None,
) -> str:
    """Extract a clean short broker label for status badges and dropdown titles."""
    t_name = str(terminal_name or "").strip()
    if t_name:
        cleaned = re.sub(r"\b(?:MetaTrader\s*[45]?|MT[45]|Terminal)\b", "", t_name, flags=re.IGNORECASE)
        cleaned = re.sub(r"\s+", " ", cleaned).strip(" -_")
        if cleaned:
            return cleaned

    comp = str(company or "").strip()
    if comp:
        if "metaquotes" in comp.lower():
            return "MetaQuotes"
        cleaned = _LEGAL_SUFFIX_RE.sub("", comp).strip(" ,.-_")
        if cleaned:
            return cleaned
        return comp

    srv = str(server or "").strip()
    if srv:
        prefix = re.split(r"[-_\s]", srv)[0].strip()
        if prefix:
            return prefix

    if terminal_path:
        folder = os.path.basename(os.path.dirname(terminal_path)).strip()
        cleaned = re.sub(r"\b(?:MetaTrader\s*[45]?|MT[45]|Terminal)\b", "", folder, flags=re.IGNORECASE)
        cleaned = re.sub(r"\s+", " ", cleaned).strip(" -_")
        if cleaned:
            return cleaned
        if folder:
            return folder

    return "MT5"


_SYMBOL_SUFFIX_RE = re.compile(
    r"(?:\.(?:raw|pro|std|ecn|var|fix|zero|mini|micro|cent|r|a|b|c|e|i|m|s|x)|_i|[#+])$",
    re.IGNORECASE,
)


def _strip_symbol_suffix(symbol: str) -> str:
    s = symbol.strip().upper()
    s = _SYMBOL_SUFFIX_RE.sub("", s)
    # Strip trailing lowercase broker marker like 'm' or 'c' on Exness/cent FX symbols (e.g., EURUSDm).
    raw = symbol.strip()
    if len(raw) >= 7 and raw[-1] in ("m", "c") and raw[:-1].isupper():
        s = raw[:-1]
    return s


class RawChartingMT5Error(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class RawChartingMT5Bridge:
    """Thread-serialized bridge that dynamically connects to MetaTrader 5 terminals."""

    def __init__(self, terminal_path: str | None = None) -> None:
        self.fallback_terminal_path = os.path.abspath(terminal_path) if terminal_path else None
        self.terminal_path: str | None = None
        self.terminal_path_norm: str | None = None
        self.terminal_dir_norm: str | None = None
        self._pinned_to_selection = False
        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="mt5-bridge")
        self._initialized = False
        self._selected_symbols: set[str] = set()
        self._symbol_aliases: dict[str, str] = {}
        self._symbol_meta_cache: dict[str, dict[str, str]] = {}
        self._d1_cache: dict[str, tuple[float, dict[str, Any]]] = {}
        self._rates_cache: dict[tuple[str, int], tuple[float, int, Any]] = {}
        self._genesis_miss_cache: dict[tuple[str, int], tuple[float, int]] = {}
        self._sec_poll_cache: dict[tuple[str, str], dict[str, Any]] = {}
        self._active_target_pids: list[int] = []
        self._current_server: str = ""
        self._detected_offset_ms: int | None = None
        self._chart_requests_pending = 0
        self._last_chart_request_end_mono = 0.0
        self._primary_bars_seq = 0
        self._server_mono_offset_ms: float | None = None
        self._last_tick_ms: int = 0
        self._last_tick_advance_mono_ms: float = 0.0
        self._last_probe_mono_ms: float = -1e9
        self._last_utc_mono_skew: float | None = None
        self._backward_streak: int = 0
        self._backward_ref_offset: float | None = None

    def begin_chart_request(self) -> None:
        self._chart_requests_pending += 1

    def end_chart_request(self) -> None:
        self._chart_requests_pending = max(0, self._chart_requests_pending - 1)
        if self._chart_requests_pending == 0:
            self._last_chart_request_end_mono = time.monotonic()

    def has_pending_chart_requests(self) -> bool:
        if self._chart_requests_pending > 0:
            return True
        # Hold off background watchlist polling briefly between progressive first-paint and full batch.
        return (time.monotonic() - self._last_chart_request_end_mono) < 0.35

    def next_primary_bars_seq(self) -> int:
        self._primary_bars_seq += 1
        return self._primary_bars_seq

    async def run(self, fn, *args, **kwargs):
        loop = asyncio.get_running_loop()
        return await loop.run_in_executor(self._executor, lambda: fn(*args, **kwargs))

    def _scan_running_mt5_terminals(self) -> list[dict[str, Any]]:
        found: dict[str, dict[str, Any]] = {}
        for proc in psutil.process_iter(["pid", "name", "exe", "create_time"]):
            try:
                exe = proc.info.get("exe")
                name = str(proc.info.get("name") or "").lower()
                if not exe:
                    continue
                exe_base = os.path.basename(exe).lower()
                if exe_base not in MT5_EXE_NAMES and name not in MT5_EXE_NAMES:
                    continue
                if not os.path.isfile(exe):
                    continue
                abs_exe = os.path.abspath(exe)
                norm_exe = os.path.normcase(abs_exe)
                ctime = float(proc.info.get("create_time") or 0.0)
                pid = int(proc.info.get("pid") or 0)
                entry = found.get(norm_exe)
                if entry is None:
                    found[norm_exe] = {
                        "path": abs_exe,
                        "norm_path": norm_exe,
                        "dir_norm": os.path.normcase(os.path.dirname(abs_exe)),
                        "create_time": ctime,
                        "pids": [pid] if pid else [],
                    }
                else:
                    if ctime and (entry["create_time"] <= 0 or ctime < entry["create_time"]):
                        entry["create_time"] = ctime
                    if pid and pid not in entry["pids"]:
                        entry["pids"].append(pid)
            except (psutil.NoSuchProcess, psutil.AccessDenied, OSError):
                continue

        items = list(found.values())
        items.sort(key=lambda item: (item["create_time"] or 0.0, item["norm_path"]))
        return items

    def _set_target_terminal(self, terminal_path: str | None, *, pinned: bool = False) -> None:
        if terminal_path:
            abs_path = os.path.abspath(terminal_path)
            self.terminal_path = abs_path
            self.terminal_path_norm = os.path.normcase(abs_path)
            self.terminal_dir_norm = os.path.normcase(os.path.dirname(abs_path))
        else:
            self.terminal_path = None
            self.terminal_path_norm = None
            self.terminal_dir_norm = None
        self._pinned_to_selection = pinned

    def _active_fixed_offset_ms(self) -> int | None:
        if self._detected_offset_ms is None:
            return None
        now_ny17 = _expected_ny17_offset_ms(time.time() * 1000.0)
        if self._detected_offset_ms == now_ny17:
            return None
        return self._detected_offset_ms

    def _server_ms_to_utc_ms(self, server_ms: int) -> int:
        return _server_ms_to_utc_ms(server_ms, fixed_offset_ms=self._active_fixed_offset_ms())

    def _utc_ms_to_server_ms(self, utc_ms: int) -> int:
        return _utc_ms_to_server_ms(utc_ms, fixed_offset_ms=self._active_fixed_offset_ms())

    def _reset_server_clock(self) -> None:
        self._server_mono_offset_ms = None
        self._last_tick_ms = 0
        self._last_tick_advance_mono_ms = 0.0
        self._last_probe_mono_ms = -1e9
        self._last_utc_mono_skew = None
        self._backward_streak = 0
        self._backward_ref_offset = None

    def _is_active_target_pid_alive(self) -> bool:
        """O(1) liveness verification for the already-attached terminal PIDs."""
        if not self._initialized or not self.terminal_path_norm or not self._active_target_pids:
            return False
        for pid in self._active_target_pids:
            try:
                proc = psutil.Process(pid)
                exe = proc.exe()
                if exe and os.path.normcase(os.path.abspath(exe)) == self.terminal_path_norm:
                    return True
            except (psutil.NoSuchProcess, psutil.AccessDenied, OSError):
                continue
        return False

    def _force_shutdown(self) -> None:
        if self._initialized:
            try:
                mt5.shutdown()
            except Exception:
                pass
            self._initialized = False
        self._active_target_pids = []
        self._selected_symbols.clear()
        self._symbol_aliases.clear()
        self._symbol_meta_cache.clear()
        self._d1_cache.clear()
        self._rates_cache.clear()
        self._genesis_miss_cache.clear()
        self._sec_poll_cache.clear()
        self._reset_server_clock()

    def _resolve_target_terminal_sync(self, *, reset_if_missing: bool = False) -> tuple[dict[str, Any] | None, str]:
        """Resolve which running MT5 process should be attached right now."""
        running = self._scan_running_mt5_terminals()
        running_by_norm = {r["norm_path"]: r for r in running}
        settings = storage.get_terminal_settings()
        default_norm, _ = _get_valid_default_terminal(settings)
        known = settings.get("known_terminals") or {}

        if self.terminal_path_norm:
            matched = running_by_norm.get(self.terminal_path_norm)
            if matched is not None:
                return matched, ""
            if not reset_if_missing:
                meta = known.get(self.terminal_path_norm) or {}
                broker_label = meta.get("broker_name") or _derive_broker_name(terminal_path=self.terminal_path)
                return None, f"{broker_label} MT5 is not running"

        if not running:
            if default_norm and default_norm in known:
                broker_label = known[default_norm].get("broker_name") or _derive_broker_name(
                    terminal_path=known[default_norm].get("display_path") or default_norm
                )
                return None, f"{broker_label} MT5 is not running. Open MetaTrader 5 and log in to connect."
            return None, "No MetaTrader 5 terminal is running. Open MT5 and log in to connect."

        if default_norm and default_norm in running_by_norm:
            return running_by_norm[default_norm], ""

        if self.fallback_terminal_path:
            fallback_norm = os.path.normcase(self.fallback_terminal_path)
            if fallback_norm in running_by_norm:
                return running_by_norm[fallback_norm], ""

        # Wait/fallback: on first launch (no saved default) OR if saved default is offline while
        # another MT5 is open, connect to the earliest running terminal found.
        return running[0], ""

    def _verify_terminal_identity(self) -> dict[str, Any]:
        ti = mt5.terminal_info()
        ai = mt5.account_info()

        if ti is None:
            self._force_shutdown()
            raise RawChartingMT5Error(
                "TERMINAL_INFO_UNAVAILABLE",
                "Failed to read MT5 terminal_info() after attach.",
            )

        ti_path_norm = os.path.normcase(os.path.abspath(ti.path or ""))
        if self.terminal_dir_norm and ti_path_norm != self.terminal_dir_norm:
            self._force_shutdown()
            raise RawChartingMT5Error(
                "WRONG_TERMINAL",
                "Connected MT5 terminal did not match the selected MT5 installation. Shutdown immediately.",
            )

        company = str(getattr(ti, "company", "") or "").strip()
        terminal_name = str(getattr(ti, "name", "") or "MetaTrader 5").strip()

        if ai is None:
            guess = _derive_broker_name(company, terminal_name, None, self.terminal_path)
            self._force_shutdown()
            raise RawChartingMT5Error(
                "ACCOUNT_NOT_LOGGED_IN",
                f"{guess} MT5 is running, but no logged-in trading account is active.",
            )

        ai_company = str(getattr(ai, "company", "") or company or "MetaTrader 5").strip()
        server = str(getattr(ai, "server", "") or "").strip()
        broker_name = _derive_broker_name(ai_company, terminal_name, server, self.terminal_path)
        account_mode = ACCOUNT_MODE_MAP.get(int(getattr(ai, "trade_mode", -1)), "Unknown")
        account_login = int(getattr(ai, "login", 0) or 0)
        account_currency = str(getattr(ai, "currency", "USD") or "USD").strip().upper() or "USD"

        settings = storage.get_terminal_settings()
        if self._current_server != server:
            self._current_server = server
            offsets_ci = {
                str(k).lower(): v for k, v in (settings.get("server_offsets") or {}).items()
            }
            cached_sec = offsets_ci.get(server.lower()) if server else None
            self._detected_offset_ms = int(cached_sec) * 1000 if cached_sec is not None else None
            self._reset_server_clock()

        if self.terminal_path:
            storage.upsert_terminal_metadata(
                self.terminal_path,
                {
                    "broker_name": broker_name,
                    "company": ai_company,
                    "server": server,
                    "terminal_name": terminal_name,
                    "account_mode": account_mode,
                    "account_login": account_login,
                    "account_currency": account_currency,
                },
            )
            valid_default_norm, _ = _get_valid_default_terminal(settings)
            if not valid_default_norm:
                storage.save_terminal_settings(default_terminal_path=self.terminal_path)
                settings = storage.get_terminal_settings()

        _, default_display = _get_valid_default_terminal(settings)
        return {
            "connected": True,
            "status": "connected",
            "message": f"{broker_name} MT5 Connected",
            "broker_name": broker_name,
            "server": server,
            "company": ai_company,
            "account_mode": account_mode,
            "account_login": account_login,
            "account_currency": account_currency,
            "terminal_name": terminal_name,
            "active_terminal_path": self.terminal_path,
            "default_terminal_path": default_display,
        }

    def _ensure_connected_sync(self, *, reset_if_missing: bool = False) -> dict[str, Any]:
        # Fast path: skip full process enumeration when already attached and our PID is still alive.
        if not reset_if_missing and self._is_active_target_pid_alive():
            return self._verify_terminal_identity()

        # CRITICAL MULTI-MT5 RULE: Verify exact running process BEFORE calling mt5.initialize.
        target, offline_msg = self._resolve_target_terminal_sync(reset_if_missing=reset_if_missing)
        if target is None:
            self._force_shutdown()
            raise RawChartingMT5Error(
                "NOT_RUNNING",
                offline_msg or "No MetaTrader 5 terminal is running",
            )

        if self.terminal_path_norm != target["norm_path"]:
            self._force_shutdown()
            self._set_target_terminal(target["path"], pinned=False)

        self._active_target_pids = list(target.get("pids") or [])

        if not self._initialized:
            assert self.terminal_path is not None
            ok = mt5.initialize(path=self.terminal_path)
            if not ok:
                err = mt5.last_error()
                broker_guess = _derive_broker_name(terminal_path=self.terminal_path)
                self._force_shutdown()
                raise RawChartingMT5Error(
                    "INITIALIZE_FAILED",
                    f"Could not attach to {broker_guess} MT5: {err}",
                )
            self._initialized = True

        return self._verify_terminal_identity()

    def _probe_market_watch_tick_ms_sync(self) -> int:
        """Read the freshest tick timestamp among visible Market Watch symbols without blocking on full symbol scans."""
        best_ms = 0
        try:
            fast_candidates: list[str] = []
            for s in self._selected_symbols:
                if s not in fast_candidates:
                    fast_candidates.append(s)
            for s in storage.get_watchlist()[:6]:
                if s not in fast_candidates:
                    fast_candidates.append(s)
            for sym in fast_candidates[:6]:
                tick = mt5.symbol_info_tick(sym)
                t_ms = _extract_tick_ms(tick)
                if t_ms > best_ms:
                    best_ms = t_ms
            if best_ms > 0:
                return best_ms

            best_sym: str | None = None
            best_sec = 0
            for s in mt5.symbols_get() or ():
                if not getattr(s, "visible", False):
                    continue
                t_sec = int(getattr(s, "time", 0) or 0)
                if t_sec > best_sec:
                    best_sec = t_sec
                    best_sym = s.name
            if best_sym:
                tick = mt5.symbol_info_tick(best_sym)
                t_ms = _extract_tick_ms(tick)
                if t_ms > 0:
                    return t_ms
            return best_sec * 1000 if best_sec > 0 else 0
        except Exception:
            pass
        return best_ms

    def _update_server_clock_sync(
        self,
        candidate_tick_ms: int = 0,
        *,
        allow_probe: bool = False,
    ) -> tuple[int, int]:
        utc_ms = time.time() * 1000.0
        mono_ms = time.monotonic() * 1000.0

        skew = utc_ms - mono_ms
        if self._last_utc_mono_skew is not None and abs(skew - self._last_utc_mono_skew) > 5_000.0:
            # OS sleep/wake or manual system clock step: discard monotonic offset and re-calibrate.
            self._reset_server_clock()
        self._last_utc_mono_skew = skew

        fallback_offset = (
            self._detected_offset_ms
            if self._detected_offset_ms is not None
            else _expected_ny17_offset_ms(utc_ms)
        )
        best_tick_ms = candidate_tick_ms

        need_probe = (
            self._server_mono_offset_ms is None
            or best_tick_ms <= 0
            or (
                self._last_tick_ms > 0
                and best_tick_ms <= self._last_tick_ms
                and mono_ms - self._last_tick_advance_mono_ms > 5_000.0
                and mono_ms - self._last_probe_mono_ms >= 15_000.0
            )
        )
        if allow_probe and need_probe:
            self._last_probe_mono_ms = mono_ms
            probed_ms = self._probe_market_watch_tick_ms_sync()
            if probed_ms > best_tick_ms:
                best_tick_ms = probed_ms

        if best_tick_ms > 0:
            advancing = self._last_tick_ms > 0 and best_tick_ms > self._last_tick_ms
            if advancing:
                self._last_tick_advance_mono_ms = mono_ms

            nearest_hour_ms = int(round((best_tick_ms - utc_ms) / 3_600_000.0)) * 3_600_000
            valid_hour_band = (
                -12 * 3_600_000 <= nearest_hour_ms <= 14 * 3_600_000
                and abs(best_tick_ms - (utc_ms + nearest_hour_ms)) <= 180_000.0
            )
            if valid_hour_band and (advancing or abs(best_tick_ms - (utc_ms + nearest_hour_ms)) <= 120_000.0):
                if self._detected_offset_ms != nearest_hour_ms:
                    self._detected_offset_ms = nearest_hour_ms
                    if self._current_server:
                        storage.save_server_offset(self._current_server, nearest_hour_ms // 1000)

            plausible_live = advancing or valid_hour_band
            if plausible_live:
                sample_offset = best_tick_ms - mono_ms
                if self._server_mono_offset_ms is None:
                    self._server_mono_offset_ms = sample_offset
                    self._last_tick_advance_mono_ms = mono_ms
                    self._backward_streak = 0
                    self._backward_ref_offset = None
                elif sample_offset > self._server_mono_offset_ms:
                    self._server_mono_offset_ms = sample_offset
                    self._backward_streak = 0
                    self._backward_ref_offset = None
                elif advancing and sample_offset < self._server_mono_offset_ms - 60_000.0:
                    # Handle DST fall-back (-1h) when advancing live ticks consistently agree.
                    if (
                        self._backward_ref_offset is not None
                        and abs(sample_offset - self._backward_ref_offset) < 15_000.0
                    ):
                        self._backward_streak += 1
                    else:
                        self._backward_ref_offset = sample_offset
                        self._backward_streak = 1
                    if self._backward_streak >= 3:
                        self._server_mono_offset_ms = sample_offset
                        self._last_tick_ms = best_tick_ms
                        self._backward_streak = 0
                        self._backward_ref_offset = None
                else:
                    self._backward_streak = 0
                    self._backward_ref_offset = None

            if best_tick_ms > self._last_tick_ms:
                self._last_tick_ms = best_tick_ms

        if self._server_mono_offset_ms is not None:
            server_ms = int(round(mono_ms + self._server_mono_offset_ms))
        else:
            active_off = self._detected_offset_ms if self._detected_offset_ms is not None else fallback_offset
            server_ms = int(round(utc_ms + active_off))
        return server_ms, int(round(utc_ms))

    def get_server_time_sync(self) -> dict[str, Any]:
        self._ensure_connected_sync()
        server_ms, utc_ms = self._update_server_clock_sync(allow_probe=True)
        mt5_utc_ms = self._server_ms_to_utc_ms(server_ms)
        return {
            "server_time_ms": server_ms,
            "utc_time_ms": utc_ms,
            "mt5_utc_ms": mt5_utc_ms,
            "offset_ms": server_ms - mt5_utc_ms,
        }

    def get_status_sync(self, *, reset_if_missing: bool = False) -> dict[str, Any]:
        try:
            status = self._ensure_connected_sync(reset_if_missing=reset_if_missing)
            server_ms, utc_ms = self._update_server_clock_sync(allow_probe=self._server_mono_offset_ms is None)
            mt5_utc_ms = self._server_ms_to_utc_ms(server_ms)
            status["server_time_ms"] = server_ms
            status["utc_time_ms"] = utc_ms
            status["mt5_utc_ms"] = mt5_utc_ms
            status["server_offset_ms"] = server_ms - mt5_utc_ms
            return status
        except RawChartingMT5Error as exc:
            settings = storage.get_terminal_settings()
            _, default_display = _get_valid_default_terminal(settings)
            return {
                "connected": False,
                "status": exc.code.lower(),
                "message": exc.message,
                "broker_name": None,
                "server": None,
                "company": None,
                "account_mode": None,
                "account_login": None,
                "account_currency": None,
                "terminal_name": None,
                "active_terminal_path": self.terminal_path,
                "default_terminal_path": default_display,
                "server_time_ms": None,
                "utc_time_ms": None,
                "mt5_utc_ms": None,
                "server_offset_ms": None,
            }

    def list_terminals_sync(self) -> dict[str, Any]:
        running = self._scan_running_mt5_terminals()
        running_by_norm = {r["norm_path"]: r for r in running}

        # Attach lazily if not connected yet and a terminal is running so live metadata populates on first check.
        if not self._initialized and running:
            try:
                self._ensure_connected_sync()
            except RawChartingMT5Error:
                pass

        settings = storage.get_terminal_settings()
        default_norm, default_display = _get_valid_default_terminal(settings)
        known = settings.get("known_terminals") or {}

        terminals: list[dict[str, Any]] = []
        for r in running:
            norm = r["norm_path"]
            meta = dict(known.get(norm) or {})
            is_connected = bool(self._initialized and self.terminal_path_norm == norm)
            is_default = bool(default_norm and norm == default_norm)
            broker_name = meta.get("broker_name") or _derive_broker_name(
                meta.get("company"),
                meta.get("terminal_name"),
                meta.get("server"),
                r["path"],
            )
            terminals.append({
                "path": r["path"],
                "norm_path": norm,
                "running": True,
                "pids": r["pids"],
                "connected": is_connected,
                "is_default": is_default,
                "broker_name": broker_name,
                "company": meta.get("company"),
                "server": meta.get("server"),
                "terminal_name": meta.get("terminal_name") or os.path.basename(os.path.dirname(r["path"])),
                "account_mode": meta.get("account_mode"),
                "account_login": meta.get("account_login"),
                "account_currency": meta.get("account_currency"),
            })

        if default_norm and default_norm not in running_by_norm:
            meta = dict(known.get(default_norm) or {})
            saved_path = default_display or meta.get("display_path") or default_norm
            terminals.append({
                "path": saved_path,
                "norm_path": default_norm,
                "running": False,
                "pids": [],
                "connected": False,
                "is_default": True,
                "broker_name": meta.get("broker_name") or _derive_broker_name(
                    meta.get("company"),
                    meta.get("terminal_name"),
                    meta.get("server"),
                    saved_path,
                ),
                "company": meta.get("company"),
                "server": meta.get("server"),
                "terminal_name": meta.get("terminal_name") or os.path.basename(os.path.dirname(saved_path)),
                "account_mode": meta.get("account_mode"),
                "account_login": meta.get("account_login"),
                "account_currency": meta.get("account_currency"),
            })

        terminals.sort(
            key=lambda item: (
                0 if item["connected"] else (1 if item["running"] else 2),
                0 if item["is_default"] else 1,
                str(item.get("broker_name") or "").lower(),
            )
        )
        return {
            "terminals": terminals,
            "active_terminal_path": self.terminal_path if self._initialized else None,
            "default_terminal_path": default_display,
        }

    def switch_terminal_sync(self, terminal_path: str, *, make_default: bool = False) -> dict[str, Any]:
        raw_path, norm = _validate_terminal_path(terminal_path)
        running = self._scan_running_mt5_terminals()
        match = next((r for r in running if r["norm_path"] == norm), None)
        if match is None:
            raise RawChartingMT5Error(
                "NOT_RUNNING",
                f"Selected MT5 terminal is not currently running: {raw_path}",
            )

        if self.terminal_path_norm != norm or not self._initialized:
            self._force_shutdown()
            self._current_server = ""
            self._detected_offset_ms = None
            self._set_target_terminal(match["path"], pinned=True)

        status = self._ensure_connected_sync()
        if make_default:
            storage.save_terminal_settings(default_terminal_path=match["path"])
            status["default_terminal_path"] = match["path"]

        server_ms, utc_ms = self._update_server_clock_sync(allow_probe=True)
        mt5_utc_ms = self._server_ms_to_utc_ms(server_ms)
        status["server_time_ms"] = server_ms
        status["utc_time_ms"] = utc_ms
        status["mt5_utc_ms"] = mt5_utc_ms
        status["server_offset_ms"] = server_ms - mt5_utc_ms
        listing = self.list_terminals_sync()
        return {
            "status": status,
            "terminals": listing["terminals"],
            "active_terminal_path": listing["active_terminal_path"],
            "default_terminal_path": listing["default_terminal_path"],
        }

    def set_default_terminal_sync(self, terminal_path: str) -> dict[str, Any]:
        raw_path, norm = _validate_terminal_path(terminal_path)
        running = self._scan_running_mt5_terminals()
        match = next((r for r in running if r["norm_path"] == norm), None)
        resolved = match["path"] if match else os.path.abspath(raw_path)
        storage.save_terminal_settings(default_terminal_path=resolved)
        return self.list_terminals_sync()

    def _record_symbol_meta(self, info: Any, *keys: str) -> dict[str, str]:
        meta = {
            "symbol": str(getattr(info, "name", "") or ""),
            "description": str(getattr(info, "description", "") or ""),
            "currency_base": str(getattr(info, "currency_base", "") or ""),
            "currency_profit": str(getattr(info, "currency_profit", "") or ""),
            "path": str(getattr(info, "path", "") or ""),
        }
        for k in (meta["symbol"], *keys):
            up = str(k or "").strip().upper()
            if up:
                if up not in self._symbol_meta_cache and len(self._symbol_meta_cache) >= 256:
                    self._symbol_meta_cache.pop(next(iter(self._symbol_meta_cache)), None)
                self._symbol_meta_cache[up] = meta
        if len(self._symbol_aliases) > 512:
            self._symbol_aliases.pop(next(iter(self._symbol_aliases)), None)
        return meta

    def get_cached_symbol_meta(self, symbol: str) -> dict[str, str] | None:
        up = str(symbol or "").strip().upper()
        if not up:
            return None
        direct = self._symbol_meta_cache.get(up)
        if direct is not None:
            return dict(direct)
        aliased = self._symbol_aliases.get(symbol.strip())
        if aliased:
            cached = self._symbol_meta_cache.get(aliased.upper())
            if cached is not None:
                return dict(cached)
        return None

    def get_symbol_meta_sync(self, symbol: str) -> dict[str, str] | None:
        cached = self.get_cached_symbol_meta(symbol)
        if cached is not None:
            return cached
        if not self._initialized:
            return None
        info = self._find_broker_symbol_sync(symbol)
        if info is None:
            return None
        return self.get_cached_symbol_meta(info.name)

    async def get_symbol_meta_for_news(
        self,
        symbol: str,
        *,
        allow_ipc: bool = True,
    ) -> dict[str, str] | None:
        """Resolve MT5 symbol description/currencies from cache, or once over IPC when allowed."""
        cached = self.get_cached_symbol_meta(symbol)
        if cached is not None:
            return cached
        if not allow_ipc or not self._initialized:
            return None
        try:
            return await self.run(self.get_symbol_meta_sync, symbol)
        except Exception:
            return None

    def _find_broker_symbol_sync(self, symbol: str) -> Any:
        sym = symbol.strip()
        if not sym:
            return None

        aliased = self._symbol_aliases.get(sym)
        if aliased:
            info = mt5.symbol_info(aliased)
            if info is not None:
                self._record_symbol_meta(info, sym)
                return info

        info = mt5.symbol_info(sym)
        if info is not None:
            self._symbol_aliases[sym] = info.name
            self._record_symbol_meta(info, sym)
            return info

        all_syms = mt5.symbols_get() or ()
        sym_lower = sym.lower()
        sym_stripped = _strip_symbol_suffix(sym)

        exact_ci = None
        candidates: list[Any] = []
        for s in all_syms:
            s_name = getattr(s, "name", "") or ""
            if s_name.lower() == sym_lower:
                exact_ci = s
                break
            if _strip_symbol_suffix(s_name) == sym_stripped:
                candidates.append(s)

        if exact_ci is not None:
            self._symbol_aliases[sym] = exact_ci.name
            self._record_symbol_meta(exact_ci, sym)
            return exact_ci

        if candidates:
            candidates.sort(
                key=lambda s: (
                    0 if getattr(s, "visible", False) else 1,
                    len(getattr(s, "name", "") or ""),
                    getattr(s, "name", "") or "",
                )
            )
            chosen = candidates[0]
            self._symbol_aliases[sym] = chosen.name
            self._record_symbol_meta(chosen, sym)
            return chosen

        return None

    def _ensure_symbol_selected_sync(self, symbol: str) -> Any:
        info = self._find_broker_symbol_sync(symbol)
        if info is None:
            raise RawChartingMT5Error(
                "SYMBOL_NOT_FOUND",
                f"Symbol '{symbol}' does not exist in the active MT5 terminal.",
            )
        actual_name = info.name
        if not info.visible or actual_name not in self._selected_symbols:
            if not mt5.symbol_select(actual_name, True):
                raise RawChartingMT5Error(
                    "SYMBOL_NOT_FOUND",
                    f"Symbol '{symbol}' ({actual_name}) could not be selected in the active MT5 terminal.",
                )
            self._selected_symbols.add(actual_name)
            info = mt5.symbol_info(actual_name)
        if info is None:
            raise RawChartingMT5Error(
                "SYMBOL_NOT_FOUND",
                f"Symbol '{symbol}' does not exist in the active MT5 terminal.",
            )
        return info

    def get_symbols_sync(self, query: str = "") -> dict[str, Any]:
        self._ensure_connected_sync()
        all_syms = mt5.symbols_get() or ()
        q = query.strip().lower()

        items: list[dict[str, Any]] = []
        if not q:
            for s in all_syms:
                if s.visible:
                    items.append({
                        "name": s.name,
                        "description": s.description,
                        "path": s.path,
                        "digits": int(s.digits),
                        "visible": True,
                    })
            items.sort(key=lambda x: x["name"])
            return {"symbols": items, "scope": "market_watch"}

        for s in all_syms:
            name_l = s.name.lower()
            desc_l = (s.description or "").lower()
            if q in name_l or q in desc_l:
                items.append({
                    "name": s.name,
                    "description": s.description,
                    "path": s.path,
                    "digits": int(s.digits),
                    "visible": bool(s.visible),
                })

        items.sort(key=lambda x: (
            0 if x["name"].lower().startswith(q) else 1,
            0 if x["visible"] else 1,
            x["name"],
        ))
        return {"symbols": items[:120], "scope": "broker_search"}

    def select_symbol_sync(self, symbol: str) -> dict[str, Any]:
        self._ensure_connected_sync()
        info = self._ensure_symbol_selected_sync(symbol)
        return {
            "name": info.name,
            "description": info.description,
            "digits": int(info.digits),
            "visible": bool(info.visible),
        }

    def _acct_currency_to_usd_sync(self) -> tuple[str, float]:
        ai = mt5.account_info()
        ccy = str(getattr(ai, "currency", "USD") or "USD").strip().upper() or "USD"
        if ccy == "USD":
            return "USD", 1.0

        direct_info = self._find_broker_symbol_sync(f"{ccy}USD")
        if direct_info is not None:
            mt5.symbol_select(direct_info.name, True)
            direct_tick = mt5.symbol_info_tick(direct_info.name)
            if direct_tick is not None:
                px = float(direct_tick.bid or direct_tick.last or 0.0)
                if px > 0:
                    return ccy, px

        inv_info = self._find_broker_symbol_sync(f"USD{ccy}")
        if inv_info is not None:
            mt5.symbol_select(inv_info.name, True)
            inv_tick = mt5.symbol_info_tick(inv_info.name)
            if inv_tick is not None:
                px = float(inv_tick.bid or inv_tick.last or 0.0)
                if px > 0:
                    return ccy, 1.0 / px

        return ccy, 1.0

    @staticmethod
    def _format_symbol_spec(info: Any, acct_currency: str, acct_to_usd: float) -> dict[str, Any]:
        tick_val = float(getattr(info, "trade_tick_value", 0.0) or 0.0)
        return {
            "symbol": info.name,
            "description": str(getattr(info, "description", "") or ""),
            "path": str(getattr(info, "path", "") or ""),
            "digits": int(getattr(info, "digits", 5) or 5),
            "point": float(getattr(info, "point", 0.0) or 0.0),
            "spread": int(getattr(info, "spread", 0) or 0),
            "contract_size": float(getattr(info, "trade_contract_size", 0.0) or 0.0),
            "tick_size": float(getattr(info, "trade_tick_size", 0.0) or getattr(info, "point", 0.0) or 0.0),
            "tick_value": tick_val,
            "tick_value_usd": tick_val * acct_to_usd,
            "calc_mode": int(getattr(info, "trade_calc_mode", 0) or 0),
            "currency_base": str(getattr(info, "currency_base", "") or ""),
            "currency_profit": str(getattr(info, "currency_profit", "") or ""),
            "currency_margin": str(getattr(info, "currency_margin", "") or ""),
            "account_currency": acct_currency,
            "account_to_usd": acct_to_usd,
            "swap_mode": int(getattr(info, "swap_mode", 0) or 0),
            "swap_long": float(getattr(info, "swap_long", 0.0) or 0.0),
            "swap_short": float(getattr(info, "swap_short", 0.0) or 0.0),
            "swap_rollover3days": int(
                3
                if getattr(info, "swap_rollover3days", None) is None
                else getattr(info, "swap_rollover3days", 3)
            ),
            "volume_min": float(getattr(info, "volume_min", 0.01) or 0.01),
            "volume_max": float(getattr(info, "volume_max", 100.0) or 100.0),
            "volume_step": float(getattr(info, "volume_step", 0.01) or 0.01),
            "visible": bool(getattr(info, "visible", False)),
        }

    def get_symbol_spec_sync(self, symbol: str) -> dict[str, Any]:
        self._ensure_connected_sync()
        info = self._ensure_symbol_selected_sync(symbol)
        acct_currency, acct_to_usd = self._acct_currency_to_usd_sync()
        return self._format_symbol_spec(info, acct_currency, acct_to_usd)

    def get_all_symbol_specs_sync(self, symbols: list[str] | None = None) -> dict[str, Any]:
        self._ensure_connected_sync()
        acct_currency, acct_to_usd = self._acct_currency_to_usd_sync()
        specs: dict[str, dict[str, Any]] = {}

        if symbols:
            for raw in symbols:
                sym = raw.strip()
                if not sym:
                    continue
                try:
                    info = self._ensure_symbol_selected_sync(sym)
                    spec = self._format_symbol_spec(info, acct_currency, acct_to_usd)
                    specs[info.name] = spec
                    if sym != info.name:
                        specs[sym] = spec
                except RawChartingMT5Error:
                    continue
            return {"account_currency": acct_currency, "specs": specs}

        all_syms = mt5.symbols_get() or ()
        for s in all_syms:
            if getattr(s, "visible", False):
                specs[s.name] = self._format_symbol_spec(s, acct_currency, acct_to_usd)
        return {"account_currency": acct_currency, "specs": specs}

    def _format_rate(self, rate: Any, *, is_intraday: bool = True) -> dict[str, Any]:
        real_vol = int(rate["real_volume"])
        tick_vol = int(rate["tick_volume"])
        raw_ms = int(rate["time"]) * 1000
        return {
            "time": self._server_ms_to_utc_ms(raw_ms) if is_intraday else raw_ms,
            "open": float(rate["open"]),
            "high": float(rate["high"]),
            "low": float(rate["low"]),
            "close": float(rate["close"]),
            "volume": real_vol if real_vol > 0 else tick_vol,
        }

    def _aggregate_rates_to_bars(self, rates: Any, spec: TimeframeSpec) -> list[dict[str, Any]]:
        if rates is None or len(rates) == 0:
            return []

        t_list = rates["time"].tolist()
        o_list = rates["open"].tolist()
        h_list = rates["high"].tolist()
        l_list = rates["low"].tolist()
        c_list = rates["close"].tolist()
        tv_list = rates["tick_volume"].tolist()
        rv_list = rates["real_volume"].tolist()

        buckets: dict[int, list[Any]] = {}
        if spec.unit in ("m", "h"):
            step_sec = spec.seconds
            for srv_sec, open_p, high_p, low_p, close_p, tv, rv in zip(
                t_list, o_list, h_list, l_list, c_list, tv_list, rv_list
            ):
                b_srv_sec = srv_sec - ((srv_sec % 86400) % step_sec)
                vol = rv if rv > 0 else tv
                cur = buckets.get(b_srv_sec)
                if cur is None:
                    buckets[b_srv_sec] = [b_srv_sec, open_p, high_p, low_p, close_p, vol]
                else:
                    if high_p > cur[2]:
                        cur[2] = high_p
                    if low_p < cur[3]:
                        cur[3] = low_p
                    cur[4] = close_p
                    cur[5] += vol
        else:
            for srv_sec, open_p, high_p, low_p, close_p, tv, rv in zip(
                t_list, o_list, h_list, l_list, c_list, tv_list, rv_list
            ):
                b_srv_sec = bucket_server_seconds(srv_sec, spec)
                vol = rv if rv > 0 else tv
                cur = buckets.get(b_srv_sec)
                if cur is None:
                    buckets[b_srv_sec] = [b_srv_sec, open_p, high_p, low_p, close_p, vol]
                else:
                    if high_p > cur[2]:
                        cur[2] = high_p
                    if low_p < cur[3]:
                        cur[3] = low_p
                    cur[4] = close_p
                    cur[5] += vol

        ordered = sorted(buckets.values(), key=lambda b: b[0])
        if spec.is_intraday:
            fixed_offset = self._active_fixed_offset_ms()
            utc_times = _batch_server_times_to_utc_ms([b[0] for b in ordered], fixed_offset_ms=fixed_offset)
            return [
                {
                    "time": utc_ms,
                    "open": float(b[1]),
                    "high": float(b[2]),
                    "low": float(b[3]),
                    "close": float(b[4]),
                    "volume": int(b[5]),
                }
                for b, utc_ms in zip(ordered, utc_times)
            ]
        return [
            {
                "time": b[0] * 1000,
                "open": float(b[1]),
                "high": float(b[2]),
                "low": float(b[3]),
                "close": float(b[4]),
                "volume": int(b[5]),
            }
            for b in ordered
        ]

    def _aggregate_ticks_to_seconds_bars(
        self,
        ticks: Any,
        spec: TimeframeSpec,
        chart_mode: int,
    ) -> list[dict[str, Any]]:
        if ticks is None or len(ticks) == 0:
            return []
        names = set(getattr(ticks.dtype, "names", ()) or ())
        has_msc = "time_msc" in names
        has_vol_real = "volume_real" in names
        has_vol = "volume" in names
        has_bid = "bid" in names
        has_last = "last" in names
        has_ask = "ask" in names
        n = len(ticks)
        step_ms = spec.seconds * 1000

        bid = ticks["bid"].astype(np.float64, copy=False) if has_bid else np.zeros(n, dtype=np.float64)
        last = ticks["last"].astype(np.float64, copy=False) if has_last else np.zeros(n, dtype=np.float64)
        ask = ticks["ask"].astype(np.float64, copy=False) if has_ask else np.zeros(n, dtype=np.float64)
        if chart_mode == 1:
            prices = np.where(last > 0, last, np.where(bid > 0, bid, ask))
        else:
            prices = np.where(bid > 0, bid, np.where(last > 0, last, ask))

        valid_mask = prices > 0
        if not np.any(valid_mask):
            return []
        if not np.all(valid_mask):
            ticks = ticks[valid_mask]
            prices = prices[valid_mask]
            n = len(prices)

        t_sec_ms = ticks["time"].astype(np.int64, copy=False) * 1000
        if has_msc:
            msc = ticks["time_msc"].astype(np.int64, copy=False)
            srv_ms_arr = np.where(msc > 0, msc, t_sec_ms)
        else:
            srv_ms_arr = t_sec_ms
        bucket_arr = (srv_ms_arr // step_ms) * step_ms

        if has_vol_real:
            vr = ticks["volume_real"].astype(np.int64, copy=False)
            vt = ticks["volume"].astype(np.int64, copy=False) if has_vol else np.zeros(n, dtype=np.int64)
            vol_arr = np.where(vr > 0, vr, np.where(vt > 0, vt, 1))
        elif has_vol:
            vt = ticks["volume"].astype(np.int64, copy=False)
            vol_arr = np.where(vt > 0, vt, 1)
        else:
            vol_arr = np.ones(n, dtype=np.int64)

        buckets: dict[int, list[Any]] = {}
        for b_srv_ms, price, vol in zip(bucket_arr.tolist(), prices.tolist(), vol_arr.tolist()):
            cur = buckets.get(b_srv_ms)
            if cur is None:
                buckets[b_srv_ms] = [b_srv_ms, price, price, price, price, vol]
            else:
                if price > cur[2]:
                    cur[2] = price
                if price < cur[3]:
                    cur[3] = price
                cur[4] = price
                cur[5] += vol

        fixed_offset = self._active_fixed_offset_ms()
        ordered = sorted(buckets.values(), key=lambda b: b[0])
        utc_times = _batch_server_times_to_utc_ms(
            [b[0] for b in ordered],
            fixed_offset_ms=fixed_offset,
            unit_ms=1,
        )
        return [
            {
                "time": utc_ms,
                "open": float(b[1]),
                "high": float(b[2]),
                "low": float(b[3]),
                "close": float(b[4]),
                "volume": int(b[5]),
            }
            for b, utc_ms in zip(ordered, utc_times)
        ]

    def _get_seconds_bars_sync(
        self,
        symbol: str,
        actual_symbol: str,
        info: Any,
        spec: TimeframeSpec,
        safe_count: int,
        to_ms: int | None,
        primary_seq: int | None,
    ) -> dict[str, Any]:
        chart_mode = int(getattr(info, "chart_mode", 0) or 0)
        if to_ms is not None:
            target_to_ms = int(to_ms)
            end_srv_ms = self._utc_ms_to_server_ms(target_to_ms) + spec.seconds * 1000
        else:
            tick = mt5.symbol_info_tick(actual_symbol)
            tick_ms = _extract_tick_ms(tick)
            end_srv_ms = (
                tick_ms + 60_000
                if tick_ms > 0
                else self._utc_ms_to_server_ms(int(time.time() * 1000)) + 60_000
            )
            target_to_ms = None

        base_span_ms = max(int(safe_count * spec.seconds * 1000 * 1.5), 600_000)
        span_candidates = [
            min(86_400_000 * 3, base_span_ms),
            min(86_400_000 * 3, max(base_span_ms * 4, 14_400_000)),
            86_400_000 * 3,
        ]
        # Deduplicate preserving order
        seen_spans: list[int] = []
        for sp in span_candidates:
            if sp not in seen_spans:
                seen_spans.append(sp)

        bars: list[dict[str, Any]] = []
        for idx, span_ms in enumerate(seen_spans):
            if primary_seq is not None and primary_seq != self._primary_bars_seq:
                raise RawChartingMT5Error("SUPERSEDED", "Superseded by newer chart request.")
            start_srv_ms = max(0, end_srv_ms - span_ms)
            dt_from = datetime.fromtimestamp(start_srv_ms / 1000.0, tz=timezone.utc)
            dt_to = datetime.fromtimestamp(end_srv_ms / 1000.0, tz=timezone.utc)
            ticks = mt5.copy_ticks_range(actual_symbol, dt_from, dt_to, mt5.COPY_TICKS_ALL)
            if ticks is None and idx == 0:
                time.sleep(0.12)
                ticks = mt5.copy_ticks_range(actual_symbol, dt_from, dt_to, mt5.COPY_TICKS_ALL)
            if ticks is not None and len(ticks) > 0:
                bars = self._aggregate_ticks_to_seconds_bars(ticks, spec, chart_mode)
                if target_to_ms is not None:
                    bars = [b for b in bars if b["time"] <= target_to_ms]
                if len(bars) >= min(safe_count, 20) or len(ticks) >= 200_000:
                    break

        if len(bars) > safe_count:
            bars = bars[-safe_count:]
        return {
            "symbol": symbol,
            "resolved_symbol": actual_symbol,
            "tf": spec.id,
            "digits": int(info.digits),
            "bars": bars,
        }

    def get_bars_sync(
        self,
        symbol: str,
        tf: str,
        count: int = 5000,
        to_ms: int | None = None,
        primary_seq: int | None = None,
    ) -> dict[str, Any]:
        if primary_seq is not None and primary_seq != self._primary_bars_seq:
            raise RawChartingMT5Error("SUPERSEDED", "Superseded by newer chart request.")
        self._ensure_connected_sync()
        spec = parse_timeframe(tf)
        if spec is None:
            raise RawChartingMT5Error("INVALID_TIMEFRAME", f"Unsupported timeframe '{tf}'.")
        info = self._ensure_symbol_selected_sync(symbol)
        actual_symbol = info.name
        if primary_seq is not None and primary_seq != self._primary_bars_seq:
            raise RawChartingMT5Error("SUPERSEDED", "Superseded by newer chart request.")
        safe_count = max(1, min(int(count), 50000))

        if spec.unit == "s":
            return self._get_seconds_bars_sync(
                symbol=symbol,
                actual_symbol=actual_symbol,
                info=info,
                spec=spec,
                safe_count=safe_count,
                to_ms=to_ms,
                primary_seq=primary_seq,
            )

        is_intraday = spec.is_intraday
        tf_val = spec.mt5_timeframe if spec.is_native else spec.base_mt5
        assert tf_val is not None
        fetch_count = (
            safe_count
            if spec.is_native
            else min(50000, max(safe_count * spec.ratio + spec.ratio * 4, spec.ratio * 6))
        )

        if to_ms is not None:
            target_to_ms = int(to_ms)
            base_query_ms = self._utc_ms_to_server_ms(target_to_ms) if is_intraday else target_to_ms
            if not spec.is_native:
                base_query_ms += spec.seconds * 1000
            dt = datetime.fromtimestamp(base_query_ms / 1000.0, tz=timezone.utc)

            def _has_older_rate(cand: Any) -> bool:
                if cand is None or len(cand) == 0:
                    return False
                min_t = int(np.min(cand["time"]))
                min_utc_ms = self._server_ms_to_utc_ms(min_t * 1000) if is_intraday else min_t * 1000
                return min_utc_ms < target_to_ms

            rates = mt5.copy_rates_from(actual_symbol, tf_val, dt, fetch_count)
            # Cold historical scroll-back beyond MT5's local disk cache triggers an async server download;
            # briefly retry when MT5 returns None/empty or only the boundary bar at `to_ms`.
            genesis_key = (actual_symbol, tf_val)
            if not _has_older_rate(rates):
                miss = self._genesis_miss_cache.get(genesis_key)
                recently_at_genesis = (
                    miss is not None
                    and (time.monotonic() - miss[0]) < 20.0
                    and target_to_ms <= miss[1]
                )
                if not recently_at_genesis:
                    empty_streak = 1 if (rates is None or len(rates) == 0) else 0
                    for _ in range(3):
                        time.sleep(0.12)
                        candidate = mt5.copy_rates_from(actual_symbol, tf_val, dt, fetch_count)
                        if candidate is not None and len(candidate) > 0:
                            rates = candidate
                            empty_streak = 0
                            if _has_older_rate(candidate):
                                break
                        else:
                            empty_streak += 1
                            if empty_streak >= 2:
                                break
                if not _has_older_rate(rates):
                    if len(self._genesis_miss_cache) >= 64:
                        oldest_gk = min(self._genesis_miss_cache.items(), key=lambda kv: kv[1][0])[0]
                        self._genesis_miss_cache.pop(oldest_gk, None)
                    self._genesis_miss_cache[genesis_key] = (time.monotonic(), target_to_ms)
                else:
                    self._genesis_miss_cache.pop(genesis_key, None)
            if rates is None or len(rates) == 0:
                # Reached MT5 history genesis before `to_ms` (or MT5 is still syncing older history).
                return {
                    "symbol": symbol,
                    "resolved_symbol": actual_symbol,
                    "tf": spec.id,
                    "digits": int(info.digits),
                    "bars": [],
                }
        else:
            now_mono = time.monotonic()
            rates = None
            if not spec.is_native:
                cache_entry = self._rates_cache.get((actual_symbol, tf_val))
                if (
                    cache_entry is not None
                    and (now_mono - cache_entry[0]) < 1.5
                    and cache_entry[1] >= fetch_count
                ):
                    cached_rates = cache_entry[2]
                    rates = cached_rates[-fetch_count:] if len(cached_rates) > fetch_count else cached_rates

            if rates is None:
                rates = mt5.copy_rates_from_pos(actual_symbol, tf_val, 0, fetch_count)
                # Cold symbols just added to Market Watch often need a short beat for MT5 to sync initial bars.
                if rates is None or len(rates) == 0:
                    probe_count = min(fetch_count, 150)
                    for attempt in range(5):
                        if primary_seq is not None and primary_seq != self._primary_bars_seq:
                            raise RawChartingMT5Error("SUPERSEDED", "Superseded by newer chart request.")
                        time.sleep(0.12)
                        rates = mt5.copy_rates_from_pos(actual_symbol, tf_val, 0, fetch_count)
                        if rates is not None and len(rates) > 0:
                            break
                        if probe_count < fetch_count and attempt >= 2:
                            probe_rates = mt5.copy_rates_from_pos(actual_symbol, tf_val, 0, probe_count)
                            if probe_rates is not None and len(probe_rates) > 0:
                                rates = probe_rates
                                break
                if rates is None:
                    err = mt5.last_error()
                    raise RawChartingMT5Error("RATES_UNAVAILABLE", f"Failed to fetch bars for {actual_symbol} ({spec.id}): {err}")
                if not spec.is_native and len(rates) > 0:
                    if len(self._rates_cache) >= 24:
                        oldest_k = min(self._rates_cache.items(), key=lambda kv: kv[1][0])[0]
                        self._rates_cache.pop(oldest_k, None)
                    self._rates_cache[(actual_symbol, tf_val)] = (time.monotonic(), fetch_count, rates)

        if spec.is_native:
            fixed_offset = self._active_fixed_offset_ms()
            t_list = rates["time"].tolist()
            o_list = rates["open"].tolist()
            h_list = rates["high"].tolist()
            l_list = rates["low"].tolist()
            c_list = rates["close"].tolist()
            tv_list = rates["tick_volume"].tolist()
            rv_list = rates["real_volume"].tolist()
            if is_intraday:
                utc_times = _batch_server_times_to_utc_ms(t_list, fixed_offset_ms=fixed_offset)
                bars = [
                    {
                        "time": utc_ms,
                        "open": float(o),
                        "high": float(h),
                        "low": float(l),
                        "close": float(c),
                        "volume": int(rv) if rv > 0 else int(tv),
                    }
                    for utc_ms, o, h, l, c, tv, rv in zip(
                        utc_times, o_list, h_list, l_list, c_list, tv_list, rv_list
                    )
                ]
            else:
                bars = [
                    {
                        "time": t * 1000,
                        "open": float(o),
                        "high": float(h),
                        "low": float(l),
                        "close": float(c),
                        "volume": int(rv) if rv > 0 else int(tv),
                    }
                    for t, o, h, l, c, tv, rv in zip(t_list, o_list, h_list, l_list, c_list, tv_list, rv_list)
                ]
        else:
            bars = self._aggregate_rates_to_bars(rates, spec)
            if len(rates) >= fetch_count and len(bars) > 1:
                bars = bars[1:]

        if to_ms is not None:
            bars = [b for b in bars if b["time"] <= to_ms]
        if len(bars) > safe_count:
            bars = bars[-safe_count:]
        return {
            "symbol": symbol,
            "resolved_symbol": actual_symbol,
            "tf": spec.id,
            "digits": int(info.digits),
            "bars": bars,
        }

    def _get_daily_fallback_sync(self, actual_symbol: str) -> dict[str, Any]:
        now_mono = time.monotonic()
        cached = self._d1_cache.get(actual_symbol)
        if cached is not None and (now_mono - cached[0]) < 30.0:
            return cached[1]

        out: dict[str, Any] = {}
        try:
            rates = mt5.copy_rates_from_pos(actual_symbol, mt5.TIMEFRAME_D1, 0, 2)
            if rates is not None and len(rates) > 0:
                names = set(getattr(rates.dtype, "names", ()) or ())
                cur = rates[-1]
                out["open"] = float(cur["open"]) if "open" in names else 0.0
                out["high"] = float(cur["high"]) if "high" in names else 0.0
                out["low"] = float(cur["low"]) if "low" in names else 0.0
                out["close"] = float(cur["close"]) if "close" in names else 0.0
                out["spread"] = int(cur["spread"]) if "spread" in names else 0
                real_vol = float(cur["real_volume"]) if "real_volume" in names else 0.0
                tick_vol = int(cur["tick_volume"]) if "tick_volume" in names else 0
                out["volume"] = real_vol if real_vol > 0 else float(tick_vol)
                out["time_ms"] = int(cur["time"]) * 1000 if "time" in names and cur["time"] else 0
                if len(rates) >= 2 and "close" in names:
                    out["prev_close"] = float(rates[-2]["close"])
        except Exception:
            out = {}

        if len(self._d1_cache) >= 128 and actual_symbol not in self._d1_cache:
            oldest_key = min(self._d1_cache.items(), key=lambda kv: kv[1][0])[0]
            self._d1_cache.pop(oldest_key, None)
        self._d1_cache[actual_symbol] = (now_mono, out)
        return out

    def poll_active_snapshot_sync(
        self,
        chart_targets: set[tuple[str, str]],
        watchlist_symbols: list[str],
    ) -> dict[str, Any]:
        """Query ONLY the active chart target(s) and saved watchlist symbols."""
        status = self._ensure_connected_sync()
        max_tick_ms = 0

        chart_updates: dict[tuple[str, str], dict[str, Any]] = {}
        for symbol, tf in chart_targets:
            spec = parse_timeframe(tf)
            if spec is None:
                continue
            try:
                info = self._ensure_symbol_selected_sync(symbol)
                actual_symbol = info.name
                tick = mt5.symbol_info_tick(actual_symbol)
                tick_ms = _extract_tick_ms(tick)
                if tick_ms > max_tick_ms:
                    max_tick_ms = tick_ms
                chart_mode = int(getattr(info, "chart_mode", 0) or 0)
                live_price = None
                if tick is not None:
                    if chart_mode == 1 and float(getattr(tick, "last", 0.0) or 0.0) > 0:
                        live_price = float(tick.last)
                    else:
                        live_price = float(tick.bid if tick.bid > 0 else (tick.last if tick.last > 0 else 0.0))

                raw_tick_ms = tick_ms if tick_ms > 0 else (int(tick.time) * 1000 if tick is not None else 0)

                if spec.unit == "s":
                    anchor_srv_ms = (
                        raw_tick_ms
                        if raw_tick_ms > 0
                        else self._utc_ms_to_server_ms(int(time.time() * 1000))
                    )
                    sec_key = (actual_symbol, spec.id)
                    sec_state = self._sec_poll_cache.get(sec_key)
                    if sec_state is None:
                        lookback_ms = max(spec.seconds * 4, 60) * 1000
                    else:
                        lookback_ms = max(spec.seconds * 2, 12) * 1000
                    dt_from = datetime.fromtimestamp(max(0, anchor_srv_ms - lookback_ms) / 1000.0, tz=timezone.utc)
                    dt_to = datetime.fromtimestamp((anchor_srv_ms + 60_000) / 1000.0, tz=timezone.utc)
                    ticks = mt5.copy_ticks_range(actual_symbol, dt_from, dt_to, mt5.COPY_TICKS_ALL)
                    fresh_bars = self._aggregate_ticks_to_seconds_bars(ticks, spec, chart_mode)
                    if sec_state is not None and fresh_bars:
                        merged_map = {b["time"]: b for b in sec_state.get("bars", [])}
                        for b in fresh_bars:
                            merged_map[b["time"]] = b
                        bars = sorted(merged_map.values(), key=lambda b: b["time"])[-2:]
                    elif fresh_bars:
                        bars = fresh_bars[-2:]
                    else:
                        bars = list(sec_state.get("bars", []))[-2:] if sec_state else []
                    if bars:
                        if sec_key not in self._sec_poll_cache and len(self._sec_poll_cache) >= 24:
                            self._sec_poll_cache.pop(next(iter(self._sec_poll_cache)), None)
                        self._sec_poll_cache[sec_key] = {"bars": bars}
                    if live_price and live_price > 0 and raw_tick_ms > 0:
                        step_ms = spec.seconds * 1000
                        tick_bucket_utc = self._server_ms_to_utc_ms((raw_tick_ms // step_ms) * step_ms)
                        if not bars:
                            bars = [{
                                "time": tick_bucket_utc,
                                "open": live_price,
                                "high": live_price,
                                "low": live_price,
                                "close": live_price,
                                "volume": 1,
                            }]
                        elif tick_bucket_utc > bars[-1]["time"]:
                            bars = [
                                bars[-1],
                                {
                                    "time": tick_bucket_utc,
                                    "open": live_price,
                                    "high": live_price,
                                    "low": live_price,
                                    "close": live_price,
                                    "volume": 1,
                                },
                            ]
                    if not bars:
                        continue
                elif spec.is_native:
                    assert spec.mt5_timeframe is not None
                    rates = mt5.copy_rates_from_pos(actual_symbol, spec.mt5_timeframe, 0, 2)
                    if rates is None or len(rates) == 0:
                        continue
                    bars = [self._format_rate(r, is_intraday=spec.is_intraday) for r in rates]
                else:
                    assert spec.base_mt5 is not None
                    poll_count = min(500, max(12, spec.ratio * 2 + 4))
                    rates = mt5.copy_rates_from_pos(actual_symbol, spec.base_mt5, 0, poll_count)
                    if rates is None or len(rates) == 0:
                        continue
                    bars = self._aggregate_rates_to_bars(rates, spec)[-2:]
                    if not bars:
                        continue
                    if (
                        live_price
                        and live_price > 0
                        and spec.unit in ("m", "h")
                        and raw_tick_ms > 0
                    ):
                        tick_bucket_srv = bucket_server_seconds(raw_tick_ms // 1000, spec)
                        tick_bucket_utc = self._server_ms_to_utc_ms(tick_bucket_srv * 1000)
                        if tick_bucket_utc > bars[-1]["time"]:
                            bars = [
                                bars[-1],
                                {
                                    "time": tick_bucket_utc,
                                    "open": live_price,
                                    "high": live_price,
                                    "low": live_price,
                                    "close": live_price,
                                    "volume": 1,
                                },
                            ]

                if live_price and live_price > 0 and bars:
                    latest = bars[-1]
                    latest["close"] = live_price
                    if live_price > latest["high"]:
                        latest["high"] = live_price
                    if live_price < latest["low"]:
                        latest["low"] = live_price
                chart_updates[(symbol, tf)] = {
                    "symbol": symbol,
                    "resolved_symbol": actual_symbol,
                    "tf": tf,
                    "digits": int(info.digits),
                    "bars": bars,
                    "tick": {
                        "bid": float(tick.bid) if tick is not None else None,
                        "ask": float(tick.ask) if tick is not None else None,
                        "time": self._server_ms_to_utc_ms(raw_tick_ms) if raw_tick_ms > 0 else None,
                    },
                }
            except RawChartingMT5Error:
                continue

        watchlist_items: list[dict[str, Any]] = []
        watchlist_aborted = False
        for sym in watchlist_symbols:
            if self._chart_requests_pending > 0:
                watchlist_aborted = True
                break
            try:
                info = self._ensure_symbol_selected_sync(sym)
                actual_symbol = info.name
                tick = mt5.symbol_info_tick(actual_symbol)
                tick_ms = _extract_tick_ms(tick)
                if tick_ms > max_tick_ms:
                    max_tick_ms = tick_ms

                digits = int(info.digits)
                point = float(getattr(info, "point", 0.0) or 0.0)
                chart_mode = int(getattr(info, "chart_mode", 0) or 0)
                bid = float(
                    tick.bid
                    if tick is not None and tick.bid > 0
                    else (getattr(info, "bid", 0.0) or 0.0)
                )
                ask = float(
                    tick.ask
                    if tick is not None and tick.ask > 0
                    else (getattr(info, "ask", 0.0) or 0.0)
                )
                last_tick = float(
                    tick.last
                    if tick is not None and tick.last > 0
                    else (getattr(info, "last", 0.0) or 0.0)
                )
                if chart_mode == 1 and last_tick > 0:
                    price = last_tick
                elif bid > 0:
                    price = bid
                elif last_tick > 0:
                    price = last_tick
                else:
                    price = 0.0

                spread_val = int(getattr(info, "spread", 0) or 0)
                if spread_val <= 0 and bid > 0 and ask >= bid and point > 0:
                    spread_val = int(round((ask - bid) / point))

                high_val = float(
                    getattr(info, "bidhigh", 0.0)
                    or getattr(info, "lasthigh", 0.0)
                    or getattr(info, "askhigh", 0.0)
                    or 0.0
                )
                low_val = float(
                    getattr(info, "bidlow", 0.0)
                    or getattr(info, "lastlow", 0.0)
                    or getattr(info, "asklow", 0.0)
                    or 0.0
                )
                open_val = float(getattr(info, "session_open", 0.0) or 0.0)
                session_close = float(getattr(info, "session_close", 0.0) or 0.0)

                vol_real = float(getattr(tick, "volume_real", 0.0) or 0.0) if tick is not None else 0.0
                vol_tick = int(getattr(tick, "volume", 0) or 0) if tick is not None else 0
                sess_vol = float(
                    getattr(info, "session_volume", 0.0) or getattr(info, "volume", 0.0) or 0.0
                )
                volume_val = vol_real if vol_real > 0 else (vol_tick if vol_tick > 0 else sess_vol)

                if (
                    price <= 0
                    or high_val <= 0
                    or low_val <= 0
                    or open_val <= 0
                    or session_close <= 0
                    or volume_val <= 0
                ):
                    d1_fb = self._get_daily_fallback_sync(actual_symbol)
                    if price <= 0 and float(d1_fb.get("close", 0.0) or 0.0) > 0:
                        price = float(d1_fb["close"])
                    if spread_val <= 0 and int(d1_fb.get("spread", 0) or 0) > 0:
                        spread_val = int(d1_fb["spread"])
                    if high_val <= 0 and float(d1_fb.get("high", 0.0) or 0.0) > 0:
                        high_val = float(d1_fb["high"])
                    if low_val <= 0 and float(d1_fb.get("low", 0.0) or 0.0) > 0:
                        low_val = float(d1_fb["low"])
                    if open_val <= 0 and float(d1_fb.get("open", 0.0) or 0.0) > 0:
                        open_val = float(d1_fb["open"])
                    if session_close <= 0 and float(d1_fb.get("prev_close", 0.0) or 0.0) > 0:
                        session_close = float(d1_fb["prev_close"])
                    if volume_val <= 0 and float(d1_fb.get("volume", 0.0) or 0.0) > 0:
                        volume_val = float(d1_fb["volume"])
                    if tick_ms <= 0 and int(d1_fb.get("time_ms", 0) or 0) > 0:
                        tick_ms = int(d1_fb["time_ms"])

                if price > 0:
                    if high_val > 0 and price > high_val:
                        high_val = price
                    if low_val > 0 and price < low_val:
                        low_val = price

                if bid <= 0 and price > 0:
                    bid = price
                if ask <= 0 and price > 0 and point > 0:
                    ask = round(price + max(spread_val, 0) * point, digits)

                if price > 0 and session_close > 0:
                    change_val = round(price - session_close, digits)
                    change_pct = ((price - session_close) / session_close) * 100.0
                else:
                    change_pct = float(getattr(info, "price_change", 0.0) or 0.0)
                    if change_pct != 0.0 and price > 0:
                        change_val = round(price * (change_pct / 100.0), digits)
                    elif price > 0 and open_val > 0:
                        change_val = round(price - open_val, digits)
                        change_pct = ((price - open_val) / open_val) * 100.0
                    else:
                        change_val = 0.0

                info_time_ms = int(getattr(info, "time", 0) or 0) * 1000
                raw_tick_ms = (
                    tick_ms
                    if tick_ms > 0
                    else (
                        int(tick.time) * 1000
                        if tick is not None and tick.time
                        else info_time_ms
                    )
                )
                time_utc_ms = self._server_ms_to_utc_ms(raw_tick_ms) if raw_tick_ms > 0 else None

                watchlist_items.append({
                    "symbol": sym,
                    "resolved_symbol": actual_symbol,
                    "price": price if price > 0 else None,
                    "bid": bid if bid > 0 else None,
                    "ask": ask if ask > 0 else None,
                    "spread": spread_val,
                    "high": high_val if high_val > 0 else None,
                    "low": low_val if low_val > 0 else None,
                    "open": open_val if open_val > 0 else None,
                    "prev_close": session_close if session_close > 0 else None,
                    "change": change_val,
                    "change_pct": round(change_pct, 2),
                    "volume": volume_val if volume_val > 0 else None,
                    "time_ms": time_utc_ms,
                    "swap_long": round(float(getattr(info, "swap_long", 0.0) or 0.0), 4),
                    "swap_short": round(float(getattr(info, "swap_short", 0.0) or 0.0), 4),
                    "digits": digits,
                })
            except RawChartingMT5Error:
                watchlist_items.append({
                    "symbol": sym,
                    "price": None,
                    "bid": None,
                    "ask": None,
                    "spread": None,
                    "high": None,
                    "low": None,
                    "open": None,
                    "prev_close": None,
                    "change": None,
                    "change_pct": None,
                    "volume": None,
                    "time_ms": None,
                    "swap_long": None,
                    "swap_short": None,
                    "digits": 5,
                })

        server_ms, utc_ms = self._update_server_clock_sync(
            candidate_tick_ms=max_tick_ms,
            allow_probe=True,
        )
        mt5_utc_ms = self._server_ms_to_utc_ms(server_ms)
        status["server_time_ms"] = server_ms
        status["utc_time_ms"] = utc_ms
        status["mt5_utc_ms"] = mt5_utc_ms
        status["server_offset_ms"] = server_ms - mt5_utc_ms

        return {
            "status": status,
            "chart_updates": chart_updates,
            "watchlist_items": watchlist_items,
            "watchlist_partial": watchlist_aborted,
        }

    @staticmethod
    def _extract_deal_ms(obj: Any) -> int:
        if obj is None:
            return 0
        msc = int(getattr(obj, "time_msc", 0) or 0)
        if msc > 0:
            return msc
        sec = int(getattr(obj, "time", 0) or 0)
        return sec * 1000 if sec > 0 else 0

    @staticmethod
    def _is_trade_deal(deal: Any) -> bool:
        d_type = int(getattr(deal, "type", -1))
        d_entry = int(getattr(deal, "entry", -1))
        return d_type in (mt5.DEAL_TYPE_BUY, mt5.DEAL_TYPE_SELL) and d_entry in (
            mt5.DEAL_ENTRY_IN,
            mt5.DEAL_ENTRY_OUT,
            mt5.DEAL_ENTRY_INOUT,
            mt5.DEAL_ENTRY_OUT_BY,
        )

    @staticmethod
    def _build_closed_trade_record(
        *,
        deal: Any,
        actual_symbol: str,
        side: str,
        lots: float,
        open_time: int,
        open_price: float,
        close_time: int,
        close_price: float,
        profit: float,
        commission: float,
        swap: float,
        fee: float,
        reason: str,
        comment: str,
    ) -> dict[str, Any]:
        d_ticket = int(getattr(deal, "ticket", 0) or 0)
        d_order = int(getattr(deal, "order", 0) or 0)
        d_pos_id = int(getattr(deal, "position_id", 0) or 0)
        return {
            "id": f"deal-{d_ticket}",
            "position_id": d_pos_id,
            "deal_ticket": d_ticket,
            "order_ticket": d_order,
            "symbol": str(getattr(deal, "symbol", "") or actual_symbol),
            "side": side,
            "lots": round(lots, 4),
            "open_time": open_time,
            "open_price": float(open_price),
            "close_time": close_time,
            "close_price": float(close_price),
            "profit": round(profit, 2),
            "commission": round(commission, 2),
            "swap": round(swap, 2),
            "fee": round(fee, 2),
            "net_pnl": round(profit + commission + swap + fee, 2),
            "reason": reason,
            "comment": comment,
        }

    def _reconstruct_trades_for_position(
        self,
        pos_deals: list[Any],
        open_pos: Any | None,
        actual_symbol: str,
    ) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
        closed_trades: list[dict[str, Any]] = []
        open_side: str | None = None
        open_vol = 0.0
        weighted_open_price = 0.0
        open_time_ms = 0
        entry_comm_rem = 0.0
        entry_fee_rem = 0.0
        entry_swap_rem = 0.0

        ordered = sorted(
            pos_deals,
            key=lambda d: (self._extract_deal_ms(d), int(getattr(d, "ticket", 0) or 0)),
        )

        for d in ordered:
            d_type = int(getattr(d, "type", -1))
            d_entry = int(getattr(d, "entry", -1))
            d_vol = float(getattr(d, "volume", 0.0) or 0.0)
            d_price = float(getattr(d, "price", 0.0) or 0.0)
            d_profit = float(getattr(d, "profit", 0.0) or 0.0)
            d_comm = float(getattr(d, "commission", 0.0) or 0.0)
            d_swap = float(getattr(d, "swap", 0.0) or 0.0)
            d_fee = float(getattr(d, "fee", 0.0) or 0.0)
            d_utc_ms = self._server_ms_to_utc_ms(self._extract_deal_ms(d))
            d_side = "BUY" if d_type == mt5.DEAL_TYPE_BUY else "SELL"
            d_reason = DEAL_REASON_MAP.get(int(getattr(d, "reason", -1)), "Trade")
            d_comment = str(getattr(d, "comment", "") or "").strip()

            if d_entry == mt5.DEAL_ENTRY_IN:
                if open_vol <= 1e-9 or open_side is None:
                    open_side = d_side
                    open_vol = d_vol
                    weighted_open_price = d_price
                    open_time_ms = d_utc_ms
                    entry_comm_rem = d_comm
                    entry_fee_rem = d_fee
                    entry_swap_rem = d_swap
                else:
                    new_vol = open_vol + d_vol
                    if new_vol > 1e-9:
                        weighted_open_price = (
                            (weighted_open_price * open_vol) + (d_price * d_vol)
                        ) / new_vol
                    open_vol = new_vol
                    entry_comm_rem += d_comm
                    entry_fee_rem += d_fee
                    entry_swap_rem += d_swap
                continue

            if d_entry in (mt5.DEAL_ENTRY_OUT, mt5.DEAL_ENTRY_OUT_BY):
                if open_vol > 1e-9 and open_side is not None:
                    closed_vol = min(open_vol, d_vol) if d_vol > 0 else open_vol
                    frac = max(0.0, min(1.0, closed_vol / open_vol)) if open_vol > 1e-9 else 1.0
                    alloc_comm = entry_comm_rem * frac
                    alloc_fee = entry_fee_rem * frac
                    alloc_swap = entry_swap_rem * frac
                    entry_comm_rem -= alloc_comm
                    entry_fee_rem -= alloc_fee
                    entry_swap_rem -= alloc_swap
                    open_vol = max(0.0, open_vol - closed_vol)
                    trade_side = open_side
                    trade_open_price = weighted_open_price
                    trade_open_time = open_time_ms
                    if open_vol <= 1e-9:
                        open_vol = 0.0
                        open_side = None
                else:
                    closed_vol = d_vol
                    trade_side = "SELL" if d_side == "BUY" else "BUY"
                    trade_open_price = d_price
                    trade_open_time = d_utc_ms
                    alloc_comm = 0.0
                    alloc_fee = 0.0
                    alloc_swap = 0.0

                closed_trades.append(
                    self._build_closed_trade_record(
                        deal=d,
                        actual_symbol=actual_symbol,
                        side=trade_side,
                        lots=closed_vol,
                        open_time=trade_open_time,
                        open_price=trade_open_price,
                        close_time=d_utc_ms,
                        close_price=d_price,
                        profit=d_profit,
                        commission=alloc_comm + d_comm,
                        swap=alloc_swap + d_swap,
                        fee=alloc_fee + d_fee,
                        reason=d_reason,
                        comment=d_comment,
                    )
                )
                continue

            if d_entry == mt5.DEAL_ENTRY_INOUT:
                closed_vol = open_vol if open_vol > 1e-9 else d_vol
                close_share = (
                    max(0.0, min(1.0, closed_vol / d_vol))
                    if d_vol > 1e-9 and open_vol > 1e-9
                    else 1.0
                )
                out_comm = d_comm * close_share
                out_fee = d_fee * close_share
                in_comm = d_comm - out_comm
                in_fee = d_fee - out_fee

                trade_side = open_side if open_side is not None else ("SELL" if d_side == "BUY" else "BUY")
                trade_open_price = weighted_open_price if open_vol > 1e-9 else d_price
                trade_open_time = open_time_ms if open_vol > 1e-9 else d_utc_ms

                closed_trades.append(
                    self._build_closed_trade_record(
                        deal=d,
                        actual_symbol=actual_symbol,
                        side=trade_side,
                        lots=closed_vol,
                        open_time=trade_open_time,
                        open_price=trade_open_price,
                        close_time=d_utc_ms,
                        close_price=d_price,
                        profit=d_profit,
                        commission=entry_comm_rem + out_comm,
                        swap=entry_swap_rem + d_swap,
                        fee=entry_fee_rem + out_fee,
                        reason=d_reason,
                        comment=d_comment,
                    )
                )

                rem_vol = max(0.0, d_vol - closed_vol)
                if rem_vol > 1e-9:
                    open_side = d_side
                    open_vol = rem_vol
                    weighted_open_price = d_price
                    open_time_ms = d_utc_ms
                    entry_comm_rem = in_comm
                    entry_fee_rem = in_fee
                    entry_swap_rem = 0.0
                else:
                    open_side = None
                    open_vol = 0.0
                    weighted_open_price = 0.0
                    open_time_ms = 0
                    entry_comm_rem = 0.0
                    entry_fee_rem = 0.0
                    entry_swap_rem = 0.0

        open_record: dict[str, Any] | None = None
        if open_pos is not None:
            pos_ticket = int(getattr(open_pos, "ticket", 0) or 0)
            pos_id = int(getattr(open_pos, "identifier", 0) or pos_ticket)
            pos_type = int(getattr(open_pos, "type", 0))
            pos_side = "BUY" if pos_type == mt5.POSITION_TYPE_BUY else "SELL"
            pos_vol = float(getattr(open_pos, "volume", 0.0) or 0.0)
            pos_open_price = float(getattr(open_pos, "price_open", 0.0) or 0.0)
            pos_curr_price = float(getattr(open_pos, "price_current", 0.0) or 0.0)
            pos_sl_raw = float(getattr(open_pos, "sl", 0.0) or 0.0)
            pos_tp_raw = float(getattr(open_pos, "tp", 0.0) or 0.0)
            pos_profit = float(getattr(open_pos, "profit", 0.0) or 0.0)
            pos_swap = float(getattr(open_pos, "swap", 0.0) or 0.0)
            pos_comm = round(entry_comm_rem, 2)
            pos_fee = round(entry_fee_rem, 2)
            pos_open_time = self._server_ms_to_utc_ms(self._extract_deal_ms(open_pos))
            if open_time_ms > 0 and (pos_open_time <= 0 or open_time_ms < pos_open_time):
                pos_open_time = open_time_ms

            open_record = {
                "id": f"pos-{pos_id}",
                "position_id": pos_id,
                "ticket": pos_ticket,
                "symbol": str(getattr(open_pos, "symbol", "") or actual_symbol),
                "side": pos_side,
                "lots": round(pos_vol, 4),
                "open_time": pos_open_time,
                "open_price": pos_open_price,
                "current_price": pos_curr_price,
                "sl": pos_sl_raw if pos_sl_raw > 0 else None,
                "tp": pos_tp_raw if pos_tp_raw > 0 else None,
                "profit": round(pos_profit, 2),
                "commission": pos_comm,
                "swap": round(pos_swap, 2),
                "fee": pos_fee,
                "net_pnl": round(pos_profit + pos_swap + entry_comm_rem + entry_fee_rem, 2),
                "reason": DEAL_REASON_MAP.get(int(getattr(open_pos, "reason", -1)), "Trade"),
                "comment": str(getattr(open_pos, "comment", "") or "").strip(),
            }

        return closed_trades, open_record

    def get_trade_history_sync(
        self,
        symbol: str,
        from_ms: int,
        to_ms: int,
        include_open: bool = True,
    ) -> dict[str, Any]:
        status = self._ensure_connected_sync()
        if self._detected_offset_ms is None:
            self._update_server_clock_sync(allow_probe=True)

        info = self._find_broker_symbol_sync(symbol)
        actual_symbol = info.name if info is not None else symbol.strip()
        digits = int(getattr(info, "digits", 5) or 5) if info is not None else 5
        account_currency = str(status.get("account_currency") or "USD").strip().upper() or "USD"

        if not actual_symbol:
            return {
                "symbol": symbol,
                "resolved_symbol": "",
                "digits": digits,
                "account_currency": account_currency,
                "account_login": status.get("account_login"),
                "server": status.get("server"),
                "from_ms": int(from_ms),
                "to_ms": int(to_ms),
                "closed_trades": [],
                "open_positions": [],
            }

        safe_from_ms = int(min(from_ms, to_ms))
        safe_to_ms = int(max(from_ms, to_ms))
        srv_from_ms = self._utc_ms_to_server_ms(safe_from_ms)
        srv_to_ms = self._utc_ms_to_server_ms(safe_to_ms)
        # Pad by +-4h across UTC and server time so MT5 builds interpreting bounds in either clock never clip edge deals.
        query_from_ms = min(safe_from_ms, srv_from_ms) - 4 * 3_600_000
        query_to_ms = max(safe_to_ms, srv_to_ms) + 4 * 3_600_000
        dt_from = datetime.fromtimestamp(max(0, query_from_ms) / 1000.0, tz=timezone.utc)
        dt_to = datetime.fromtimestamp(max(0, query_to_ms) / 1000.0, tz=timezone.utc)

        use_group = not any(ch in actual_symbol for ch in ("*", ",", "!"))
        if use_group:
            raw_deals = mt5.history_deals_get(dt_from, dt_to, group=actual_symbol)
        else:
            raw_deals = mt5.history_deals_get(dt_from, dt_to)

        if raw_deals is None:
            if mt5.terminal_info() is None:
                self._force_shutdown()
                raise RawChartingMT5Error(
                    "TERMINAL_INFO_UNAVAILABLE",
                    "MT5 terminal connection lost while loading trade history.",
                )
            raw_deals = ()

        raw_positions = (
            mt5.positions_get(symbol=actual_symbol)
            if include_open
            else ()
        )
        if raw_positions is None:
            raw_positions = ()

        actual_upper = actual_symbol.upper()
        open_by_pos_id: dict[int, Any] = {}
        for pos in raw_positions:
            p_sym = str(getattr(pos, "symbol", "") or "").strip()
            if p_sym.upper() != actual_upper:
                continue
            pid = int(getattr(pos, "identifier", 0) or getattr(pos, "ticket", 0) or 0)
            if pid > 0:
                open_by_pos_id[pid] = pos

        deals_by_pos: dict[int, list[Any]] = {}
        standalone_deals: list[Any] = []
        for d in raw_deals:
            if str(getattr(d, "symbol", "") or "").strip().upper() != actual_upper:
                continue
            if not self._is_trade_deal(d):
                continue
            pid = int(getattr(d, "position_id", 0) or 0)
            if pid > 0:
                deals_by_pos.setdefault(pid, []).append(d)
            else:
                standalone_deals.append(d)

        # Resolve boundary positions (e.g. opened before from_ms and closed inside window,
        # or opened inside window and closed after to_ms, plus open positions for entry commission).
        boundary_pos_ids: list[int] = []
        for pid, p_deals in deals_by_pos.items():
            entries = {int(getattr(d, "entry", -1)) for d in p_deals}
            has_in = mt5.DEAL_ENTRY_IN in entries or mt5.DEAL_ENTRY_INOUT in entries
            has_out = (
                mt5.DEAL_ENTRY_OUT in entries
                or mt5.DEAL_ENTRY_OUT_BY in entries
                or mt5.DEAL_ENTRY_INOUT in entries
            )
            if not has_in or (not has_out and pid not in open_by_pos_id):
                boundary_pos_ids.append(pid)

        for pid in open_by_pos_id:
            if pid not in deals_by_pos:
                boundary_pos_ids.append(pid)

        for pid in boundary_pos_ids[:200]:
            full_deals = mt5.history_deals_get(position=pid)
            if full_deals:
                matched = [
                    d
                    for d in full_deals
                    if str(getattr(d, "symbol", "") or "").strip().upper() == actual_upper
                    and self._is_trade_deal(d)
                ]
                if matched:
                    deals_by_pos[pid] = matched

        closed_trades: list[dict[str, Any]] = []
        open_positions: list[dict[str, Any]] = []

        for pid, p_deals in deals_by_pos.items():
            open_pos = open_by_pos_id.pop(pid, None)
            pos_closed, pos_open = self._reconstruct_trades_for_position(p_deals, open_pos, actual_symbol)
            closed_trades.extend(pos_closed)
            if pos_open is not None:
                open_positions.append(pos_open)

        for pid, open_pos in open_by_pos_id.items():
            _, pos_open = self._reconstruct_trades_for_position([], open_pos, actual_symbol)
            if pos_open is not None:
                open_positions.append(pos_open)

        for d in standalone_deals:
            pos_closed, _ = self._reconstruct_trades_for_position([d], None, actual_symbol)
            closed_trades.extend(pos_closed)

        closed_trades = [
            t
            for t in closed_trades
            if (safe_from_ms <= t["close_time"] <= safe_to_ms)
            or (safe_from_ms <= t["open_time"] <= safe_to_ms)
        ]

        closed_trades.sort(key=lambda t: (t["close_time"], t["open_time"], t["deal_ticket"]))
        open_positions.sort(key=lambda p: (p["open_time"], p["ticket"]))

        return {
            "symbol": symbol,
            "resolved_symbol": actual_symbol,
            "digits": digits,
            "account_currency": account_currency,
            "account_login": status.get("account_login"),
            "server": status.get("server"),
            "from_ms": safe_from_ms,
            "to_ms": safe_to_ms,
            "closed_trades": closed_trades,
            "open_positions": open_positions,
        }

    def shutdown_sync(self) -> None:
        self._force_shutdown()
