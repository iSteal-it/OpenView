from __future__ import annotations

import asyncio
import os
import re
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Any

import MetaTrader5 as mt5
import psutil

import storage

MT5_EXE_NAMES = {"terminal64.exe", "terminal.exe"}

TIMEFRAME_MAP: dict[str, int] = {
    "1m": mt5.TIMEFRAME_M1,
    "5m": mt5.TIMEFRAME_M5,
    "15m": mt5.TIMEFRAME_M15,
    "30m": mt5.TIMEFRAME_M30,
    "1h": mt5.TIMEFRAME_H1,
    "4h": mt5.TIMEFRAME_H4,
    "1D": mt5.TIMEFRAME_D1,
    "1W": mt5.TIMEFRAME_W1,
}

ACCOUNT_MODE_MAP: dict[int, str] = {
    0: "Demo",
    1: "Contest",
    2: "Real",
}


def _expected_ny17_offset_ms(utc_ms: float) -> int:
    """Return NY 17:00 rollover (EET/EEST) MT5 server UTC offset in ms (UTC+2/+3)."""
    dt = datetime.fromtimestamp(utc_ms / 1000.0, tz=timezone.utc)
    year = dt.year
    # US Eastern DST starts 2nd Sunday of March at 07:00 UTC and ends 1st Sunday of November at 06:00 UTC.
    mar1 = datetime(year, 3, 1, tzinfo=timezone.utc)
    dst_start = datetime(year, 3, 1 + ((6 - mar1.weekday()) % 7) + 7, 7, 0, tzinfo=timezone.utc)
    nov1 = datetime(year, 11, 1, tzinfo=timezone.utc)
    dst_end = datetime(year, 11, 1 + ((6 - nov1.weekday()) % 7), 6, 0, tzinfo=timezone.utc)
    return (3 if dst_start <= dt < dst_end else 2) * 3_600_000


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


def _utc_ms_to_server_ms(utc_ms: int, fixed_offset_ms: int | None = None) -> int:
    """Convert a true UTC epoch ms timestamp to MT5 server-shifted epoch ms."""
    if fixed_offset_ms is not None:
        return utc_ms + fixed_offset_ms
    return utc_ms + _expected_ny17_offset_ms(utc_ms)


def _is_intraday_tf(tf: str) -> bool:
    """Daily/weekly bars in Vela are calendar dates anchored at 00:00 UTC across all timezones."""
    return tf not in ("1D", "1W")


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
        self._d1_cache: dict[str, tuple[float, dict[str, Any]]] = {}
        self._current_server: str = ""
        self._detected_offset_ms: int | None = None
        self._chart_requests_pending = 0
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

    def has_pending_chart_requests(self) -> bool:
        return self._chart_requests_pending > 0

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

    def _force_shutdown(self) -> None:
        if self._initialized:
            try:
                mt5.shutdown()
            except Exception:
                pass
            self._initialized = False
        self._selected_symbols.clear()
        self._symbol_aliases.clear()
        self._d1_cache.clear()
        self._reset_server_clock()

    def _resolve_target_terminal_sync(self, *, reset_if_missing: bool = False) -> tuple[dict[str, Any] | None, str]:
        """Resolve which running MT5 process should be attached right now."""
        running = self._scan_running_mt5_terminals()
        running_by_norm = {r["norm_path"]: r for r in running}
        settings = storage.get_terminal_settings()
        default_norm = settings.get("default_terminal_path")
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
            if not settings.get("default_terminal_path"):
                storage.save_terminal_settings(default_terminal_path=self.terminal_path)
                settings = storage.get_terminal_settings()

        default_display = settings.get("default_terminal_display_path") or settings.get("default_terminal_path")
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
        """Read the freshest tick timestamp among visible Market Watch symbols without selecting new ones."""
        best_sym: str | None = None
        best_sec = 0
        try:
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
        except Exception:
            pass
        return best_sec * 1000 if best_sec > 0 else 0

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
            default_display = settings.get("default_terminal_display_path") or settings.get("default_terminal_path")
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
        default_norm = settings.get("default_terminal_path")
        default_display = settings.get("default_terminal_display_path") or default_norm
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
        raw_path = str(terminal_path or "").strip()
        if not raw_path:
            raise RawChartingMT5Error("INVALID_TERMINAL", "Terminal path is required.")
        norm = os.path.normcase(os.path.abspath(raw_path))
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
        raw_path = str(terminal_path or "").strip()
        if not raw_path:
            raise RawChartingMT5Error("INVALID_TERMINAL", "Terminal path is required.")
        norm = os.path.normcase(os.path.abspath(raw_path))
        running = self._scan_running_mt5_terminals()
        match = next((r for r in running if r["norm_path"] == norm), None)
        resolved = match["path"] if match else os.path.abspath(raw_path)
        storage.save_terminal_settings(default_terminal_path=resolved)
        return self.list_terminals_sync()

    def _find_broker_symbol_sync(self, symbol: str) -> Any:
        sym = symbol.strip()
        if not sym:
            return None

        aliased = self._symbol_aliases.get(sym)
        if aliased:
            info = mt5.symbol_info(aliased)
            if info is not None:
                return info

        info = mt5.symbol_info(sym)
        if info is not None:
            self._symbol_aliases[sym] = info.name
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
        if tf not in TIMEFRAME_MAP:
            raise RawChartingMT5Error("INVALID_TIMEFRAME", f"Unsupported timeframe '{tf}'.")
        info = self._ensure_symbol_selected_sync(symbol)
        actual_symbol = info.name
        if primary_seq is not None and primary_seq != self._primary_bars_seq:
            raise RawChartingMT5Error("SUPERSEDED", "Superseded by newer chart request.")
        safe_count = max(1, min(int(count), 50000))
        is_intraday = _is_intraday_tf(tf)

        if to_ms is not None:
            query_ms = self._utc_ms_to_server_ms(int(to_ms)) if is_intraday else int(to_ms)
            dt = datetime.fromtimestamp(query_ms / 1000.0, tz=timezone.utc)
            rates = mt5.copy_rates_from(actual_symbol, TIMEFRAME_MAP[tf], dt, safe_count)
            if rates is None:
                # Reached MT5 history genesis before `to_ms` (or no older bars).
                return {
                    "symbol": symbol,
                    "resolved_symbol": actual_symbol,
                    "tf": tf,
                    "digits": int(info.digits),
                    "bars": [],
                }
        else:
            rates = mt5.copy_rates_from_pos(actual_symbol, TIMEFRAME_MAP[tf], 0, safe_count)
            if rates is None:
                err = mt5.last_error()
                raise RawChartingMT5Error("RATES_UNAVAILABLE", f"Failed to fetch bars for {actual_symbol} ({tf}): {err}")

        bars = [
            {
                "time": self._server_ms_to_utc_ms(int(t) * 1000) if is_intraday else int(t) * 1000,
                "open": float(o),
                "high": float(h),
                "low": float(l),
                "close": float(c),
                "volume": int(rv) if int(rv) > 0 else int(tv),
            }
            for t, o, h, l, c, tv, _sp, rv in rates
        ]
        if to_ms is not None:
            bars = [b for b in bars if b["time"] <= to_ms]
        return {
            "symbol": symbol,
            "resolved_symbol": actual_symbol,
            "tf": tf,
            "digits": int(info.digits),
            "bars": bars,
        }

    def _get_daily_fallback_sync(self, actual_symbol: str) -> dict[str, Any]:
        now_mono = time.monotonic()
        cached = self._d1_cache.get(actual_symbol)
        if cached is not None and (now_mono - cached[0]) < 2.0:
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
            if tf not in TIMEFRAME_MAP:
                continue
            try:
                info = self._ensure_symbol_selected_sync(symbol)
                actual_symbol = info.name
                rates = mt5.copy_rates_from_pos(actual_symbol, TIMEFRAME_MAP[tf], 0, 2)
                tick = mt5.symbol_info_tick(actual_symbol)
                tick_ms = _extract_tick_ms(tick)
                if tick_ms > max_tick_ms:
                    max_tick_ms = tick_ms
                if rates is None or len(rates) == 0:
                    continue
                is_intraday = _is_intraday_tf(tf)
                bars = [self._format_rate(r, is_intraday=is_intraday) for r in rates]
                live_price = None
                if tick is not None:
                    live_price = float(tick.bid if tick.bid > 0 else (tick.last if tick.last > 0 else 0.0))
                if live_price and live_price > 0 and bars:
                    latest = bars[-1]
                    latest["close"] = live_price
                    if live_price > latest["high"]:
                        latest["high"] = live_price
                    if live_price < latest["low"]:
                        latest["low"] = live_price
                raw_tick_ms = tick_ms if tick_ms > 0 else (int(tick.time) * 1000 if tick is not None else 0)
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
        for sym in watchlist_symbols:
            try:
                info = self._ensure_symbol_selected_sync(sym)
                actual_symbol = info.name
                tick = mt5.symbol_info_tick(actual_symbol)
                tick_ms = _extract_tick_ms(tick)
                if tick_ms > max_tick_ms:
                    max_tick_ms = tick_ms
                price = 0.0
                if tick is not None:
                    price = float(tick.bid if tick.bid > 0 else (tick.last if tick.last > 0 else info.bid))
                else:
                    price = float(info.bid or info.last or 0.0)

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
        }

    def shutdown_sync(self) -> None:
        self._force_shutdown()
