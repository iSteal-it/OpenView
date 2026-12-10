from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from functools import lru_cache
import hashlib
import html
import ipaddress
import logging
import re
import socket
import threading
import time
from typing import Any
from urllib.parse import urljoin, urlparse
import xml.etree.ElementTree as ET

import requests
from requests.adapters import HTTPAdapter

import storage

logger = logging.getLogger("rawcharting.news")

REQUEST_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}

FEED_CACHE_TTL_SEC = 180.0
FEED_STALE_MAX_SEC = 600.0
FEED_CACHE_MAX_ITEMS = 64
ARTICLE_CACHE_TTL_SEC = 900.0
ARTICLE_CACHE_MAX_ITEMS = 128
IMAGE_CACHE_TTL_SEC = 900.0
IMAGE_CACHE_MAX_ITEMS = 64
ITEM_INDEX_MAX_ITEMS = 1000
MAX_IMAGE_BYTES = 8 * 1024 * 1024

_CACHE_LOCK = threading.Lock()
_FEED_CACHE: dict[str, tuple[float, Any]] = {}
_ARTICLE_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_IMAGE_CACHE: dict[str, tuple[float, bytes, str]] = {}
_ITEM_INDEX: dict[str, dict[str, Any]] = {}
_PUBLIC_HOST_DNS_CACHE: dict[str, tuple[float, bool]] = {}
_DNS_CACHE_TTL_SEC = 60.0

_THREAD_LOCAL = threading.local()
_INFLIGHT_LOCK = threading.Lock()
_INFLIGHT_EVENTS: dict[str, threading.Event] = {}
_ERROR_COOLDOWN: dict[str, tuple[float, int, str]] = {}
_ENRICHING_URLS: set[str] = set()
_HOST_PACER_LOCK = threading.Lock()
_HOST_NEXT_TS: dict[str, float] = {}
_PACED_HOSTS: dict[str, float] = {"www.fxstreet.com": 0.12}
_NEWS_HTTP_EXECUTOR = ThreadPoolExecutor(max_workers=24, thread_name_prefix="news_http")
_BG_TASKS: set[asyncio.Task[Any]] = set()

ECONOMIES_HUB_PAGES: tuple[str, ...] = (
    "https://www.economies.com/",
    "https://www.economies.com/forex",
    "https://www.economies.com/commodities",
    "https://www.economies.com/crypto",
    "https://www.economies.com/analysis",
    "https://www.economies.com/latest-news",
)

ECONOMIES_SITEMAPS: tuple[tuple[str, str], ...] = (
    ("analysis", "https://www.economies.com/sitemap/analysis-sitemap.xml"),
    ("news", "https://www.economies.com/sitemap/news-sitemap.xml"),
)

FXSTREET_RSS_FEEDS: tuple[tuple[str, str], ...] = (
    ("analysis", "https://www.fxstreet.com/rss/analysis"),
    ("news", "https://www.fxstreet.com/rss/news"),
    ("news", "https://xml.fxstreet.com/news/forex-news/index.xml"),
    ("news", "https://www.fxstreet.com/rss/crypto"),
)

ACTIONFOREX_RSS_FEEDS: tuple[tuple[str, str], ...] = (
    ("news", "https://www.actionforex.com/feed/"),
    ("news", "https://www.actionforex.com/category/action-insight/feed/"),
    ("analysis", "https://www.actionforex.com/category/technical-outlook/feed/"),
)

MARKETPULSE_RSS_URL = "https://www.marketpulse.com/feed/"
MARKETPULSE_NEWS_SITEMAPS: tuple[tuple[str, int], ...] = (
    ("https://www.marketpulse.com/sitemap-news.xml", 25),
    ("https://www.marketpulse.com/sitemap-newsarticles.xml", 40),
)

FXEMPIRE_RSS_FEEDS: tuple[tuple[str, str], ...] = (
    ("analysis", "https://www.fxempire.com/api/v1/en/articles/rss/forecasts"),
)

FXSTREET_PAIR_SLUGS: set[str] = {
    "eurusd",
    "gbpusd",
    "usdjpy",
    "usdchf",
    "usdcad",
    "audusd",
    "nzdusd",
    "eurgbp",
}

CURRENCY_CODES: set[str] = {
    "USD", "EUR", "GBP", "JPY", "AUD", "NZD", "CAD", "CHF",
    "XAU", "XAG", "BTC", "ETH", "CNY", "CNH", "HKD", "SGD",
    "MXN", "ZAR", "TRY", "SEK", "NOK", "PLN",
}

CURRENCY_ALIASES: dict[str, tuple[str, ...]] = {
    "USD": ("us dollar", "u.s. dollar", "dollar", "greenback"),
    "EUR": ("euro",),
    "GBP": ("pound", "british pound", "sterling", "cable"),
    "JPY": ("yen", "japanese yen"),
    "AUD": ("aussie", "australian dollar"),
    "NZD": ("kiwi", "new zealand dollar"),
    "CAD": ("loonie", "canadian dollar"),
    "CHF": ("swiss franc", "franc"),
    "XAU": ("gold", "spot gold", "bullion"),
    "XAG": ("silver", "spot silver"),
    "BTC": ("bitcoin", "btc"),
    "ETH": ("ethereum", "ether", "eth"),
    "XTI": ("crude oil", "wti", "wti crude", "usoil"),
    "XBR": ("brent", "brent oil", "brent crude", "ukoil"),
    "USO": ("crude oil", "wti", "wti crude", "usoil"),
    "UKO": ("brent", "brent oil", "brent crude", "ukoil"),
}

# Canonical instrument groups covering Pepperstone / MT5 / TradingView symbol name differences.
_INSTRUMENT_GROUP_DEFS: tuple[dict[str, Any], ...] = (
    {
        "symbols": ("XAUUSD", "GOLD", "XAU", "GOLDUSD", "SPOTGOLD", "GC"),
        "label": "Gold (XAU/USD)",
        "exact": (
            "xauusd", "xau/usd", "xau-usd", "xau usd", "xau",
            "gold", "spot gold", "comex gold", "gold futures", "bullion", "yellow metal",
        ),
        "desc_hints": ("gold", "xau"),
        "exclude_if_without_self": (
            "xau/eur", "xaueur", "xau/gbp", "xaugbp", "xau/aud", "xauaud", "xau/jpy", "xaujpy", "black gold",
        ),
        "self_override": ("xauusd", "xau/usd", "xau-usd", "spot gold", "bullion", "yellow metal"),
    },
    {
        "symbols": ("XAGUSD", "SILVER", "XAG", "SILVERUSD", "SPOTSILVER", "SI"),
        "label": "Silver (XAG/USD)",
        "exact": ("xagusd", "xag/usd", "xag-usd", "xag usd", "xag", "silver", "spot silver"),
        "desc_hints": ("silver", "xag"),
        "exclude_if_without_self": ("xag/eur", "xageur"),
        "self_override": ("xagusd", "xag/usd", "xag-usd"),
    },
    {"symbols": ("XPTUSD", "PLATINUM", "XPT"), "exact": ("xptusd", "xpt/usd", "platinum")},
    {"symbols": ("XPDUSD", "PALLADIUM", "XPD"), "exact": ("xpdusd", "xpd/usd", "palladium")},
    {"symbols": ("COPPER", "XCUUSD", "HG"), "exact": ("copper", "xcuusd", "xcu/usd")},
    {
        "symbols": ("USOIL", "XTIUSD", "WTI", "WTIUSD", "USOUSD", "SPOTCRUDE", "CRUDEOIL", "CL"),
        "exact": (
            "usoil", "xtiusd", "xti/usd", "xti-usd", "wti", "wti crude",
            "wti oil", "us crude", "west texas", "crude oil", "spot crude",
        ),
        "exclude_if_without_self": ("brent", "brent crude", "brent oil"),
        "self_override": ("wti", "wti crude", "wti oil", "usoil", "xtiusd", "xti/usd", "west texas"),
    },
    {
        "symbols": ("UKOIL", "XBRUSD", "BRENT", "BRENTUSD", "UKOUSD", "SPOTBRENT"),
        "exact": ("ukoil", "xbrusd", "xbr/usd", "xbr-usd", "brent", "brent crude", "brent oil", "spot brent"),
    },
    {"symbols": ("XNGUSD", "NATGAS", "NGAS", "NG"), "exact": ("xngusd", "xng/usd", "natural gas", "natgas", "henry hub")},
    {"symbols": ("US500", "SPX500", "SP500", "SPX"), "exact": ("us500", "spx500", "sp500", "s&p 500", "s&p500", "spx"), "desc_hints": ("s&p 500", "s&p500", "us 500", "spx500")},
    {
        "symbols": ("NAS100", "USTEC", "US100", "NDX", "NDX100", "NQ100", "USTECH"),
        "exact": ("nas100", "ustec", "us100", "ndx", "ndx100", "nasdaq 100", "nasdaq-100", "nasdaq composite", "nasdaq"),
        "desc_hints": ("nasdaq", "us tech 100", "tech 100", "ustec", "nas100"),
    },
    {"symbols": ("US30", "DJ30", "WS30", "DJI", "DOW30"), "exact": ("us30", "dj30", "ws30", "dji", "dow jones", "djia", "the dow"), "desc_hints": ("dow jones", "wall street 30", "us 30", "djia")},
    {"symbols": ("US2000", "RUT", "RUSSELL"), "exact": ("us2000", "russell 2000", "russell")},
    {"symbols": ("GER40", "DE40", "DAX40", "DAX", "GER30", "DE30"), "exact": ("ger40", "de40", "dax40", "dax 40", "dax 30", "dax"), "desc_hints": ("germany 40", "dax")},
    {"symbols": ("UK100", "FTSE100", "FTSE"), "exact": ("uk100", "ftse 100", "ftse100", "ftse"), "desc_hints": ("ftse 100", "uk 100")},
    {"symbols": ("FRA40", "CAC40", "F40"), "exact": ("fra40", "cac 40", "cac40")},
    {"symbols": ("EU50", "EUSTX50", "STXE50", "SX5E"), "exact": ("eu50", "eustx50", "euro stoxx 50", "euro stoxx", "stoxx 50")},
    {"symbols": ("ESP35", "SPA35", "IBEX35"), "exact": ("esp35", "ibex 35", "ibex35", "ibex")},
    {"symbols": ("IT40", "ITA40"), "exact": ("it40", "ita40", "ftse mib")},
    {"symbols": ("SWI20", "SUI20", "SMI20"), "exact": ("swi20", "sui20", "swiss market index")},
    {"symbols": ("JPN225", "JP225", "NI225", "NIKKEI", "N225"), "exact": ("jpn225", "jp225", "ni225", "nikkei 225", "nikkei")},
    {"symbols": ("AUS200", "AU200", "ASX200"), "exact": ("aus200", "au200", "asx 200", "asx200")},
    {"symbols": ("HK50", "HKG50", "HSI"), "exact": ("hk50", "hkg50", "hang seng", "hsi")},
    {"symbols": ("CN50", "CHINA50", "CHINAA50"), "exact": ("cn50", "china50", "china a50", "ftse china a50")},
    {"symbols": ("VIX",), "exact": ("vix", "volatility index", "cboe vix")},
    {"symbols": ("DXY", "USDX", "DX"), "exact": ("dxy", "us dollar index", "dollar index", "usdx")},
    {"symbols": ("BTCUSD", "BTC", "XBTUSD"), "exact": ("btcusd", "btc/usd", "btc-usd", "xbtusd", "bitcoin", "btc")},
    {"symbols": ("ETHUSD", "ETH"), "exact": ("ethusd", "eth/usd", "eth-usd", "ethereum", "ether", "eth")},
    {"symbols": ("XRPUSD", "XRP"), "exact": ("xrpusd", "xrp/usd", "xrp-usd", "ripple", "xrp")},
    {"symbols": ("SOLUSD", "SOL"), "exact": ("solusd", "sol/usd", "sol-usd", "solana", "sol")},
    {"symbols": ("LTCUSD", "LTC"), "exact": ("ltcusd", "ltc/usd", "ltc-usd", "litecoin", "ltc")},
    {"symbols": ("ADAUSD", "ADA"), "exact": ("adausd", "ada/usd", "ada-usd", "cardano", "ada")},
    {"symbols": ("DOGEUSD", "DOGE"), "exact": ("dogeusd", "doge/usd", "doge-usd", "dogecoin", "doge")},
    {"symbols": ("DOTUSD", "DOT"), "exact": ("dotusd", "dot/usd", "dot-usd", "polkadot")},
    {"symbols": ("AVAXUSD", "AVAX"), "exact": ("avaxusd", "avax/usd", "avax-usd", "avalanche", "avax")},
    {"symbols": ("BNBUSD", "BNB"), "exact": ("bnbusd", "bnb/usd", "bnb-usd", "binance coin", "bnb")},
    {"symbols": ("LINKUSD", "LINK"), "exact": ("linkusd", "link/usd", "link-usd", "chainlink")},
)

INSTRUMENT_SPECS: dict[str, dict[str, Any]] = {
    sym: {
        "canonical": grp["symbols"][0],
        "label": grp.get("label") or grp["symbols"][0],
        "exact": grp["exact"],
        "desc_hints": tuple(dict.fromkeys((*grp.get("desc_hints", ()), *grp["exact"]))),
        "exclude_if_without_self": grp.get("exclude_if_without_self", ()),
        "self_override": grp.get("self_override", ()),
    }
    for grp in _INSTRUMENT_GROUP_DEFS
    for sym in grp["symbols"]
}


def _make_article_id(url: str) -> str:
    return hashlib.sha1(url.strip().encode("utf-8")).hexdigest()[:14]


def _format_utc(ts: float | None, *, date_only: bool = False) -> str:
    if ts is None:
        return ""
    dt = datetime.fromtimestamp(ts, tz=timezone.utc)
    if date_only:
        return dt.strftime("%Y-%m-%d")
    return dt.strftime("%Y-%m-%d %H:%M UTC")


def _strip_html_text(raw: str | None, max_len: int = 360) -> str:
    if not raw:
        return ""
    text = html.unescape(raw)
    text = re.sub(r"<(script|style)\b[^>]*>.*?</\1>", " ", text, flags=re.IGNORECASE | re.DOTALL)
    text = re.sub(r"<[^>]+>", " ", text)
    text = re.sub(r"\s+", " ", text).strip()
    if max_len > 0 and len(text) > max_len:
        return text[: max_len - 3].rstrip() + "..."
    return text


def _parse_datetime_utc(raw: str | None) -> tuple[float | None, bool]:
    """Return (epoch_seconds, is_date_only)."""
    if not raw:
        return None, False
    text = raw.strip()
    if not text:
        return None, False

    m_eco = re.fullmatch(r"(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})(?::(\d{2}))?\s*(?:UTC|GMT|Z)?", text, flags=re.I)
    if m_eco:
        sec = m_eco.group(3) or "00"
        dt = datetime.strptime(f"{m_eco.group(1)} {m_eco.group(2)}:{sec}", "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)
        return dt.timestamp(), False

    m_date = re.fullmatch(r"(\d{4})-(\d{2})-(\d{2})", text)
    if m_date:
        y, mo, d = int(m_date.group(1)), int(m_date.group(2)), int(m_date.group(3))
        dt = datetime(y, mo, d, 6, 0, 0, tzinfo=timezone.utc)
        return dt.timestamp(), True

    try:
        dt = parsedate_to_datetime(text)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).timestamp(), False
    except Exception:
        pass

    try:
        iso = text[:-1] + "+00:00" if text.endswith("Z") else text
        # Handle 7-digit fractional seconds from .NET ISO timestamps (e.g. 2026-12-04T12:35:45.0700000Z)
        iso = re.sub(r"\.(\d{6})\d+([+-]\d{2}:\d{2})$", r".\1\2", iso)
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).timestamp(), False
    except Exception:
        return None, False


def _validate_public_http_url(raw_url: str) -> str:
    url = str(raw_url or "").strip()
    parsed = urlparse(url)
    if parsed.scheme.lower() not in {"http", "https"}:
        raise ValueError("URL must use http:// or https://")
    host = (parsed.hostname or "").strip().lower()
    if not host or host in {"localhost", "127.0.0.1", "::1", "0.0.0.0"} or host.endswith(".local"):
        raise ValueError("Local/private URLs are not allowed")
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
            raise ValueError("Private IP addresses are not allowed")
    except ValueError as exc:
        if "not allowed" in str(exc):
            raise
        now_mono = time.monotonic()
        with _CACHE_LOCK:
            cached_dns = _PUBLIC_HOST_DNS_CACHE.get(host)
            if cached_dns is not None and (now_mono - cached_dns[0]) < _DNS_CACHE_TTL_SEC:
                if not cached_dns[1]:
                    raise ValueError("Resolved host points to a private/local IP")
                return url
        # Hostname: resolve and ensure it doesn't point to loopback/private network
        try:
            infos = socket.getaddrinfo(host, None)
            is_public = True
            for info in infos:
                addr = info[4][0]
                ip = ipaddress.ip_address(addr.split("%")[0])
                if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
                    is_public = False
                    break
            with _CACHE_LOCK:
                if len(_PUBLIC_HOST_DNS_CACHE) >= 512:
                    _PUBLIC_HOST_DNS_CACHE.clear()
                _PUBLIC_HOST_DNS_CACHE[host] = (now_mono, is_public)
            if not is_public:
                raise ValueError("Resolved host points to a private/local IP")
        except socket.gaierror:
            pass
    return url


def _get_http_session() -> requests.Session:
    session = getattr(_THREAD_LOCAL, "http_session", None)
    if session is None:
        session = requests.Session()
        adapter = HTTPAdapter(pool_connections=16, pool_maxsize=32)
        session.mount("https://", adapter)
        session.mount("http://", adapter)
        _THREAD_LOCAL.http_session = session
    return session


def _safe_requests_get(
    url: str,
    *,
    headers: dict[str, str],
    timeout: float,
    stream: bool = False,
    max_redirects: int = 5,
) -> requests.Response:
    current_url = _validate_public_http_url(url)
    session = _get_http_session()
    for _ in range(max_redirects + 1):
        resp = session.get(
            current_url,
            headers=headers,
            timeout=timeout,
            allow_redirects=False,
            stream=stream,
        )
        if resp.status_code in (301, 302, 303, 307, 308):
            location = resp.headers.get("location")
            resp.close()
            if not location:
                resp.raise_for_status()
            current_url = _validate_public_http_url(urljoin(current_url, location.strip()))
            continue
        return resp
    raise ValueError("Too many HTTP redirects")


def _decode_response_text(resp: requests.Response, raw_bytes: bytes, *, allow_replace: bool = False) -> str:
    content_type = (resp.headers.get("content-type") or "").lower()
    text: str | None = None
    if "charset=" not in content_type:
        head_chunk = raw_bytes[:2048].decode("ascii", errors="ignore")
        meta_m = re.search(r'<meta[^>]+charset=["\']?\s*([A-Za-z0-9_-]+)', head_chunk, flags=re.I)
        if meta_m:
            try:
                text = raw_bytes.decode(meta_m.group(1), errors="replace")
            except LookupError:
                text = None
        if text is None:
            try:
                text = raw_bytes.decode("utf-8", errors="replace" if allow_replace else "strict")
            except UnicodeDecodeError:
                text = None
    if text is None:
        enc = getattr(resp, "encoding", None)
        if not enc or enc.lower() == "iso-8859-1":
            enc = getattr(resp, "apparent_encoding", None) or "utf-8"
        text = raw_bytes.decode(enc, errors="replace")
    return text


def _pace_host_if_needed(url: str) -> None:
    host = (urlparse(url).hostname or "").lower()
    min_gap = _PACED_HOSTS.get(host)
    if not min_gap:
        return
    with _HOST_PACER_LOCK:
        now = time.monotonic()
        next_allowed = _HOST_NEXT_TS.get(host, 0.0)
        if next_allowed > now:
            wait_s = min(next_allowed - now, 1.0)
            _HOST_NEXT_TS[host] = next_allowed + min_gap
        else:
            wait_s = 0.0
            _HOST_NEXT_TS[host] = now + min_gap
    if wait_s > 0:
        time.sleep(wait_s)


def _fetch_text_live(url: str, *, timeout: float, max_bytes: int | None) -> str:
    _pace_host_if_needed(url)
    stream = max_bytes is not None
    resp = _safe_requests_get(url, headers=REQUEST_HEADERS, timeout=timeout, stream=stream)
    try:
        resp.raise_for_status()
        if max_bytes is not None:
            chunks: list[bytes] = []
            total = 0
            for chunk in resp.iter_content(chunk_size=16384):
                if not chunk:
                    continue
                remaining = max_bytes - total
                if remaining <= 0:
                    break
                if len(chunk) > remaining:
                    chunks.append(chunk[:remaining])
                    total += remaining
                    break
                chunks.append(chunk)
                total += len(chunk)
            raw_bytes = b"".join(chunks)
            return _decode_response_text(resp, raw_bytes, allow_replace=True)
        return _decode_response_text(resp, resp.content, allow_replace=False)
    finally:
        close_fn = getattr(resp, "close", None)
        if callable(close_fn):
            close_fn()


def _refresh_feed_cache_entry(
    url: str,
    cache_key: str,
    *,
    timeout: float,
    max_bytes: int | None,
) -> str:
    text = _fetch_text_live(url, timeout=timeout, max_bytes=max_bytes)
    _cache_put_ttl(_FEED_CACHE, cache_key, (time.monotonic(), text), FEED_STALE_MAX_SEC, FEED_CACHE_MAX_ITEMS)
    return text


def _schedule_swr_refresh(url: str, cache_key: str, *, timeout: float, max_bytes: int | None) -> None:
    with _INFLIGHT_LOCK:
        if cache_key in _INFLIGHT_EVENTS:
            return
        evt = threading.Event()
        _INFLIGHT_EVENTS[cache_key] = evt

    def runner() -> None:
        try:
            _refresh_feed_cache_entry(url, cache_key, timeout=timeout, max_bytes=max_bytes)
        except Exception:
            pass
        finally:
            evt.set()
            with _INFLIGHT_LOCK:
                if _INFLIGHT_EVENTS.get(cache_key) is evt:
                    _INFLIGHT_EVENTS.pop(cache_key, None)

    try:
        _NEWS_HTTP_EXECUTOR.submit(runner)
    except Exception:
        evt.set()
        with _INFLIGHT_LOCK:
            if _INFLIGHT_EVENTS.get(cache_key) is evt:
                _INFLIGHT_EVENTS.pop(cache_key, None)


def _http_get_text(
    url: str,
    *,
    timeout: float = 12.0,
    force_refresh: bool = False,
    max_bytes: int | None = None,
    _depth: int = 0,
) -> str:
    cache_key = f"{url}#cap={max_bytes}" if max_bytes is not None else url
    now_mono = time.monotonic()
    stale_fallback: tuple[float, str] | None = None

    with _CACHE_LOCK:
        cached = _FEED_CACHE.get(cache_key)
        if cached is not None:
            age = now_mono - float(cached[0])
            text_val = str(cached[1])
            if not force_refresh and age < FEED_CACHE_TTL_SEC:
                return text_val
            if age < FEED_STALE_MAX_SEC * 2:
                stale_fallback = (age, text_val)

    if not force_refresh and stale_fallback is not None and stale_fallback[0] < FEED_STALE_MAX_SEC:
        _schedule_swr_refresh(url, cache_key, timeout=timeout, max_bytes=max_bytes)
        return stale_fallback[1]

    if not force_refresh:
        with _CACHE_LOCK:
            cool = _ERROR_COOLDOWN.get(cache_key)
            if cool is not None:
                if now_mono < cool[0]:
                    raise RuntimeError(f"Cooldown active ({cool[1]}): {cool[2]}")
                _ERROR_COOLDOWN.pop(cache_key, None)

    wait_evt: threading.Event | None = None
    own_evt: threading.Event | None = None
    with _INFLIGHT_LOCK:
        existing_evt = _INFLIGHT_EVENTS.get(cache_key)
        if existing_evt is not None:
            wait_evt = existing_evt
        else:
            own_evt = threading.Event()
            _INFLIGHT_EVENTS[cache_key] = own_evt

    if wait_evt is not None:
        completed = wait_evt.wait(timeout=timeout + 2.0)
        with _CACHE_LOCK:
            cached_after = _FEED_CACHE.get(cache_key)
            if cached_after is not None and (time.monotonic() - float(cached_after[0])) < FEED_STALE_MAX_SEC:
                return str(cached_after[1])
            cool_after = _ERROR_COOLDOWN.get(cache_key)
            if not force_refresh and cool_after is not None and time.monotonic() < cool_after[0]:
                raise RuntimeError(f"Cooldown active ({cool_after[1]}): {cool_after[2]}")
        if not completed:
            raise TimeoutError(f"Timed out waiting for feed request: {url}")
        if _depth >= 1:
            raise RuntimeError(f"Concurrent feed request failed to populate cache: {url}")
        return _http_get_text(
            url,
            timeout=timeout,
            force_refresh=force_refresh,
            max_bytes=max_bytes,
            _depth=_depth + 1,
        )

    assert own_evt is not None
    try:
        text = _refresh_feed_cache_entry(url, cache_key, timeout=timeout, max_bytes=max_bytes)
        with _CACHE_LOCK:
            _ERROR_COOLDOWN.pop(cache_key, None)
        return text
    except requests.HTTPError as exc:
        status = exc.response.status_code if exc.response is not None else None
        if status == 429 and stale_fallback is not None:
            backoff_ts = time.monotonic() - max(0.0, FEED_CACHE_TTL_SEC - 30.0)
            _cache_put_ttl(_FEED_CACHE, cache_key, (backoff_ts, stale_fallback[1]), FEED_STALE_MAX_SEC, FEED_CACHE_MAX_ITEMS)
            return stale_fallback[1]
        if status in (404, 410, 429):
            cool_ttl = 1800.0 if status in (404, 410) else 45.0
            with _CACHE_LOCK:
                if len(_ERROR_COOLDOWN) >= FEED_CACHE_MAX_ITEMS:
                    _ERROR_COOLDOWN.clear()
                _ERROR_COOLDOWN[cache_key] = (time.monotonic() + cool_ttl, int(status), str(exc))
        raise
    finally:
        own_evt.set()
        with _INFLIGHT_LOCK:
            if _INFLIGHT_EVENTS.get(cache_key) is own_evt:
                _INFLIGHT_EVENTS.pop(cache_key, None)


def _local_tag(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower() if "}" in tag else tag.lower()


def _normalize_symbol(symbol: str) -> str:
    raw = re.sub(r"^rawcharting:", "", (symbol or "").strip(), flags=re.IGNORECASE)
    base = re.sub(r"\.[A-Za-z0-9]+$", "", raw)
    base = re.sub(
        r"(?:[-_](?:raw|pro|std|ecn|var|fix|zero|mini|micro|cent|sb|cfd)|_i|[#+])$",
        "",
        base,
        flags=re.IGNORECASE,
    )
    if len(base) >= 7 and base[-1] in ("m", "c") and base[:-1].isupper():
        base = base[:-1]
    alnum = re.sub(r"[^A-Za-z0-9]", "", base).upper()
    if len(alnum) > 6 and alnum.endswith("CASH"):
        alnum = alnum[:-4]
    return alnum


def _extract_pair_tokens(text: str) -> set[str]:
    """Find explicit 6-letter forex/metal pairs mentioned in text/slug (e.g. EURUSD, GBP/USD, eur-usd)."""
    found: set[str] = set()
    up = text.upper()
    for m in re.finditer(r"\b([A-Z]{3})[\s/\-_]?([A-Z]{3})\b", up):
        a, b = m.group(1), m.group(2)
        if a != b and a in CURRENCY_CODES and b in CURRENCY_CODES:
            found.add(f"{a}{b}")
    return found


_META_DESCRIPTION_STOPWORDS: set[str] = {
    "inc", "corp", "corporation", "ltd", "limited", "plc", "group", "holdings", "holding",
    "nv", "sa", "ag", "se", "co", "the", "and", "vs", "usd", "eur", "gbp", "jpy",
    "spot", "cash", "cfd", "cfds", "index", "indices", "futures", "future", "mini",
    "micro", "pro", "raw", "std", "ecn", "dollar", "us", "uk", "eu", "price",
}


def needs_broker_metadata(symbol: str) -> bool:
    """Return True when static alias maps don't already recognize the broker ticker."""
    alnum = _normalize_symbol(symbol)
    if not alnum:
        return False
    if alnum in INSTRUMENT_SPECS:
        return False
    if len(alnum) == 6 and alnum[:3] in CURRENCY_CODES and alnum[3:] in CURRENCY_CODES:
        return False
    return True


def _fx_pair_profile(pair_code: str) -> dict[str, Any]:
    base, quote = pair_code[:3], pair_code[3:]
    exact = [
        pair_code.lower(),
        f"{base.lower()}/{quote.lower()}",
        f"{base.lower()}-{quote.lower()}",
        f"{base.lower()} {quote.lower()}",
    ]
    base_aliases = list(CURRENCY_ALIASES.get(base, ()))
    quote_aliases = list(CURRENCY_ALIASES.get(quote, ()))
    return {
        "alnum": pair_code,
        "asset_label": f"{base}/{quote}",
        "exact": exact,
        "exclude_if_without_self": (),
        "self_override": (),
        "base": base,
        "quote": quote,
        "base_aliases": [base.lower(), *base_aliases],
        "quote_aliases": [quote.lower(), *quote_aliases],
        "is_fx_pair": True,
    }


def _extract_description_terms(description: str) -> list[str]:
    clean = re.sub(r"\([^)]*\)", " ", description or "")
    words = [w.lower() for w in re.findall(r"[A-Za-z0-9&'-]{3,}", clean)]
    filtered = [w for w in words if w not in _META_DESCRIPTION_STOPWORDS and not w.isdigit()]
    terms: list[str] = []
    if len(filtered) >= 2:
        terms.append(" ".join(filtered[:2]))
    for w in filtered[:2]:
        if len(w) >= 4:
            terms.append(w)
    return list(dict.fromkeys(terms))


def _build_symbol_profile(
    symbol: str,
    symbol_meta: dict[str, Any] | None = None,
) -> dict[str, Any]:
    alnum = _normalize_symbol(symbol)
    if not alnum:
        return {
            "alnum": "",
            "asset_label": "",
            "exact": [],
            "exclude_if_without_self": (),
            "self_override": (),
            "base": "",
            "quote": "",
            "is_fx_pair": False,
        }

    spec = INSTRUMENT_SPECS.get(alnum)
    if spec:
        return {
            "alnum": alnum,
            "asset_label": spec["label"],
            "exact": list(spec["exact"]),
            "exclude_if_without_self": tuple(spec.get("exclude_if_without_self", ())),
            "self_override": tuple(spec.get("self_override", ())),
            "base": "",
            "quote": "",
            "is_fx_pair": False,
        }

    if len(alnum) == 6 and alnum[:3] in CURRENCY_CODES and alnum[3:] in CURRENCY_CODES:
        return _fx_pair_profile(alnum)

    # Resolve unknown broker ticker via live MT5 symbol metadata (description / currency_base / currency_profit).
    if isinstance(symbol_meta, dict):
        desc = str(symbol_meta.get("description") or "").strip()
        desc_low = desc.lower()
        path_low = str(symbol_meta.get("path") or "").lower()
        c_base = str(symbol_meta.get("currency_base") or "").strip().upper()
        c_profit = str(symbol_meta.get("currency_profit") or "").strip().upper()

        # 1. Check currency_base + currency_profit for FX/metal pairs with non-standard broker tickers.
        if (
            c_base in CURRENCY_CODES
            and c_profit in CURRENCY_CODES
            and c_base != c_profit
            and not any(tok in path_low for tok in ("share", "stock", "equity", "equities", "etf"))
        ):
            pair_code = f"{c_base}{c_profit}"
            meta_spec = INSTRUMENT_SPECS.get(pair_code)
            if meta_spec:
                return {
                    "alnum": pair_code,
                    "asset_label": meta_spec["label"],
                    "exact": list(dict.fromkeys([alnum.lower(), *meta_spec["exact"]])),
                    "exclude_if_without_self": tuple(meta_spec.get("exclude_if_without_self", ())),
                    "self_override": tuple(meta_spec.get("self_override", ())),
                    "base": "",
                    "quote": "",
                    "is_fx_pair": False,
                }
            if "fx" in path_low or "forex" in path_low or "vs" in desc_low or "/" in desc_low:
                prof = _fx_pair_profile(pair_code)
                prof["exact"].append(alnum.lower())
                return prof

        # 2. Match MT5 description against canonical asset groups (e.g. "US Tech 100", "Gold Spot", "Brent Crude Oil").
        if desc_low:
            for sym_key in dict.fromkeys(grp["symbols"][0] for grp in _INSTRUMENT_GROUP_DEFS):
                mspec = INSTRUMENT_SPECS[sym_key]
                if any(_contains_term(desc_low, h) for h in mspec["desc_hints"]):
                    return {
                        "alnum": sym_key,
                        "asset_label": mspec["label"],
                        "exact": list(dict.fromkeys([alnum.lower(), *mspec["exact"]])),
                        "exclude_if_without_self": tuple(mspec.get("exclude_if_without_self", ())),
                        "self_override": tuple(mspec.get("self_override", ())),
                        "base": "",
                        "quote": "",
                        "is_fx_pair": False,
                    }

            # 3. Stocks / individual futures / unlisted CFDs: combine ticker + cleaned company/asset name from MT5 description.
            extra_terms = _extract_description_terms(desc)
            if extra_terms:
                return {
                    "alnum": alnum,
                    "asset_label": desc,
                    "exact": list(dict.fromkeys([alnum.lower(), *extra_terms])),
                    "exclude_if_without_self": (),
                    "self_override": (),
                    "base": "",
                    "quote": "",
                    "is_fx_pair": False,
                }

    return {
        "alnum": alnum,
        "asset_label": alnum,
        "exact": [alnum.lower()],
        "exclude_if_without_self": (),
        "self_override": (),
        "base": "",
        "quote": "",
        "is_fx_pair": False,
    }


@lru_cache(maxsize=512)
def _term_pattern(term: str) -> re.Pattern[str]:
    return re.compile(rf"(?<![a-z0-9]){re.escape(term)}(?![a-z0-9])")


def _contains_term(haystack: str, term: str) -> bool:
    t = term.strip().lower()
    if not t:
        return False
    if re.fullmatch(r"[a-z0-9][a-z0-9\s/&.-]*[a-z0-9]|[a-z0-9]", t):
        return bool(_term_pattern(t).search(haystack))
    return t in haystack


_NON_FX_PRIMARY_TERMS: tuple[str, ...] = (
    "gold",
    "silver",
    "bitcoin",
    "ethereum",
    "crude oil",
    "brent",
    "oil",
    "natural gas",
    "platinum",
    "copper",
    "equities",
    "stocks",
    "wall street",
    "nasdaq",
    "s&p 500",
    "sp500",
    "dow jones",
)


_THIRD_CURRENCY_ADJECTIVES: dict[str, tuple[str, ...]] = {
    "JPY": ("japanese", "japan"),
    "GBP": ("british", "uk"),
    "AUD": ("australian", "australia"),
    "NZD": ("new zealand",),
    "CAD": ("canadian", "canada"),
    "CHF": ("swiss", "switzerland"),
}


def _score_item_relevance(
    item: dict[str, Any],
    profile: dict[str, Any],
    query: str,
) -> tuple[int, str]:
    """Score strict relevance for the selected chart symbol and optional query."""
    title = str(item.get("title") or "")
    summary = str(item.get("summary") or "")
    url = str(item.get("url") or "")
    url_tail = url.rstrip("/").rsplit("/", 1)[-1]
    cats = " ".join(item.get("categories") or [])

    query_tokens = re.findall(r"[A-Za-z0-9/&+-]{2,}", query.lower()) if query else []
    full_haystack = f"{title} {summary} {cats} {url}".lower()
    if query_tokens and not all(_contains_term(full_haystack, qt) for qt in query_tokens):
        return 0, ""

    alnum = profile.get("alnum", "")
    if not alnum:
        return (10 if query_tokens else 1), (query or "Market")

    title_low = title.lower()
    title_slug_hay = f"{title} {url_tail}".lower()
    explicit_pairs = _extract_pair_tokens(f"{title} {url_tail}")

    if profile.get("is_fx_pair"):
        target_pair = alnum
        if target_pair in explicit_pairs or any(_contains_term(title_slug_hay, t) for t in profile["exact"]):
            return 40, f"{profile['base']}/{profile['quote']}"

        # Exclude articles explicitly targeting a different FX/metal pair (e.g. EURGBP or USDJPY).
        if explicit_pairs:
            return 0, ""

        # Reject commodity/equity/crypto-led headlines when strict pair filtering is active.
        if any(_contains_term(title_low, nf) for nf in _NON_FX_PRIMARY_TERMS):
            return 0, ""

        base_in_title = any(_contains_term(title_low, a) for a in profile["base_aliases"])
        quote_in_title = any(_contains_term(title_low, a) for a in profile["quote_aliases"])
        if not (base_in_title and quote_in_title):
            return 0, ""

        # Ensure a third currency isn't turning this into a non-target pair headline.
        other_currencies = [
            c for c in ("USD", "EUR", "GBP", "JPY", "AUD", "NZD", "CAD", "CHF", "XAU", "XAG")
            if c not in {profile["base"], profile["quote"]}
        ]
        other_in_title = any(
            _contains_term(title_low, ot)
            for oc in other_currencies
            for ot in (oc.lower(), *CURRENCY_ALIASES.get(oc, ()), *_THIRD_CURRENCY_ADJECTIVES.get(oc, ()))
        )
        if other_in_title:
            return 0, ""

        return 30, f"{profile['base']} & {profile['quote']}"

    # Non-FX instruments (Gold/XAUUSD, Oil/WTI/Brent, Indices, Metals, Crypto, DXY)
    exclude_terms = profile.get("exclude_if_without_self") or ()
    if exclude_terms and any(_contains_term(title_slug_hay, ex) for ex in exclude_terms):
        override_terms = profile.get("self_override") or ()
        if not override_terms or not any(_contains_term(title_slug_hay, ov) for ov in override_terms):
            return 0, ""

    if any(_contains_term(title_slug_hay, t) for t in profile["exact"]):
        return 40, alnum

    return 0, ""


def _infer_economies_category(url: str, title: str) -> str:
    low = f"{url} {title}".lower()
    if "-analysis" in low or "/analysis" in low or "forecast" in low:
        return "analysis"
    return "news"


def _economies_chart_urls(img_src: str, category: str) -> tuple[list[dict[str, str]], str]:
    """Return (charts_list, thumbnail_url) for an Economies.com card image."""
    clean = (img_src or "").strip()
    if not clean:
        return [], ""
    m = re.match(r"^(https?://[^/]+/images/\d+)_thumb\.(?:jpg|jpeg|png|webp)$", clean, flags=re.IGNORECASE)
    if m:
        full_png = f"{m.group(1)}.png"
        return [{"url": full_png, "fallback_url": clean, "caption": "Technical Analysis Chart"}], clean
    if category == "analysis" and "cloudfront.net/images/" in clean and not clean.endswith(("_M_1.jpg",)):
        return [{"url": clean, "fallback_url": clean, "caption": "Technical Analysis Chart"}], clean
    return [], clean


def _parse_economies_hub_html(html_text: str) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    ts_matches = list(re.finditer(r"(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+UTC)", html_text))
    prev_ts_end = 0

    for idx, m in enumerate(ts_matches):
        dt_str = m.group(1)
        pub_ts, date_only = _parse_datetime_utc(dt_str)
        if pub_ts is None:
            prev_ts_end = m.end()
            continue

        back_start = max(prev_ts_end, m.start() - 1800)
        before_chunk = html_text[back_start : m.start()]

        # Find the last article link before the timestamp
        href_matches = list(
            re.finditer(
                r'href="(/(?:forex|commodities|crypto|stocks|markets)/[^"]+-\d{4,7})"',
                before_chunk,
            )
        )
        if not href_matches:
            prev_ts_end = m.end()
            continue

        rel_path = href_matches[-1].group(1)
        full_url = f"https://www.economies.com{rel_path}"

        # Restrict card scan to where this specific href first appears inside before_chunk
        first_href_pos = before_chunk.find(rel_path)
        card_before = before_chunk[max(0, first_href_pos - 160) :]

        # Extract title from anchor wrapping text or title attr
        title = ""
        for a_match in re.finditer(
            r'<a[^>]+href="' + re.escape(rel_path) + r'"[^>]*>(.*?)</a>',
            card_before,
            flags=re.DOTALL | re.IGNORECASE,
        ):
            cand = _strip_html_text(a_match.group(1), max_len=240)
            if cand and len(cand) >= 8:
                title = cand
                break
        if not title:
            t_attr = re.search(
                r'href="' + re.escape(rel_path) + r'"[^>]*\btitle="([^"]+)"',
                card_before,
                flags=re.IGNORECASE,
            )
            if t_attr:
                title = _strip_html_text(t_attr.group(1), max_len=240)
        if not title:
            prev_ts_end = m.end()
            continue

        # Extract card image linked to this exact article path
        img_src = ""
        img_match = re.search(
            r'<a[^>]+href="' + re.escape(rel_path) + r'"[^>]*>.*?<img[^>]+src="(https?://[^"]+)"',
            card_before,
            flags=re.DOTALL | re.IGNORECASE,
        )
        if img_match:
            img_src = img_match.group(1).strip()

        # Extract summary immediately after the timestamp up to the next card or max 700 chars
        next_limit = ts_matches[idx + 1].start() if idx + 1 < len(ts_matches) else len(html_text)
        after_chunk = html_text[m.end() : min(next_limit, m.end() + 750)]
        # Stop before next article link if one starts early
        next_link = re.search(r'<a[^>]+href="/(?:forex|commodities|crypto|stocks|markets)/', after_chunk)
        if next_link:
            after_chunk = after_chunk[: next_link.start()]

        summary = ""
        sum_match = re.search(
            r'</div>\s*(?:</div>\s*)?<(?:h5|div|p)[^>]*>(.*?)</(?:h5|div|p)>',
            after_chunk,
            flags=re.DOTALL | re.IGNORECASE,
        )
        if sum_match:
            summary = _strip_html_text(sum_match.group(1), max_len=320)

        category = _infer_economies_category(full_url, title)
        charts, thumb_url = _economies_chart_urls(img_src, category)

        items.append({
            "id": _make_article_id(full_url),
            "source_id": "economies",
            "source": "Economies.com",
            "category": category,
            "title": title,
            "summary": summary,
            "url": full_url,
            "published_ts": pub_ts,
            "published_utc": _format_utc(pub_ts, date_only=date_only),
            "date_only": date_only,
            "charts": charts,
            "thumbnail_url": thumb_url,
            "has_charts": len(charts) > 0,
            "pair_tag": "",
            "categories": [category.capitalize()],
        })
        prev_ts_end = m.end()

    return items


def _parse_economies_sitemap(category: str, xml_text: str) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    cleaned = xml_text.lstrip("\ufeff \t\r\n")
    root = ET.fromstring(cleaned)
    for node in root.iter():
        if _local_tag(node.tag) != "url":
            continue
        loc = ""
        title = ""
        pub_date = ""
        for child in node.iter():
            tag = _local_tag(child.tag)
            txt = (child.text or "").strip()
            if tag == "loc" and txt and not loc:
                loc = txt
            elif tag == "title" and txt and not title:
                title = _strip_html_text(txt, max_len=240)
            elif tag == "publication_date" and txt and not pub_date:
                pub_date = txt
        if not loc or not title:
            continue
        pub_ts, date_only = _parse_datetime_utc(pub_date)
        if pub_ts is None:
            continue
        cat = _infer_economies_category(loc, title) if category == "analysis" else "news"
        items.append({
            "id": _make_article_id(loc),
            "source_id": "economies",
            "source": "Economies.com",
            "category": cat,
            "title": title,
            "summary": "",
            "url": loc,
            "published_ts": pub_ts,
            "published_utc": _format_utc(pub_ts, date_only=date_only),
            "date_only": date_only,
            "charts": [],
            "thumbnail_url": "",
            "has_charts": False,
            "pair_tag": "",
            "categories": [cat.capitalize()],
        })
    return items


def _fetch_economies_sync(force_refresh: bool = False) -> dict[str, Any]:
    by_url: dict[str, dict[str, Any]] = {}
    errors: list[str] = []

    def fetch_hub(hub: str) -> tuple[str, list[dict[str, Any]] | None, str | None]:
        try:
            text = _http_get_text(hub, timeout=12.0, force_refresh=force_refresh)
            return hub, _parse_economies_hub_html(text), None
        except Exception as exc:
            return hub, None, f"{hub}: {exc}"

    def fetch_sm(cat_and_url: tuple[str, str]) -> tuple[str, list[dict[str, Any]] | None, str | None]:
        cat, sm_url = cat_and_url
        try:
            xml_text = _http_get_text(sm_url, timeout=12.0, force_refresh=force_refresh)
            return sm_url, _parse_economies_sitemap(cat, xml_text), None
        except Exception as exc:
            return sm_url, None, f"{sm_url}: {exc}"

    hub_futures = [_NEWS_HTTP_EXECUTOR.submit(fetch_hub, h) for h in ECONOMIES_HUB_PAGES]
    sm_futures = [_NEWS_HTTP_EXECUTOR.submit(fetch_sm, pair) for pair in ECONOMIES_SITEMAPS]

    for fut in hub_futures:
        _url, items, err = fut.result()
        if err:
            errors.append(err)
            continue
        for item in items or ():
            key = item["url"].rstrip("/")
            existing = by_url.get(key)
            if existing is None or (item.get("summary") and not existing.get("summary")) or (
                item.get("has_charts") and not existing.get("has_charts")
            ):
                by_url[key] = item

    for fut in sm_futures:
        _url, items, err = fut.result()
        if err:
            errors.append(err)
            continue
        for item in items or ():
            key = item["url"].rstrip("/")
            if key not in by_url:
                by_url[key] = item

    return {
        "source_id": "economies",
        "source": "Economies.com",
        "items": list(by_url.values()),
        "error": "; ".join(errors) if (errors and not by_url) else None,
    }


def _parse_fxstreet_rss(category: str, xml_text: str) -> list[dict[str, Any]]:
    cleaned = xml_text.lstrip("\ufeff \t\r\n")
    root = ET.fromstring(cleaned)
    items: list[dict[str, Any]] = []

    for node in root.iter():
        if _local_tag(node.tag) not in {"item", "entry"}:
            continue
        title = ""
        link = ""
        summary = ""
        fxs_summary = ""
        date_raw = ""
        pair_tag = ""
        thumb_url = ""
        chart_urls: list[dict[str, str]] = []
        categories: list[str] = []

        for child in node.iter():
            tag = _local_tag(child.tag)
            text_val = "".join(child.itertext()).strip()
            if tag == "title" and not title:
                title = _strip_html_text(text_val, max_len=240)
            elif tag == "link" and not link:
                href = str(child.attrib.get("href") or "").strip()
                link = href or text_val
            elif tag in {"pubdate", "published", "updated", "date"} and not date_raw:
                date_raw = text_val
            elif tag == "summary" and not fxs_summary:
                fxs_summary = _strip_html_text(text_val, max_len=360)
            elif tag in {"description", "encoded", "content"} and not summary:
                cleaned_desc = _strip_html_text(text_val, max_len=360)
                if not cleaned_desc.lower().startswith("read more on https://www.fxstreet.com"):
                    summary = cleaned_desc
            elif tag == "pair" and not pair_tag:
                pair_tag = text_val.strip()
            elif tag == "enclosure" and not thumb_url:
                enc_url = str(child.attrib.get("url") or "").strip()
                if enc_url:
                    thumb_url = enc_url
            elif tag in {"chart", "charts", "image"}:
                c_url = str(child.attrib.get("url") or child.attrib.get("src") or text_val or "").strip()
                if re.match(r"^https?://", c_url, flags=re.I):
                    chart_urls.append({"url": c_url, "caption": title})
            elif tag == "category":
                cat_txt = _strip_html_text(text_val or str(child.attrib.get("term") or ""), max_len=40)
                if cat_txt and len(categories) < 3:
                    categories.append(cat_txt)

        if not title or not link:
            continue

        pub_ts, date_only = _parse_datetime_utc(date_raw)
        if pub_ts is None:
            m_url_ts = re.search(r"-(\d{12})(?:$|[?#])", link)
            if m_url_ts:
                dt = datetime.strptime(m_url_ts.group(1), "%Y%m%d%H%M").replace(tzinfo=timezone.utc)
                pub_ts = dt.timestamp()
                date_only = False

        cat = "analysis" if ("/analysis/" in link.lower() or category == "analysis") else "news"
        final_summary = fxs_summary or summary

        # Check if cached article details already extracted charts for this URL
        cached_charts: list[dict[str, str]] = list(chart_urls)
        with _CACHE_LOCK:
            cached_art = _ARTICLE_CACHE.get(link)
            if cached_art and (time.monotonic() - cached_art[0]) < ARTICLE_CACHE_TTL_SEC:
                cached_charts = list(cached_art[1].get("charts") or cached_charts)

        items.append({
            "id": _make_article_id(link),
            "source_id": "fxstreet",
            "source": "FXStreet",
            "category": cat,
            "title": title,
            "summary": final_summary,
            "url": link,
            "published_ts": pub_ts,
            "published_utc": _format_utc(pub_ts, date_only=date_only),
            "date_only": date_only,
            "charts": cached_charts,
            "thumbnail_url": thumb_url,
            "has_charts": len(cached_charts) > 0,
            "pair_tag": pair_tag,
            "categories": categories or [cat.capitalize()],
        })
    return items


def _parse_fxstreet_pair_page(html_text: str, pair_code: str) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    for m in re.finditer(
        r'<a[^>]+href="(https://www\.fxstreet\.com/(news|analysis)/[a-z0-9-]+-(\d{12}))"[^>]*>(.*?)</a>',
        html_text,
        flags=re.DOTALL | re.IGNORECASE,
    ):
        url, cat_seg, ts_digits, inner = m.group(1), m.group(2).lower(), m.group(3), m.group(4)
        if url in seen_urls or "/feed" in url:
            continue
        title = _strip_html_text(inner, max_len=240)
        if not title or len(title) < 12 or title.lower() in {"read more", "view all", "latest"}:
            continue
        seen_urls.add(url)
        try:
            pub_ts = datetime.strptime(ts_digits, "%Y%m%d%H%M").replace(tzinfo=timezone.utc).timestamp()
        except ValueError:
            continue
        cached_charts: list[dict[str, str]] = []
        cached_summary = ""
        with _CACHE_LOCK:
            cached_art = _ARTICLE_CACHE.get(url)
            if cached_art and (time.monotonic() - cached_art[0]) < ARTICLE_CACHE_TTL_SEC:
                cached_charts = list(cached_art[1].get("charts") or [])
                cached_summary = str(cached_art[1].get("summary") or "")
        items.append({
            "id": _make_article_id(url),
            "source_id": "fxstreet",
            "source": "FXStreet",
            "category": cat_seg,
            "title": title,
            "summary": cached_summary,
            "url": url,
            "published_ts": pub_ts,
            "published_utc": _format_utc(pub_ts, date_only=False),
            "date_only": False,
            "charts": cached_charts,
            "thumbnail_url": "",
            "has_charts": len(cached_charts) > 0,
            "pair_tag": "",
            "categories": [cat_seg.capitalize()],
        })
    return items


def _fetch_fxstreet_sync(symbol: str = "", force_refresh: bool = False) -> dict[str, Any]:
    by_url: dict[str, dict[str, Any]] = {}
    errors: list[str] = []

    def fetch_rss(cat_and_url: tuple[str, str]) -> tuple[list[dict[str, Any]] | None, str | None]:
        cat, feed_url = cat_and_url
        try:
            xml_text = _http_get_text(feed_url, timeout=12.0, force_refresh=force_refresh)
            return _parse_fxstreet_rss(cat, xml_text), None
        except Exception as exc:
            return None, f"{feed_url}: {exc}"

    alnum = _normalize_symbol(symbol)
    pair_slug = alnum.lower() if alnum.lower() in FXSTREET_PAIR_SLUGS else ""
    is_crypto_sym = not alnum or any(
        c in alnum for c in ("BTC", "ETH", "SOL", "XRP", "DOGE", "ADA", "LTC", "BNB", "AVAX", "DOT", "LINK", "UNI", "BCH", "MATIC")
    )
    selected_feeds = [
        entry for entry in FXSTREET_RSS_FEEDS
        if is_crypto_sym or not entry[1].endswith("/rss/crypto")
    ]

    def fetch_pair_page(slug: str) -> list[dict[str, Any]]:
        pair_url = f"https://www.fxstreet.com/currencies/{slug}"
        try:
            pair_html = _http_get_text(pair_url, timeout=12.0, force_refresh=force_refresh)
            return _parse_fxstreet_pair_page(pair_html, alnum)
        except Exception:
            return []

    rss_futures = [_NEWS_HTTP_EXECUTOR.submit(fetch_rss, entry) for entry in selected_feeds]
    pair_future = _NEWS_HTTP_EXECUTOR.submit(fetch_pair_page, pair_slug) if pair_slug else None

    for fut in rss_futures:
        items, err = fut.result()
        if err:
            errors.append(err)
            continue
        for item in items or ():
            key = item["url"].rstrip("/")
            existing = by_url.get(key)
            if existing is None:
                by_url[key] = item
            else:
                if not existing.get("summary") and item.get("summary"):
                    existing["summary"] = item["summary"]
                if not existing.get("pair_tag") and item.get("pair_tag"):
                    existing["pair_tag"] = item["pair_tag"]
                if not existing.get("thumbnail_url") and item.get("thumbnail_url"):
                    existing["thumbnail_url"] = item["thumbnail_url"]
                if not existing.get("charts") and item.get("charts"):
                    existing["charts"] = item["charts"]
                    existing["has_charts"] = True

    if pair_future is not None:
        for item in pair_future.result():
            key = item["url"].rstrip("/")
            if key not in by_url:
                by_url[key] = item

    return {
        "source_id": "fxstreet",
        "source": "FXStreet",
        "items": list(by_url.values()),
        "error": "; ".join(errors) if (errors and not by_url) else None,
    }


def _parse_generic_rss_or_atom(source: dict[str, Any], xml_text: str) -> list[dict[str, Any]]:
    cleaned = xml_text.lstrip("\ufeff \t\r\n")
    root = ET.fromstring(cleaned)
    items: list[dict[str, Any]] = []
    source_cat = source.get("category", "all")

    for node in root.iter():
        if _local_tag(node.tag) not in {"item", "entry"}:
            continue
        title = ""
        link = ""
        summary = ""
        date_raw = ""
        thumb_url = ""
        charts: list[dict[str, str]] = []
        categories: list[str] = []

        for child in node.iter():
            tag = _local_tag(child.tag)
            text_val = "".join(child.itertext()).strip()
            if tag == "title" and not title:
                title = _strip_html_text(text_val, max_len=240)
            elif tag == "link" and not link:
                href = str(child.attrib.get("href") or "").strip()
                link = href or text_val
            elif tag in {"pubdate", "published", "updated", "date"} and not date_raw:
                date_raw = text_val
            elif tag in {"description", "summary", "encoded", "content"}:
                if not summary:
                    summary = _strip_html_text(text_val, max_len=360)
                for img_m in re.finditer(r'<img[^>]+src="([^"]+)"[^>]*>', text_val, flags=re.I):
                    img_u = img_m.group(1).strip()
                    if re.match(r"^https?://", img_u, flags=re.I):
                        if not thumb_url:
                            thumb_url = img_u
                        if "chart" in img_u.lower() or "tradingview" in img_u.lower() or source_cat == "analysis":
                            charts.append({"url": img_u, "caption": title})
            elif tag in {"enclosure", "thumbnail", "content"}:
                media_url = str(child.attrib.get("url") or "").strip()
                media_type = str(child.attrib.get("type") or "").lower()
                if media_url and (not media_type or media_type.startswith("image/")) and re.match(r"^https?://", media_url, flags=re.I):
                    if not thumb_url:
                        thumb_url = media_url
            elif tag == "category":
                cat_txt = _strip_html_text(text_val or str(child.attrib.get("term") or ""), max_len=40)
                if cat_txt and len(categories) < 3:
                    categories.append(cat_txt)

        if not title:
            continue
        final_url = link or source["url"]
        pub_ts, date_only = _parse_datetime_utc(date_raw)
        cat = (
            source_cat
            if source_cat in {"analysis", "news"}
            else ("analysis" if any(k in f"{title} {final_url}".lower() for k in ("analysis", "forecast", "outlook", "technical")) else "news")
        )
        items.append({
            "id": _make_article_id(f"{source['id']}|{final_url}|{title}"),
            "source_id": source["id"],
            "source": source["name"],
            "category": cat,
            "title": title,
            "summary": summary,
            "url": final_url,
            "published_ts": pub_ts,
            "published_utc": _format_utc(pub_ts, date_only=date_only),
            "date_only": date_only,
            "charts": charts,
            "thumbnail_url": thumb_url,
            "has_charts": len(charts) > 0,
            "pair_tag": "",
            "categories": categories or [cat.capitalize()],
        })
    return items


def _discover_rss_or_scrape_html(source: dict[str, Any], html_text: str, base_url: str, force_refresh: bool) -> list[dict[str, Any]]:
    # Try RSS/Atom <link rel="alternate"> autodiscovery first
    alt_links = re.findall(
        r'<link[^>]+rel=["\']alternate["\'][^>]+type=["\']application/(?:rss|atom)\+xml["\'][^>]*>',
        html_text,
        flags=re.IGNORECASE,
    )
    if not alt_links:
        alt_links = re.findall(
            r'<link[^>]+type=["\']application/(?:rss|atom)\+xml["\'][^>]*>',
            html_text,
            flags=re.IGNORECASE,
        )
    for tag in alt_links[:2]:
        hm = re.search(r'href=["\']([^"\']+)["\']', tag, flags=re.IGNORECASE)
        if hm:
            feed_url = urljoin(base_url, html.unescape(hm.group(1).strip()))
            try:
                xml_txt = _http_get_text(feed_url, timeout=10.0, force_refresh=force_refresh)
                parsed = _parse_generic_rss_or_atom(source, xml_txt)
                if parsed:
                    return parsed
            except Exception:
                pass

    # Fallback: extract article/headline links from HTML
    items: list[dict[str, Any]] = []
    seen: set[str] = set()
    source_cat = source.get("category", "all")
    for m in re.finditer(r'<a[^>]+href=["\']([^"\'#]+)["\'][^>]*>(.*?)</a>', html_text, flags=re.DOTALL | re.IGNORECASE):
        href, inner = m.group(1).strip(), m.group(2)
        title = _strip_html_text(inner, max_len=200)
        if len(title) < 28 or len(title.split()) < 4:
            continue
        full_url = urljoin(base_url, href)
        if full_url in seen or not re.match(r"^https?://", full_url, flags=re.I):
            continue
        if any(skip in full_url.lower() for skip in ("login", "register", "privacy", "terms", "cookie", "about", "contact")):
            continue
        seen.add(full_url)
        ctx = html_text[max(0, m.start() - 250) : min(len(html_text), m.end() + 250)]
        tm = re.search(r'datetime=["\']([^"\']+)["\']', ctx, flags=re.I)
        pub_ts, date_only = _parse_datetime_utc(tm.group(1)) if tm else (None, False)
        cat = source_cat if source_cat in {"analysis", "news"} else (
            "analysis" if any(k in f"{title} {full_url}".lower() for k in ("analysis", "forecast", "outlook")) else "news"
        )
        items.append({
            "id": _make_article_id(full_url),
            "source_id": source["id"],
            "source": source["name"],
            "category": cat,
            "title": title,
            "summary": "",
            "url": full_url,
            "published_ts": pub_ts,
            "published_utc": _format_utc(pub_ts, date_only=date_only),
            "date_only": date_only,
            "charts": [],
            "thumbnail_url": "",
            "has_charts": False,
            "pair_tag": "",
            "categories": [cat.capitalize()],
        })
        if len(items) >= 35:
            break
    return items


def _fetch_custom_source_sync(source: dict[str, Any], force_refresh: bool = False) -> dict[str, Any]:
    url = source["url"]
    try:
        raw = _http_get_text(url, timeout=12.0, force_refresh=force_refresh)
        stripped = raw.lstrip("\ufeff \t\r\n")
        if stripped.startswith("<?xml") or "<rss" in stripped[:400].lower() or "<feed" in stripped[:400].lower():
            items = _parse_generic_rss_or_atom(source, raw)
        else:
            items = _discover_rss_or_scrape_html(source, raw, url, force_refresh)
        return {
            "source_id": source["id"],
            "source": source["name"],
            "items": items,
            "error": None if items else "No articles found at this URL.",
        }
    except Exception as exc:
        return {
            "source_id": source["id"],
            "source": source["name"],
            "items": [],
            "error": str(exc),
        }


def _extract_fxstreet_article_detail_sync(url: str, fallback_item: dict[str, Any] | None = None) -> dict[str, Any]:
    now_mono = time.monotonic()
    with _CACHE_LOCK:
        cached = _ARTICLE_CACHE.get(url)
        if cached is not None and (now_mono - cached[0]) < ARTICLE_CACHE_TTL_SEC:
            return dict(cached[1])

    base = dict(fallback_item or {})
    try:
        raw = _http_get_text(url, timeout=12.0, force_refresh=False)
    except Exception as exc:
        detail = {
            "id": base.get("id") or _make_article_id(url),
            "url": url,
            "title": base.get("title") or "",
            "source": base.get("source") or "FXStreet",
            "category": base.get("category") or "analysis",
            "published_utc": base.get("published_utc") or "",
            "summary": base.get("summary") or "",
            "paragraphs": [base.get("summary")] if base.get("summary") else [],
            "charts": list(base.get("charts") or []),
            "thumbnail_url": base.get("thumbnail_url") or "",
            "fetch_error": str(exc),
        }
        return detail

    # Restrict parsing to <article>...</article> so footer/sidebar promo images are excluded
    art_m = re.search(r"<article\b[^>]*>(.*?)</article>", raw, flags=re.DOTALL | re.IGNORECASE)
    art_html = art_m.group(1) if art_m else raw

    # Title & published timestamp
    title = base.get("title") or ""
    h1_m = re.search(r"<h1[^>]*>(.*?)</h1>", art_html, flags=re.DOTALL | re.IGNORECASE)
    if h1_m:
        t = _strip_html_text(h1_m.group(1), max_len=260)
        if t:
            title = t

    pub_utc = base.get("published_utc") or ""
    time_m = re.search(r'<time[^>]+dateTime=["\']([^"\']+)["\']', art_html, flags=re.IGNORECASE)
    if time_m:
        pts, _ = _parse_datetime_utc(time_m.group(1))
        if pts is not None:
            pub_utc = _format_utc(pts, date_only=False)

    # Remove <div id="post-header-section">...</div> before scanning body charts so hero stock image & avatar are skipped
    body_html = re.sub(
        r'<div[^>]+id=["\']post-header-section["\'][^>]*>.*?</header>.*?</div>',
        " ",
        art_html,
        count=1,
        flags=re.DOTALL | re.IGNORECASE,
    )
    # Also strip author block if still present
    body_html = re.sub(r'<img[^>]+authors/[^>]+>', " ", body_html, flags=re.IGNORECASE)

    charts: list[dict[str, str]] = []
    seen_chart_urls: set[str] = set()

    # 1. Explicit <figure> blocks with <img> & optional <figcaption>
    for fig_m in re.finditer(r"<figure\b[^>]*>(.*?)</figure>", body_html, flags=re.DOTALL | re.IGNORECASE):
        fig_html = fig_m.group(1)
        img_m = re.search(r'<img[^>]+src=["\']([^"\']+)["\'][^>]*>', fig_html, flags=re.IGNORECASE)
        if not img_m:
            continue
        src = html.unescape(img_m.group(1).strip())
        if not re.match(r"^https?://", src, flags=re.I) or src in seen_chart_urls:
            continue
        if any(skip in src.lower() for skip in ("/authors/", "bestbrokers", "prop", "logo", "icon")):
            continue
        alt_m = re.search(r'\balt=["\']([^"\']*)["\']', img_m.group(0), flags=re.IGNORECASE)
        cap_m = re.search(r"<figcaption[^>]*>(.*?)</figcaption>", fig_html, flags=re.DOTALL | re.IGNORECASE)
        caption = _strip_html_text(cap_m.group(1) if cap_m else (alt_m.group(1) if alt_m else ""), max_len=200)
        seen_chart_urls.add(src)
        charts.append({"url": src, "caption": caption or "Analysis Chart"})

    # 2. Inline <img> tags inside article body (e.g. editorial.fxsstatic.com/miscelaneous/chart-analysis-...)
    for img_m in re.finditer(r"<img\b([^>]+)>", body_html, flags=re.IGNORECASE):
        attrs = img_m.group(1)
        src_m = re.search(r'\bsrc=["\']([^"\']+)["\']', attrs, flags=re.IGNORECASE)
        if not src_m:
            continue
        src = html.unescape(src_m.group(1).strip())
        if not re.match(r"^https?://", src, flags=re.I) or src in seen_chart_urls:
            continue
        low_src = src.lower()
        if any(skip in low_src for skip in ("/authors/", "bestbrokers", "bestcfds", "proptrading", "/images/i/", "logo", "icon", "favicon", "staticcontent.")):
            continue
        alt_m = re.search(r'\balt=["\']([^"\']*)["\']', attrs, flags=re.IGNORECASE)
        alt_txt = html.unescape(alt_m.group(1).strip()) if alt_m else ""
        if "chart" in low_src or "miscelaneous" in low_src or "chart" in alt_txt.lower() or "tradingview" in low_src:
            seen_chart_urls.add(src)
            charts.append({"url": src, "caption": alt_txt or "Analysis Chart"})

    # Extract clean paragraphs
    paragraphs: list[str] = []
    for p_m in re.finditer(r"<p\b[^>]*>(.*?)</p>", body_html, flags=re.DOTALL | re.IGNORECASE):
        p_txt = _strip_html_text(p_m.group(1), max_len=900)
        if not p_txt or len(p_txt) < 15:
            continue
        if p_txt.startswith("Make us preferred on Google"):
            p_txt = p_txt[len("Make us preferred on Google"):].strip()
        if p_txt.lower().startswith(("disclaimer", "risk warning", "share this", "follow us")):
            continue
        if p_txt:
            paragraphs.append(p_txt)
        if len(paragraphs) >= 18:
            break

    summary = base.get("summary") or (paragraphs[0] if paragraphs else "")
    detail = {
        "id": base.get("id") or _make_article_id(url),
        "url": url,
        "title": title,
        "source": base.get("source") or "FXStreet",
        "category": base.get("category") or "analysis",
        "published_utc": pub_utc,
        "summary": summary,
        "paragraphs": paragraphs,
        "charts": charts,
        "thumbnail_url": base.get("thumbnail_url") or "",
        "has_charts": len(charts) > 0,
    }
    _cache_put_article(url, detail)
    return detail


def _cache_put_ttl(
    cache: dict[str, tuple[Any, ...]],
    key: str,
    entry: tuple[Any, ...],
    ttl_sec: float,
    max_items: int,
) -> None:
    now_mono = time.monotonic()
    with _CACHE_LOCK:
        expired = [k for k, v in cache.items() if (now_mono - v[0]) >= ttl_sec]
        for k in expired:
            cache.pop(k, None)
        while len(cache) >= max_items and key not in cache:
            oldest_key = min(cache.items(), key=lambda kv: kv[1][0])[0]
            cache.pop(oldest_key, None)
        cache[key] = entry


def _cache_get_article(url: str) -> dict[str, Any] | None:
    now_mono = time.monotonic()
    with _CACHE_LOCK:
        cached = _ARTICLE_CACHE.get(url)
        if cached is not None and (now_mono - cached[0]) < ARTICLE_CACHE_TTL_SEC:
            return dict(cached[1])
        if cached is not None:
            _ARTICLE_CACHE.pop(url, None)
    return None


def _cache_put_article(url: str, detail: dict[str, Any]) -> None:
    _cache_put_ttl(_ARTICLE_CACHE, url, (time.monotonic(), detail), ARTICLE_CACHE_TTL_SEC, ARTICLE_CACHE_MAX_ITEMS)


def _extract_clean_paragraphs(
    body_html: str,
    *,
    min_len: int = 20,
    max_paragraphs: int = 18,
    max_len: int = 900,
) -> list[str]:
    paragraphs: list[str] = []
    skip_prefixes = (
        "disclaimer",
        "risk warning",
        "share this",
        "follow us",
        "the post ",
        "the information presented is historical",
        "contact us:",
        "copyright",
        "©",
    )
    for p_m in re.finditer(r"<p\b[^>]*>(.*?)</p>", body_html, flags=re.DOTALL | re.IGNORECASE):
        p_txt = _strip_html_text(p_m.group(1), max_len=max_len)
        if not p_txt or len(p_txt) < min_len:
            continue
        low = p_txt.lower()
        if low.startswith(skip_prefixes):
            continue
        if low.startswith("follow ") and "telegram channel" in low:
            continue
        paragraphs.append(p_txt)
        if len(paragraphs) >= max_paragraphs:
            break
    return paragraphs


def _best_wp_img_url(attrs: str, base_url: str) -> str:
    srcset_m = re.search(r'\bsrcset=["\']([^"\']+)["\']', attrs, flags=re.IGNORECASE)
    if srcset_m:
        best_w = -1
        best_url = ""
        for part in srcset_m.group(1).split(","):
            tokens = part.strip().split()
            if not tokens:
                continue
            cand = html.unescape(tokens[0].strip())
            width = 0
            if len(tokens) > 1 and tokens[1].lower().endswith("w"):
                try:
                    width = int(tokens[1][:-1])
                except ValueError:
                    width = 0
            if width > best_w and cand:
                best_w = width
                best_url = urljoin(base_url, cand)
        if best_url:
            return best_url
    src_m = re.search(r'(?<![:\w-])src=["\']([^"\']+)["\']', attrs, flags=re.IGNORECASE)
    if src_m:
        return urljoin(base_url, html.unescape(src_m.group(1).strip()))
    return ""


def _infer_actionforex_category(feed_cat: str, url: str, title: str) -> str:
    low = f"{url} {title}".lower()
    if (
        feed_cat == "analysis"
        or "/technical-outlook/" in low
        or "/technical-analysis/" in low
        or any(k in low for k in ("outlook", "technical", "forecast", "elliott", "wave", "analysis"))
    ):
        return "analysis"
    return "news"


def _fetch_actionforex_sync(force_refresh: bool = False) -> dict[str, Any]:
    by_url: dict[str, dict[str, Any]] = {}
    errors: list[str] = []

    def fetch_one(cat_and_url: tuple[str, str]) -> tuple[list[dict[str, Any]] | None, str | None]:
        feed_cat, feed_url = cat_and_url
        try:
            xml_text = _http_get_text(feed_url, timeout=12.0, force_refresh=force_refresh)
            probe = {"id": "actionforex", "name": "ActionForex", "url": feed_url, "category": "all"}
            parsed = _parse_generic_rss_or_atom(probe, xml_text)
            for item in parsed:
                item["id"] = _make_article_id(item["url"])
                item["category"] = _infer_actionforex_category(feed_cat, item["url"], item["title"])
                item["charts"] = []
                item["has_charts"] = False
                cached_art = _cache_get_article(item["url"])
                if cached_art:
                    item["charts"] = list(cached_art.get("charts") or [])
                    item["has_charts"] = len(item["charts"]) > 0
            return parsed, None
        except Exception as exc:
            return None, f"{feed_url}: {exc}"

    futs = [_NEWS_HTTP_EXECUTOR.submit(fetch_one, entry) for entry in ACTIONFOREX_RSS_FEEDS]
    for fut in futs:
        items, err = fut.result()
        if err:
            errors.append(err)
            continue
        for item in items or ():
            key = item["url"].rstrip("/")
            if key not in by_url:
                by_url[key] = item

    return {
        "source_id": "actionforex",
        "source": "ActionForex",
        "items": list(by_url.values()),
        "error": "; ".join(errors) if (errors and not by_url) else None,
    }


def _extract_actionforex_article_detail_sync(
    url: str,
    fallback_item: dict[str, Any] | None = None,
) -> dict[str, Any]:
    cached = _cache_get_article(url)
    if cached is not None:
        return cached

    base = dict(fallback_item or {})
    try:
        raw = _http_get_text(url, timeout=12.0, force_refresh=False)
    except Exception as exc:
        return {
            "id": base.get("id") or _make_article_id(url),
            "url": url,
            "title": base.get("title") or "",
            "source": "ActionForex",
            "category": base.get("category") or "analysis",
            "published_utc": base.get("published_utc") or "",
            "summary": base.get("summary") or "",
            "paragraphs": [base["summary"]] if base.get("summary") else [],
            "charts": list(base.get("charts") or []),
            "thumbnail_url": base.get("thumbnail_url") or "",
            "has_charts": bool(base.get("charts")),
            "fetch_error": str(exc),
        }

    # Isolate main article content container before sidebar/related widgets
    art_m = re.search(r"<article\b[^>]*>(.*?)</article>", raw, flags=re.DOTALL | re.IGNORECASE)
    art_html = art_m.group(1) if art_m else raw
    content_m = re.search(
        r'<div[^>]+class=["\'][^"\']*\btd-post-content\b[^"\']*["\'][^>]*>(.*)',
        art_html,
        flags=re.DOTALL | re.IGNORECASE,
    )
    body_html = content_m.group(1) if content_m else art_html
    for stop_pat in (
        r'<div[^>]+class=["\'][^"\']*\b(?:td-post-source-tags|td-author-box-wrap|td_block_related_posts|td-post-sharing|td-a-rec)\b',
        r"Sponsored\s+Brokers",
        r"<footer\b",
    ):
        stop_m = re.search(stop_pat, body_html, flags=re.IGNORECASE)
        if stop_m:
            body_html = body_html[: stop_m.start()]

    paragraphs = _extract_clean_paragraphs(body_html, min_len=20, max_paragraphs=18)
    charts: list[dict[str, str]] = []
    seen_charts: set[str] = set()
    for img_m in re.finditer(r"<img\b([^>]+)>", body_html, flags=re.IGNORECASE):
        attrs = img_m.group(1)
        src = _best_wp_img_url(attrs, url)
        if not src or src in seen_charts or not re.match(r"^https?://", src, flags=re.I):
            continue
        low_src = src.lower()
        low_attrs = attrs.lower()
        if any(
            skip in low_src
            for skip in (
                "gravatar.com",
                "aflogo",
                "/logos/",
                "/pair-images/",
                "/resources/data/",
                "/uploads/2018/",
                "-324x400.",
                "nordfx",
                "thinkmarkets",
                "quomarkets",
                "justmarkets",
                "exness",
                "icmarkets",
                "pepperstone",
                "vantage",
                "avatrade",
                "oanda",
                "avatar",
                "logo",
                "icon",
            )
        ):
            continue
        is_body_chart = (
            "aligncenter" in low_attrs
            or "chart" in low_src
            or ("/wp-content/uploads/202" in low_src and "wp-image-" in low_attrs)
        )
        if is_body_chart:
            alt_m = re.search(r'\balt=["\']([^"\']*)["\']', attrs, flags=re.IGNORECASE)
            cap = _strip_html_text(alt_m.group(1), max_len=160) if alt_m else ""
            seen_charts.add(src)
            charts.append({"url": src, "caption": cap or base.get("title") or "ActionForex Chart"})

    detail = {
        "id": base.get("id") or _make_article_id(url),
        "url": url,
        "title": base.get("title") or "",
        "source": "ActionForex",
        "category": base.get("category") or "analysis",
        "published_utc": base.get("published_utc") or "",
        "summary": base.get("summary") or (paragraphs[0] if paragraphs else ""),
        "paragraphs": paragraphs or ([base["summary"]] if base.get("summary") else []),
        "charts": charts,
        "thumbnail_url": base.get("thumbnail_url") or "",
        "has_charts": len(charts) > 0,
    }
    _cache_put_article(url, detail)
    return detail


_MARKETPULSE_ACRONYMS: dict[str, str] = {
    "eurusd": "EUR/USD",
    "gbpusd": "GBP/USD",
    "usdjpy": "USD/JPY",
    "usdchf": "USD/CHF",
    "usdcad": "USD/CAD",
    "audusd": "AUD/USD",
    "nzdusd": "NZD/USD",
    "eurgbp": "EUR/GBP",
    "eurjpy": "EUR/JPY",
    "gbpjpy": "GBP/JPY",
    "xauusd": "XAU/USD",
    "xagusd": "XAG/USD",
    "btcusd": "BTC/USD",
    "usd": "USD",
    "eur": "EUR",
    "gbp": "GBP",
    "jpy": "JPY",
    "aud": "AUD",
    "nzd": "NZD",
    "cad": "CAD",
    "chf": "CHF",
    "fomc": "FOMC",
    "fed": "Fed",
    "ecb": "ECB",
    "boj": "BoJ",
    "boe": "BoE",
    "rba": "RBA",
    "rbnz": "RBNZ",
    "snb": "SNB",
    "cpi": "CPI",
    "ppi": "PPI",
    "pce": "PCE",
    "nfp": "NFP",
    "gdp": "GDP",
    "pmi": "PMI",
    "wti": "WTI",
    "dxy": "DXY",
    "sp500": "S&P 500",
    "nasdaq": "Nasdaq",
    "dow": "Dow",
    "dax": "DAX",
    "ftse": "FTSE",
    "us": "US",
    "uk": "UK",
    "ai": "AI",
    "etf": "ETF",
}


def _humanize_marketpulse_slug(url: str) -> str:
    slug = url.rstrip("/").rsplit("/", 1)[-1]
    words = [w for w in slug.split("-") if w]
    formatted: list[str] = []
    for i, w in enumerate(words):
        lw = w.lower()
        if lw in _MARKETPULSE_ACRONYMS:
            formatted.append(_MARKETPULSE_ACRONYMS[lw])
        elif i == 0:
            formatted.append(w.capitalize())
        else:
            formatted.append(w)
    return " ".join(formatted)


def _extract_marketpulse_charts(body_html: str, base_url: str, fallback_title: str) -> list[dict[str, str]]:
    charts: list[dict[str, str]] = []
    seen: set[str] = set()
    for img_m in re.finditer(r"<img\b([^>]+)>", body_html, flags=re.IGNORECASE):
        attrs = img_m.group(1)
        src_m = re.search(r'(?<![:\w-])src=["\']([^"\']+)["\']', attrs, flags=re.IGNORECASE)
        if not src_m:
            continue
        src = urljoin(base_url, html.unescape(src_m.group(1).strip()))
        low_src = src.lower()
        if not re.match(r"^https?://", src, flags=re.I) or src in seen:
            continue
        if any(
            skip in low_src
            for skip in (
                "_profile_",
                "fill-50x50",
                "fill-80x80",
                "fill-1728x270",
                "gettyimages",
                "post-hero-bg",
                "logo",
                "icon",
                "avatar",
            )
        ):
            continue
        alt_m = re.search(r'\balt=["\']([^"\']*)["\']', attrs, flags=re.IGNORECASE)
        alt_txt = _strip_html_text(alt_m.group(1), max_len=160) if alt_m else ""
        if (
            "chart" in low_src
            or "chart" in alt_txt.lower()
            or "curve" in low_src
            or "width-" in low_src
            or "tradingview" in alt_txt.lower()
        ):
            seen.add(src)
            charts.append({"url": src, "caption": alt_txt or fallback_title or "MarketPulse Chart"})
    return charts


def _fetch_marketpulse_sync(force_refresh: bool = False) -> dict[str, Any]:
    by_url: dict[str, dict[str, Any]] = {}
    errors: list[str] = []

    def fetch_rss() -> tuple[list[dict[str, Any]], str | None]:
        try:
            xml_text = _http_get_text(MARKETPULSE_RSS_URL, timeout=12.0, force_refresh=force_refresh)
            cleaned = xml_text.lstrip("\ufeff \t\r\n")
            root = ET.fromstring(cleaned)
            out: list[dict[str, Any]] = []
            for node in root.iter():
                if _local_tag(node.tag) != "item":
                    continue
                title = link = summary = date_raw = encoded_html = thumb_url = ""
                for child in node.iter():
                    tag = _local_tag(child.tag)
                    txt = "".join(child.itertext()).strip()
                    if tag == "title" and not title:
                        title = _strip_html_text(txt, max_len=240)
                    elif tag == "link" and not link:
                        link = txt
                    elif tag in {"pubdate", "published", "updated", "date"} and not date_raw:
                        date_raw = txt
                    elif tag == "description" and not summary:
                        summary = _strip_html_text(txt, max_len=360)
                    elif tag == "encoded" and not encoded_html:
                        encoded_html = txt
                    elif tag in {"content", "thumbnail"}:
                        mu = str(child.attrib.get("url") or "").strip()
                        if mu and not thumb_url and "_profile_" not in mu.lower():
                            thumb_url = mu
                if not title or not link:
                    continue
                pub_ts, date_only = _parse_datetime_utc(date_raw)
                charts = _extract_marketpulse_charts(encoded_html, link, title) if encoded_html else []
                paras = _extract_clean_paragraphs(encoded_html, min_len=20, max_paragraphs=18) if encoded_html else []
                item = {
                    "id": _make_article_id(link),
                    "source_id": "marketpulse",
                    "source": "MarketPulse (OANDA)",
                    "category": "analysis" if (charts or any(k in title.lower() for k in ("playbook", "breakout", "outlook", "analysis", "technical"))) else "news",
                    "title": title,
                    "summary": summary,
                    "url": link,
                    "published_ts": pub_ts,
                    "published_utc": _format_utc(pub_ts, date_only=date_only),
                    "date_only": date_only,
                    "charts": charts,
                    "thumbnail_url": thumb_url,
                    "has_charts": len(charts) > 0,
                    "pair_tag": "",
                    "categories": ["Macro"],
                }
                if paras or charts:
                    _cache_put_article(
                        link,
                        {
                            "id": item["id"],
                            "url": link,
                            "title": title,
                            "source": "MarketPulse (OANDA)",
                            "category": item["category"],
                            "published_utc": item["published_utc"],
                            "summary": summary,
                            "paragraphs": paras or ([summary] if summary else []),
                            "charts": charts,
                            "thumbnail_url": thumb_url,
                            "has_charts": len(charts) > 0,
                        },
                    )
                out.append(item)
            return out, None
        except Exception as exc:
            return [], f"{MARKETPULSE_RSS_URL}: {exc}"

    def fetch_sitemap(sm_url: str, max_items: int) -> tuple[list[dict[str, Any]], str | None]:
        try:
            cap_bytes = 65536 if "sitemap-newsarticles.xml" in sm_url else None
            xml_text = _http_get_text(sm_url, timeout=14.0, force_refresh=force_refresh, max_bytes=cap_bytes)
            out: list[dict[str, Any]] = []
            url_pat = re.compile(r"<url\b[^>]*>(.*?)</url>", flags=re.DOTALL | re.IGNORECASE)
            for idx, um in enumerate(url_pat.finditer(xml_text)):
                if idx >= max_items:
                    break
                block = um.group(1)
                loc_m = re.search(r"<loc>(.*?)</loc>", block, flags=re.IGNORECASE)
                if not loc_m:
                    continue
                loc = html.unescape(loc_m.group(1).strip())
                if "/markets/" not in loc:
                    continue
                title_m = re.search(r"<news:title>(.*?)</news:title>", block, flags=re.DOTALL | re.IGNORECASE)
                date_m = re.search(
                    r"<(?:news:publication_date|lastmod)>(.*?)</(?:news:publication_date|lastmod)>",
                    block,
                    flags=re.IGNORECASE,
                )
                title = _strip_html_text(title_m.group(1), max_len=240) if title_m else _humanize_marketpulse_slug(loc)
                pub_ts, date_only = _parse_datetime_utc(date_m.group(1).strip() if date_m else "")
                cached_art = _cache_get_article(loc)
                cached_charts = list(cached_art.get("charts") or []) if cached_art else []
                cached_summary = str(cached_art.get("summary") or "") if cached_art else ""
                cat = (
                    "analysis"
                    if any(k in f"{title} {loc}".lower() for k in ("analysis", "playbook", "breakout", "outlook", "technical", "forecast"))
                    else "news"
                )
                out.append({
                    "id": _make_article_id(loc),
                    "source_id": "marketpulse",
                    "source": "MarketPulse (OANDA)",
                    "category": cat,
                    "title": title,
                    "summary": cached_summary,
                    "url": loc,
                    "published_ts": pub_ts,
                    "published_utc": _format_utc(pub_ts, date_only=date_only),
                    "date_only": date_only,
                    "charts": cached_charts,
                    "thumbnail_url": cached_art.get("thumbnail_url", "") if cached_art else "",
                    "has_charts": len(cached_charts) > 0,
                    "pair_tag": "",
                    "categories": [cat.capitalize()],
                })
            return out, None
        except Exception as exc:
            return [], f"{sm_url}: {exc}"

    rss_fut = _NEWS_HTTP_EXECUTOR.submit(fetch_rss)
    sm_futs = [_NEWS_HTTP_EXECUTOR.submit(fetch_sitemap, sm_url, limit) for sm_url, limit in MARKETPULSE_NEWS_SITEMAPS]

    rss_items, rss_err = rss_fut.result()
    if rss_err:
        errors.append(rss_err)
    for item in rss_items:
        by_url[item["url"].rstrip("/")] = item

    for fut in sm_futs:
        sm_items, sm_err = fut.result()
        if sm_err:
            errors.append(sm_err)
            continue
        for item in sm_items:
            key = item["url"].rstrip("/")
            if key not in by_url:
                by_url[key] = item

    return {
        "source_id": "marketpulse",
        "source": "MarketPulse (OANDA)",
        "items": list(by_url.values()),
        "error": "; ".join(errors) if (errors and not by_url) else None,
    }


def _extract_marketpulse_article_detail_sync(
    url: str,
    fallback_item: dict[str, Any] | None = None,
) -> dict[str, Any]:
    cached = _cache_get_article(url)
    if cached is not None:
        return cached

    base = dict(fallback_item or {})
    try:
        raw = _http_get_text(url, timeout=12.0, force_refresh=False)
    except Exception as exc:
        return {
            "id": base.get("id") or _make_article_id(url),
            "url": url,
            "title": base.get("title") or "",
            "source": "MarketPulse (OANDA)",
            "category": base.get("category") or "news",
            "published_utc": base.get("published_utc") or "",
            "summary": base.get("summary") or "",
            "paragraphs": [base["summary"]] if base.get("summary") else [],
            "charts": list(base.get("charts") or []),
            "thumbnail_url": base.get("thumbnail_url") or "",
            "has_charts": bool(base.get("charts")),
            "fetch_error": str(exc),
        }

    art_m = re.search(r"<article\b[^>]*>(.*?)</article>", raw, flags=re.DOTALL | re.IGNORECASE)
    body_html = art_m.group(1) if art_m else raw
    title = base.get("title") or ""
    h1_m = re.search(r"<h1[^>]*>(.*?)</h1>", body_html, flags=re.DOTALL | re.IGNORECASE)
    if h1_m:
        t = _strip_html_text(h1_m.group(1), max_len=240)
        if t:
            title = t

    paragraphs = [
        p for p in _extract_clean_paragraphs(body_html, min_len=25, max_paragraphs=18)
        if not re.fullmatch(r"\d{1,2}\s+\w+\s+\d{4}\s+at\s+\d{2}:\d{2}\s+utc", p, flags=re.I)
    ]
    charts = _extract_marketpulse_charts(body_html, url, title)

    detail = {
        "id": base.get("id") or _make_article_id(url),
        "url": url,
        "title": title,
        "source": "MarketPulse (OANDA)",
        "category": base.get("category") or ("analysis" if charts else "news"),
        "published_utc": base.get("published_utc") or "",
        "summary": base.get("summary") or (paragraphs[0] if paragraphs else ""),
        "paragraphs": paragraphs or ([base["summary"]] if base.get("summary") else []),
        "charts": charts,
        "thumbnail_url": base.get("thumbnail_url") or "",
        "has_charts": len(charts) > 0,
    }
    _cache_put_article(url, detail)
    return detail


def _fetch_fxempire_sync(force_refresh: bool = False) -> dict[str, Any]:
    by_url: dict[str, dict[str, Any]] = {}
    errors: list[str] = []

    for cat, feed_url in FXEMPIRE_RSS_FEEDS:
        try:
            xml_text = _http_get_text(feed_url, timeout=12.0, force_refresh=force_refresh)
            probe = {"id": "fxempire", "name": "FX Empire", "url": feed_url, "category": cat}
            for item in _parse_generic_rss_or_atom(probe, xml_text):
                item["id"] = _make_article_id(item["url"])
                item["category"] = "analysis"
                cached_art = _cache_get_article(item["url"])
                if cached_art:
                    item["charts"] = list(cached_art.get("charts") or [])
                    item["has_charts"] = len(item["charts"]) > 0
                by_url[item["url"].rstrip("/")] = item
        except Exception as exc:
            errors.append(f"{feed_url}: {exc}")

    return {
        "source_id": "fxempire",
        "source": "FX Empire",
        "items": list(by_url.values()),
        "error": "; ".join(errors) if (errors and not by_url) else None,
    }


def _extract_fxempire_article_detail_sync(
    url: str,
    fallback_item: dict[str, Any] | None = None,
) -> dict[str, Any]:
    cached = _cache_get_article(url)
    if cached is not None:
        return cached

    base = dict(fallback_item or {})
    try:
        raw = _http_get_text(url, timeout=12.0, force_refresh=False)
    except Exception as exc:
        return {
            "id": base.get("id") or _make_article_id(url),
            "url": url,
            "title": base.get("title") or "",
            "source": "FX Empire",
            "category": base.get("category") or "analysis",
            "published_utc": base.get("published_utc") or "",
            "summary": base.get("summary") or "",
            "paragraphs": [base["summary"]] if base.get("summary") else [],
            "charts": list(base.get("charts") or []),
            "thumbnail_url": base.get("thumbnail_url") or "",
            "has_charts": bool(base.get("charts")),
            "fetch_error": str(exc),
        }

    art_m = re.search(r"<article\b[^>]*>(.*?)</article>", raw, flags=re.DOTALL | re.IGNORECASE)
    body_html = art_m.group(1) if art_m else raw
    paragraphs = _extract_clean_paragraphs(body_html, min_len=25, max_paragraphs=18)

    charts: list[dict[str, str]] = []
    seen_charts: set[str] = set()
    for img_m in re.finditer(r"<img\b([^>]+)>", body_html, flags=re.IGNORECASE):
        attrs = img_m.group(1)
        src_m = re.search(r'(?<![:\w-])src=["\']([^"\']+)["\']', attrs, flags=re.IGNORECASE)
        if not src_m:
            continue
        src = urljoin(url, html.unescape(src_m.group(1).strip()))
        if not re.match(r"^https?://", src, flags=re.I) or src in seen_charts:
            continue
        low_src = src.lower()
        if any(skip in low_src for skip in ("logo", "avatar", "icon", "author", "broker")):
            continue
        alt_m = re.search(r'\balt=["\']([^"\']*)["\']', attrs, flags=re.IGNORECASE)
        alt_txt = _strip_html_text(alt_m.group(1), max_len=160) if alt_m else ""
        sig = f"{low_src} {alt_txt.lower()}"
        if "chart" in sig or "tradingview" in sig or "_annotated" in low_src:
            seen_charts.add(src)
            charts.append({"url": src, "caption": alt_txt or base.get("title") or "FX Empire Chart"})

    detail = {
        "id": base.get("id") or _make_article_id(url),
        "url": url,
        "title": base.get("title") or "",
        "source": "FX Empire",
        "category": base.get("category") or "analysis",
        "published_utc": base.get("published_utc") or "",
        "summary": base.get("summary") or (paragraphs[0] if paragraphs else ""),
        "paragraphs": paragraphs or ([base["summary"]] if base.get("summary") else []),
        "charts": charts,
        "thumbnail_url": base.get("thumbnail_url") or "",
        "has_charts": len(charts) > 0,
    }
    _cache_put_article(url, detail)
    return detail


def _extract_generic_article_detail_sync(url: str, fallback_item: dict[str, Any] | None = None) -> dict[str, Any]:
    cached = _cache_get_article(url)
    if cached is not None:
        return cached

    base = dict(fallback_item or {})
    low_url = url.lower()
    if "economies.com" in low_url:
        charts = list(base.get("charts") or [])
        thumb = str(base.get("thumbnail_url") or "")
        detail = {
            "id": base.get("id") or _make_article_id(url),
            "url": url,
            "title": base.get("title") or "",
            "source": "Economies.com",
            "category": base.get("category") or "analysis",
            "published_utc": base.get("published_utc") or "",
            "summary": base.get("summary") or "",
            "paragraphs": [base["summary"]] if base.get("summary") else [],
            "charts": charts,
            "thumbnail_url": thumb,
            "has_charts": len(charts) > 0,
            "external_note": "Full Economies.com article pages are browser-protected; headline, summary, and attached chart are shown here.",
        }
        return detail

    if "fxstreet.com" in low_url:
        return _extract_fxstreet_article_detail_sync(url, fallback_item=base)
    if "actionforex.com" in low_url:
        return _extract_actionforex_article_detail_sync(url, fallback_item=base)
    if "marketpulse.com" in low_url:
        return _extract_marketpulse_article_detail_sync(url, fallback_item=base)
    if "fxempire.com" in low_url:
        return _extract_fxempire_article_detail_sync(url, fallback_item=base)

    # Custom source article detail
    try:
        raw = _http_get_text(url, timeout=10.0, force_refresh=False)
        art_m = re.search(r"<article\b[^>]*>(.*?)</article>", raw, flags=re.DOTALL | re.IGNORECASE)
        body_html = art_m.group(1) if art_m else raw
        paragraphs = _extract_clean_paragraphs(body_html, min_len=25, max_paragraphs=14, max_len=800)
        charts = list(base.get("charts") or [])
        seen_urls = {c["url"] for c in charts if isinstance(c, dict) and c.get("url")}
        for img_m in re.finditer(r"<img\b([^>]+)>", body_html, flags=re.IGNORECASE):
            attrs = img_m.group(1)
            src_m = re.search(r'(?<![:\w-])src=["\']([^"\']+)["\']', attrs, flags=re.IGNORECASE)
            if not src_m:
                continue
            src = urljoin(url, html.unescape(src_m.group(1).strip()))
            alt_m = re.search(r'\balt=["\']([^"\']*)["\']', attrs, flags=re.IGNORECASE)
            alt_txt = alt_m.group(1).lower() if alt_m else ""
            if src not in seen_urls and ("chart" in src.lower() or "tradingview" in src.lower() or "chart" in alt_txt):
                seen_urls.add(src)
                charts.append({"url": src, "caption": base.get("title") or "Chart"})
        detail = {
            "id": base.get("id") or _make_article_id(url),
            "url": url,
            "title": base.get("title") or "",
            "source": base.get("source") or urlparse(url).netloc,
            "category": base.get("category") or "news",
            "published_utc": base.get("published_utc") or "",
            "summary": base.get("summary") or (paragraphs[0] if paragraphs else ""),
            "paragraphs": paragraphs or ([base["summary"]] if base.get("summary") else []),
            "charts": charts,
            "thumbnail_url": base.get("thumbnail_url") or "",
            "has_charts": len(charts) > 0,
        }
        _cache_put_article(url, detail)
        return detail
    except Exception as exc:
        return {
            "id": base.get("id") or _make_article_id(url),
            "url": url,
            "title": base.get("title") or "",
            "source": base.get("source") or "",
            "category": base.get("category") or "news",
            "published_utc": base.get("published_utc") or "",
            "summary": base.get("summary") or "",
            "paragraphs": [base["summary"]] if base.get("summary") else [],
            "charts": list(base.get("charts") or []),
            "thumbnail_url": base.get("thumbnail_url") or "",
            "has_charts": bool(base.get("charts")),
            "fetch_error": str(exc),
        }


async def _enrich_analysis_background(items: list[dict[str, Any]]) -> None:
    try:
        await asyncio.gather(
            *(asyncio.to_thread(_extract_generic_article_detail_sync, it["url"], it) for it in items),
            return_exceptions=True,
        )
    except Exception:
        pass
    finally:
        with _CACHE_LOCK:
            for it in items:
                _ENRICHING_URLS.discard(str(it.get("url") or ""))


def _schedule_background_enrichment(items: list[dict[str, Any]]) -> None:
    if not items:
        return
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    to_run: list[dict[str, Any]] = []
    with _CACHE_LOCK:
        for it in items:
            u = str(it.get("url") or "")
            if u and u not in _ENRICHING_URLS:
                _ENRICHING_URLS.add(u)
                to_run.append(it)
    if not to_run:
        return
    try:
        task = loop.create_task(_enrich_analysis_background(to_run))
    except Exception:
        with _CACHE_LOCK:
            for it in to_run:
                _ENRICHING_URLS.discard(str(it.get("url") or ""))
        return
    _BG_TASKS.add(task)
    task.add_done_callback(_BG_TASKS.discard)


async def prewarm_feeds() -> None:
    try:
        prefs = storage.get_preferences()
        settings = storage.get_news_settings()
        symbol = str(prefs.get("symbol") or "EURUSD").strip() or "EURUSD"
        hours = int(settings.get("default_hours") or 48)
        await get_news_feed(
            symbol=symbol,
            hours=hours,
            category="all",
            pair_only=True,
            limit=40,
            force_refresh=False,
        )
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        logger.debug("News prewarm skipped/failed: %s", exc)


async def get_news_feed(
    *,
    symbol: str = "EURUSD",
    hours: int = 24,
    category: str = "all",
    pair_only: bool = True,
    query: str = "",
    limit: int = 40,
    force_refresh: bool = False,
    symbol_meta: dict[str, Any] | None = None,
) -> dict[str, Any]:
    settings = storage.get_news_settings()
    enabled_builtins = {b["id"] for b in settings["builtins"] if b["enabled"]}
    enabled_custom = [c for c in settings["custom_sources"] if c["enabled"]]
    profile = _build_symbol_profile(symbol if pair_only else "", symbol_meta=symbol_meta)
    resolved_sym = profile.get("alnum") or ""

    tasks: list[Any] = []
    if "economies" in enabled_builtins:
        tasks.append(asyncio.to_thread(_fetch_economies_sync, force_refresh))
    if "fxstreet" in enabled_builtins:
        tasks.append(asyncio.to_thread(_fetch_fxstreet_sync, resolved_sym if pair_only else "", force_refresh))
    if "actionforex" in enabled_builtins:
        tasks.append(asyncio.to_thread(_fetch_actionforex_sync, force_refresh))
    if "marketpulse" in enabled_builtins:
        tasks.append(asyncio.to_thread(_fetch_marketpulse_sync, force_refresh))
    if "fxempire" in enabled_builtins:
        tasks.append(asyncio.to_thread(_fetch_fxempire_sync, force_refresh))
    for src in enabled_custom:
        tasks.append(asyncio.to_thread(_fetch_custom_source_sync, src, force_refresh))

    source_results = await asyncio.gather(*tasks) if tasks else []

    now_ts = time.time()
    today_utc = datetime.fromtimestamp(now_ts, tz=timezone.utc).strftime("%Y-%m-%d")
    cutoff_ts = now_ts - (hours * 3600.0)
    norm_category = category.strip().lower() if category else "all"

    errors: list[dict[str, str]] = []
    seen_keys: set[str] = set()
    candidates: list[tuple[int, float, dict[str, Any]]] = []

    for sr in source_results:
        if sr.get("error"):
            errors.append({"source": sr.get("source", ""), "error": sr["error"]})
        for raw_item in sr.get("items") or []:
            item = dict(raw_item)
            url_key = str(item.get("url") or "").rstrip("/").lower()
            dedup_key = url_key or f"{item.get('source_id')}|{str(item.get('title') or '').lower()}"
            if dedup_key in seen_keys:
                continue
            seen_keys.add(dedup_key)

            # Time window filter
            pub_ts = item.get("published_ts")
            is_date_only = bool(item.get("date_only"))
            if isinstance(pub_ts, (int, float)):
                if is_date_only:
                    item_day = datetime.fromtimestamp(pub_ts, tz=timezone.utc).strftime("%Y-%m-%d")
                    if hours <= 24:
                        if item_day != today_utc:
                            continue
                    else:
                        if pub_ts < cutoff_ts or pub_ts > now_ts + 86400.0:
                            continue
                else:
                    if pub_ts < cutoff_ts or pub_ts > now_ts + 600.0:
                        continue
            elif hours <= 48:
                # Undated items from custom HTML scrapers shouldn't pollute tight 24h windows unless no dated items exist
                pass

            if norm_category in {"analysis", "news"} and item.get("category") != norm_category:
                continue

            score, match_label = _score_item_relevance(item, profile, query)
            if score <= 0:
                continue

            item["match_label"] = match_label
            item["relevance_score"] = score
            sort_ts = float(pub_ts) if isinstance(pub_ts, (int, float)) else 0.0
            candidates.append((score, sort_ts, item))

    # Sort chronologically newest-first, breaking timestamp ties by relevance score
    candidates.sort(key=lambda tup: (tup[1], tup[0]), reverse=True)

    chosen = [tup[2] for tup in candidates[:limit]]

    # Attach already-cached article charts synchronously (zero I/O), and warm uncached top analysis items in background.
    uncached_to_enrich: list[dict[str, Any]] = []
    for it in chosen:
        if (
            it.get("source_id") in {"fxstreet", "actionforex", "fxempire", "marketpulse"}
            and it.get("category") == "analysis"
            and not it.get("has_charts")
        ):
            cached_det = _cache_get_article(it["url"])
            if cached_det is not None:
                if cached_det.get("charts"):
                    it["charts"] = cached_det["charts"]
                    it["has_charts"] = True
                if cached_det.get("summary") and not it.get("summary"):
                    it["summary"] = cached_det["summary"]
                if cached_det.get("published_utc"):
                    it["published_utc"] = cached_det["published_utc"]
            elif len(uncached_to_enrich) < 6:
                uncached_to_enrich.append(dict(it))

    if uncached_to_enrich:
        _schedule_background_enrichment(uncached_to_enrich)

    # Cache indexed items so read_news_article can resolve by id or url
    with _CACHE_LOCK:
        for it in chosen:
            _ITEM_INDEX[it["id"]] = it
            _ITEM_INDEX[it["url"]] = it
        while len(_ITEM_INDEX) > ITEM_INDEX_MAX_ITEMS:
            oldest_id = next(iter(_ITEM_INDEX))
            _ITEM_INDEX.pop(oldest_id, None)

    return {
        "ok": True,
        "symbol": _normalize_symbol(symbol) or None,
        "resolved_asset": profile.get("asset_label") or resolved_sym or None,
        "hours": hours,
        "category": norm_category,
        "pair_only": pair_only,
        "query": query or None,
        "fetched_utc": _format_utc(now_ts, date_only=False),
        "total_matched": len(candidates),
        "count": len(chosen),
        "active_sources": [
            *[b["name"] for b in settings["builtins"] if b["enabled"]],
            *[c["name"] for c in enabled_custom],
        ],
        "items": chosen,
        **({"errors": errors} if errors else {}),
    }


async def get_article_detail(*, url: str = "", article_id: str = "") -> dict[str, Any]:
    target_url = url.strip()
    fallback_item: dict[str, Any] | None = None

    with _CACHE_LOCK:
        if article_id and article_id in _ITEM_INDEX:
            fallback_item = dict(_ITEM_INDEX[article_id])
            if not target_url:
                target_url = str(fallback_item.get("url") or "")
        elif target_url and target_url in _ITEM_INDEX:
            fallback_item = dict(_ITEM_INDEX[target_url])

    if not target_url:
        raise ValueError("Article url or valid article_id is required.")

    _validate_public_http_url(target_url)
    return await asyncio.to_thread(_extract_generic_article_detail_sync, target_url, fallback_item)


def _fetch_image_sync(url: str, fallback_url: str = "") -> tuple[bytes, str]:
    now_mono = time.monotonic()
    with _CACHE_LOCK:
        cached = _IMAGE_CACHE.get(url)
        if cached is not None and (now_mono - cached[0]) < IMAGE_CACHE_TTL_SEC:
            return cached[1], cached[2]

    candidates = [url]
    if fallback_url and fallback_url != url:
        candidates.append(fallback_url)

    last_err: Exception | None = None
    for cand in candidates:
        resp = None
        try:
            resp = _safe_requests_get(
                cand,
                headers={
                    "User-Agent": REQUEST_HEADERS["User-Agent"],
                    "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
                },
                timeout=12.0,
                stream=True,
            )
            resp.raise_for_status()
            ct = (resp.headers.get("content-type") or "image/png").split(";", 1)[0].strip().lower()
            if not ct.startswith("image/"):
                raise ValueError(f"Non-image response content-type: {ct}")
            chunks: list[bytes] = []
            total = 0
            for chunk in resp.iter_content(chunk_size=32768):
                if not chunk:
                    continue
                total += len(chunk)
                if total > MAX_IMAGE_BYTES:
                    raise ValueError("Image exceeds maximum allowed size")
                chunks.append(chunk)
            data = b"".join(chunks)
            _cache_put_ttl(_IMAGE_CACHE, url, (time.monotonic(), data, ct), IMAGE_CACHE_TTL_SEC, IMAGE_CACHE_MAX_ITEMS)
            return data, ct
        except Exception as exc:
            last_err = exc
            continue
        finally:
            if resp is not None:
                resp.close()

    raise RuntimeError(f"Failed to fetch image: {last_err}")


async def fetch_news_image(url: str, fallback_url: str = "") -> tuple[bytes, str]:
    return await asyncio.to_thread(_fetch_image_sync, url, fallback_url)


async def test_custom_source(url: str, name: str = "", category: str = "all") -> dict[str, Any]:
    clean_url = _validate_public_http_url(url)
    probe = {
        "id": "probe",
        "name": name.strip() or urlparse(clean_url).netloc or clean_url,
        "url": clean_url,
        "category": category,
        "enabled": True,
    }
    res = await asyncio.to_thread(_fetch_custom_source_sync, probe, True)
    return {
        "ok": len(res.get("items") or []) > 0,
        "count": len(res.get("items") or []),
        "error": res.get("error"),
        "sample_titles": [it["title"] for it in (res.get("items") or [])[:3]],
    }
