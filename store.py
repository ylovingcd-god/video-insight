"""Atomic local video archives and lightweight bilingual BM25 retrieval."""
from __future__ import annotations

import json
import math
import os
import re
import shutil
import tempfile
import threading
import time
import uuid
from collections import Counter
from pathlib import Path

from config import DATA_DIR

_LOCK = threading.RLock()
_ACTIVE_CHAT_TURNS: set[tuple[str, str]] = set()
_CHAT_PENDING = {"pending", "streaming"}
_CHAT_STATUSES = _CHAT_PENDING | {"completed", "interrupted", "error", "truncated"}
_LEGACY_OUTPUT_LIMIT = "回答达到模型输出长度上限，内容未生成完整"
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}\Z")
_RESERVED = {"con", "prn", "aux", "nul", *(f"com{i}" for i in range(1, 10)),
             *(f"lpt{i}" for i in range(1, 10))}
FULL_MAX_SEGMENTS = 40
FULL_MAX_CHARS = 24_000
RETRIEVE_TOP_K = 10


def _root() -> Path:
    base = DATA_DIR.resolve()
    root = (base / "videos").resolve()
    if root.parent != base:
        raise ValueError("Video storage must stay inside DATA_DIR")
    return root


def _video_path(vid: str) -> Path:
    if not isinstance(vid, str) or not _ID.fullmatch(vid) or vid.lower() in _RESERVED:
        raise ValueError("Invalid video id")
    root = _root()
    candidate = root / vid
    # Resolve existing links/junctions before any file access, including deletion.
    if candidate.is_symlink() or candidate.resolve().parent != root:
        raise ValueError("Video path escapes storage")
    return candidate


def video_dir(vid: str) -> Path:
    path = _video_path(vid)
    path.mkdir(parents=True, exist_ok=True)
    return path


def manifest_path(vid: str) -> Path:
    return _video_path(vid) / "manifest.json"


def write_json(path: str | Path, value) -> None:
    """Replace JSON atomically; failed serialization preserves the previous file."""
    path = Path(path)
    with _LOCK:
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                             prefix="." + path.name + "-", suffix=".tmp",
                                             delete=False) as out:
                temporary = Path(out.name)
                json.dump(value, out, ensure_ascii=False, indent=2, allow_nan=False)
                out.write("\n")
                out.flush()
                os.fsync(out.fileno())
            os.replace(temporary, path)
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)


def _read_json(path: Path) -> dict | None:
    try:
        value = json.loads(path.read_text(encoding="utf-8-sig"))
    except (FileNotFoundError, json.JSONDecodeError, UnicodeError):
        return None
    return value if isinstance(value, dict) else None


def read_meta(vid: str) -> dict | None:
    return _read_json(_video_path(vid) / "meta.json")


def write_meta(vid: str, meta: dict) -> None:
    if not isinstance(meta, dict):
        raise ValueError("Video metadata must be an object")
    write_json(_video_path(vid) / "meta.json", {**meta, "id": vid})


def update_meta(vid: str, **changes) -> dict:
    with _LOCK:
        meta = read_meta(vid) or {"id": vid, "created": time.time()}
        meta.update(changes)
        meta["id"] = vid
        write_meta(vid, meta)
        return meta


def read_manifest(vid: str) -> dict | None:
    return _read_json(manifest_path(vid))


def list_videos() -> list[dict]:
    root = _root()
    if not root.exists():
        return []
    result = []
    for child in root.iterdir():
        if not child.is_dir():
            continue
        try:
            meta = read_meta(child.name)
        except (ValueError, OSError):
            continue
        if meta is not None:
            result.append({**meta, "id": child.name})
    return sorted(result, key=lambda item: _number(item.get("created")), reverse=True)


class ChatConflict(ValueError):
    pass


_ANY_HEAD = object()


def _chat_path(vid: str) -> Path:
    path = _video_path(vid)
    if not path.is_dir() or read_meta(vid) is None:
        raise FileNotFoundError("Video does not exist")
    return path / "conversations.json"


def _read_chat_file(path: Path) -> dict | None:
    try:
        payload = json.loads(path.read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        return None
    except (ValueError, UnicodeError) as exc:
        raise OSError("Chat history cannot be read") from exc
    if (not isinstance(payload, dict) or not isinstance(payload.get("turns"), list)
            or any(not isinstance(turn, dict) or not isinstance(turn.get("id"), str)
                   for turn in payload["turns"])):
        raise OSError("Chat history is invalid")
    return payload


def _read_conversations(vid: str, path: Path) -> dict:
    data = _read_chat_file(path)
    if data is None:
        # Import on first write. Leave the original chat file usable by older builds.
        legacy = _read_chat_file(path.with_name("chat.json")) or {"turns": []}
        turns = []
        parent = None
        for turn in legacy["turns"]:
            turns.append({**turn, "branch_id": "main", "parent_id": parent})
            parent = turn["id"]
        data = {"version": 1, "turns": turns, "branches": [{
            "id": "main", "name": "主会话", "fork_turn_id": None, "head_id": parent,
            "created": turns[0].get("created", 0) if turns else 0,
            "updated": turns[-1].get("updated", 0) if turns else 0,
        }]}
    branches = data.get("branches")
    if (data.get("version") != 1 or not isinstance(branches, list)
            or any(not isinstance(branch, dict) or not isinstance(branch.get("id"), str)
                   for branch in branches)
            or not any(not branch.get("archived_at") for branch in branches)):
        raise OSError("Chat branches are invalid")
    for turn in data["turns"]:
        if (turn.get("status") in _CHAT_PENDING
                and (vid, turn["id"]) not in _ACTIVE_CHAT_TURNS):
            turn["status"] = "interrupted"
        elif turn.get("status") == "error" and turn.get("error") == _LEGACY_OUTPUT_LIMIT:
            turn["status"] = "truncated"
    return data


def _find_branch(data: dict, branch_id: str) -> dict:
    for branch in data["branches"]:
        if branch["id"] == branch_id:
            return branch
    raise FileNotFoundError("Chat branch does not exist")


def read_conversations(vid: str) -> dict:
    with _LOCK:
        return _read_conversations(vid, _chat_path(vid))


def read_chat(vid: str) -> list[dict]:
    return read_conversations(vid)["turns"]


def _walk_turns(by_id: dict, cursor: str | None, visited: set) -> list[dict]:
    turns = []
    seen = set()
    while cursor is not None:
        if not isinstance(cursor, str) or cursor in seen or cursor not in by_id:
            raise OSError("Chat branch ancestry is invalid")
        if cursor in visited:
            break
        seen.add(cursor)
        turn = by_id[cursor]
        turns.append(turn)
        cursor = turn.get("parent_id")
    visited.update(seen)
    return turns


def branch_history(vid: str, branch_id: str | None) -> tuple[dict, list[dict]]:
    with _LOCK:
        data = _read_conversations(vid, _chat_path(vid))
        if branch_id is None:
            active = [branch for branch in data["branches"] if not branch.get("archived_at")]
            branch = next((branch for branch in active if branch["id"] == "main"), active[0])
        else:
            branch = _find_branch(data, branch_id)
        by_id = {turn["id"]: turn for turn in data["turns"]}
        return branch, _walk_turns(by_id, branch.get("head_id"), set())[::-1]


def _new_branch(data: dict, parent_id: str | None, name: str) -> dict:
    now = time.time()
    branch = {"id": uuid.uuid4().hex, "name": name, "fork_turn_id": parent_id,
              "head_id": parent_id, "created": now, "updated": now}
    data["branches"].append(branch)
    return branch


def create_chat_branch(vid: str, parent_turn_id: str | None, name: str = "") -> dict:
    with _LOCK:
        path = _chat_path(vid)
        data = _read_conversations(vid, path)
        if parent_turn_id is not None:
            parent = next((turn for turn in data["turns"] if turn["id"] == parent_turn_id), None)
            if parent is None:
                raise FileNotFoundError("Chat turn does not exist")
            if parent.get("status") != "completed":
                raise ChatConflict("请从已经完成的回答创建分支")
        branch = _new_branch(data, parent_turn_id, name.strip() or f"分支 {len(data['branches'])}")
        write_json(path, data)
        return branch


def rename_chat_branch(vid: str, branch_id: str, name: str) -> dict:
    with _LOCK:
        path = _chat_path(vid)
        data = _read_conversations(vid, path)
        branch = _find_branch(data, branch_id)
        branch.update(name=name, updated=time.time())
        write_json(path, data)
        return branch


def set_chat_branch_archived(vid: str, branch_id: str, archived: bool) -> dict:
    with _LOCK:
        path = _chat_path(vid)
        data = _read_conversations(vid, path)
        branch = _find_branch(data, branch_id)
        if bool(branch.get("archived_at")) == archived:
            return branch
        if archived:
            _writable_head(data, branch)
            branch["archived_at"] = time.time()
            if all(other.get("archived_at") for other in data["branches"]):
                _new_branch(data, None, "新会话")
        else:
            branch.pop("archived_at", None)
        branch["updated"] = time.time()
        write_json(path, data)
        return branch


def delete_archived_chat_branch(vid: str, branch_id: str) -> None:
    with _LOCK:
        path = _chat_path(vid)
        data = _read_conversations(vid, path)
        branch = _find_branch(data, branch_id)
        if not branch.get("archived_at"):
            raise ChatConflict("请先归档该分支，再删除")
        remaining = [other for other in data["branches"] if other["id"] != branch_id]
        by_id = {turn["id"]: turn for turn in data["turns"]}
        reachable = set()
        for other in remaining:
            _walk_turns(by_id, other.get("head_id"), reachable)
        data["branches"] = remaining
        data["turns"] = [turn for turn in data["turns"] if turn["id"] in reachable]
        write_json(path, data)


def list_archived_chat_branches() -> tuple[list[dict], int]:
    archived = []
    unavailable = 0
    for video in list_videos():
        vid = video["id"]
        try:
            with _LOCK:
                path = _chat_path(vid)
                if not path.exists():
                    continue
                branches = _read_conversations(vid, path)["branches"]
        except FileNotFoundError:
            continue
        except (OSError, ValueError):
            unavailable += 1
            continue
        archived.extend({"id": branch["id"], "name": branch["name"],
                         "archived_at": branch["archived_at"], "video_id": vid,
                         "video_title": video.get("title") or vid}
                        for branch in branches if branch.get("archived_at"))
    return sorted(archived, key=lambda branch: branch["archived_at"], reverse=True), unavailable


def _writable_head(data: dict, branch: dict, expected_head_id=_ANY_HEAD) -> dict | None:
    if branch.get("archived_at"):
        raise ChatConflict("此分支已归档，请先在设置中恢复")
    head = branch.get("head_id")
    if expected_head_id is not _ANY_HEAD and head != expected_head_id:
        raise ChatConflict("此分支有新消息，请刷新后重试")
    head_turn = next((turn for turn in data["turns"] if turn["id"] == head), None)
    if head is not None and head_turn is None:
        raise OSError("Chat branch head is invalid")
    if head_turn is not None and head_turn.get("status") in _CHAT_PENDING:
        raise ChatConflict("此分支正在生成回答，请等待或停止后再操作")
    return head_turn


def _append_turn(data: dict, branch: dict, question: str, meta: list[dict], at: float | None) -> dict:
    now = time.time()
    turn = {"id": uuid.uuid4().hex, "branch_id": branch["id"], "parent_id": branch.get("head_id"),
            "question": question, "answer": "", "status": "streaming", "error": None,
            "meta": meta, "at": at, "created": now, "updated": now}
    data["turns"].append(turn)
    branch.update(head_id=turn["id"], updated=now)
    return turn


def append_chat_turn(vid: str, question: str, meta: list[dict], *, branch_id: str = "main",
                     expected_head_id=_ANY_HEAD, at: float | None = None) -> dict:
    """Add the next turn only if the branch still has the expected history."""
    with _LOCK:
        path = _chat_path(vid)
        data = _read_conversations(vid, path)
        branch = _find_branch(data, branch_id)
        _writable_head(data, branch, expected_head_id)
        turn = _append_turn(data, branch, question, meta, at)
        write_json(path, data)
        _ACTIVE_CHAT_TURNS.add((vid, turn["id"]))
        return turn


def edit_chat_turn(vid: str, branch_id: str, turn_id: str, question: str, meta: list[dict], *,
                   at: float | None = None) -> tuple[dict, dict]:
    """Save a new branch and the revised question together, sharing the prior turns."""
    with _LOCK:
        path = _chat_path(vid)
        data = _read_conversations(vid, path)
        source = _find_branch(data, branch_id)
        original = _writable_head(data, source, turn_id)
        branch = _new_branch(data, original.get("parent_id"), f"编辑问题 · {question[:24]}")
        turn = _append_turn(data, branch, question, meta, at)
        write_json(path, data)
        _ACTIVE_CHAT_TURNS.add((vid, turn["id"]))
        return branch, turn


def resume_chat_turn(vid: str, branch_id: str, turn_id: str, expected_updated: float | None) -> None:
    """Reserve a partial answer for one continuation while keeping its existing text."""
    with _LOCK:
        path = _chat_path(vid)
        data = _read_conversations(vid, path)
        branch = _find_branch(data, branch_id)
        if branch.get("archived_at"):
            raise ChatConflict("此分支已归档，请先在设置中恢复")
        if branch.get("head_id") != turn_id:
            raise ChatConflict("只能继续当前分支的最后一条回答")
        turn = next((turn for turn in data["turns"] if turn["id"] == turn_id), None)
        if turn is None:
            raise FileNotFoundError("Chat turn does not exist")
        if (turn.get("status") not in ("truncated", "interrupted") or not (turn.get("answer") or "").strip()
                or turn["branch_id"] != branch_id or turn.get("updated") != expected_updated):
            raise ChatConflict("回答状态已变化，请刷新会话后重试")
        now = time.time()
        turn.update(status="streaming", error=None, updated=now)
        branch["updated"] = now
        write_json(path, data)
        _ACTIVE_CHAT_TURNS.add((vid, turn_id))


def update_chat_turn(vid: str, turn_id: str, *, answer: str, status: str,
                     error: str | None = None) -> dict:
    if status not in _CHAT_STATUSES:
        raise ValueError("Invalid chat status")
    with _LOCK:
        try:
            path = _chat_path(vid)
            data = _read_conversations(vid, path)
            for turn in data["turns"]:
                if turn["id"] == turn_id:
                    now = time.time()
                    turn.update(answer=answer, status=status, error=error, updated=now)
                    _find_branch(data, turn["branch_id"])["updated"] = now
                    write_json(path, data)
                    return turn
            raise FileNotFoundError("Chat turn does not exist")
        finally:
            if status not in _CHAT_PENDING:
                _ACTIVE_CHAT_TURNS.discard((vid, turn_id))


def delete_video(vid: str) -> None:
    with _LOCK:
        path = _video_path(vid)
        if path.exists():
            shutil.rmtree(path)
        _ACTIVE_CHAT_TURNS.difference_update(
            entry for entry in list(_ACTIVE_CHAT_TURNS) if entry[0] == vid)


def _number(value) -> float:
    try:
        value = float(value)
        return value if math.isfinite(value) else 0.0
    except (TypeError, ValueError, OverflowError):
        return 0.0


def _text(value) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "；".join(_text(item) for item in value)
    if isinstance(value, dict):
        return json.dumps(value, ensure_ascii=False)
    return str(value)


def _timestamp(value) -> str:
    seconds = max(0, int(_number(value)))
    return f"{seconds // 60:02d}:{seconds % 60:02d}"


def _segment_text(segment: dict) -> str:
    lines = [f"[{_timestamp(segment.get('start'))}-{_timestamp(segment.get('end'))}]"]
    for key, label in (("visual", "画面"), ("screen_text", "文字"),
                       ("gist", "要点"), ("explanation", "解说"), ("transcript", "语音")):
        if segment.get(key) and (key != "explanation" or segment[key] != segment.get("gist")):
            lines.append(f"{label}：{_text(segment[key])}")
    return "\n".join(lines)


def _tokens(text: str) -> list[str]:
    tokens = []
    for match in re.finditer(r"[\u3400-\u4dbf\u4e00-\u9fff]+|[a-z0-9]+(?:['_-][a-z0-9]+)*",
                             text.casefold()):
        word = match.group()
        if "\u3400" <= word[0] <= "\u9fff":
            tokens.extend(word[i:i + 2] for i in range(len(word) - 1))
            if len(word) == 1:
                tokens.append(word)
        else:
            tokens.append(word)
    return tokens


def _query_timestamps(question: str) -> set[int]:
    text = question.translate(str.maketrans("０１２３４５６７８９：", "0123456789:"))
    points = set()
    for match in re.finditer(r"(?<![\d:])(?:(\d{1,4}):)?(\d{1,6}):([0-5]\d)(?![\d:])", text):
        hours, minutes, seconds = match.groups()
        if hours is None or int(minutes) < 60:
            points.add(int(hours or 0) * 3600 + int(minutes) * 60 + int(seconds))
    for match in re.finditer(r"(?<![\d.])(\d{1,6})\s*(?:分钟(?:\s*(\d{1,2})\s*秒)?|分\s*(\d{1,2})\s*秒)", text):
        minutes, long_seconds, short_seconds = match.groups()
        seconds = int(long_seconds or short_seconds or 0)
        if seconds < 60:
            points.add(int(minutes) * 60 + seconds)
    return points


def _retrieve(segments: list[dict], question: str, focus_seconds: float | None = None) -> list[dict]:
    documents = [Counter(_tokens(" ".join(_text(s.get(key)) for key in
                  ("visual", "screen_text", "gist", "explanation", "transcript")))) for s in segments]
    lengths = [sum(doc.values()) for doc in documents]
    average = sum(lengths) / max(len(lengths), 1) or 1.0
    query = set(_tokens(question))
    frequencies = Counter(token for doc in documents for token in doc if token in query)
    scores = []
    count = len(documents)
    for i, doc in enumerate(documents):
        score = 0.0
        for token in query:
            frequency = doc.get(token, 0)
            if frequency:
                df = frequencies[token]
                idf = math.log(1 + (count - df + 0.5) / (df + 0.5))
                score += idf * frequency * 2.5 / (
                    frequency + 1.5 * (0.25 + 0.75 * lengths[i] / average))
        scores.append(score)
    points = _query_timestamps(question)
    timed_matches = set()
    focused = set()
    if points or focus_seconds is not None:
        bounds = [(_number(s.get("start")), _number(s.get("end"))) for s in segments]
        video_end = max((end for _, end in bounds), default=0)

        def contains(start: float, end: float, point: float) -> bool:
            return start < end and (start <= point < end or point == end == video_end)

        for i, (start, end) in enumerate(bounds):
            if focus_seconds is not None and contains(start, end, focus_seconds):
                focused.add(i)
            if any(contains(start, end, point) for point in points):
                timed_matches.add(i)
    ranked = sorted(range(count), key=lambda i: (i not in focused, i not in timed_matches, -scores[i], i))
    return [segments[i] for i in ranked[:RETRIEVE_TOP_K]]


def build_context(manifest: dict, question: str, mode: str = "auto", *,
                  focus_seconds: float | None = None,
                  time_range: tuple[float, float] | None = None) -> tuple[str, dict]:
    """Short archives use all segments; long archives use BM25 top 10.

    Short means at most 40 segments and 24,000 rendered characters. Explicit
    full/retrieve modes override this choice. Retrieval prioritizes segments that
    contain a requested timestamp, then uses BM25. Results are chronological.
    A time range limits the candidates to overlapping segments before retrieval.
    """
    if mode not in ("auto", "full", "retrieve"):
        raise ValueError("Context mode must be auto, full or retrieve")
    segments = [s for s in manifest.get("segments", []) if isinstance(s, dict)]
    candidates = segments
    overview = []
    transcript = ""
    if time_range is not None:
        start, end = time_range
        candidates = [segment for segment in segments
                      if max(start, _number(segment.get("start"))) < min(end, _number(segment.get("end")))]
    else:
        for key, label in (("overview", "概览"), ("outline", "结构"),
                           ("entities", "实体"), ("followups", "可追问")):
            if manifest.get(key):
                overview.append(f"{label}：{_text(manifest[key])}")
        # Keep the full transcript only for legacy archives without per-segment speech.
        if manifest.get("transcript_full") and not any(s.get("transcript") for s in segments):
            transcript = "完整语音转写：\n" + _text(manifest["transcript_full"])

    def render(selected: list[dict], actual_mode: str) -> tuple[str, dict]:
        ordered = sorted(selected, key=lambda s: (_number(s.get("start")), _number(s.get("index"))))
        info = {"mode": actual_mode, "used_segments": len(ordered), "total_segments": len(segments)}
        if time_range is not None:
            info["range_segments"] = len(candidates)
        lines = [f"mode={actual_mode} used_segments={len(ordered)} total_segments={len(candidates)}",
                 *overview]
        lines.extend(_segment_text(s) for s in ordered)
        if transcript:
            lines.append(transcript)
        return "\n\n".join(lines), info

    if mode == "full" or (mode == "auto" and len(candidates) <= FULL_MAX_SEGMENTS):
        context, info = render(candidates, "full")
        if mode == "full" or len(context) <= FULL_MAX_CHARS:
            return context, info
    return render(_retrieve(candidates, question, focus_seconds), "retrieve")
