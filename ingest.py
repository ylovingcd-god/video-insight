"""视频解析流水线：抽帧 -> 分段 -> 语音转写 -> 逐段视觉打标 -> 全片概览 -> 落盘缓存。

设计目标：一个视频只解析一次，结果存成 manifest.json；
之后无论换多少次提示词，都直接读档案回答，不再重复解码视频。
"""
from __future__ import annotations

import asyncio
import json
import math
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import config
import llm
import store
from whisper_component import DownloadError, require_ready

# Windows: ffmpeg/ffprobe are spawned per segment (frame extraction and audio
# slicing), so without this every call flashes a console window. Harmless
# (no-op) on other platforms.
_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0) if sys.platform == "win32" else 0


class IngestError(RuntimeError):
    pass


# ---------- 媒体探查 ----------

async def _run(cmd: list[str], timeout: float = 1800, *, cwd: Path | None = None) -> tuple[int, bytes, bytes]:
    proc = await asyncio.create_subprocess_exec(
        *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        creationflags=_NO_WINDOW, cwd=cwd,
    )
    try:
        out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except (asyncio.TimeoutError, asyncio.CancelledError) as exc:
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        await proc.communicate()
        if isinstance(exc, asyncio.TimeoutError):
            raise IngestError(f"命令超时：{cmd[0]}") from None
        raise
    return proc.returncode or 0, out, err


async def probe(path: Path) -> dict:
    code, out, err = await _run(
        ["ffprobe", "-v", "error", "-protocol_whitelist", "file", "-print_format", "json",
         "-show_format", "-show_streams", str(path)]
    )
    if code != 0:
        raise IngestError("无法读取视频信息：" + err.decode("utf-8", "ignore")[:300])
    info = json.loads(out.decode("utf-8", "ignore") or "{}")
    fmt = info.get("format") or {}
    streams = info.get("streams") or []
    v = next((s for s in streams if s.get("codec_type") == "video"
              and not (s.get("disposition") or {}).get("attached_pic")), None)
    a = next((s for s in streams if s.get("codec_type") == "audio"), None)
    if not v:
        raise IngestError("文件里没有视频轨道")
    duration = 0.0
    for candidate in (fmt.get("duration"), v.get("duration")):
        try:
            duration = float(candidate)
        except (TypeError, ValueError, OverflowError):
            continue
        if math.isfinite(duration) and duration > 0:
            break
    else:
        raise IngestError("无法获取视频时长")
    return {
        "duration": duration,
        "width": int(v.get("width") or 0),
        "height": int(v.get("height") or 0),
        "has_audio": a is not None,
        "size": int(fmt.get("size") or 0),
        "media": {"format": fmt.get("format_name"), "video": v.get("codec_name"),
                  "pixel_format": v.get("pix_fmt"), "audio": a.get("codec_name") if a else ""},
    }


def playable_media_type(src: Path, media: dict) -> str | None:
    formats = (media.get("format") or "").split(",")
    video, audio = media.get("video"), media.get("audio")
    if (src.suffix in (".mp4", ".m4v") and "mp4" in formats and video == "h264"
            and media.get("pixel_format") == "yuv420p" and audio in ("", "aac", "mp3")):
        return "video/mp4"
    if (src.suffix == ".webm" and "webm" in formats and video in ("vp8", "vp9", "av1")
            and audio in ("", "opus", "vorbis")):
        return "video/webm"
    return None


async def make_playback_file(src: Path, out: Path, info: dict, *, force: bool = False) -> None:
    media = info["media"]
    video_copy = not force and media.get("video") == "h264" and media.get("pixel_format") == "yuv420p"
    audio_copy = not force and media.get("audio") == "aac"
    video = ["-c:v", "copy"] if video_copy else [
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p", "-threads", "4",
        "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2",
    ]
    audio = ["-c:a", "copy"] if audio_copy else ["-c:a", "aac", "-ac", "2", "-b:a", "128k"]
    code, _, _ = await _run([
        "ffmpeg", "-y", "-nostdin", "-v", "error", "-protocol_whitelist", "file", "-i", str(src),
        "-map", "0:V:0", "-map", "0:a:0?", *video, *audio, "-movflags", "+faststart", str(out),
    ], timeout=max(1800, info["duration"] * 4 + 600))
    if code or not out.is_file() or not out.stat().st_size:
        raise IngestError("无法生成浏览器播放文件，请检查源视频、FFmpeg 和剩余空间")


# ---------- 分段策略 ----------

def build_plan(duration: float, s: dict) -> dict:
    """Keep the configured sampling rate and align segments to at most six samples."""
    if duration <= 60:
        target_chunk = 10.0
    elif duration <= 180:
        target_chunk = 15.0
    elif duration <= 600:
        target_chunk = 30.0
    elif duration <= 1800:
        target_chunk = 45.0
    elif duration <= 3600:
        target_chunk = 60.0
    else:
        target_chunk = 120.0

    interval = s.get("frame_interval_seconds", config.DEFAULTS["frame_interval_seconds"])
    count = s.get("frames_per_interval", config.DEFAULTS["frames_per_interval"])
    fps = count / interval
    # Use whole sampling intervals: sparse settings still give every segment a frame,
    # while high rates can require segments shorter than one second.
    per_chunk = max(1, min(6, math.floor(target_chunk * fps + 1e-9)))
    chunk = per_chunk / fps
    n = max(1, _sample_index(duration, 1 / chunk))
    return {
        "chunk": chunk,
        "fps": fps,
        "per_chunk": per_chunk,
        "segments": n,
        "frames": max(1, _sample_index(duration, fps)),
    }


def _sample_index(timestamp: float, fps: float) -> int:
    """First sample at or after a boundary, correcting floating point roundoff."""
    position = timestamp * fps
    nearest = round(position)
    if math.isclose(position, nearest, rel_tol=0, abs_tol=1e-9):
        position = nearest
    return math.ceil(position)


def pick_frames(frame_files: list[Path], fps: float, start: float, end: float,
                limit: int | None = None) -> list[Path]:
    """Return every sample in [start, end); legacy limit no longer drops frames."""
    first = max(0, _sample_index(start, fps))
    last = min(len(frame_files), _sample_index(end, fps))
    return frame_files[first:last]


# ---------- 媒体处理 ----------

async def extract_frames(src: Path, out_dir: Path, fps: float, s: dict) -> list[Path]:
    out_dir.mkdir(parents=True, exist_ok=True)
    side = s["image_max_side"]
    vf = (f"fps={fps:.17g}:start_time=0:round=up,"
          f"scale=w={side}:h={side}:force_original_aspect_ratio=decrease")
    # Only publish this extraction's files. A previous, denser run may have left
    # higher-numbered JPEGs in out_dir; those must never enter the new manifest.
    with tempfile.TemporaryDirectory(prefix=".extract-", dir=out_dir) as temporary:
        staging = Path(temporary)
        code, _, err = await _run([
            "ffmpeg", "-y", "-v", "error", "-protocol_whitelist", "file", "-i", str(src),
            "-vf", vf, "-q:v", str(s["image_quality"]), str(staging / "f%05d.jpg"),
        ])
        if code != 0:
            raise IngestError("抽帧失败：" + err.decode("utf-8", "ignore")[:300])
        frames = []
        for extracted in sorted(staging.glob("f*.jpg"), key=lambda path: int(path.stem[1:])):
            destination = out_dir / extracted.name
            os.replace(extracted, destination)
            frames.append(destination)
        return frames


async def extract_audio(src: Path, dst: Path) -> Path | None:
    code, _, _ = await _run([
        "ffmpeg", "-y", "-v", "error", "-protocol_whitelist", "file", "-i", str(src),
        "-vn", "-ac", "1", "-ar", "16000", "-b:a", "32k", str(dst),
    ])
    return dst if code == 0 and dst.exists() and dst.stat().st_size > 1024 else None


async def slice_audio(audio: Path, start: float, dur: float, dst: Path) -> Path | None:
    code, _, _ = await _run([
        "ffmpeg", "-y", "-v", "error", "-ss", f"{start:.3f}", "-t", f"{dur:.3f}",
        "-i", str(audio), "-c", "copy", str(dst),
    ])
    return dst if code == 0 and dst.exists() and dst.stat().st_size > 512 else None


# ---------- 本地语音转写 ----------

_LOCAL_ASR_LOCK = asyncio.Lock()


def _assign_local_transcript(output: bytes, chunk: float, count: int) -> list[str]:
    sentences: list[list[str]] = [[] for _ in range(count)]
    try:
        for line in output.decode("utf-8-sig").splitlines():
            if not line.strip():
                continue
            sentence = json.loads(line)
            midpoint = (float(sentence["start"]) + float(sentence["end"])) / 2000
            segment = min(count - 1, max(0, int(midpoint / chunk)))
            text = sentence["text"].strip()
            if text:
                sentences[segment].append(text)
    except (AttributeError, KeyError, TypeError, ValueError, OverflowError) as exc:
        raise IngestError("本地 Whisper 返回了无法读取的转写结果") from exc
    return [" ".join(parts) for parts in sentences]


async def transcribe_local(src: Path, language: str, duration: float, chunk: float, count: int) -> list[str]:
    try:
        model = await require_ready()
    except DownloadError as exc:
        raise IngestError(str(exc)) from None
    language = (language or "auto").strip().lower() or "auto"
    if not language.isascii() or not language.isalpha() or len(language) > 4:
        raise IngestError("本地 Whisper 转写语言请留空，或使用 zh、en 等语言代码")
    audio_filter = (f"whisper=model={model.name}:language={language}:queue=30:use_gpu=0:"
                    r"format=json:destination='pipe\:1'")
    async with _LOCAL_ASR_LOCK:
        code, output, error = await _run([
            "ffmpeg", "-v", "error", "-nostdin", "-protocol_whitelist", "file", "-i", str(src.resolve()), "-map", "0:a:0",
            "-af", audio_filter, "-f", "null", "-",
        ], timeout=max(1800, duration * 3 + 600), cwd=model.parent)
    if code != 0:
        if b"No such filter" in error or b"Filter not found" in error:
            raise IngestError("本机 FFmpeg 未启用 whisper 滤镜，请使用支持该滤镜的版本")
        raise IngestError("本地 Whisper 无法完成转写，请检查语言代码、模型权重和可用内存")
    return _assign_local_transcript(output, chunk, count)


# ---------- 提示词 ----------

SEG_SYSTEM = "你是严谨的视频内容记录员，只记录事实，不做评价和推测。"

def seg_prompt(start: float, end: float, n_frames: int, transcript: str) -> str:
    ts = f"{int(start)//60:02d}:{int(start)%60:02d}-{int(end)//60:02d}:{int(end)%60:02d}"
    lines = [
        f"这是一段视频的 {n_frames} 张关键帧（按时间顺序，覆盖 {ts}）。",
    ]
    if transcript:
        lines.append(f"该段语音转写：\n{transcript}")
    else:
        lines.append("该段没有语音转写，仅依据画面记录。")
    lines += [
        "",
        "请按下面四行格式输出：",
        "画面：（客观描述场景、人物、动作、物体；有变化就按顺序说）",
        "文字：（画面上的标题、字幕、PPT、代码、界面文字，原样抄录关键内容；没有写“无”）",
        "要点：（用一句话说清这一段在讲什么）",
        "解说：（写给正在看到这个时刻的观众。用 1–3 句讲清正在演示的步骤、例子或概念，保留关键信息。缺少依据时只描述能确认的内容）",
        "",
        "要求：依据帧和转写，不推测、不评价、不总结全片。保留人名、数字、专有名词。总长不超过 350 字。",
    ]
    return "\n".join(lines)


OVERVIEW_SYSTEM = "你是一名视频内容分析编辑，擅长把零散片段整理成结构清晰的档案目录。"

def overview_prompt(title: str, duration: float, segs: list[dict]) -> str:
    dur = f"{int(duration)//60} 分 {int(duration)%60} 秒"
    body = "\n".join(
        f"[{int(s['start'])//60:02d}:{int(s['start'])%60:02d}] {s.get('visual','')} {s.get('gist','')}"
        for s in segs
    )
    return (
        f"视频标题：{title}\n总时长：{dur}\n\n各片段记录：\n{body}\n\n"
        "请输出全片概览，严格按以下四行格式，不要多余内容：\n"
        "主旨：（一句话说清这个视频在讲什么）\n"
        "结构：（按时间顺序 3-8 个大阶段，用「；」分隔，每项写成 时间-内容）\n"
        "实体：（出现的人物、产品、机构、核心概念，逗号分隔）\n"
        "可追问：（这个视频还能回答哪些具体问题，列 4-6 条，用「；」分隔）"
    )


def overview_messages(title: str, duration: float, segments: list[dict], settings: dict) -> tuple[list[dict], int]:
    limit = config.token_limit(settings, "summary", "input")
    count = len(segments)
    while True:
        if count == len(segments):
            sample = segments
        elif count == 1:
            sample = [segments[len(segments) // 2]]
        else:
            sample = [segments[round(i * (len(segments) - 1) / (count - 1))] for i in range(count)]
        messages = [{"role": "system", "content": OVERVIEW_SYSTEM},
                    {"role": "user", "content": overview_prompt(title, duration, sample)}]
        if count <= 1 or llm.estimate_input_tokens(messages, settings) <= limit:
            return messages, count
        count = max(1, count // 2)


def parse_seg(text: str) -> dict:
    out = {"visual": "", "screen_text": "", "gist": "", "explanation": ""}
    for raw in (text or "").splitlines():
        line = raw.strip().lstrip("-•*# ").strip()
        if not line:
            continue
        for key, label in (("visual", "画面"), ("screen_text", "文字"), ("gist", "要点"),
                           ("explanation", "解说")):
            if line.startswith(label):
                val = line[len(label):].strip("*：: ")
                if val and val not in ("无", "（无）", "None"):
                    out[key] = val
                break
        else:
            out["visual"] = (out["visual"] + " " + line).strip()
    if not out["visual"] and not out["gist"]:
        out["visual"] = (text or "").strip()[:400]
    return out


def parse_overview(text: str) -> tuple[str, list[str], list[str], list[str]]:
    ov, outline, entities, followups = "", [], [], []
    for raw in (text or "").splitlines():
        line = raw.strip().lstrip("-•* ").strip()
        if not line:
            continue
        if line.startswith("主旨"):
            ov = line[2:].lstrip("：: ").strip()
        elif line.startswith("结构"):
            body = line[2:].lstrip("：: ").strip()
            outline = [x.strip() for x in body.replace("\n", "；").split("；") if x.strip()]
        elif line.startswith("实体"):
            body = line[2:].lstrip("：: ").strip()
            entities = [x.strip() for x in body.replace("、", ",").split(",") if x.strip()]
        elif line.startswith("可追问"):
            body = line[3:].lstrip("：: ").strip()
            followups = [x.strip() for x in body.split("；") if x.strip()]
    if not ov:
        ov = (text or "").strip()[:600]
    return ov, outline, entities, followups


# ---------- 主流程 ----------

async def run(vid: str, src: Path, title: str, *, output_dir: Path | None = None) -> dict | None:
    """Analyze a video. A staged run leaves publication to the caller."""
    s = config.load()
    t0 = time.time()
    vdir = output_dir if output_dir is not None else store.video_dir(vid)
    audio_path = vdir / "audio.mp3"
    try:
        try:
            vision = llm.check_profile(s, "vision")
        except (llm.LLMError, ValueError) as exc:
            raise IngestError(str(exc)) from None
        asr = config.profile(s, "asr")
        store.update_meta(vid, status="parsing", progress=2, stage="读取视频信息")
        info = await probe(src)
        duration = info["duration"]
        plan = build_plan(duration, s)
        media_meta = {"duration": duration, "width": info["width"], "height": info["height"],
                      "has_audio": info["has_audio"], "media": info.get("media", {}), "plan": plan}
        progress = {} if output_dir is not None else media_meta
        store.update_meta(
            vid, status="parsing", progress=6,
            stage=f"规划：{plan['segments']} 段 / 约 {plan['frames']} 帧", **progress,
        )

        frames_dir = vdir / "frames"
        store.update_meta(vid, progress=10, stage="抽帧中")
        frames = await extract_frames(src, frames_dir, plan["fps"], s)
        if not frames:
            raise IngestError("没有抽到任何画面，可能是纯音频或损坏文件")

        chunk = plan["chunk"]
        n = plan["segments"]
        audio: Path | None = None
        backend = s.get("asr_backend", "off")
        wants_local = bool(info["has_audio"] and backend == "whisper-local")
        wants_asr = bool(info["has_audio"] and backend == "cloud" and asr["model"])
        local_transcripts: list[str] = []
        local_warning = ""
        if wants_local:
            store.update_meta(vid, progress=16, stage="本地 Whisper 转写中")
            try:
                local_transcripts = await transcribe_local(src, s.get("asr_language") or "", duration, chunk, n)
            except IngestError as exc:
                local_warning = str(exc)
        elif wants_asr:
            store.update_meta(vid, progress=16, stage="提取音轨")
            try:
                audio = await extract_audio(src, audio_path)
            except IngestError:
                audio = None
        sem = asyncio.Semaphore(max(1, int(s["chunk_concurrency"])))
        done = 0
        last_progress = 16 if wants_asr or wants_local else 10
        vision_errors: list[str] = []
        asr_failures = 0
        asr_reason = ""
        asr_stopped = False

        async def handle(i: int) -> dict:
            nonlocal done, last_progress, asr_failures, asr_reason, asr_stopped
            start, end = i * chunk, min(duration, (i + 1) * chunk)
            async with sem:
                picked = pick_frames(frames, plan["fps"], start, end)
                transcript = local_transcripts[i] if local_transcripts else ""
                if audio and asr_stopped:
                    asr_failures += 1
                elif audio:
                    seg_audio = vdir / f"a{i:05d}.mp3"
                    try:
                        sliced = await slice_audio(audio, start, end - start, seg_audio)
                        if asr_stopped:
                            asr_failures += 1
                        elif sliced:
                            language = s.get("asr_language") or ""
                            profile_args = {"settings": s} if "models" in s else {}
                            transcript = await llm.transcribe(seg_audio, asr["model"], language, **profile_args)
                        else:
                            asr_failures += 1
                            asr_reason = asr_reason or "无法切出有效音频"
                    except llm.ASRError as exc:
                        asr_failures += 1
                        if exc.stop or not asr_reason:
                            asr_reason = str(exc)
                        asr_stopped |= exc.stop
                    except (llm.LLMError, IngestError):
                        asr_failures += 1
                        asr_reason = asr_reason or "音频切片或转写请求未完成"
                    finally:
                        seg_audio.unlink(missing_ok=True)

                content: list[dict] = [{"type": "text", "text": seg_prompt(start, end, len(picked), transcript)}]
                for f in picked:
                    content.append(llm.image_part(f, s["image_max_side"]))

                text = ""
                try:
                    text = await llm.chat(
                        [{"role": "system", "content": SEG_SYSTEM}, {"role": "user", "content": content}],
                        model=vision["model"], role="vision", settings=s,
                        temperature=0.2, timeout=240,
                    )
                except llm.LLMError as e:
                    vision_errors.append(str(e))

            parsed = parse_seg(text)
            done += 1
            pct = 20 + int(65 * done / n)
            if pct != last_progress or done == n:
                store.update_meta(vid, progress=pct, stage=f"解析片段 {done}/{n}")
                last_progress = pct
            return {
                "index": i, "start": round(start, 2), "end": round(end, 2),
                "frames": [f.name for f in picked], "transcript": transcript, **parsed,
            }

        pending = [asyncio.create_task(handle(i)) for i in range(n)]
        try:
            segments = await asyncio.gather(*pending)
        except BaseException:
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
            raise
        if len(vision_errors) == n:
            raise IngestError(f"所有片段的视觉解析失败：{vision_errors[0][:300]}")
        warnings = []
        if vision_errors:
            warnings.append(f"{len(vision_errors)}/{n} 段视觉解析失败（{vision_errors[0][:300]}）")
        if local_warning:
            warnings.append(f"本地语音转写失败（{local_warning}）")
        elif info["has_audio"] and backend == "cloud" and not asr["model"]:
            warnings.append("云端转写未填写模型 ID，未生成语音转写")
        elif wants_asr and not audio:
            warnings.append("音轨提取失败，未生成语音转写")
        elif asr_failures:
            warnings.append(f"{asr_failures}/{n} 段语音转写失败（{asr_reason}）")

        # 全片概览
        store.update_meta(vid, progress=88, stage="生成全片概览")
        overview, outline, entities, followups = "", [], [], []
        try:
            messages, used = overview_messages(title, duration, segments, s)
            ov_text = await llm.chat(messages, role="summary", settings=s, temperature=0.3, timeout=300)
            overview, outline, entities, followups = parse_overview(ov_text)
            if used < len(segments):
                warnings.append(f"受概览输入上限限制，全片概览均匀选取了 {used}/{len(segments)} 段")
        except llm.LLMError as exc:
            warnings.append(f"全片概览生成失败（{str(exc)[:300]}）")
        warning = "；".join(warnings)

        manifest = {
            "video_id": vid,
            "title": title,
            "duration": round(duration, 2),
            "created": time.time(),
            "plan": plan,
            "overview": overview,
            "outline": outline,
            "entities": entities,
            "followups": followups,
            "warning": warning,
            "transcript_full": "\n".join(
                f"[{int(x['start'])//60:02d}:{int(x['start'])%60:02d}] {x['transcript']}"
                for x in segments if x.get("transcript")
            ),
            "segments": segments,
            "stats": {
                "segments": len(segments),
                "frames_used": sum(len(x["frames"]) for x in segments),
                "frames_total": len(frames),
                "elapsed_sec": round(time.time() - t0, 1),
            },
        }
        store.write_json(vdir / "manifest.json", manifest)
        ready = {**media_meta, "status": "ready", "progress": 100, "stage": "解析完成",
                 "finished": time.time(), "stats": manifest["stats"], "warning": warning,
                 "error": None}
        if output_dir is None:
            store.update_meta(vid, **ready)
        return ready
    except Exception as e:
        if output_dir is not None:
            raise
        store.update_meta(vid, status="failed", stage="解析失败", error=str(e)[:800],
                          finished=time.time())
        return None
    finally:
        audio_path.unlink(missing_ok=True)
