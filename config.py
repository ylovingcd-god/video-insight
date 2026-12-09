"""Local settings with isolated provider profiles and optional dotenv support."""
from __future__ import annotations

import json
import math
import os
import re
import tempfile
import threading
from pathlib import Path
from urllib.parse import urlsplit

BASE_DIR = Path(__file__).resolve().parent
_data_path = Path(os.environ.get("VTOMD_DATA_DIR") or BASE_DIR / "data").expanduser()
DATA_DIR = (_data_path if _data_path.is_absolute() else BASE_DIR / _data_path).resolve()
SETTINGS_PATH = DATA_DIR / "settings.json"
TOKEN_DEFAULTS = {"input": 1_000_000, "output": 128_000}
TOKEN_SETTING_MAX = 1_000_000_000
_TOKEN_SETTINGS = {
    f"{role}_{direction}_tokens": None
    for role in ("vision", "summary", "chat") for direction in TOKEN_DEFAULTS
}
_CORE_DEFAULTS = {
    "frame_interval_seconds": 10.0,
    "frames_per_interval": 1,
    "max_total_frames": 360,  # Legacy setting, ignored by the sampling pipeline.
    **_TOKEN_SETTINGS,
    "chunk_concurrency": 3,
    "image_max_side": 1024,
    "image_quality": 3,
    "asr_language": "",
    "asr_backend": "off",
    "ui_theme": "light",
}
_LEGACY_DEFAULTS = {
    "base_url": "https://api.openai.com/v1",
    "vision_model": "gpt-4o-mini",
    "text_model": "",
    "asr_model": "",
    "api_key": "",
}
# The flat defaults are retained for old callers constructing settings manually.
DEFAULTS = {**_CORE_DEFAULTS, **_LEGACY_DEFAULTS}
_ENV_NAMES = {
    "base_url": ("VTOMD_BASE_URL", "OPENAI_BASE_URL"),
    "api_key": ("VTOMD_API_KEY", "OPENAI_API_KEY"),
    **{name: ("VTOMD_" + name.upper(), name.upper())
       for name in DEFAULTS if name not in ("base_url", "api_key")},
    "chat_max_tokens": ("VTOMD_CHAT_MAX_TOKENS", "CHAT_MAX_TOKENS"),
}
ROLES = ("vision", "summary", "chat", "asr")
CHAT_PROTOCOLS = ("chat-completions", "responses", "anthropic-messages")
ASR_PROTOCOLS = ("audio-transcriptions", "qianwen-asr")
_PARENT = {"summary": "chat", "chat": "vision"}
_ROLE_NAMES = {"vision": "看图", "summary": "概览", "chat": "问答", "asr": "云端语音转写"}
_HTTP_AUTHORITY = re.compile(r"(?:[A-Za-z0-9_.-]+|\[[0-9A-Fa-f:.]+\])(?::[0-9]+)?\Z")
_QIANWEN_HOST = "maas.qianwenaiapi.com"
_QIANWEN_ASR_MODELS = {"qwen-audio-3.0-asr-flash", "qwen-audio-3.1-asr-flash"}
QIANWEN_ASR_PATH = "/api/v1/services/aigc/multimodal-generation/generation"
_LOCK = threading.RLock()


def _dotenv() -> dict[str, str]:
    """Parse simple dotenv assignments without evaluating their contents."""
    try:
        lines = (BASE_DIR / ".env").read_text(encoding="utf-8-sig").splitlines()
    except FileNotFoundError:
        return {}
    result = {}
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].lstrip()
        key, sep, value = line.partition("=")
        key = key.strip()
        if not sep or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key):
            continue
        value = value.strip()
        if value.startswith(("'", '"')):
            quote = value[0]
            match = re.fullmatch(re.escape(quote) + r"(.*?)" + re.escape(quote)
                                 + r"\s*(?:#.*)?", value)
            if match is None:
                continue
            value = match.group(1)
        else:
            value = re.split(r"\s+#", value, maxsplit=1)[0].rstrip()
        result[key] = value
    return result


def _origin(endpoint: str) -> tuple[str, str, int] | None:
    if not endpoint:
        return None
    try:
        parsed = urlsplit(endpoint)
        scheme, host, port = parsed.scheme, parsed.hostname, parsed.port
    except ValueError:
        raise ValueError("请填写有效的 HTTP/HTTPS 模型接口地址") from None
    if (scheme not in ("https", "http") or not host or port == 0
            or not _HTTP_AUTHORITY.fullmatch(parsed.netloc)
            or any(char.isspace() or ord(char) < 32 or ord(char) == 127 for char in endpoint)
            or any(char in endpoint for char in "?#\\")):
        raise ValueError("模型接口地址必须是 HTTP/HTTPS，且不能含账号、查询参数或片段")
    default_port = 443 if scheme == "https" else 80
    return scheme, host, port if port is not None else default_port


def _endpoint(value: str) -> str:
    value = value.strip()
    _origin(value)
    return value.rstrip("/")


def _key(value: str) -> str:
    value = value.strip()
    if any(not 32 < ord(char) < 127 for char in value):
        raise ValueError("API Key 的格式无效")
    return value


def _token_setting(value) -> int | None:
    if value is None or isinstance(value, str) and not value.strip():
        return None
    if type(value) is int:
        number = value
    elif isinstance(value, str) and re.fullmatch(r"[0-9]{1,10}", value.strip()):
        number = int(value.strip())
    else:
        raise ValueError()
    if not 1 <= number <= TOKEN_SETTING_MAX:
        raise ValueError()
    return number


def token_limit(settings: dict, role: str, direction: str) -> int:
    """Resolve a role's budget independently of model-profile inheritance."""
    field = f"{role}_{direction}_tokens"
    value = settings.get(field)
    if field == "chat_output_tokens" and field not in settings:
        value = settings.get("chat_max_tokens")
        if value in (8192, "8192"):
            value = None
    return _token_setting(value) or TOKEN_DEFAULTS[direction]


def _normalize(values: dict, *, strict: bool = False) -> dict:
    result = {}
    if "chat_output_tokens" not in values and "chat_max_tokens" in values:
        values = {**values, "chat_output_tokens": values["chat_max_tokens"]}
        if values["chat_output_tokens"] in (8192, "8192"):
            values["chat_output_tokens"] = None
    for name, default in DEFAULTS.items():
        if name not in values:
            continue
        value = values[name]
        try:
            if name in _TOKEN_SETTINGS:
                result[name] = _token_setting(value)
            elif isinstance(default, int):
                if isinstance(value, bool) or isinstance(value, float) and not value.is_integer():
                    raise ValueError()
                number = int(value)
                if (number < 1 or name == "image_quality" and number > 31
                        or name == "frames_per_interval" and number > 100):
                    raise ValueError()
                result[name] = number
            elif isinstance(default, float):
                if isinstance(value, bool):
                    raise ValueError()
                number = float(value)
                if not math.isfinite(number) or not 0.1 <= number <= 3600:
                    raise ValueError()
                result[name] = number
            else:
                if value is None and name != "api_key":
                    value = ""
                if not isinstance(value, str):
                    raise ValueError()
                value = value.strip()
                if name == "base_url":
                    value = _endpoint(value)
                elif name == "api_key":
                    value = _key(value)
                elif name == "asr_backend" and value not in ("cloud", "whisper-local", "off"):
                    if value == "qwen3-local" and not strict:
                        value = "off"
                    else:
                        raise ValueError()
                elif name == "ui_theme" and value not in ("light", "dark"):
                    raise ValueError()
                result[name] = value
        except (TypeError, ValueError, OverflowError):
            if strict:
                raise ValueError(f"Invalid setting: {name}") from None
            if name == "base_url":
                # An invalid explicit destination must not send a key to the default provider.
                result[name] = ""
    return result


def _validate_sampling(settings: dict) -> None:
    if settings["frames_per_interval"] / settings["frame_interval_seconds"] > 10:
        raise ValueError("Sampling rate must not exceed 10 frames per second")


def _role(role: str) -> None:
    if role not in ROLES:
        raise ValueError("不支持的模型用途")


def qianwen_legacy_endpoint(endpoint: str, model: str) -> str | None:
    """Keep the routing used by the old shared Qianwen configuration."""
    if model in _QIANWEN_ASR_MODELS and _origin(endpoint) == ("https", _QIANWEN_HOST, 443):
        return f"https://{_QIANWEN_HOST}{QIANWEN_ASR_PATH}"
    return None


def _legacy_models(values: dict) -> dict:
    values = {**_LEGACY_DEFAULTS, **values}
    base, key = values["base_url"], values["api_key"]
    common = {"endpoint": base, "protocol": CHAT_PROTOCOLS[0], "api_key": key}
    text = values["text_model"]
    asr = values["asr_model"]
    native = qianwen_legacy_endpoint(base, asr)
    return {
        "vision": {**common, "model": values["vision_model"]},
        "summary": {**common, "model": "", "api_key": "", "inherit": True},
        "chat": {**common, "model": text, "api_key": key if text else "", "inherit": not text},
        "asr": {"endpoint": native or base, "protocol": ASR_PROTOCOLS[bool(native)],
                "model": asr, "api_key": key},
    }


def _profile_changes(role: str, patch: dict, *, strict: bool) -> dict:
    _role(role)
    if not isinstance(patch, dict):
        if strict:
            raise ValueError(f"{_ROLE_NAMES[role]}配置必须是对象")
        return {}
    changes = {}
    for name in ("endpoint", "protocol", "model", "api_key", "inherit", "clear_key"):
        if name not in patch:
            continue
        value = patch[name]
        try:
            if name in ("inherit", "clear_key"):
                if (name == "inherit" and role not in _PARENT) or not isinstance(value, bool):
                    raise ValueError()
            elif not isinstance(value, str):
                raise ValueError()
            elif name == "endpoint":
                value = _endpoint(value)
            elif name == "api_key":
                value = _key(value)
            else:
                value = value.strip()
                if name == "protocol" and value not in (ASR_PROTOCOLS if role == "asr" else CHAT_PROTOCOLS):
                    raise ValueError()
            changes[name] = value
        except ValueError as exc:
            if strict:
                message = str(exc) or f"{_ROLE_NAMES[role]}配置参数无效（{name}）"
                raise ValueError(message) from None
            if name == "endpoint":
                changes[name] = ""
    return changes


def _apply_profile(old: dict, patch: dict, *, keep_blank_key: bool) -> dict:
    result = {**old, **{name: value for name, value in patch.items() if name not in ("api_key", "clear_key")}}
    new_key = patch.get("api_key")
    if patch.get("clear_key"):
        result["api_key"] = ""
    elif new_key or ("api_key" in patch and not keep_blank_key):
        result["api_key"] = new_key
    elif "endpoint" in patch and _origin(result["endpoint"]) != _origin(old["endpoint"]):
        result["api_key"] = ""
    return result


def _models(settings: dict) -> dict:
    profiles = _legacy_models(_normalize(settings))
    nested = settings.get("models")
    if isinstance(nested, dict):
        for role, raw in profiles.items():
            if role in nested:
                changes = _profile_changes(role, nested[role], strict=False)
                profiles[role] = _apply_profile(raw, changes, keep_blank_key=False)
    return profiles


def profile(settings: dict, role: str) -> dict:
    """Return the profile used at runtime, resolving summary → chat → vision."""
    _role(role)
    raw = _models(settings)
    while raw[role].get("inherit"):
        role = _PARENT[role]
    return raw[role]


def preview(settings: dict, role: str, overrides: dict) -> dict:
    """Validate temporary overrides against only the role's own stored credentials."""
    _role(role)
    changes = _profile_changes(role, overrides, strict=True)
    if not changes:
        return profile(settings, role)
    if role in _PARENT:
        changes["inherit"] = False
    return _apply_profile(_models(settings)[role], changes, keep_blank_key=True)


def _merge_legacy(values: dict, changes: dict) -> None:
    if ("base_url" in changes and "api_key" not in changes
            and _origin(changes["base_url"]) != _origin(values["base_url"])):
        values["api_key"] = ""
    values.update(changes)


def load() -> dict:
    """Read settings with saved JSON > process environment > dotenv priority."""
    with _LOCK:
        values = dict(DEFAULTS)
        # Process variables take precedence even if a different alias is used in .env.
        for source in (_dotenv(), os.environ):
            selected = {}
            for name, aliases in _ENV_NAMES.items():
                for alias in aliases:
                    if alias in source:
                        selected[name] = source[alias]
                        break
            _merge_legacy(values, _normalize(selected))
        try:
            saved = json.loads(SETTINGS_PATH.read_text(encoding="utf-8-sig"))
        except (FileNotFoundError, json.JSONDecodeError, UnicodeError):
            saved = {}
        if isinstance(saved, dict):
            _merge_legacy(values, _normalize(saved))
            values["models"] = saved.get("models")
        try:
            _validate_sampling(values)
        except ValueError:
            for name in ("frame_interval_seconds", "frames_per_interval"):
                values[name] = _CORE_DEFAULTS[name]
        return {**{name: values[name] for name in _CORE_DEFAULTS}, "models": _models(values)}


def _flat_patch(models: dict, changes: dict) -> None:
    """Map old save inputs onto the old shared roles and their nested equivalents."""
    old_vision = models["vision"]
    shared = {}
    if "base_url" in changes:
        shared["endpoint"] = changes["base_url"]
    if "api_key" in changes:
        shared["api_key"] = changes["api_key"]
    vision = {**shared}
    if "vision_model" in changes:
        vision["model"] = changes["vision_model"]
    models["vision"] = _apply_profile(old_vision, vision, keep_blank_key=True)

    for role in ("chat", "asr"):
        old = models[role]
        shares_provider = (_origin(old["endpoint"]) == _origin(old_vision["endpoint"])
                           and old["api_key"] == old_vision["api_key"])
        patch = {**shared} if shares_provider else {}
        model_field = "text_model" if role == "chat" else "asr_model"
        if model_field in changes:
            patch["model"] = changes[model_field]
        if role == "chat" and "text_model" in changes:
            patch["inherit"] = not changes["text_model"]
            if old["inherit"] and not patch["inherit"]:
                old = models["vision"]
        elif role == "asr" and shares_provider and ("asr_model" in changes or "endpoint" in patch):
            endpoint = models["vision"]["endpoint"]
            native = qianwen_legacy_endpoint(endpoint, patch.get("model", old["model"]))
            patch.update(endpoint=native or endpoint, protocol=ASR_PROTOCOLS[bool(native)])
        models[role] = _apply_profile(old, patch, keep_blank_key=True)


def save(payload: dict) -> dict:
    """Merge known settings and atomically persist the migrated schema."""
    if not isinstance(payload, dict):
        raise ValueError("Settings must be an object")
    with _LOCK:
        changes = _normalize(payload, strict=True)
        settings = load()
        settings.update({name: value for name, value in changes.items() if name in _CORE_DEFAULTS})
        models = _models(settings)
        if _LEGACY_DEFAULTS.keys() & changes.keys():
            _flat_patch(models, changes)
        if "models" in payload:
            nested = payload["models"]
            if not isinstance(nested, dict):
                raise ValueError("模型配置必须是对象")
            for role, patch in nested.items():
                normalized = _profile_changes(role, patch, strict=True)
                models[role] = _apply_profile(models[role], normalized, keep_blank_key=True)
        settings = {name: settings.get(name, default) for name, default in _CORE_DEFAULTS.items()}
        settings["models"] = models
        _validate_sampling(settings)
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=DATA_DIR,
                                             prefix=".settings-", suffix=".tmp",
                                             delete=False) as out:
                temporary = Path(out.name)
                json.dump(settings, out, ensure_ascii=False, indent=2, allow_nan=False)
                out.write("\n")
                out.flush()
                os.fsync(out.fileno())
            os.replace(temporary, SETTINGS_PATH)
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)
        return settings


def public(settings: dict | None = None) -> dict:
    """Return editable profile settings with only a boolean for each stored key."""
    settings = load() if settings is None else settings
    result = {name: settings.get(name, default) for name, default in _CORE_DEFAULTS.items()}
    result["models"] = {}
    for role, raw in _models(settings).items():
        entry = {name: raw[name] for name in ("endpoint", "protocol", "model")}
        if role in _PARENT:
            entry["inherit"] = raw["inherit"]
        entry["api_key_set"] = bool(raw["api_key"])
        result["models"][role] = entry
    return result
