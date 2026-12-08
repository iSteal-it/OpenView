from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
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

FEED_CACHE_TTL_SEC = 90.0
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

FXSTREET_PAIR_SLUGS: set[str] = {
    "eurusd",
    "gbpusd",
    "usdjpy",
    "usdchf",
    "usdcad",
    "audusd",
    "nzdusd",
    "eurgbp",
    "eurjpy",
    "eurchf",
    "eurcad",
    "euraud",
    "audjpy",
    "gbpaud",
    "cadjpy",
    "chfjpy",
}

CURRENCY_CODES: set[str] = {
    "USD", "EUR", "GBP", "JPY", "AUD", "NZD", "CAD", "CHF",
    "XAU", "XAG", "BTC", "ETH", "CNY", "CNH", "HKD", "SGD",
    "MXN", "ZAR", "TRY", "SEK", "NOK", "PLN",
}

CURRENCY_ALIASES: dict[str, tuple[str, ...]] = {
    "USD": ("us dollar", "dollar", "greenback", "fed", "fomc", "powell", "nfp", "nonfarm payrolls", "us cpi", "us pce", "treasury", "waller"),
    "EUR": ("euro", "eurozone", "ecb", "lagarde", "eur area"),
    "GBP": ("pound", "sterling", "cable", "boe", "bank of england", "bailey", "uk inflation", "uk gdp"),
    "JPY": ("yen", "boj", "bank of japan", "ueda", "japan"),
    "AUD": ("aussie", "australian dollar", "rba", "australia"),
    "NZD": ("kiwi", "new zealand dollar", "rbnz", "new zealand"),
    "CAD": ("loonie", "canadian dollar", "boc", "bank of canada", "canada"),
    "CHF": ("swiss franc", "franc", "snb", "switzerland"),
    "XAU": ("gold", "bullion", "xau", "precious metal"),
    "XAG": ("silver", "xag"),
    "BTC": ("bitcoin", "btc"),
    "ETH": ("ethereum", "ether", "eth"),
    "XTI": ("crude oil", "wti", "oil"),
    "XBR": ("brent", "brent oil", "brent crude"),
    "USO": ("crude oil", "wti", "oil"),
    "UKO": ("brent", "brent oil", "brent crude"),
}

INSTRUMENT_SPECS: dict[str, dict[str, Any]] = {
    "XAUUSD": {"exact": ("xauusd", "xau/usd", "xau-usd", "gold"), "macro": ("bullion", "fed", "fomc", "nfp", "us dollar", "treasury"), "quote": "USD"},
    "GOLD": {"exact": ("xauusd", "xau/usd", "gold"), "macro": ("bullion", "fed", "fomc", "nfp", "us dollar"), "quote": "USD"},
    "XAGUSD": {"exact": ("xagusd", "xag/usd", "xag-usd", "silver"), "macro": ("precious", "fed", "us dollar"), "quote": "USD"},
    "SILVER": {"exact": ("xagusd", "xag/usd", "silver"), "macro": ("precious", "fed", "us dollar"), "quote": "USD"},
    "USOIL": {"exact": ("crude oil", "wti", "usoil", "xtiusd", "oil"), "macro": ("opec", "energy"), "quote": "USD"},
    "XTIUSD": {"exact": ("crude oil", "wti", "xtiusd", "oil"), "macro": ("opec", "energy"), "quote": "USD"},
    "WTI": {"exact": ("crude oil", "wti", "oil"), "macro": ("opec", "energy"), "quote": "USD"},
    "UKOIL": {"exact": ("brent", "brent oil", "brent crude", "ukoil", "xbrusd"), "macro": ("opec", "crude"), "quote": "USD"},
    "XBRUSD": {"exact": ("brent", "brent oil", "brent crude", "xbrusd"), "macro": ("opec", "crude"), "quote": "USD"},
    "XNGUSD": {"exact": ("natural gas", "natgas", "xngusd"), "macro": ("lng", "energy"), "quote": "USD"},
    "BTCUSD": {"exact": ("btcusd", "btc/usd", "btc-usd", "bitcoin", "btc"), "macro": ("crypto", "etf", "fed"), "quote": "USD"},
    "ETHUSD": {"exact": ("ethusd", "eth/usd", "eth-usd", "ethereum", "eth"), "macro": ("crypto", "defi", "fed"), "quote": "USD"},
    "US500": {"exact": ("us500", "s&p 500", "s&p500", "sp500", "spx"), "macro": ("wall street", "us stocks", "fed", "nfp"), "quote": "USD"},
    "SPX500": {"exact": ("spx500", "s&p 500", "s&p500", "sp500", "spx"), "macro": ("wall street", "us stocks", "fed"), "quote": "USD"},
    "NAS100": {"exact": ("nas100", "nasdaq", "ustec", "ndx"), "macro": ("tech stocks", "wall street", "semiconductor", "nvidia", "fed"), "quote": "USD"},
    "USTEC": {"exact": ("ustec", "nasdaq", "nas100", "ndx"), "macro": ("tech stocks", "wall street", "fed"), "quote": "USD"},
    "US30": {"exact": ("us30", "dow jones", "djia", "dow"), "macro": ("wall street", "us stocks", "fed"), "quote": "USD"},
    "GER40": {"exact": ("ger40", "dax", "dax 40", "germany"), "macro": ("eurozone", "ecb", "european stocks"), "quote": "EUR"},
    "UK100": {"exact": ("uk100", "ftse", "ftse 100"), "macro": ("uk", "boe", "london stocks"), "quote": "GBP"},
    "JPN225": {"exact": ("jpn225", "nikkei", "nikkei 225"), "macro": ("japan", "boj", "yen"), "quote": "JPY"},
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
        # Hostname: resolve and ensure it doesn't point to loopback/private network
        try:
            infos = socket.getaddrinfo(host, None)
            for info in infos:
                addr = info[4][0]
                ip = ipaddress.ip_address(addr.split("%")[0])
                if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
                    raise ValueError("Resolved host points to a private/local IP")
        except socket.gaierror:
            pass
    return url


def _safe_requests_get(
    url: str,
    *,
    headers: dict[str, str],
    timeout: float,
    stream: bool = False,
    max_redirects: int = 5,
) -> requests.Response:
    current_url = _validate_public_http_url(url)
    for _ in range(max_redirects + 1):
        resp = requests.get(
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


def _http_get_text(url: str, *, timeout: float = 12.0, force_refresh: bool = False) -> str:
    now_mono = time.monotonic()
    if not force_refresh:
        with _CACHE_LOCK:
            cached = _FEED_CACHE.get(url)
            if cached is not None and (now_mono - cached[0]) < FEED_CACHE_TTL_SEC:
                return str(cached[1])

    resp = _safe_requests_get(url, headers=REQUEST_HEADERS, timeout=timeout)
    resp.raise_for_status()
    if not resp.encoding or resp.encoding.lower() == "iso-8859-1":
        resp.encoding = resp.apparent_encoding or "utf-8"
    text = resp.text
    with _CACHE_LOCK:
        if len(_FEED_CACHE) >= FEED_CACHE_MAX_ITEMS:
            oldest_key = min(_FEED_CACHE.items(), key=lambda kv: kv[1][0])[0]
            _FEED_CACHE.pop(oldest_key, None)
        _FEED_CACHE[url] = (time.monotonic(), text)
    return text


def _local_tag(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower() if "}" in tag else tag.lower()


def _normalize_symbol(symbol: str) -> str:
    raw = re.sub(r"^rawcharting:", "", (symbol or "").strip(), flags=re.IGNORECASE)
    base = re.sub(r"\.(?:raw|pro|std|ecn|var|fix|zero|mini|micro|cent|[A-Za-z0-9]+)$", "", raw, flags=re.IGNORECASE)
    base = re.sub(r"(?:_i|[#+])$", "", base, flags=re.IGNORECASE)
    if len(base) >= 7 and base[-1] in ("m", "c") and base[:-1].isupper():
        base = base[:-1]
    return re.sub(r"[^A-Za-z0-9]", "", base).upper()


def _extract_pair_tokens(text: str) -> set[str]:
    """Find explicit 6-letter forex/metal pairs mentioned in text/slug (e.g. EURUSD, GBP/USD, eur-usd)."""
    found: set[str] = set()
    up = text.upper()
    for m in re.finditer(r"\b([A-Z]{3})[\s/\-_]?([A-Z]{3})\b", up):
        a, b = m.group(1), m.group(2)
        if a != b and a in CURRENCY_CODES and b in CURRENCY_CODES:
            found.add(f"{a}{b}")
    return found


def _build_symbol_profile(symbol: str) -> dict[str, Any]:
    alnum = _normalize_symbol(symbol)
    if not alnum:
        return {"alnum": "", "exact": [], "macro": [], "base": "", "quote": "", "other_asset_conflict": []}

    spec = INSTRUMENT_SPECS.get(alnum)
    if spec:
        return {
            "alnum": alnum,
            "exact": list(spec["exact"]),
            "macro": list(spec.get("macro", ())),
            "base": alnum[:3],
            "quote": spec.get("quote", ""),
            "is_fx_pair": False,
        }

    if len(alnum) == 6 and alnum[:3] in CURRENCY_CODES and alnum[3:] in CURRENCY_CODES:
        base, quote = alnum[:3], alnum[3:]
        exact = [
            alnum.lower(),
            f"{base.lower()}/{quote.lower()}",
            f"{base.lower()}-{quote.lower()}",
            f"{base.lower()} {quote.lower()}",
        ]
        base_aliases = list(CURRENCY_ALIASES.get(base, (base.lower(),)))
        quote_aliases = list(CURRENCY_ALIASES.get(quote, (quote.lower(),)))
        return {
            "alnum": alnum,
            "exact": exact,
            "base": base,
            "quote": quote,
            "base_aliases": [base.lower(), *base_aliases],
            "quote_aliases": [quote.lower(), *quote_aliases],
            "is_fx_pair": True,
        }

    exact = [alnum.lower()]
    macro: list[str] = []
    for code, aliases in CURRENCY_ALIASES.items():
        if code in alnum:
            exact.append(code.lower())
            macro.extend(aliases)
    return {
        "alnum": alnum,
        "exact": list(dict.fromkeys(exact)),
        "macro": list(dict.fromkeys(macro)),
        "base": "",
        "quote": "",
        "is_fx_pair": False,
    }


def _contains_term(haystack: str, term: str) -> bool:
    t = term.strip().lower()
    if not t:
        return False
    if len(t) <= 3 and t.isalnum():
        return bool(re.search(rf"\b{re.escape(t)}\b", haystack))
    return t in haystack


def _score_item_relevance(
    item: dict[str, Any],
    profile: dict[str, Any],
    query: str,
) -> tuple[int, str]:
    """Score relevance for the selected chart symbol and optional query."""
    title = str(item.get("title") or "")
    summary = str(item.get("summary") or "")
    url = str(item.get("url") or "")
    url_tail = url.rstrip("/").rsplit("/", 1)[-1]
    pair_tag = _normalize_symbol(str(item.get("pair_tag") or ""))
    cats = " ".join(item.get("categories") or [])

    query_tokens = re.findall(r"[A-Za-z0-9/&+-]{2,}", query.lower()) if query else []
    full_haystack = f"{title} {summary} {cats} {url}".lower()
    if query_tokens:
        if not all(_contains_term(full_haystack, qt) for qt in query_tokens):
            return 0, ""

    alnum = profile.get("alnum", "")
    if not alnum:
        return (10 if query_tokens else 1), (query or "Market")

    title_slug_hay = f"{title} {url_tail}".lower()
    title_sum_hay = f"{title} {summary}".lower()

    # Detect explicit pairs in title / article slug / pair_tag
    explicit_pairs = _extract_pair_tokens(f"{title} {url_tail}")
    if pair_tag and len(pair_tag) == 6 and pair_tag[:3] in CURRENCY_CODES and pair_tag[3:] in CURRENCY_CODES:
        explicit_pairs.add(pair_tag)

    # Check if this item explicitly belongs to a DIFFERENT pair (e.g. GBPAUD or USDCAD when EURUSD is selected)
    if profile.get("is_fx_pair"):
        target_pair = alnum
        if target_pair in explicit_pairs or any(_contains_term(title_sum_hay, t) for t in profile["exact"]):
            return 40, f"{profile['base']}/{profile['quote']}"
        if any(_contains_term(url.lower(), t) for t in profile["exact"]) and not explicit_pairs:
            return 35, f"{profile['base']}/{profile['quote']}"

        # Exclude if item explicitly targets another specific pair and doesn't discuss our target pair
        if explicit_pairs and target_pair not in explicit_pairs:
            return 0, ""

        # Check non-FX primary focus conflicts (e.g. Gold/Oil/Equities/Bitcoin headlines shouldn't match EURUSD just because USD/US appears)
        non_fx_primary = (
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
            "pi network",
            "ripple",
            "equities",
            "stocks",
            "wall street",
            "nasdaq",
            "s&p 500",
            "sp500",
            "dow jones",
            "semiconductor",
            "nvidia",
            "ai fears",
        )
        title_low = title.lower()
        if any(_contains_term(title_low, nf) for nf in non_fx_primary):
            non_usd_aliases = (
                profile["quote_aliases"]
                if profile["base"] == "USD"
                else profile["base_aliases"]
            )
            if not any(_contains_term(title_low, a) for a in non_usd_aliases):
                return 0, ""

        # Check constituent currency / central bank relevance
        base_in_title = any(_contains_term(title_low, a) for a in profile["base_aliases"])
        quote_in_title = any(_contains_term(title_low, a) for a in profile["quote_aliases"])
        other_currencies = [
            c for c in ("USD", "EUR", "GBP", "JPY", "AUD", "NZD", "CAD", "CHF")
            if c not in {profile["base"], profile["quote"]}
        ]
        other_in_title = any(
            _contains_term(title_low, ot)
            for oc in other_currencies
            for ot in (oc.lower(), *CURRENCY_ALIASES.get(oc, ()))
        )

        # If the headline explicitly leads with an unrelated currency (e.g. CHF or USD for EURNZD)
        # and neither of our pair's currencies is in the headline, exclude peripheral summary mentions.
        if other_in_title and not base_in_title and not quote_in_title:
            return 0, ""

        base_hits = sum(1 for a in profile["base_aliases"] if _contains_term(title_sum_hay, a))
        quote_hits = sum(1 for a in profile["quote_aliases"] if _contains_term(title_sum_hay, a))
        if base_in_title and quote_in_title:
            return 28, f"{profile['base']} & {profile['quote']}"
        if base_in_title and quote_hits > 0:
            return 24, f"{profile['base']} & {profile['quote']}"
        if quote_in_title and base_hits > 0:
            return 22, f"{profile['base']} & {profile['quote']}"
        if base_in_title:
            return 16, profile["base"]
        if quote_in_title and not other_in_title:
            return 10, profile["quote"]
        return 0, ""

    # Non-FX instruments (Gold, Silver, Oil, Crypto, Indices)
    if any(_contains_term(title_slug_hay, t) for t in profile["exact"]) or any(
        _contains_term(title_sum_hay, t) for t in profile["exact"]
    ):
        return 40, alnum
    if any(_contains_term(url.lower(), t) for t in profile["exact"]) and not explicit_pairs:
        return 30, alnum

    macro_hits = sum(1 for m in profile.get("macro", ()) if _contains_term(title_sum_hay, m))
    if macro_hits > 0 and not explicit_pairs:
        # Don't match generic USD news unless it strongly discusses macro or index drivers
        if macro_hits >= 2 or profile.get("quote") == "USD" and any(
            _contains_term(title.lower(), k) for k in ("fed", "fomc", "nonfarm", "payrolls", "cpi", "pce", "wall street")
        ):
            return 10, f"{alnum} Macro"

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

    with ThreadPoolExecutor(max_workers=8) as pool:
        hub_futures = [pool.submit(fetch_hub, h) for h in ECONOMIES_HUB_PAGES]
        sm_futures = [pool.submit(fetch_sm, pair) for pair in ECONOMIES_SITEMAPS]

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
            "pair_tag": pair_code,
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

    def fetch_pair_page(slug: str) -> list[dict[str, Any]]:
        pair_url = f"https://www.fxstreet.com/currencies/{slug}"
        try:
            pair_html = _http_get_text(pair_url, timeout=12.0, force_refresh=force_refresh)
            return _parse_fxstreet_pair_page(pair_html, alnum)
        except Exception:
            return []

    with ThreadPoolExecutor(max_workers=5) as pool:
        rss_futures = [pool.submit(fetch_rss, entry) for entry in FXSTREET_RSS_FEEDS]
        pair_future = pool.submit(fetch_pair_page, pair_slug) if pair_slug else None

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
    with _CACHE_LOCK:
        _ARTICLE_CACHE[url] = (time.monotonic(), detail)
    return detail


def _extract_generic_article_detail_sync(url: str, fallback_item: dict[str, Any] | None = None) -> dict[str, Any]:
    now_mono = time.monotonic()
    with _CACHE_LOCK:
        cached = _ARTICLE_CACHE.get(url)
        if cached is not None and (now_mono - cached[0]) < ARTICLE_CACHE_TTL_SEC:
            return dict(cached[1])

    base = dict(fallback_item or {})
    if "economies.com" in url.lower():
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

    if "fxstreet.com" in url.lower():
        return _extract_fxstreet_article_detail_sync(url, fallback_item=base)

    # Custom source article detail
    try:
        raw = _http_get_text(url, timeout=10.0, force_refresh=False)
        art_m = re.search(r"<article\b[^>]*>(.*?)</article>", raw, flags=re.DOTALL | re.IGNORECASE)
        body_html = art_m.group(1) if art_m else raw
        paragraphs: list[str] = []
        for p_m in re.finditer(r"<p\b[^>]*>(.*?)</p>", body_html, flags=re.DOTALL | re.IGNORECASE):
            p_txt = _strip_html_text(p_m.group(1), max_len=800)
            if len(p_txt) >= 25:
                paragraphs.append(p_txt)
            if len(paragraphs) >= 14:
                break
        charts = list(base.get("charts") or [])
        seen_urls = {c["url"] for c in charts if isinstance(c, dict) and c.get("url")}
        for img_m in re.finditer(r'<img[^>]+src=["\']([^"\']+)["\'][^>]*>', body_html, flags=re.IGNORECASE):
            src = urljoin(url, html.unescape(img_m.group(1).strip()))
            if src not in seen_urls and ("chart" in src.lower() or "tradingview" in src.lower()):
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
        with _CACHE_LOCK:
            _ARTICLE_CACHE[url] = (time.monotonic(), detail)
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


async def get_news_feed(
    *,
    symbol: str = "EURUSD",
    hours: int = 24,
    category: str = "all",
    pair_only: bool = True,
    query: str = "",
    limit: int = 40,
    force_refresh: bool = False,
) -> dict[str, Any]:
    settings = storage.get_news_settings()
    enabled_builtins = {b["id"] for b in settings["builtins"] if b["enabled"]}
    enabled_custom = [c for c in settings["custom_sources"] if c["enabled"]]

    tasks: list[Any] = []
    if "economies" in enabled_builtins:
        tasks.append(asyncio.to_thread(_fetch_economies_sync, force_refresh))
    if "fxstreet" in enabled_builtins:
        tasks.append(asyncio.to_thread(_fetch_fxstreet_sync, symbol if pair_only else "", force_refresh))
    for src in enabled_custom:
        tasks.append(asyncio.to_thread(_fetch_custom_source_sync, src, force_refresh))

    source_results = await asyncio.gather(*tasks) if tasks else []

    now_ts = time.time()
    today_utc = datetime.fromtimestamp(now_ts, tz=timezone.utc).strftime("%Y-%m-%d")
    cutoff_ts = now_ts - (hours * 3600.0)
    norm_category = category.strip().lower() if category else "all"
    profile = _build_symbol_profile(symbol if pair_only else "")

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

    # Proactively extract charts for top FXStreet analysis items (fast concurrent + 15m cached)
    fxs_to_enrich = [
        it for it in chosen
        if it.get("source_id") == "fxstreet" and it.get("category") == "analysis" and not it.get("has_charts")
    ][:6]
    if fxs_to_enrich:
        enriched = await asyncio.gather(
            *(asyncio.to_thread(_extract_fxstreet_article_detail_sync, it["url"], it) for it in fxs_to_enrich),
            return_exceptions=True,
        )
        for it, det in zip(fxs_to_enrich, enriched):
            if isinstance(det, dict) and not det.get("fetch_error"):
                if det.get("charts"):
                    it["charts"] = det["charts"]
                    it["has_charts"] = True
                if det.get("summary") and not it.get("summary"):
                    it["summary"] = det["summary"]
                if det.get("published_utc"):
                    it["published_utc"] = det["published_utc"]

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
            with _CACHE_LOCK:
                if len(_IMAGE_CACHE) >= IMAGE_CACHE_MAX_ITEMS:
                    oldest_key = min(_IMAGE_CACHE.items(), key=lambda kv: kv[1][0])[0]
                    _IMAGE_CACHE.pop(oldest_key, None)
                _IMAGE_CACHE[url] = (time.monotonic(), data, ct)
            return data, ct
        except Exception as exc:
            last_err = exc
            continue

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
