from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import shutil
import threading
import time
import zipfile
from pathlib import Path
from typing import Any
from urllib.parse import urljoin, urlparse

import requests

from config import (
    DATA_DIR,
    ROOT_DIR,
    UPDATES_DIR,
    ensure_data_dirs,
    load_config,
    load_version_info,
)

logger = logging.getLogger("rawcharting.updater")

DOWNLOAD_ZIP_PATH = UPDATES_DIR / "download.zip"
STAGING_DIR = UPDATES_DIR / "staging"
PENDING_DIR = UPDATES_DIR / "pending"
PENDING_MANIFEST_FILE = UPDATES_DIR / "pending_manifest.json"
RESTART_FLAG_FILE = UPDATES_DIR / ".restart_requested"
REQS_HASH_FILE = UPDATES_DIR / ".reqs_sha256"
PKG_LOCK_HASH_FILE = UPDATES_DIR / ".pkg_lock_sha256"

MAX_UPDATE_ZIP_BYTES = 250 * 1024 * 1024
GITHUB_API_HEADERS = {
    "Accept": "application/vnd.github+json",
    "User-Agent": "RawCharting-Updater/1.0",
}
ALLOWED_DOWNLOAD_HOSTS = {
    "github.com",
    "api.github.com",
    "codeload.github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
}
PROTECTED_TOP_NAMES = {
    "data",
    "config.json",
    ".git",
    ".env",
    ".venv",
    "release",
}
_PLACEHOLDER_REPOS = {
    "",
    "owner/rawcharting",
    "owner/repo",
    "username/rawcharting",
    "your-username/rawcharting",
    "your_username/rawcharting",
    "example/rawcharting",
}


def parse_semver(raw: str) -> tuple[int, ...]:
    cleaned = str(raw or "").strip().lstrip("vV")
    m = re.match(r"^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?", cleaned)
    if not m:
        return (0, 0, 0)
    parts = [int(g) for g in m.groups() if g is not None]
    while len(parts) < 3:
        parts.append(0)
    return tuple(parts)


def normalize_version_str(raw: str) -> str:
    cleaned = str(raw or "").strip().lstrip("vV")
    return cleaned or "0.0.0"


def is_newer_version(candidate: str, current: str) -> bool:
    return parse_semver(candidate) > parse_semver(current)


def resolve_github_repo() -> str:
    cfg = load_config()
    ver = load_version_info()
    raw = (
        os.environ.get("RAWCHARTING_GITHUB_REPO")
        or cfg.get("github_repo")
        or ver.get("github_repo")
        or ""
    )
    repo = str(raw).strip().strip("/")
    if repo.lower() in _PLACEHOLDER_REPOS:
        return ""
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo):
        return ""
    return repo


def _is_allowed_github_url(url: str) -> bool:
    parsed = urlparse(url)
    if parsed.scheme.lower() != "https":
        return False
    host = (parsed.hostname or "").lower()
    return host in ALLOWED_DOWNLOAD_HOSTS or host.endswith(".githubusercontent.com")


def _safe_github_get(
    url: str,
    *,
    headers: dict[str, str],
    timeout: float | tuple[float, float] = (5.0, 10.0),
    stream: bool = False,
    max_redirects: int = 5,
) -> requests.Response:
    cur = url
    for _ in range(max_redirects + 1):
        if not _is_allowed_github_url(cur):
            raise ValueError(f"Blocked non-GitHub update URL: {cur}")
        resp = requests.get(
            cur,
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
            cur = urljoin(cur, location.strip())
            continue
        return resp
    raise ValueError("Too many redirects while fetching GitHub update")


def _file_sha256(path: Path) -> str:
    if not path.is_file():
        return ""
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _pick_release_download(release: dict[str, Any]) -> str:
    assets = release.get("assets") or []
    zip_assets = [
        a for a in assets
        if isinstance(a, dict)
        and str(a.get("name") or "").lower().endswith(".zip")
        and str(a.get("browser_download_url") or "").startswith("https://")
    ]
    if zip_assets:
        preferred = sorted(
            zip_assets,
            key=lambda a: (
                0 if "rawcharting" in str(a.get("name") or "").lower() else 1,
                0 if "win" in str(a.get("name") or "").lower() else 1,
                len(str(a.get("name") or "")),
            ),
        )
        return str(preferred[0]["browser_download_url"])
    return str(release.get("zipball_url") or "")


def _safe_extract_zip(zip_path: Path, dest_dir: Path) -> Path:
    if dest_dir.exists():
        shutil.rmtree(dest_dir, ignore_errors=True)
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest_resolved = dest_dir.resolve()

    with zipfile.ZipFile(zip_path, "r") as zf:
        bad_member = zf.testzip()
        if bad_member is not None:
            raise ValueError(f"Corrupted update archive entry: {bad_member}")
        for info in zf.infolist():
            member = info.filename.replace("\\", "/")
            if not member or member.startswith("/") or ":" in member.split("/")[0]:
                raise ValueError(f"Unsafe path in update archive: {info.filename}")
            target = (dest_resolved / member).resolve()
            if target != dest_resolved and dest_resolved not in target.parents:
                raise ValueError(f"Path traversal blocked in update archive: {info.filename}")
            if info.is_dir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(info, "r") as src, target.open("wb") as dst:
                    shutil.copyfileobj(src, dst)

    # GitHub zipballs wrap files inside a single `<owner>-<repo>-<sha>/` folder.
    children = [p for p in dest_resolved.iterdir() if p.name != "__MACOSX"]
    if len(children) == 1 and children[0].is_dir():
        inner = children[0]
        if (inner / "backend" / "main.py").is_file() or (inner / "version.json").is_file():
            return inner
    return dest_resolved


def _read_pending_manifest() -> dict[str, Any] | None:
    if not PENDING_MANIFEST_FILE.is_file() or not PENDING_DIR.is_dir():
        return None
    try:
        data = json.loads(PENDING_MANIFEST_FILE.read_text(encoding="utf-8"))
        if isinstance(data, dict) and data.get("version"):
            return data
    except Exception:
        return None
    return None


def _is_protected_rel_path(rel_parts: tuple[str, ...]) -> bool:
    if not rel_parts:
        return True
    first = rel_parts[0].lower()
    if first in PROTECTED_TOP_NAMES or first.startswith(".env"):
        return True
    if first == "backend" and len(rel_parts) >= 2 and rel_parts[1].lower() in {".venv", "__pycache__"}:
        return True
    if first == "frontend" and len(rel_parts) >= 2 and rel_parts[1].lower() == "node_modules":
        return True
    if any(part.lower() == "__pycache__" for part in rel_parts):
        return True
    return False


def _sync_clean_subdir(src_dir: Path, dst_dir: Path, *, skip_names: set[str] | None = None) -> None:
    skip = {s.lower() for s in (skip_names or set())}
    if dst_dir.exists():
        for item in list(dst_dir.iterdir()):
            if item.name.lower() in skip:
                continue
            if item.is_dir():
                shutil.rmtree(item, ignore_errors=True)
            else:
                item.unlink(missing_ok=True)
    dst_dir.mkdir(parents=True, exist_ok=True)
    for item in src_dir.iterdir():
        if item.name.lower() in skip:
            continue
        target = dst_dir / item.name
        if item.is_dir():
            shutil.copytree(item, target, dirs_exist_ok=True)
        else:
            shutil.copy2(item, target)


def apply_pending_update(root_dir: Path = ROOT_DIR) -> dict[str, Any] | None:
    """Apply a staged update from `data/updates/pending/` while preserving all user data & local config."""
    ensure_data_dirs()
    manifest = _read_pending_manifest()
    if manifest is None:
        return None

    target_version = str(manifest.get("version") or "")
    current_version = str(load_version_info().get("version") or "0.0.0")

    # Wait: if current version is already >= pending version and pending wasn't forced, clean stale staging.
    if target_version and not is_newer_version(target_version, current_version):
        shutil.rmtree(PENDING_DIR, ignore_errors=True)
        PENDING_MANIFEST_FILE.unlink(missing_ok=True)
        return None

    if not (PENDING_DIR / "backend" / "main.py").is_file():
        shutil.rmtree(PENDING_DIR, ignore_errors=True)
        PENDING_MANIFEST_FILE.unlink(missing_ok=True)
        return None

    prev_reqs_hash = _file_sha256(root_dir / "backend" / "requirements.txt")
    prev_lock_hash = _file_sha256(root_dir / "frontend" / "package-lock.json")

    # Clean code subdirectories where file renames can leave stale files, preserving .venv / node_modules.
    if (PENDING_DIR / "backend").is_dir():
        backend_dst = root_dir / "backend"
        backend_dst.mkdir(parents=True, exist_ok=True)
        for existing in list(backend_dst.glob("*.py")):
            existing.unlink(missing_ok=True)

    if (PENDING_DIR / "frontend" / "src").is_dir():
        _sync_clean_subdir(PENDING_DIR / "frontend" / "src", root_dir / "frontend" / "src")

    has_prebuilt_dist = (PENDING_DIR / "frontend" / "dist" / "index.html").is_file()
    if has_prebuilt_dist:
        _sync_clean_subdir(PENDING_DIR / "frontend" / "dist", root_dir / "frontend" / "dist")

    for src_path in PENDING_DIR.rglob("*"):
        if not src_path.is_file():
            continue
        rel = src_path.relative_to(PENDING_DIR)
        if _is_protected_rel_path(rel.parts):
            continue
        rel_lower = rel.as_posix().lower()
        if rel_lower.startswith("frontend/src/") or rel_lower.startswith("frontend/dist/"):
            continue

        dst_path = root_dir / rel
        dst_path.parent.mkdir(parents=True, exist_ok=True)

        # Skip overwriting .bat wrappers if identical (avoids unnecessary locks if cmd.exe opened them).
        if dst_path.suffix.lower() == ".bat" and dst_path.is_file():
            try:
                if dst_path.read_bytes() == src_path.read_bytes():
                    continue
            except Exception:
                pass
        try:
            shutil.copy2(src_path, dst_path)
        except PermissionError:
            if dst_path.suffix.lower() == ".bat":
                logger.warning("Skipped locked batch file during update: %s", dst_path)
            else:
                raise

    new_reqs_hash = _file_sha256(root_dir / "backend" / "requirements.txt")
    new_lock_hash = _file_sha256(root_dir / "frontend" / "package-lock.json")

    shutil.rmtree(PENDING_DIR, ignore_errors=True)
    shutil.rmtree(STAGING_DIR, ignore_errors=True)
    DOWNLOAD_ZIP_PATH.unlink(missing_ok=True)
    PENDING_MANIFEST_FILE.unlink(missing_ok=True)
    RESTART_FLAG_FILE.unlink(missing_ok=True)

    return {
        "updated_to": target_version,
        "has_prebuilt_dist": has_prebuilt_dist,
        "requirements_changed": bool(new_reqs_hash and new_reqs_hash != prev_reqs_hash),
        "package_lock_changed": bool(new_lock_hash and new_lock_hash != prev_lock_hash),
    }


def record_dependency_hashes(root_dir: Path = ROOT_DIR) -> None:
    ensure_data_dirs()
    reqs_hash = _file_sha256(root_dir / "backend" / "requirements.txt")
    if reqs_hash:
        REQS_HASH_FILE.write_text(reqs_hash, encoding="utf-8")
    lock_hash = _file_sha256(root_dir / "frontend" / "package-lock.json")
    if lock_hash:
        PKG_LOCK_HASH_FILE.write_text(lock_hash, encoding="utf-8")


class UpdateManager:
    """Checks GitHub once on launch, downloads available updates, and stages them for next launch."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._launch_started = False
        self._task: asyncio.Task[None] | None = None
        ver = load_version_info()
        repo = resolve_github_repo()
        self._state: dict[str, Any] = {
            "current_version": normalize_version_str(str(ver.get("version") or "1.0.0")),
            "github_repo": repo,
            "configured": bool(repo),
            "checked": False,
            "status": "not_configured" if not repo else "idle",
            "update_available": False,
            "latest_version": normalize_version_str(str(ver.get("version") or "1.0.0")),
            "release_name": "",
            "release_notes": "",
            "release_url": "",
            "published_at": "",
            "download_progress": 0,
            "error": None,
            "clickable": False,
            "restart_required": False,
        }
        self._hydrate_existing_pending()

    def _hydrate_existing_pending(self) -> None:
        pending = _read_pending_manifest()
        if not pending:
            return
        pending_ver = normalize_version_str(str(pending.get("version") or ""))
        if is_newer_version(pending_ver, self._state["current_version"]):
            self._state.update({
                "checked": True,
                "status": "ready",
                "update_available": True,
                "latest_version": pending_ver,
                "release_name": str(pending.get("release_name") or f"v{pending_ver}"),
                "release_notes": str(pending.get("release_notes") or ""),
                "release_url": str(pending.get("release_url") or ""),
                "published_at": str(pending.get("published_at") or ""),
                "download_progress": 100,
                "error": None,
                "clickable": True,
                "restart_required": True,
            })

    def get_status(self) -> dict[str, Any]:
        with self._lock:
            return dict(self._state)

    def _update_state(self, **patch: Any) -> None:
        with self._lock:
            self._state.update(patch)

    async def start_launch_check(self) -> None:
        with self._lock:
            if self._launch_started:
                return
            self._launch_started = True
        cfg = load_config()
        if cfg.get("check_updates_on_launch", True) is False:
            self._update_state(
                checked=True,
                status="up_to_date",
                update_available=False,
                clickable=False,
                error=None,
            )
            return
        self._task = asyncio.create_task(self.check_and_download_once())

    async def check_and_download_once(self) -> None:
        repo = resolve_github_repo()
        ver_info = load_version_info()
        current_ver = normalize_version_str(str(ver_info.get("version") or "1.0.0"))
        if not repo:
            self._update_state(
                current_version=current_ver,
                github_repo="",
                configured=False,
                checked=True,
                status="not_configured",
                update_available=False,
                clickable=False,
                error=None,
            )
            return

        # If an update is already staged from this session/prior launch, keep ready state.
        pending = _read_pending_manifest()
        if pending and is_newer_version(str(pending.get("version") or ""), current_ver):
            self._hydrate_existing_pending()
            return

        self._update_state(
            current_version=current_ver,
            github_repo=repo,
            configured=True,
            status="checking",
            error=None,
        )
        try:
            await asyncio.to_thread(self._check_and_download_sync, repo, current_ver)
        except Exception as exc:
            logger.warning("GitHub update task failed: %s", exc)
            self._update_state(
                checked=True,
                status="error",
                update_available=False,
                clickable=False,
                error=str(exc),
            )
        finally:
            with self._lock:
                if self._state.get("status") in {"idle", "checking"}:
                    self._state.update({
                        "checked": True,
                        "status": "error",
                        "update_available": False,
                        "clickable": False,
                        "error": self._state.get("error") or "Update check did not complete.",
                    })

    def _fetch_latest_github_info_sync(self, repo: str) -> dict[str, Any] | None:
        rel_url = f"https://api.github.com/repos/{repo}/releases/latest"
        resp = _safe_github_get(rel_url, headers=GITHUB_API_HEADERS, timeout=(5.0, 10.0))
        if resp.status_code == 200:
            data = resp.json()
            tag = str(data.get("tag_name") or "").strip()
            if tag:
                return {
                    "version": normalize_version_str(tag),
                    "release_name": str(data.get("name") or tag),
                    "release_notes": str(data.get("body") or "").strip(),
                    "release_url": str(data.get("html_url") or f"https://github.com/{repo}/releases"),
                    "published_at": str(data.get("published_at") or ""),
                    "download_url": _pick_release_download(data),
                }
        elif resp.status_code != 404:
            resp.raise_for_status()

        # Fallback: check repository tags if no formal GitHub Release has been published yet.
        tags_url = f"https://api.github.com/repos/{repo}/tags?per_page=5"
        t_resp = _safe_github_get(tags_url, headers=GITHUB_API_HEADERS, timeout=(5.0, 10.0))
        if t_resp.status_code == 200:
            tags = t_resp.json() or []
            best: dict[str, Any] | None = None
            for t in tags:
                if not isinstance(t, dict):
                    continue
                t_name = str(t.get("name") or "").strip()
                if not t_name:
                    continue
                ver = normalize_version_str(t_name)
                if best is None or parse_semver(ver) > parse_semver(best["version"]):
                    best = {
                        "version": ver,
                        "release_name": t_name,
                        "release_notes": "",
                        "release_url": f"https://github.com/{repo}/releases/tag/{t_name}",
                        "published_at": "",
                        "download_url": str(t.get("zipball_url") or ""),
                    }
            return best
        if t_resp.status_code != 404:
            t_resp.raise_for_status()
        return None

    def _check_and_download_sync(self, repo: str, current_ver: str) -> None:
        try:
            latest = self._fetch_latest_github_info_sync(repo)
        except Exception as exc:
            logger.warning("GitHub update check failed: %s", exc)
            self._update_state(
                checked=True,
                status="error",
                update_available=False,
                clickable=False,
                error=str(exc),
            )
            return

        if not latest or not is_newer_version(latest["version"], current_ver):
            self._update_state(
                checked=True,
                status="up_to_date",
                update_available=False,
                latest_version=latest["version"] if latest else current_ver,
                release_name=latest["release_name"] if latest else "",
                release_url=latest["release_url"] if latest else "",
                clickable=False,
                error=None,
            )
            return

        download_url = str(latest.get("download_url") or "")
        self._update_state(
            checked=True,
            status="downloading" if download_url else "error",
            update_available=True,
            latest_version=latest["version"],
            release_name=latest["release_name"],
            release_notes=latest["release_notes"],
            release_url=latest["release_url"],
            published_at=latest["published_at"],
            download_progress=0,
            clickable=True,
            restart_required=False,
            error=None if download_url else "No downloadable package found in GitHub release.",
        )
        if not download_url:
            return

        self._download_and_stage_sync(download_url, latest)

    def _download_and_stage_sync(self, download_url: str, meta: dict[str, Any]) -> None:
        ensure_data_dirs()
        tmp_zip = DOWNLOAD_ZIP_PATH.with_suffix(".zip.tmp")
        try:
            resp = _safe_github_get(
                download_url,
                headers={"User-Agent": GITHUB_API_HEADERS["User-Agent"]},
                timeout=(8.0, 30.0),
                stream=True,
            )
            try:
                resp.raise_for_status()
                total_len = int(resp.headers.get("content-length") or 0)
                received = 0
                last_pct = -1
                with tmp_zip.open("wb") as out_f:
                    for chunk in resp.iter_content(chunk_size=65536):
                        if not chunk:
                            continue
                        received += len(chunk)
                        if received > MAX_UPDATE_ZIP_BYTES:
                            raise ValueError("Update archive exceeds 250 MB safety limit.")
                        out_f.write(chunk)
                        if total_len > 0:
                            pct = min(99, int((received * 100) / total_len))
                            if pct != last_pct:
                                last_pct = pct
                                self._update_state(download_progress=pct)
            finally:
                resp.close()

            if DOWNLOAD_ZIP_PATH.exists():
                DOWNLOAD_ZIP_PATH.unlink()
            tmp_zip.replace(DOWNLOAD_ZIP_PATH)

            extracted_root = _safe_extract_zip(DOWNLOAD_ZIP_PATH, STAGING_DIR)
            if not (extracted_root / "backend" / "main.py").is_file():
                raise ValueError("Downloaded archive is missing RawCharting backend files.")

            if PENDING_DIR.exists():
                shutil.rmtree(PENDING_DIR, ignore_errors=True)
            shutil.move(str(extracted_root), str(PENDING_DIR))
            shutil.rmtree(STAGING_DIR, ignore_errors=True)
            DOWNLOAD_ZIP_PATH.unlink(missing_ok=True)

            manifest = {
                "version": meta["version"],
                "release_name": meta.get("release_name", ""),
                "release_notes": meta.get("release_notes", ""),
                "release_url": meta.get("release_url", ""),
                "published_at": meta.get("published_at", ""),
                "staged_at": int(time.time()),
            }
            PENDING_MANIFEST_FILE.write_text(json.dumps(manifest, indent=2), encoding="utf-8")

            self._update_state(
                status="ready",
                download_progress=100,
                restart_required=True,
                clickable=True,
                error=None,
            )
            logger.info("Downloaded and staged RawCharting v%s for next launch.", meta["version"])
        except Exception as exc:
            tmp_zip.unlink(missing_ok=True)
            logger.warning("Failed to download/stage update: %s", exc)
            self._update_state(
                status="error",
                clickable=True,
                restart_required=False,
                error=f"Download failed: {exc}",
            )

    async def retry_download(self) -> dict[str, Any]:
        with self._lock:
            avail = self._state.get("update_available")
            status = self._state.get("status")
        if avail and status == "error":
            await self.check_and_download_once()
        return self.get_status()
