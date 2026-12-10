from __future__ import annotations

import asyncio
import json
import os
import signal
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any

from fastapi import FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.middleware.gzip import GZipMiddleware

import news_service
import storage
from ai_agent import AVAILABLE_MODELS, THINKING_LEVELS, GeminiChartAgent
from config import ROOT_DIR, ensure_data_dirs, load_config
from mt5_bridge import RawChartingMT5Bridge, RawChartingMT5Error
from updater import RESTART_FLAG_FILE, UpdateManager

cfg = load_config()
_terminal_path_cfg = str(cfg.get("mt5_terminal_path") or "").strip() or None
bridge = RawChartingMT5Bridge(terminal_path=_terminal_path_cfg)
ai_agent = GeminiChartAgent(bridge)
updater = UpdateManager()


@dataclass
class ClientSubscription:
    websocket: WebSocket
    symbol: str
    tf: str
    replay_active: bool = False
    watchlist_active: bool = True
    tab_visible: bool = True
    last_watchlist_text: str | None = None


class LiveHub:
    """Manages WebSocket clients and runs an adaptive 1 Hz polling loop ONLY while clients are connected."""

    def __init__(self) -> None:
        self._clients: dict[int, ClientSubscription] = {}
        self._task: asyncio.Task[None] | None = None
        self._lock = asyncio.Lock()
        self._wake_event = asyncio.Event()

    async def register(
        self,
        ws: WebSocket,
        symbol: str,
        tf: str,
        *,
        watchlist_active: bool = True,
    ) -> int:
        await ws.accept()
        async with self._lock:
            cid = id(ws)
            self._clients[cid] = ClientSubscription(
                websocket=ws,
                symbol=symbol,
                tf=tf,
                watchlist_active=watchlist_active,
            )
            if self._task is None or self._task.done():
                self._task = asyncio.create_task(self._poll_loop())
            return cid

    async def unregister(self, cid: int) -> None:
        async with self._lock:
            self._clients.pop(cid, None)
            if not self._clients and self._task is not None:
                self._task.cancel()
                self._task = None

    async def update_client(
        self,
        cid: int,
        symbol: str | None = None,
        tf: str | None = None,
        replay_active: bool | None = None,
        watchlist_active: bool | None = None,
        tab_visible: bool | None = None,
    ) -> None:
        should_wake = False
        async with self._lock:
            sub = self._clients.get(cid)
            if sub is None:
                return
            if symbol is not None and symbol.strip():
                next_sym = symbol.strip()
                if next_sym != sub.symbol:
                    should_wake = True
                sub.symbol = next_sym
            if tf is not None and tf.strip():
                next_tf = tf.strip()
                if next_tf != sub.tf:
                    should_wake = True
                sub.tf = next_tf
            if replay_active is not None:
                sub.replay_active = bool(replay_active)
            if watchlist_active is not None:
                next_wl = bool(watchlist_active)
                if next_wl and not sub.watchlist_active:
                    sub.last_watchlist_text = None
                    should_wake = True
                sub.watchlist_active = next_wl
            if tab_visible is not None:
                next_vis = bool(tab_visible)
                if next_vis and not sub.tab_visible:
                    should_wake = True
                sub.tab_visible = next_vis
        if should_wake:
            self._wake_event.set()

    async def stop_all(self) -> None:
        async with self._lock:
            if self._task is not None:
                self._task.cancel()
                self._task = None
            self._clients.clear()

    async def _poll_loop(self) -> None:
        try:
            while True:
                async with self._lock:
                    clients_snapshot = list(self._clients.items())

                if not clients_snapshot:
                    return

                # Yield the single MT5 thread while active chart bar/symbol requests are running.
                if bridge.has_pending_chart_requests():
                    await asyncio.sleep(0.05)
                    continue

                # Active-symbols-only rule: only non-replay open chart(s) + watchlist when subscribed.
                chart_targets: set[tuple[str, str]] = {
                    (sub.symbol, sub.tf)
                    for _, sub in clients_snapshot
                    if not sub.replay_active and sub.symbol and sub.tf
                }
                need_watchlist = any(sub.watchlist_active for _, sub in clients_snapshot)
                watchlist_symbols = storage.get_watchlist() if need_watchlist else []

                watchlist_partial = False
                try:
                    snapshot = await bridge.run(
                        bridge.poll_active_snapshot_sync,
                        chart_targets,
                        watchlist_symbols,
                    )
                    status_payload = snapshot["status"]
                    chart_updates = snapshot["chart_updates"]
                    watchlist_items = snapshot["watchlist_items"]
                    watchlist_partial = bool(snapshot.get("watchlist_partial"))
                except RawChartingMT5Error as exc:
                    status_payload = {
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
                        "active_terminal_path": bridge.terminal_path,
                    }
                    chart_updates = {}
                    watchlist_items = []
                except Exception as exc:
                    status_payload = {
                        "connected": False,
                        "status": "error",
                        "message": str(exc),
                        "broker_name": None,
                        "server": None,
                        "company": None,
                        "account_mode": None,
                        "account_login": None,
                        "account_currency": None,
                        "terminal_name": None,
                        "active_terminal_path": bridge.terminal_path,
                    }
                    chart_updates = {}
                    watchlist_items = []

                status_text = json.dumps(
                    {"type": "status", "data": status_payload},
                    separators=(",", ":"),
                )
                watchlist_text = (
                    json.dumps(
                        {"type": "watchlist_update", "items": watchlist_items},
                        separators=(",", ":"),
                    )
                    if need_watchlist and not watchlist_partial
                    else None
                )
                chart_texts: dict[tuple[str, str], str] = {}

                dead_ids: list[int] = []
                for cid, sub in clients_snapshot:
                    try:
                        await sub.websocket.send_text(status_text)
                        if not sub.replay_active:
                            key = (sub.symbol, sub.tf)
                            chart_msg = chart_updates.get(key)
                            if chart_msg is not None:
                                ctext = chart_texts.get(key)
                                if ctext is None:
                                    ctext = json.dumps(
                                        {"type": "bar_update", **chart_msg},
                                        separators=(",", ":"),
                                    )
                                    chart_texts[key] = ctext
                                await sub.websocket.send_text(ctext)
                        if sub.watchlist_active and watchlist_text is not None:
                            if watchlist_text != sub.last_watchlist_text:
                                await sub.websocket.send_text(watchlist_text)
                                sub.last_watchlist_text = watchlist_text
                    except Exception:
                        dead_ids.append(cid)

                for cid in dead_ids:
                    await self.unregister(cid)

                # 1s cadence while any client tab is visible; relax to 4s when backgrounded.
                any_visible = any(sub.tab_visible for _, sub in clients_snapshot)
                cadence = 1.0 if any_visible else 4.0
                self._wake_event.clear()
                try:
                    await asyncio.wait_for(self._wake_event.wait(), timeout=cadence)
                except asyncio.TimeoutError:
                    pass
        except asyncio.CancelledError:
            return


hub = LiveHub()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    ensure_data_dirs()
    await updater.start_launch_check()
    news_prewarm_task = asyncio.create_task(news_service.prewarm_feeds())
    try:
        yield
    finally:
        if not news_prewarm_task.done():
            news_prewarm_task.cancel()
            try:
                await news_prewarm_task
            except asyncio.CancelledError:
                pass
        await hub.stop_all()
        await bridge.run(bridge.shutdown_sync)


class _SelectiveGZipMiddleware:
    """Compress JSON/static payloads while leaving NDJSON streams uncompressed."""

    def __init__(self, app, minimum_size: int = 1024, compresslevel: int = 5) -> None:
        self.app = app
        self.gzip_app = GZipMiddleware(app, minimum_size=minimum_size, compresslevel=compresslevel)

    async def __call__(self, scope, receive, send) -> None:
        if scope.get("type") == "http":
            path = str(scope.get("path") or "")
            if path not in ("/api/ai/chat", "/api/ai/tool-results"):
                await self.gzip_app(scope, receive, send)
                return
        await self.app(scope, receive, send)


app = FastAPI(title="RawCharting Local Bridge", lifespan=lifespan)

app.add_middleware(_SelectiveGZipMiddleware, minimum_size=1024, compresslevel=5)

_backend_port = int(cfg.get("backend_port") or 8765)
_frontend_port = int(cfg.get("frontend_port") or 5173)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        f"http://127.0.0.1:{_frontend_port}",
        f"http://localhost:{_frontend_port}",
        f"http://127.0.0.1:{_backend_port}",
        f"http://localhost:{_backend_port}",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class SymbolSelectRequest(BaseModel):
    symbol: str


class PreferencesRequest(BaseModel):
    symbol: str
    timeframe: str
    toolbar_timeframes: list[str] | None = None
    custom_timeframes: list[str] | None = None
    watchlist_open: bool | None = None
    volume_visible: bool | None = None
    trade_history_visible: bool | None = None
    theme: str | None = None
    timezone: str | None = None
    custom_timezones: list[str] | None = None
    chart_config: dict[str, Any] | None = None
    native_indicators: list[dict[str, Any]] | None = None


class WatchlistRequest(BaseModel):
    symbols: list[str] | None = None
    active_id: str | None = None
    lists: list[dict[str, Any]] | None = None
    flag_names: dict[str, str] | None = None


class DrawingsRequest(BaseModel):
    drawings: list[dict[str, Any]] = Field(default_factory=list)
    groups: list[dict[str, Any]] | None = None


class IndicatorSaveRequest(BaseModel):
    id: str | None = None
    name: str
    code: str
    active: bool | None = None
    visible: bool = True
    inputs: dict[str, Any] = Field(default_factory=dict)
    props: dict[str, Any] = Field(default_factory=dict)


class NoteSaveRequest(BaseModel):
    id: str | None = None
    title: str = ""
    content_html: str = ""
    todos_total: int = 0
    todos_done: int = 0


class NoteSnapshotUploadRequest(BaseModel):
    image_data_url: str = Field(..., min_length=20, max_length=16_500_000)


class ChartNoteCardsSaveRequest(BaseModel):
    cards: list[dict[str, Any]] = Field(default_factory=list)


class AISettingsRequest(BaseModel):
    api_key: str | None = None
    clear_api_key: bool = False
    model: str | None = None
    thinking_level: str | None = None
    active_skill_ids: list[str] | None = None
    panel_open: bool | None = None


class SkillSaveRequest(BaseModel):
    id: str | None = None
    name: str
    description: str = ""
    instructions: str
    enabled: bool | None = None


class AIChatRequest(BaseModel):
    session_id: str | None = None
    message: str
    model: str | None = None
    thinking_level: str | None = None
    active_skill_ids: list[str] | None = None
    chart_context: dict[str, Any] = Field(default_factory=dict)
    snapshot_base64: str | None = None


class AIToolResultItem(BaseModel):
    id: str | None = None
    name: str
    response: dict[str, Any] = Field(default_factory=dict)
    image_base64: str | None = None


class AIToolResultsRequest(BaseModel):
    session_id: str
    results: list[AIToolResultItem] = Field(default_factory=list)
    model: str | None = None
    thinking_level: str | None = None
    active_skill_ids: list[str] | None = None
    chart_context: dict[str, Any] = Field(default_factory=dict)


class AIResetRequest(BaseModel):
    session_id: str | None = None


class TerminalSelectRequest(BaseModel):
    path: str
    make_default: bool = False


class TerminalDefaultRequest(BaseModel):
    path: str


class NewsSettingsRequest(BaseModel):
    builtin_enabled: dict[str, bool] | None = None
    panel_open: bool | None = None
    default_hours: int | None = None
    pair_only: bool | None = None
    category: str | None = None


class CustomNewsSourceRequest(BaseModel):
    name: str = ""
    url: str
    category: str = "all"
    enabled: bool = True


class ToggleNewsSourceRequest(BaseModel):
    enabled: bool


@app.get("/api/status")
async def get_status(reset: bool = Query(default=False)):
    return await bridge.run(bridge.get_status_sync, reset_if_missing=reset)


@app.get("/api/terminals")
async def get_terminals():
    return await bridge.run(bridge.list_terminals_sync)


@app.post("/api/terminals/select")
async def select_terminal(req: TerminalSelectRequest):
    bridge.begin_chart_request()
    try:
        return await bridge.run(bridge.switch_terminal_sync, req.path, make_default=req.make_default)
    except RawChartingMT5Error as exc:
        code = 400 if exc.code == "INVALID_TERMINAL" else 503
        raise HTTPException(status_code=code, detail={"code": exc.code, "message": exc.message})
    finally:
        bridge.end_chart_request()


@app.post("/api/terminals/default")
async def set_default_terminal(req: TerminalDefaultRequest):
    try:
        return await bridge.run(bridge.set_default_terminal_sync, req.path)
    except RawChartingMT5Error as exc:
        raise HTTPException(status_code=400, detail={"code": exc.code, "message": exc.message})


@app.get("/api/server-time")
async def get_server_time():
    try:
        return await bridge.run(bridge.get_server_time_sync)
    except RawChartingMT5Error as exc:
        raise HTTPException(status_code=503, detail={"code": exc.code, "message": exc.message})


@app.get("/api/symbols")
async def get_symbols(q: str = Query(default="")):
    try:
        return await bridge.run(bridge.get_symbols_sync, q)
    except RawChartingMT5Error as exc:
        raise HTTPException(status_code=503, detail={"code": exc.code, "message": exc.message})


@app.post("/api/symbols/select")
async def select_symbol(req: SymbolSelectRequest):
    bridge.begin_chart_request()
    try:
        return await bridge.run(bridge.select_symbol_sync, req.symbol)
    except RawChartingMT5Error as exc:
        status = 404 if exc.code == "SYMBOL_NOT_FOUND" else 503
        raise HTTPException(status_code=status, detail={"code": exc.code, "message": exc.message})
    finally:
        bridge.end_chart_request()


@app.get("/api/symbol-spec")
async def get_symbol_spec(symbol: str = Query(...)):
    try:
        return await bridge.run(bridge.get_symbol_spec_sync, symbol)
    except RawChartingMT5Error as exc:
        status = 404 if exc.code == "SYMBOL_NOT_FOUND" else 503
        raise HTTPException(status_code=status, detail={"code": exc.code, "message": exc.message})


@app.get("/api/symbol-specs")
async def get_symbol_specs(symbols: str = Query(default="")):
    req_list = [s.strip() for s in symbols.split(",") if s.strip()] if symbols.strip() else None
    try:
        return await bridge.run(bridge.get_all_symbol_specs_sync, req_list)
    except RawChartingMT5Error as exc:
        raise HTTPException(status_code=503, detail={"code": exc.code, "message": exc.message})


@app.get("/api/bars")
async def get_bars(
    request: Request,
    symbol: str = Query(...),
    tf: str = Query(default="1h"),
    count: int = Query(default=5000, ge=1, le=50000),
    to_ms: int | None = Query(default=None),
):
    if await request.is_disconnected():
        raise HTTPException(status_code=499, detail={"code": "CANCELLED", "message": "Client disconnected"})
    primary_seq = bridge.next_primary_bars_seq() if to_ms is None else None
    bridge.begin_chart_request()
    try:
        return await bridge.run(bridge.get_bars_sync, symbol, tf, count, to_ms, primary_seq)
    except RawChartingMT5Error as exc:
        if exc.code == "SUPERSEDED":
            raise HTTPException(status_code=499, detail={"code": exc.code, "message": exc.message})
        status = 400 if exc.code == "INVALID_TIMEFRAME" else (404 if exc.code == "SYMBOL_NOT_FOUND" else 503)
        raise HTTPException(status_code=status, detail={"code": exc.code, "message": exc.message})
    finally:
        bridge.end_chart_request()


@app.get("/api/trade-history")
async def get_trade_history(
    request: Request,
    symbol: str = Query(...),
    from_ms: int = Query(...),
    to_ms: int = Query(...),
    include_open: bool = Query(default=True),
):
    if await request.is_disconnected():
        raise HTTPException(status_code=499, detail={"code": "CANCELLED", "message": "Client disconnected"})
    try:
        return await bridge.run(
            bridge.get_trade_history_sync,
            symbol,
            from_ms,
            to_ms,
            include_open,
        )
    except RawChartingMT5Error as exc:
        raise HTTPException(status_code=503, detail={"code": exc.code, "message": exc.message})


@app.get("/api/storage/preferences")
async def get_preferences():
    return storage.get_preferences()


@app.post("/api/storage/preferences")
async def save_preferences(req: PreferencesRequest):
    return storage.save_preferences(
        req.symbol,
        req.timeframe,
        watchlist_open=req.watchlist_open,
        volume_visible=req.volume_visible,
        trade_history_visible=req.trade_history_visible,
        theme=req.theme,
        timezone=req.timezone,
        custom_timezones=req.custom_timezones,
        chart_config=req.chart_config,
        native_indicators=req.native_indicators,
        toolbar_timeframes=req.toolbar_timeframes,
        custom_timeframes=req.custom_timeframes,
    )


@app.get("/api/storage/watchlist")
async def get_watchlist():
    return storage.get_watchlist_state()


@app.post("/api/storage/watchlist")
async def save_watchlist(req: WatchlistRequest):
    return storage.save_watchlist_state(
        active_id=req.active_id,
        lists=req.lists,
        flag_names=req.flag_names,
        symbols=req.symbols,
    )


@app.get("/api/storage/drawings/{symbol:path}")
async def get_drawings(symbol: str):
    return storage.get_drawings(symbol)


@app.post("/api/storage/drawings/{symbol:path}")
async def save_drawings(symbol: str, req: DrawingsRequest):
    return storage.save_drawings(symbol, req.drawings, groups=req.groups)


@app.get("/api/storage/indicators")
async def get_indicators():
    return {"indicators": storage.list_indicators()}


@app.post("/api/storage/indicators")
async def save_indicator(req: IndicatorSaveRequest):
    return storage.save_indicator(
        name=req.name,
        code=req.code,
        indicator_id=req.id,
        active=req.active,
        visible=req.visible,
        inputs=req.inputs,
        props=req.props,
    )


@app.delete("/api/storage/indicators/{indicator_id}")
async def delete_indicator(indicator_id: str):
    deleted = storage.delete_indicator(indicator_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Indicator not found")
    return {"deleted": True, "id": indicator_id}


# ---------------- User Notes Endpoints (Local User Storage) ----------------


@app.get("/api/storage/notes")
async def get_notes():
    return {"notes": storage.list_notes()}


@app.post("/api/storage/notes")
async def save_note(req: NoteSaveRequest):
    return storage.save_note(
        title=req.title,
        content_html=req.content_html,
        note_id=req.id,
        todos_total=req.todos_total,
        todos_done=req.todos_done,
    )


@app.post("/api/storage/notes/snapshots")
async def upload_note_snapshot(req: NoteSnapshotUploadRequest):
    try:
        return storage.save_note_snapshot(req.image_data_url)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/storage/notes/snapshots/{filename}")
async def get_note_snapshot(filename: str):
    path = storage.get_note_snapshot_path(filename)
    if path is None:
        raise HTTPException(status_code=404, detail="Snapshot not found")
    ext = path.suffix.lower()
    media_type = (
        "image/jpeg"
        if ext in (".jpg", ".jpeg")
        else "image/webp"
        if ext == ".webp"
        else "image/png"
    )
    return FileResponse(
        str(path),
        media_type=media_type,
        headers={"Cache-Control": "public, max-age=31536000, immutable"},
    )


@app.delete("/api/storage/notes/snapshots/{filename}")
async def delete_note_snapshot(filename: str):
    deleted = storage.delete_note_snapshot(filename)
    return {"deleted": deleted, "filename": filename}


@app.delete("/api/storage/notes/{note_id}")
async def delete_note(note_id: str):
    deleted = storage.delete_note(note_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Note not found")
    return {"deleted": True, "id": note_id}


@app.get("/api/storage/chart-notes")
async def get_chart_notes(symbol: str = Query(...)):
    return storage.get_chart_note_cards(symbol)


@app.post("/api/storage/chart-notes")
async def save_chart_notes(req: ChartNoteCardsSaveRequest, symbol: str = Query(...)):
    return storage.save_chart_note_cards(symbol, req.cards)


# ---------------- Gemini AI Assistant Endpoints ----------------


@app.get("/api/ai/settings")
async def get_ai_settings():
    return {
        **storage.get_ai_settings(include_secret=False),
        "available_models": AVAILABLE_MODELS,
        "thinking_levels": THINKING_LEVELS,
    }


@app.post("/api/ai/settings")
async def save_ai_settings(req: AISettingsRequest):
    saved = storage.save_ai_settings(
        api_key=req.api_key,
        clear_api_key=req.clear_api_key,
        model=req.model,
        thinking_level=req.thinking_level,
        active_skill_ids=req.active_skill_ids,
        panel_open=req.panel_open,
    )
    return {
        **saved,
        "available_models": AVAILABLE_MODELS,
        "thinking_levels": THINKING_LEVELS,
    }


@app.get("/api/ai/skills")
async def get_ai_skills():
    return {"skills": storage.list_skills()}


@app.post("/api/ai/skills")
async def save_ai_skill(req: SkillSaveRequest):
    return storage.save_skill(
        name=req.name,
        description=req.description,
        instructions=req.instructions,
        skill_id=req.id,
        enabled=req.enabled,
    )


@app.delete("/api/ai/skills/{skill_id}")
async def delete_ai_skill(skill_id: str):
    deleted = storage.delete_skill(skill_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Skill not found")
    return {"deleted": True, "id": skill_id}


def _wants_ndjson(request: Request) -> bool:
    return "application/x-ndjson" in request.headers.get("accept", "").lower()


def _stream_ai_turn(coro_factory, error_prefix: str) -> StreamingResponse:
    async def event_stream():
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()

        async def on_status(msg: str) -> None:
            await queue.put({"type": "status", "message": msg})

        async def runner() -> None:
            try:
                result = await coro_factory(on_status)
                await queue.put({"type": "result", "data": result})
            except KeyError as exc:
                await queue.put({"type": "error", "status": 404, "detail": str(exc)})
            except ValueError as exc:
                await queue.put({"type": "error", "status": 400, "detail": str(exc)})
            except Exception as exc:
                await queue.put({"type": "error", "status": 502, "detail": f"{error_prefix}: {exc}"})

        task = asyncio.create_task(runner())
        try:
            while True:
                item = await queue.get()
                yield (json.dumps(item) + "\n").encode("utf-8")
                if item["type"] in ("result", "error"):
                    break
        finally:
            if not task.done():
                task.cancel()

    return StreamingResponse(
        event_stream(),
        media_type="application/x-ndjson",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.post("/api/ai/chat")
async def ai_chat(req: AIChatRequest, request: Request):
    if _wants_ndjson(request):
        return _stream_ai_turn(
            lambda on_status: ai_agent.start_chat(
                session_id=req.session_id,
                message=req.message,
                model=req.model,
                thinking_level=req.thinking_level,
                active_skill_ids=req.active_skill_ids,
                chart_context=req.chart_context,
                snapshot_base64=req.snapshot_base64,
                on_status=on_status,
            ),
            "Gemini request failed",
        )
    try:
        return await ai_agent.start_chat(
            session_id=req.session_id,
            message=req.message,
            model=req.model,
            thinking_level=req.thinking_level,
            active_skill_ids=req.active_skill_ids,
            chart_context=req.chart_context,
            snapshot_base64=req.snapshot_base64,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Gemini request failed: {exc}")


@app.post("/api/ai/tool-results")
async def ai_tool_results(req: AIToolResultsRequest, request: Request):
    results_payload = [item.model_dump() for item in req.results]
    if _wants_ndjson(request):
        return _stream_ai_turn(
            lambda on_status: ai_agent.submit_tool_results(
                session_id=req.session_id,
                results=results_payload,
                model=req.model,
                thinking_level=req.thinking_level,
                active_skill_ids=req.active_skill_ids,
                chart_context=req.chart_context,
                on_status=on_status,
            ),
            "Gemini tool turn failed",
        )
    try:
        return await ai_agent.submit_tool_results(
            session_id=req.session_id,
            results=results_payload,
            model=req.model,
            thinking_level=req.thinking_level,
            active_skill_ids=req.active_skill_ids,
            chart_context=req.chart_context,
        )
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Gemini tool turn failed: {exc}")


@app.post("/api/ai/reset")
async def ai_reset(req: AIResetRequest):
    ai_agent.reset_session(req.session_id)
    return {"reset": True}


# ---------------- Market News & Analysis Endpoints ----------------


@app.get("/api/news")
async def get_news(
    symbol: str = Query(default="EURUSD"),
    hours: int = Query(default=48, ge=1, le=720),
    category: str = Query(default="all"),
    pair_only: bool = Query(default=True),
    q: str = Query(default=""),
    limit: int = Query(default=40, ge=1, le=80),
    refresh: bool = Query(default=False),
):
    try:
        symbol_meta = (
            await bridge.get_symbol_meta_for_news(
                symbol,
                allow_ipc=news_service.needs_broker_metadata(symbol),
            )
            if (pair_only and symbol)
            else None
        )
        return await news_service.get_news_feed(
            symbol=symbol,
            hours=hours,
            category=category,
            pair_only=pair_only,
            query=q,
            limit=limit,
            force_refresh=refresh,
            symbol_meta=symbol_meta,
        )
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Failed to fetch news: {exc}")


@app.get("/api/news/article")
async def get_news_article(
    url: str = Query(default=""),
    id: str = Query(default=""),
):
    try:
        return await news_service.get_article_detail(url=url, article_id=id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Failed to load article: {exc}")


@app.get("/api/news/image")
async def get_news_image(
    url: str = Query(...),
    fallback_url: str = Query(default=""),
):
    try:
        data, content_type = await news_service.fetch_news_image(url, fallback_url)
        return Response(
            content=data,
            media_type=content_type,
            headers={"Cache-Control": "public, max-age=900"},
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Failed to load chart image: {exc}")


@app.get("/api/news/sources")
async def get_news_sources():
    return storage.get_news_settings()


@app.post("/api/news/sources")
async def save_news_sources(req: NewsSettingsRequest):
    return storage.save_news_settings(
        builtin_enabled=req.builtin_enabled,
        panel_open=req.panel_open,
        default_hours=req.default_hours,
        pair_only=req.pair_only,
        category=req.category,
    )


@app.post("/api/news/sources/custom")
async def add_custom_news_source(req: CustomNewsSourceRequest):
    try:
        probe = await news_service.test_custom_source(req.url, name=req.name, category=req.category)
        saved = storage.add_custom_news_source(
            name=req.name,
            url=req.url,
            category=req.category,
            enabled=req.enabled,
        )
        return {**saved, "probe": probe}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Failed to validate news source: {exc}")


@app.patch("/api/news/sources/custom/{source_id}")
async def toggle_custom_news_source(source_id: str, req: ToggleNewsSourceRequest):
    updated = storage.toggle_custom_news_source(source_id, req.enabled)
    if updated is None:
        raise HTTPException(status_code=404, detail="Custom news source not found")
    return updated


@app.delete("/api/news/sources/custom/{source_id}")
async def delete_custom_news_source(source_id: str):
    updated = storage.delete_custom_news_source(source_id)
    if updated is None:
        raise HTTPException(status_code=404, detail="Custom news source not found")
    return updated


@app.websocket("/ws/live")
async def ws_live(
    websocket: WebSocket,
    symbol: str = Query(default="EURUSD"),
    tf: str = Query(default="1h"),
    watchlist: bool = Query(default=True),
):
    cid = await hub.register(websocket, symbol, tf, watchlist_active=watchlist)
    try:
        while True:
            raw = await websocket.receive_text()
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                continue
            msg_type = msg.get("type")
            if msg_type == "subscribe":
                await hub.update_client(
                    cid,
                    symbol=msg.get("symbol"),
                    tf=msg.get("tf"),
                )
            elif msg_type == "replay":
                await hub.update_client(
                    cid,
                    replay_active=bool(msg.get("active", False)),
                )
            elif msg_type == "watchlist":
                await hub.update_client(
                    cid,
                    watchlist_active=bool(msg.get("active", True)),
                )
            elif msg_type == "visibility":
                await hub.update_client(
                    cid,
                    tab_visible=bool(msg.get("visible", True)),
                )
    except WebSocketDisconnect:
        pass
    finally:
        await hub.unregister(cid)


# ---------------- App Auto-Update Endpoints ----------------


@app.get("/api/update/status")
async def get_update_status():
    return updater.get_status()


@app.post("/api/update/retry")
async def retry_update_download():
    return await updater.retry_download()


@app.post("/api/update/apply")
async def apply_update_and_restart():
    status = updater.get_status()
    if not status.get("restart_required"):
        raise HTTPException(status_code=400, detail="No staged update is ready to apply.")
    ensure_data_dirs()
    RESTART_FLAG_FILE.write_text(str(status.get("latest_version") or "update"), encoding="utf-8")
    loop = asyncio.get_running_loop()
    loop.call_later(0.25, lambda: os.kill(os.getpid(), signal.SIGTERM))
    return {"ok": True, "restarting": True, "version": status.get("latest_version")}


# ---------------- Production Static Frontend (when frontend/dist exists) ----------------

class _CachedStaticFiles(StaticFiles):
    async def get_response(self, path: str, scope) -> Response:
        resp = await super().get_response(path, scope)
        if resp.status_code == 200:
            resp.headers.setdefault("Cache-Control", "public, max-age=31536000, immutable")
        return resp


DIST_DIR = ROOT_DIR / "frontend" / "dist"
DIST_ASSETS_DIR = DIST_DIR / "assets"
if DIST_ASSETS_DIR.is_dir():
    app.mount("/assets", _CachedStaticFiles(directory=str(DIST_ASSETS_DIR)), name="frontend-assets")


@app.get("/{full_path:path}", include_in_schema=False)
async def serve_frontend_spa(full_path: str):
    if full_path == "api" or full_path.startswith("api/") or full_path == "ws" or full_path.startswith("ws/"):
        raise HTTPException(status_code=404, detail="Not found")
    index_file = DIST_DIR / "index.html"
    if not index_file.is_file():
        raise HTTPException(
            status_code=404,
            detail="Frontend build not found. Run setup.bat or npm run build.",
        )
    clean_rel = full_path.lstrip("/")
    if clean_rel:
        candidate = (DIST_DIR / clean_rel).resolve()
        dist_root = DIST_DIR.resolve()
        if dist_root in candidate.parents and candidate.is_file():
            return FileResponse(str(candidate))
    return FileResponse(str(index_file))
