"""Provider adapters for vision, summaries, streaming chat and cloud speech."""
from __future__ import annotations

import base64
import json
import mimetypes
import re
from pathlib import Path
from urllib.parse import urlsplit

import httpx

import config


class LLMError(RuntimeError):
    pass


class InputLimitError(LLMError):
    def __init__(self, role: str, actual: int, limit: int):
        label = _ROLE_NAMES[role]
        advice = {"vision": "减少每段抽帧数或调小图片尺寸",
                  "summary": "调高概览输入上限或换用更长上下文的模型",
                  "chat": "缩小问答范围或选用相关片段"}[role]
        super().__init__(f"{label}输入估算约 {actual:,} tokens，超过设置中的 {limit:,}。可{advice}。")


class OutputLimitError(LLMError):
    def __init__(self):
        super().__init__('生成达到模型输出长度上限，内容未生成完整。可在设置的模型 Token 上限中调整输出额度。')


class ModelListError(LLMError):
    def __init__(self, message: str, status_code: int = 502):
        super().__init__(message)
        self.status_code = status_code


class ASRError(LLMError):
    def __init__(self, message: str, *, stop: bool = False):
        super().__init__(message)
        self.stop = stop


_ROUTES = {
    'chat-completions': '/chat/completions',
    'responses': '/responses',
    'anthropic-messages': '/messages',
    'audio-transcriptions': '/audio/transcriptions',
    'qianwen-asr': config.QIANWEN_ASR_PATH,
}
_ROLE_NAMES = {'vision': '看图', 'summary': '概览', 'chat': '问答', 'asr': '云端语音转写'}
_EMPTY = '模型接口未返回有效的文字内容'
_INTERRUPTED = '模型接口的回答流提前结束，内容未生成完整'
_FILTERED = '模型接口拒绝了请求或过滤了回答'
_FAILED = '模型接口未能完成请求，请检查上游服务、模型与协议'
_BAD_INPUT = '消息正文必须由有效的文本或图片组成'


def _profile(settings: dict, role: str, model: str | None) -> dict:
    target = config.profile(settings, role)
    label = _ROLE_NAMES[role]
    if not target['endpoint']:
        raise ValueError(f'请先在设置中填写{label}模型的有效 HTTP/HTTPS 接口地址')
    if model is not None:
        if not isinstance(model, str):
            raise ValueError(f'{label}模型名无效')
        target['model'] = model.strip()
    if not target['model']:
        raise ValueError(f'请先在设置中填写{label}模型名')
    return target


def check_profile(settings: dict, role: str) -> dict:
    """Check a configured profile without making a request. Keyless servers work."""
    return _profile(settings, role, None)


def _base(endpoint: str) -> str:
    parsed = urlsplit(endpoint)
    if not parsed.path and parsed.hostname in {'api.openai.com', 'api.anthropic.com'}:
        return endpoint + '/v1'
    return endpoint


def _request_url(target: dict) -> str:
    endpoint, protocol = target['endpoint'], target['protocol']
    suffix = _ROUTES[protocol]
    if endpoint.endswith(suffix):
        return endpoint
    if protocol == 'qianwen-asr':
        if endpoint.endswith('/compatible-mode/v1'):
            return endpoint.removesuffix('/compatible-mode/v1') + suffix
        parts = suffix.strip('/').split('/')
        for length in range(len(parts) - 1, 1, -1):
            if endpoint.endswith('/' + '/'.join(parts[:length])):
                return endpoint + '/' + '/'.join(parts[length:])
    return _base(endpoint) + suffix


def _models_url(endpoint: str) -> str:
    if endpoint.endswith('/models'):
        return endpoint
    for suffix in _ROUTES.values():
        if endpoint.endswith(suffix):
            return endpoint.removesuffix(suffix) + '/models'
    return _base(endpoint) + '/models'


def _headers(target: dict, *, stream: bool = False) -> dict[str, str]:
    headers = {'Accept': 'text/event-stream' if stream else 'application/json'}
    key = target['api_key']
    if target['protocol'] == 'anthropic-messages':
        headers['anthropic-version'] = '2023-06-01'
        if key:
            headers['x-api-key'] = key
    elif key:
        headers['Authorization'] = f'Bearer {key}'
    return headers


async def list_models(*, role: str = 'vision', endpoint: str | None = None,
                      protocol: str | None = None, api_key: str | None = None,
                      clear_key: bool = False, base_url: str | None = None) -> list[str]:
    """List models with temporary role-local overrides, without persisting settings."""
    overrides = {name: value for name, value in {
        'endpoint': endpoint if endpoint is not None else base_url,
        'protocol': protocol,
        'api_key': api_key,
        'clear_key': True if clear_key else None,
    }.items() if value is not None}
    try:
        target = config.preview(config.load(), role, overrides)
    except ValueError as exc:
        raise ModelListError(str(exc), 400) from None
    if not target['endpoint']:
        raise ModelListError('请先填写有效的 HTTP/HTTPS 模型接口地址，再获取模型列表', 400)
    if target['protocol'] == 'qianwen-asr':
        raise ModelListError('此千问转写接口请直接填写模型名', 400)

    try:
        async with httpx.AsyncClient(timeout=30.0, follow_redirects=False) as client:
            response = await client.get(_models_url(target['endpoint']), headers=_headers(target))
            response.raise_for_status()
            payload = response.json()
    except httpx.HTTPStatusError as exc:
        status = exc.response.status_code
        if status == 404:
            message = '模型接口不支持获取模型列表（HTTP 404），请检查接口地址或手动填写模型名'
        elif status in (401, 403):
            message = f'模型接口鉴权失败（HTTP {status}），请检查 API Key 和访问权限'
        else:
            message = f'获取模型列表失败：模型接口返回 HTTP {status}'
        raise ModelListError(message) from None
    except httpx.TimeoutException:
        raise ModelListError('获取模型列表超时（30 秒），请稍后重试或检查接口地址', 504) from None
    except (httpx.HTTPError, httpx.InvalidURL):
        raise ModelListError('获取模型列表失败：无法连接模型接口，请检查地址和网络') from None
    except ValueError:
        raise ModelListError('获取模型列表失败：模型接口返回了无效 JSON 或请求参数无法编码') from None

    entries = payload.get('data') if isinstance(payload, dict) else payload
    if not isinstance(entries, list):
        raise ModelListError('模型列表格式错误：接口应返回 data 数组或模型数组')
    names = set()
    key = target['api_key']
    for entry in entries:
        name = entry.get('id') if isinstance(entry, dict) else entry
        if not isinstance(name, str) or not name.strip():
            raise ModelListError('模型列表格式错误：每个模型必须包含非空字符串 id 或为非空字符串')
        if not key or key not in name:
            names.add(name.strip())
    return sorted(names)


def image_part(path: Path, max_side: int = 1024) -> dict:
    # ingest.extract_frames already scales JPEGs to max_side.
    mime = mimetypes.guess_type(path.name)[0] or 'image/jpeg'
    encoded = base64.b64encode(path.read_bytes()).decode('ascii')
    return {'type': 'image_url', 'image_url': {'url': f'data:{mime};base64,{encoded}'}}


def _parts(content: str | list[dict]) -> list[dict]:
    if isinstance(content, str):
        return [{'type': 'text', 'text': content}]
    if isinstance(content, list) and content and all(isinstance(part, dict) for part in content):
        return content
    raise LLMError(_BAD_INPUT)


def _text_only(content: str | list[dict]) -> str:
    parts = _parts(content)
    if not all(part.get('type') == 'text' and isinstance(part.get('text'), str) for part in parts):
        raise LLMError(_BAD_INPUT)
    return '\n'.join(part['text'] for part in parts)


def _image(part: dict, protocol: str) -> dict:
    image = part.get('image_url')
    url = image.get('url') if isinstance(image, dict) else None
    if not isinstance(url, str) or not url:
        raise LLMError(_BAD_INPUT)
    if protocol == 'responses':
        return {'type': 'input_image', 'image_url': url, 'detail': image.get('detail') or 'auto'}
    if url.startswith(('https://', 'http://')):
        return {'type': 'image', 'source': {'type': 'url', 'url': url}}
    prefix, separator, data = url.partition(',')
    if not separator or not prefix.startswith('data:image/') or not prefix.endswith(';base64') or not data:
        raise LLMError('Claude 图片内容需要 HTTP/HTTPS URL 或 Base64 图片')
    return {'type': 'image', 'source': {
        'type': 'base64', 'media_type': prefix.removeprefix('data:').removesuffix(';base64'), 'data': data,
    }}


def _mapped_messages(messages: list[dict], protocol: str) -> tuple[list[dict], str]:
    system, turns = [], []
    for message in messages:
        role, content = message.get('role'), message.get('content')
        if role in ('system', 'developer'):
            system.append(_text_only(content))
            continue
        if role not in ('user', 'assistant'):
            raise LLMError('模型请求包含不支持的消息角色')
        if protocol == 'responses' and role == 'assistant':
            # The Responses API accepts plain text as the content of prior turns.
            mapped = _text_only(content)
        else:
            mapped = []
            text_type = 'input_text' if protocol == 'responses' else 'text'
            for part in _parts(content):
                if part.get('type') == 'text' and isinstance(part.get('text'), str):
                    mapped.append({'type': text_type, 'text': part['text']})
                elif role == 'user' and part.get('type') == 'image_url':
                    mapped.append(_image(part, protocol))
                else:
                    raise LLMError(_BAD_INPUT)
        turns.append({'role': role, 'content': mapped})
    return turns, '\n\n'.join(system)


def estimate_text_tokens(text: str) -> int:
    # UTF-8 byte count is a conservative estimate across supported tokenizers.
    return len(text.encode('utf-8', errors='replace'))


def estimate_input_tokens(messages: list[dict], settings: dict) -> int:
    side = settings.get('image_max_side', config.DEFAULTS['image_max_side'])
    image_tokens = max(2048, ((side + 511) // 512) ** 2 * 512)
    total = 16
    for message in messages:
        total += 12
        for part in _parts(message['content']):
            if part.get('type') == 'text':
                text = part.get('text')
                if not isinstance(text, str):
                    raise LLMError(_BAD_INPUT)
                total += estimate_text_tokens(text)
            elif part.get('type') == 'image_url':
                # Estimate the visual input, not the Base64 transport string.
                total += image_tokens
    return total


def check_input_budget(messages: list[dict], settings: dict, role: str) -> None:
    limit = config.token_limit(settings, role, 'input')
    actual = estimate_input_tokens(messages, settings)
    if actual > limit:
        raise InputLimitError(role, actual, limit)


def _payload(target: dict, messages: list[dict], *, temperature: float | None,
             max_tokens: int, stream: bool) -> dict:
    protocol = target['protocol']
    body = {'model': target['model'], 'stream': stream}
    if protocol == 'chat-completions':
        model_name = target['model'].lower().rsplit('/', 1)[-1]
        o_series = re.match(r'o[134](?:[-.]|$)', model_name) is not None
        reasoning_family = o_series or re.match(r'gpt-[56](?:[-.]|$)', model_name) is not None
        official = urlsplit(target['endpoint']).hostname == 'api.openai.com'
        limit_key = 'max_completion_tokens' if official or o_series else 'max_tokens'
        body.update(messages=messages)
        body[limit_key] = max_tokens
        if temperature is not None and not reasoning_family:
            body['temperature'] = temperature
    else:
        # Use provider defaults for Responses and Claude models that disallow sampling overrides.
        turns, system = _mapped_messages(messages, protocol)
        if protocol == 'responses':
            body.update(input=turns, store=False, max_output_tokens=max_tokens)
            if system:
                body['instructions'] = system
        else:
            body.update(messages=turns, max_tokens=max_tokens)
            if system:
                body['system'] = system
    return body


def _dict(value) -> dict:
    return value if isinstance(value, dict) else {}


def _list(value) -> list:
    return value if isinstance(value, list) else []


def _text(value) -> str:
    if isinstance(value, str):
        return value
    return ''.join(block['text'] for block in _list(value)
                   if isinstance(block, dict) and block.get('type') in (None, 'text', 'output_text')
                   and isinstance(block.get('text'), str))


def _choice(payload: dict) -> dict:
    choices = _list(payload.get('choices'))
    return _dict(choices[0]) if choices else {}


def _stop_reason(protocol: str, reason) -> None:
    if reason in ('length', 'max_tokens'):
        raise OutputLimitError()
    if reason == 'model_context_window_exceeded':
        raise LLMError('输入超过服务商的上下文容量。请核对模型 Token 上限，并缩小请求范围。')
    if reason in ('content_filter', 'refusal'):
        raise LLMError(_FILTERED)
    normal = ('stop', 'eos', 'eos_token') if protocol == 'chat-completions' else ('end_turn', 'stop_sequence')
    if reason is not None and reason not in normal:
        raise LLMError(_FAILED)


def _responses_status(response: dict, status=None) -> None:
    status = status or response.get('status')
    if status == 'incomplete':
        reason = _dict(response.get('incomplete_details')).get('reason')
        if reason == 'max_output_tokens':
            raise OutputLimitError()
        if reason == 'content_filter':
            raise LLMError(_FILTERED)
        raise LLMError('模型接口返回的回答不完整')
    if response.get('error') or status not in (None, 'completed'):
        raise LLMError(_FAILED)


def _reply_text(protocol: str, payload: dict) -> str:
    if protocol == 'responses':
        return _text(payload.get('output_text')) or ''.join(
            _text(message.get('content')) for message in _list(payload.get('output'))
            if isinstance(message, dict) and message.get('type') in (None, 'message')
        )
    if protocol == 'anthropic-messages':
        return _text(payload.get('content'))
    return _text(_dict(_choice(payload).get('message')).get('content'))


def _reply(protocol: str, payload: dict) -> str:
    if not isinstance(payload, dict):
        raise LLMError(_EMPTY)
    if payload.get('error') or payload.get('type') == 'error':
        raise LLMError(_FAILED)
    if protocol == 'responses':
        _responses_status(payload)
    elif protocol == 'anthropic-messages':
        _stop_reason(protocol, payload.get('stop_reason'))
    else:
        _stop_reason(protocol, _choice(payload).get('finish_reason'))
    text = _reply_text(protocol, payload)
    if not text.strip():
        raise LLMError(_EMPTY)
    return text


def _chat_connection(settings: dict | None, role: str, model: str | None) -> dict:
    try:
        if role == 'asr':
            raise ValueError('语音转写需要使用音频接口')
        return _profile(config.load() if settings is None else settings, role, model)
    except ValueError as exc:
        raise LLMError(str(exc)) from None


def _error(exc: Exception) -> LLMError:
    # Replies, headers and raw HTTP exception text may contain credentials.
    if isinstance(exc, httpx.HTTPStatusError):
        status = exc.response.status_code
        hints = {400: '请核对模型、协议与服务商允许的输入和输出 Token 上限',
                 401: '请检查 API Key', 403: '请检查 API Key 和模型权限',
                 404: '请检查模型接口地址、协议和模型名', 413: '请减少抽帧、图片大小或上下文',
                 422: '请核对模型、协议与服务商允许的输入和输出 Token 上限',
                 429: '请求过多，请稍后重试'}
        hint = hints.get(status, '请检查上游服务和模型设置')
        return LLMError(f'模型接口返回 HTTP {status}，{hint}')
    if isinstance(exc, httpx.TimeoutException):
        return LLMError('模型接口请求超时，请稍后重试或降低解析并发数')
    if isinstance(exc, ValueError):
        return LLMError('模型接口返回了无效响应或请求参数无法编码')
    return LLMError('无法连接模型接口，请检查地址和网络')


async def chat(messages: list[dict], *, model: str | None = None, role: str = 'vision',
               settings: dict | None = None, temperature: float | None = 0.3,
               max_tokens: int | None = None, timeout: float = 240) -> str:
    settings = config.load() if settings is None else settings
    target = _chat_connection(settings, role, model)
    check_input_budget(messages, settings, role)
    output = config.token_limit(settings, role, 'output') if max_tokens is None else max_tokens
    body = _payload(target, messages, temperature=temperature, max_tokens=output, stream=False)
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(timeout, connect=30), follow_redirects=False) as client:
            response = await client.post(_request_url(target), headers=_headers(target), json=body)
            response.raise_for_status()
            return _reply(target['protocol'], response.json())
    except (httpx.HTTPError, httpx.InvalidURL, ValueError) as exc:
        raise _error(exc) from None


async def _sse_events(response):
    event, data = '', []
    async for line in response.aiter_lines():
        if not line:
            if data:
                yield event, '\n'.join(data)
            event, data = '', []
            continue
        field, _, value = line.partition(':')
        value = value.removeprefix(' ')
        if field == 'event':
            event = value
        elif field == 'data':
            data.append(value)
    if data:
        yield event, '\n'.join(data)


def _stream_piece(protocol: str, event: str, payload: dict, has_text: bool) -> tuple[str, bool]:
    if not isinstance(payload, dict):
        raise LLMError('模型接口返回了无效的流式事件')
    kind = payload.get('type') or event
    if kind == 'error' or payload.get('error'):
        raise LLMError(_FAILED)
    if protocol == 'responses':
        if kind == 'response.output_text.delta':
            return _text(payload.get('delta')), False
        if kind == 'response.completed':
            completed = _dict(payload.get('response'))
            _responses_status(completed)
            return '' if has_text else _reply(protocol, completed), True
        if kind in ('response.incomplete', 'response.failed', 'response.cancelled'):
            _responses_status(_dict(payload.get('response')), kind.split('.', 1)[1])
    elif protocol == 'anthropic-messages':
        if kind == 'content_block_start':
            return _text([payload.get('content_block')]), False
        if kind == 'content_block_delta':
            delta = _dict(payload.get('delta'))
            if delta.get('type') == 'text_delta':
                return _text(delta.get('text')), False
        if kind == 'message_delta':
            _stop_reason(protocol, _dict(payload.get('delta')).get('stop_reason'))
        if kind == 'message_stop':
            return '', True
    else:
        choice = _choice(payload)
        return _text(_dict(choice.get('delta')).get('content')), choice.get('finish_reason') is not None
    return '', False


async def chat_stream(messages: list[dict], *, model: str | None = None, role: str = 'chat',
                      settings: dict | None = None, temperature: float | None = 0.3,
                      max_tokens: int | None = None, timeout: float = 240):
    settings = config.load() if settings is None else settings
    target = _chat_connection(settings, role, model)
    check_input_budget(messages, settings, role)
    protocol = target['protocol']
    output = config.token_limit(settings, role, 'output') if max_tokens is None else max_tokens
    body = _payload(target, messages, temperature=temperature, max_tokens=output, stream=True)
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(timeout, connect=30), follow_redirects=False) as client:
            async with client.stream('POST', _request_url(target), headers=_headers(target, stream=True),
                                     json=body) as response:
                response.raise_for_status()
                if response.headers.get('content-type', '').partition(';')[0] == 'application/json':
                    await response.aread()
                    payload = response.json()
                    try:
                        yield _reply(protocol, payload)
                    except OutputLimitError:
                        partial = _reply_text(protocol, payload)
                        if partial:
                            yield partial
                        raise
                    return
                has_text, finished = False, False
                async for event, data in _sse_events(response):
                    if data.strip() == '[DONE]':
                        finished = protocol == 'chat-completions'
                        break
                    payload = json.loads(data)
                    try:
                        text, finished = _stream_piece(protocol, event, payload, has_text)
                    except OutputLimitError:
                        if protocol == 'responses' and not has_text:
                            partial = _reply_text(protocol, _dict(payload.get('response')))
                            if partial:
                                yield partial
                        raise
                    if text:
                        has_text = has_text or bool(text.strip())
                        yield text
                    if finished:
                        if protocol == 'chat-completions':
                            _stop_reason(protocol, _choice(payload).get('finish_reason'))
                        break
                if not finished:
                    raise LLMError(_INTERRUPTED)
                if not has_text:
                    raise LLMError(_EMPTY)
    except (httpx.HTTPError, httpx.InvalidURL, ValueError) as exc:
        raise _error(exc) from None


async def transcribe(path: Path, model: str | None = None, language: str = '', *,
                     settings: dict | None = None) -> str:
    settings = config.load() if settings is None else settings
    try:
        target = _profile(settings, 'asr', model)
    except ValueError as exc:
        raise ASRError(str(exc), stop=True) from None
    model = target['model']
    # Old callers can still pass a model argument to flat settings.
    if not isinstance(settings.get('models'), dict):
        native = config.qianwen_legacy_endpoint(target['endpoint'], model)
        if native:
            target.update(endpoint=native, protocol='qianwen-asr')
    native_asr = target['protocol'] == 'qianwen-asr'
    if ((native_asr or urlsplit(target['endpoint']).hostname == 'maas.qianwenaiapi.com')
            and (model.endswith('-realtime') or '-realtime-' in model)):
        raise ASRError('所选模型使用实时语音接口，请在设置中选用录音转写模型 qwen-audio-3.0-asr-flash', stop=True)
    url, headers = _request_url(target), _headers(target)
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(240, connect=30), follow_redirects=False) as client:
            if native_asr:
                encoded = base64.b64encode(path.read_bytes()).decode('ascii')
                parameters = {'format': 'mp3', 'sample_rate': '16000'}
                if language:
                    parameters['language_hints'] = [language]
                response = await client.post(
                    url, headers={**headers, 'X-DashScope-SSE': 'disable'},
                    json={
                        'model': model,
                        'input': {'messages': [{'role': 'user', 'content': [{
                            'type': 'input_audio', 'input_audio': {'data': f'data:audio/mpeg;base64,{encoded}'},
                        }]}]},
                        'parameters': parameters,
                    },
                )
            else:
                data = {'model': model}
                if language:
                    data['language'] = language
                with path.open('rb') as audio:
                    response = await client.post(url, headers=headers, data=data,
                                                 files={'file': (path.name, audio, 'audio/mpeg')})
            response.raise_for_status()
            payload = _dict(response.json())
            if native_asr:
                payload = _dict(payload.get('output'))
            text = payload.get('text')
            if not isinstance(text, str) and native_asr and _list(payload.get('choices')):
                text = _text(_dict(_choice(payload).get('message')).get('content'))
            if not isinstance(text, str):
                raise ASRError('语音转写接口未返回识别文本，请检查模型和接口是否匹配')
            return text.strip()
    except httpx.HTTPStatusError as exc:
        status = exc.response.status_code
        hints = {401: '请检查 API Key', 403: '请检查 API Key 和模型权限',
                 404: '请检查转写接口和模型是否匹配', 429: '请求过多，请降低解析并发数'}
        hint = hints.get(status, '请检查服务商的转写配置')
        raise ASRError(f'语音转写请求失败（HTTP {status}），{hint}', stop=status in (401, 403, 404)) from None
    except httpx.TimeoutException:
        raise ASRError('语音转写请求超时，请稍后重试或降低解析并发数') from None
    except (httpx.HTTPError, httpx.InvalidURL, ValueError):
        raise ASRError('语音转写接口连接失败或返回了无效响应') from None
