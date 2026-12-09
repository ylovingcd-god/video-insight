"""On-demand, verified Whisper weights for the local transcription engine."""
from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import shutil
import subprocess
import tempfile
from functools import lru_cache
from pathlib import Path

import httpx

import config

NAME = "Whisper large-v3-turbo Q5_0"
FILENAME = "ggml-large-v3-turbo-q5_0.bin"
SIZE = 574_041_195
SHA256 = "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2"
_REVISION = "5359861c739e955e79d9a303bcbc70fb988958b1"
_ARTIFACT = f"ggerganov/whisper.cpp/resolve/{_REVISION}/{FILENAME}"
DOWNLOAD_URLS = (f"https://huggingface.co/{_ARTIFACT}", f"https://hf-mirror.com/{_ARTIFACT}")
_BLOCK = 256 * 1024
_LOG = logging.getLogger(__name__)


class DownloadError(RuntimeError):
    pass


def _model_path() -> Path:
    return config.DATA_DIR / "components" / "whisper" / FILENAME


@lru_cache(maxsize=4)
def _verified(path: Path, signature: tuple, sha256: str) -> bool:
    digest = hashlib.sha256()
    with path.open("rb") as file:
        while block := file.read(4 * 1024 * 1024):
            digest.update(block)
    return digest.hexdigest() == sha256


def installed_path() -> Path | None:
    """Verify newly observed files once without rereading weights on each status check."""
    path = _model_path()
    try:
        if not path.is_file():
            return None
        info = path.stat()
        if info.st_size == SIZE and _verified(path, (info.st_ino, info.st_mtime_ns, info.st_ctime_ns), SHA256):
            return path
    except OSError:
        pass
    return None


@lru_cache(maxsize=4)
def _has_filter(executable: str, signature: tuple) -> bool:
    result = subprocess.run([executable, "-hide_banner", "-filters"], capture_output=True, timeout=5,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    return result.returncode == 0 and any(row.split()[1:2] == [b"whisper"] for row in result.stdout.splitlines())


def runtime_ready() -> bool:
    executable = shutil.which("ffmpeg")
    if executable is None:
        return False
    try:
        info = Path(executable).stat()
        return _has_filter(executable, (info.st_size, info.st_mtime_ns))
    except (OSError, subprocess.SubprocessError):
        return False


async def require_ready() -> Path:
    if not await asyncio.to_thread(runtime_ready):
        raise DownloadError("本地 Whisper 需要含 whisper 滤镜的 FFmpeg，请更新 FFmpeg 并重启工作台。")
    path = await asyncio.to_thread(installed_path)
    if path is None:
        raise DownloadError("请在设置的语音转写区域先下载 Whisper 组件。")
    return path


async def _https_only(request: httpx.Request) -> None:
    if request.url.scheme != "https":
        raise DownloadError("模型下载地址未使用 HTTPS。")


class WhisperDownload:
    """One download at a time in the local server. Publish only verified weights."""

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._task: asyncio.Task | None = None
        self.state = "missing"
        self.received = 0
        self.error = ""

    async def status(self) -> dict:
        runtime, path = await asyncio.gather(asyncio.to_thread(runtime_ready), asyncio.to_thread(installed_path))
        state = self.state
        if self._task is not None and not self._task.done():
            state = "downloading"
        elif path is not None:
            state = "installed"
        elif state in ("installed", "missing") and _model_path().exists():
            state = "corrupt"
        elif state == "installed":
            state = "missing"
        return {"name": NAME, "status": state, "runtime_ready": runtime, "size_bytes": SIZE,
                "downloaded_bytes": SIZE if state == "installed" else self.received if state == "downloading" else 0,
                "error": self.error if state == "failed" else ""}

    async def start(self) -> None:
        async with self._lock:
            if (self._task is not None and not self._task.done()) or await asyncio.to_thread(installed_path):
                return
            self.state, self.received, self.error = "downloading", 0, ""
            self._task = asyncio.create_task(self._install(), name="download-whisper")

    async def cancel(self) -> None:
        async with self._lock:
            if self._task is not None and not self._task.done():
                self._task.cancel()
                await asyncio.gather(self._task, return_exceptions=True)
                self.state, self.received, self.error = "cancelled", 0, ""

    async def _install(self) -> None:
        path = _model_path()
        temp = None
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            if shutil.disk_usage(path.parent).free < SIZE + 8 * 1024 * 1024:
                raise DownloadError("可用磁盘空间不足，请预留至少 600 MB。")
            with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".whisper-", suffix=".part", delete=False) as file:
                temp = Path(file.name)
            async with httpx.AsyncClient(timeout=httpx.Timeout(30.0, connect=8.0), follow_redirects=True,
                                         max_redirects=8, headers={"Accept-Encoding": "identity"},
                                         event_hooks={"request": [_https_only]}) as client:
                await asyncio.wait_for(self._download(client, temp), timeout=7200)
            os.replace(temp, path)
            self.state = "installed"
        except DownloadError as exc:
            self.state, self.error = "failed", str(exc)
        except (asyncio.TimeoutError, httpx.HTTPError):
            self.state, self.error = "failed", "模型下载超时或连接中断，请检查网络或代理后重试。"
        except OSError:
            self.state, self.error = "failed", "无法保存模型，请检查数据目录权限和可用磁盘空间。"
        except Exception as exc:
            _LOG.error("Whisper download failed: %s", type(exc).__name__)
            self.state, self.error = "failed", "模型下载失败，请稍后重试。"
        finally:
            if temp is not None:
                try:
                    temp.unlink(missing_ok=True)
                except OSError:
                    _LOG.warning("Could not remove a temporary Whisper download")

    async def _download(self, client: httpx.AsyncClient, temp: Path) -> None:
        last_error = "模型下载失败，请检查网络或代理后重试。"
        for url in DOWNLOAD_URLS:
            self.received = 0
            try:
                await self._copy(client, url, temp)
            except DownloadError as exc:
                last_error = str(exc)
            except httpx.HTTPStatusError as exc:
                _LOG.warning("Whisper download from %s returned HTTP %s", httpx.URL(url).host, exc.response.status_code)
                last_error = f"模型下载服务返回 HTTP {exc.response.status_code}，请稍后重试。"
            except httpx.HTTPError as exc:
                _LOG.warning("Whisper download from %s stopped after %d bytes (%s)",
                             httpx.URL(url).host, self.received, type(exc).__name__)
                continue
            else:
                return
        raise DownloadError(last_error)

    async def _copy(self, client: httpx.AsyncClient, url: str, temp: Path) -> None:
        digest = hashlib.sha256()
        async with client.stream("GET", url) as response:
            response.raise_for_status()
            length = response.headers.get("Content-Length")
            if (response.status_code != 200 or response.headers.get("Content-Encoding", "identity") != "identity"
                    or length is not None and (not length.isascii() or not length.isdecimal() or int(length) != SIZE)):
                raise DownloadError("下载返回的文件大小或格式不符，请重试。")
            with temp.open("wb") as out:
                async for block in response.aiter_bytes(chunk_size=_BLOCK):
                    if self.received + len(block) > SIZE:
                        raise DownloadError("下载返回的文件大小不符，请重试。")
                    out.write(block)
                    digest.update(block)
                    self.received += len(block)
                if self.received != SIZE or digest.hexdigest() != SHA256:
                    raise DownloadError("模型文件校验失败，请重新下载。")
                out.flush()
                os.fsync(out.fileno())


whisper = WhisperDownload()
