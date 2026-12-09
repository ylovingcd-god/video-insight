"""Start the local service with Windows subprocess support."""
from __future__ import annotations

import argparse
import asyncio
import logging
from logging.handlers import RotatingFileHandler
import shutil
import sys

import uvicorn

import config


def main():
    parser = argparse.ArgumentParser(description='Video Insight local server')
    parser.add_argument('--port', type=int, default=8000)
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
    server = uvicorn.Server(server_config)
    for name in ('uvicorn', 'uvicorn.access', 'main', 'whisper_component'):
        logging.getLogger(name).addHandler(handler)
    print(f'Open http://127.0.0.1:{args.port} in your browser. Press Ctrl+C to stop.', flush=True)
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
