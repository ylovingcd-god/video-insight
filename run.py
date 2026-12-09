"""Start the local service with Windows subprocess support."""
from __future__ import annotations

import argparse
import asyncio
import logging
from logging.handlers import RotatingFileHandler
import shutil
import socket
import sys
from threading import Thread
import webbrowser

import uvicorn

import config


def _open_browser(url: str) -> None:
    try:
        if webbrowser.open_new_tab(url):
            return
    except (OSError, webbrowser.Error):
        pass
    print(f'Could not open the default browser. Open {url} manually.', flush=True)


class LocalServer(uvicorn.Server):
    def __init__(self, server_config: uvicorn.Config, *, open_browser: bool):
        super().__init__(server_config)
        self.open_browser = open_browser

    async def startup(self, sockets: list[socket.socket] | None = None) -> None:
        await super().startup(sockets=sockets)
        if not self.started or self.should_exit:
            return
        port = self.servers[0].sockets[0].getsockname()[1]
        url = f'http://127.0.0.1:{port}/'
        print(f'Open {url} in your browser. Press Ctrl+C to stop.', flush=True)
        if self.open_browser:
            Thread(target=_open_browser, args=(url,), daemon=True).start()


def main():
    parser = argparse.ArgumentParser(description='Video Insight local server')
    parser.add_argument('--port', type=int, default=8000)
    parser.add_argument('--open-browser', action='store_true', help='Open the workbench in the default browser')
    args = parser.parse_args()
    for tool in ('ffmpeg', 'ffprobe'):
        if not shutil.which(tool):
            parser.error(f'{tool} is not on PATH. Install ffmpeg and reopen the terminal.')
    logs = config.DATA_DIR / 'logs'
    try:
        logs.mkdir(parents=True, exist_ok=True)
        handler = RotatingFileHandler(logs / 'server.log', maxBytes=5_000_000,
                                      backupCount=3, encoding='utf-8')
    except OSError:
        parser.error('Cannot write the data directory. Set VTOMD_DATA_DIR to a writable directory.')
    handler.setFormatter(logging.Formatter('%(asctime)s %(levelname)s %(message)s'))
    server_config = uvicorn.Config('main:app', host='127.0.0.1', port=args.port,
                                   loop='asyncio', log_level='info')
    server = LocalServer(server_config, open_browser=args.open_browser)
    for name in ('uvicorn', 'uvicorn.access', 'main', 'whisper_component'):
        logging.getLogger(name).addHandler(handler)
    # Explicit Proactor loop is needed for asyncio's ffmpeg subprocesses on Windows.
    if sys.platform == 'win32':
        loop = asyncio.ProactorEventLoop()
        asyncio.set_event_loop(loop)
        try:
            loop.run_until_complete(server.serve())
        finally:
            loop.run_until_complete(loop.shutdown_asyncgens())
            loop.run_until_complete(loop.shutdown_default_executor())
            loop.close()
            asyncio.set_event_loop(None)
    else:
        asyncio.run(server.serve())


if __name__ == '__main__':
    main()
