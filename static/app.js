'use strict';

const $ = id => document.getElementById(id);
const media = $('video-player');
const scrubber = $('timeline-scrubber');
const question = $('question');
const busyStatuses = new Set(['queued', 'parsing', 'downloading', 'processing', 'indexing']);
const chatModes = ['auto', 'full', 'retrieve'];
const defaultPrompts = ['这段视频的核心内容是什么？', '按时间列出视频的关键节点', '有哪些值得回看的片段？'];
const statusLabels = { ready: '解析完成', failed: '解析失败', queued: '等待解析', parsing: '正在解析', downloading: '正在准备', processing: '正在解析', indexing: '正在解析' };
const state = { view: null, videos: [], cards: new Map(), listLoaded: false, listError: '', listRequest: 0, listTimer: 0, uploadCount: 0 };
const narrow = matchMedia('(max-width: 1120px)');
const mobile = matchMedia('(max-width: 760px)');

function node(tag, className = '', content) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (content !== undefined) element.textContent = content;
  return element;
}

function button(label, className, action) {
  const element = node('button', className, label);
  element.type = 'button';
  if (action) element.addEventListener('click', action);
  return element;
}

function iconButton(label, icon, action) {
  const element = button('', 'button button-icon', action);
  const glyph = node('span', `icon icon-${icon}`);
  glyph.setAttribute('aria-hidden', 'true');
  element.setAttribute('aria-label', label);
  element.title = label;
  element.append(glyph);
  return element;
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function number(value) {
  if (value === '' || value == null || typeof value === 'boolean') return NaN;
  return Number(value);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds)) return '--:--';
  const whole = Math.max(0, Math.floor(seconds));
  const h = Math.floor(whole / 3600);
  const m = String(Math.floor((whole % 3600) / 60)).padStart(2, '0');
  const s = String(whole % 60).padStart(2, '0');
  return h ? `${h}:${m}:${s}` : `${m}:${s}`;
}

function formatPreciseTime(seconds) {
  const rounded = Math.round(seconds * 1000);
  const fraction = rounded % 1000;
  return formatTime(Math.floor(rounded / 1000)) + (fraction ? '.' + String(fraction).padStart(3, '0').replace(/0+$/, '') : '');
}

function rangeLabel(start, end) {
  return `${formatPreciseTime(start)}–${formatPreciseTime(end)}`;
}

function storeGet(storage, key) {
  try { return window[storage].getItem(key); } catch { return null; }
}

function storeSet(storage, key, value) {
  try {
    if (value == null) window[storage].removeItem(key);
    else window[storage].setItem(key, value);
  } catch { /* Storage can be unavailable in private or restricted contexts. */ }
}

let toastTimer;
function toast(message, error = false) {
  const target = $('toast');
  target.textContent = message;
  target.dataset.error = String(error);
  target.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { target.hidden = true; }, error ? 5200 : 3000);
}

function responseError(payload, status) {
  const detail = payload?.detail ?? payload?.error;
  if (typeof detail === 'string' && detail.trim()) return detail;
  if (Array.isArray(detail)) {
    const messages = detail.map(item => text(item?.msg)).filter(Boolean);
    if (messages.length) return messages.join('；');
  }
  return `请求失败（HTTP ${status}）`;
}

async function jsonRequest(path, { method = 'GET', data, signal } = {}) {
  const response = await fetch(path, {
    method, signal, cache: 'no-store',
    ...(data === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload === null) {
    const err = new Error(responseError(payload, response.status));
    err.status = response.status;
    throw err;
  }
  return payload;
}

/* Keep the browser's first paint in sync with the saved local setting. */
const themeToggle = $('theme-toggle');
const themeStorageKey = 'vtomd.ui-theme';
let themeSaving = false;
let themeVersion = 0;

function applyTheme(value, remember = false) {
  const theme = value === 'dark' ? 'dark' : 'light';
  const dark = theme === 'dark';
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]').content = dark ? '#171a21' : '#f5f3ed';
  $('theme-label').textContent = dark ? '浅色' : '深色';
  const action = dark ? '切换到浅色模式' : '切换到深色模式';
  themeToggle.setAttribute('aria-label', action);
  themeToggle.title = action;
  if (remember) storeSet('localStorage', themeStorageKey, theme);
}

async function loadSavedTheme() {
  const version = themeVersion;
  try {
    const data = await jsonRequest('/api/settings');
    if (version === themeVersion && !themeSaving && ['light', 'dark'].includes(data.ui_theme)) {
      applyTheme(data.ui_theme, true);
    }
  } catch { /* Keep the cached theme when the service cannot be reached. */ }
}

applyTheme(document.documentElement.dataset.theme);
themeToggle.addEventListener('click', async () => {
  if (themeSaving) return;
  const previous = document.documentElement.dataset.theme;
  const next = previous === 'dark' ? 'light' : 'dark';
  themeVersion += 1;
  themeSaving = true;
  themeToggle.setAttribute('aria-busy', 'true');
  applyTheme(next);
  try {
    const data = await jsonRequest('/api/settings', { method: 'POST', data: { ui_theme: next } });
    if (data.ui_theme !== next) throw new Error('主题设置未写入');
    applyTheme(next, true);
  } catch (err) {
    applyTheme(previous);
    toast(`无法保存主题 · ${err.message}`, true);
  } finally {
    themeSaving = false;
    themeToggle.removeAttribute('aria-busy');
  }
});

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    function abort() { clearTimeout(timer); reject(signal.reason); }
    signal?.addEventListener('abort', abort, { once: true });
  });
}

function videoPath(id, suffix = '') {
  return `/api/videos/${encodeURIComponent(id)}${suffix}`;
}

/* Markdown is built with text nodes and a fixed set of elements. */
function timestampSeconds(value) {
  const normalized = value.replace(/[０-９]/g, digit => String.fromCharCode(digit.charCodeAt(0) - 0xFF10 + 48)).replace(/：/g, ':').replace(/．/g, '.');
  if (!/^\d{1,7}:[0-5]\d(?::[0-5]\d)?(?:\.\d{1,3})?$/.test(normalized)) return NaN;
  return normalized.split(':').reduce((result, part) => result * 60 + Number(part), 0);
}

function seekButton(value, label, jumpOnMobile) {
  const element = button(label, 'timestamp', () => seekTo(value, { jumpOnMobile }));
  element.setAttribute('aria-label', `跳转到 ${label}`);
  return element;
}

function appendInline(target, source, jumpOnMobile = false, depth = 0) {
  if (depth > 3) { target.append(source); return; }
  const pattern = /`([^`\n]+)`|\[([^\]\n]+)\]\(([^\s)]+)\)|\*\*([^\n]+?)\*\*|__([^\n]+?)__|~~([^\n]+?)~~|\*([^*\n]+)\*|(?<![\d０-９:：])[\d０-９]{1,7}[:：][0-5０-５][\d０-９](?:[:：][0-5０-５][\d０-９])?(?:[.．][\d０-９]{1,3})?(?![\d０-９:：])/g;
  let offset = 0;
  for (const match of source.matchAll(pattern)) {
    const [whole, code, linkText, href, bold, underscoreBold, strike, italic] = match;
    target.append(source.slice(offset, match.index));
    offset = match.index + whole.length;
    if (code !== undefined) target.append(node('code', '', code));
    else if (href !== undefined) {
      const at = timestampSeconds(linkText);
      if (Number.isFinite(at)) target.append(seekButton(at, linkText, jumpOnMobile));
      else if (/^https?:\/\//i.test(href)) {
        const link = node('a', '', linkText);
        link.href = href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        target.append(link);
      } else target.append(whole);
    } else if (bold || underscoreBold || strike || italic) {
      const inner = node(bold || underscoreBold ? 'strong' : strike ? 'del' : 'em');
      appendInline(inner, bold || underscoreBold || strike || italic, jumpOnMobile, depth + 1);
      target.append(inner);
    } else target.append(seekButton(timestampSeconds(whole), whole, jumpOnMobile));
  }
  target.append(source.slice(offset));
}

function markdown(target, source, jumpOnMobile = false) {
  const lines = text(source).replace(/\r\n?/g, '\n').split('\n');
  const out = document.createDocumentFragment();
  const cells = line => line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
  const tableDivider = line => !!line && line.includes('|') && cells(line).every(cell => /^:?-{2,}:?$/.test(cell));
  let list = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    const item = line.match(/^([-+*]|\d+[.)、])\s+(.+)$/);
    if (item) {
      const kind = /^\d/.test(item[1]) ? 'ol' : 'ul';
      if (list?.localName !== kind) {
        list = node(kind);
        out.append(list);
      }
      const li = node('li');
      appendInline(li, item[2], jumpOnMobile);
      list.append(li);
      continue;
    }
    list = null;
    if (!line) continue;
    if (/^```/.test(line)) {
      const code = [];
      while (++i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i]);
      const pre = node('pre');
      pre.append(node('code', '', code.join('\n')));
      out.append(pre);
      continue;
    }
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(line)) { out.append(node('hr')); continue; }
    if (line.includes('|') && tableDivider(lines[i + 1])) {
      const box = node('div', 'table-scroll');
      const table = node('table');
      const headerRow = table.createTHead().insertRow();
      for (const cell of cells(line)) {
        const th = node('th');
        th.scope = 'col';
        appendInline(th, cell, jumpOnMobile);
        headerRow.append(th);
      }
      const tbody = table.createTBody();
      i += 1;
      while (lines[i + 1]?.includes('|')) {
        const row = tbody.insertRow();
        for (const cell of cells(lines[++i])) appendInline(row.insertCell(), cell, jumpOnMobile);
      }
      box.append(table);
      out.append(box);
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    const quote = line.match(/^>\s?(.*)$/);
    const paragraph = node(heading ? 'h' + Math.min(5, heading[1].length + 2) : quote ? 'blockquote' : 'p');
    appendInline(paragraph, heading?.[2] ?? quote?.[1] ?? line, jumpOnMobile);
    out.append(paragraph);
  }
  target.replaceChildren(out);
}

function statusTone(video) {
  if (!video) return '';
  if (busyStatuses.has(video.status)) return 'busy';
  return video.status === 'ready' || video.status === 'failed' ? video.status : '';
}

function progressValue(video) {
  return clamp(number(video?.progress) || 0, 0, 100);
}

function hasThumbnail(video) {
  return video.status === 'ready' || !!video.finished || progressValue(video) >= 16;
}

function makeVideoCard(video) {
  const li = node('li');
  const select = button('', 'video-item', () => selectVideo(li.dataset.videoId, { focusTitle: narrow.matches }));
  li.dataset.videoId = video.id;
  const thumb = node('span', 'video-thumb');
  thumb.setAttribute('aria-hidden', 'true');
  thumb.append(node('span', 'icon icon-play'));
  const body = node('span', 'video-item-text');
  const title = node('span', 'video-item-title');
  const details = node('span', 'video-item-meta');
  const status = node('span', 'video-item-state');
  const dot = node('span', 'status-dot');
  dot.setAttribute('aria-hidden', 'true');
  const statusText = document.createTextNode('');
  status.append(dot, statusText);
  const length = node('span');
  details.append(status, length);
  const bar = node('progress');
  bar.max = 100;
  bar.setAttribute('aria-label', '解析进度');
  body.append(title, details, bar);
  select.append(thumb, body);
  li.append(select);
  return { li, select, thumb, title, status, statusText, length, bar, thumbVersion: null };
}

function renderLibrary() {
  const titleQuery = $('library-search').value.trim().toLocaleLowerCase();
  const list = $('video-list');
  let visible = 0;
  let nextNode = list.firstElementChild;
  const ids = new Set();
  for (const video of state.videos) {
    if (!video?.id || ids.has(video.id)) continue;
    ids.add(video.id);
    let card = state.cards.get(video.id);
    if (!card) {
      card = makeVideoCard(video);
      state.cards.set(video.id, card);
    }
    if (card.li !== nextNode) list.insertBefore(card.li, nextNode);
    nextNode = card.li.nextElementSibling;

    const title = text(video.title) || text(video.filename) || '未命名视频';
    const tone = statusTone(video);
    const shown = !titleQuery || `${title} ${text(video.filename)}`.toLocaleLowerCase().includes(titleQuery);
    const length = number(video.duration);
    const progress = progressValue(video);
    if (shown) visible += 1;
    card.li.hidden = !shown;
    card.title.textContent = title;
    card.select.title = title;
    if (state.view?.id === video.id) card.select.setAttribute('aria-current', 'true');
    else card.select.removeAttribute('aria-current');
    card.status.dataset.tone = tone;
    card.statusText.nodeValue = (statusLabels[video.status] || '本地视频') + (tone === 'busy' ? ` ${Math.round(progress)}%` : '');
    card.length.textContent = Number.isFinite(length) && length > 0 ? `· ${formatTime(length)}` : '';
    card.bar.hidden = tone !== 'busy';
    if (!card.bar.hidden) card.bar.value = progress;
    const thumbVersion = hasThumbnail(video) ? String(video.finished || 'draft') : null;
    if (thumbVersion && thumbVersion !== card.thumbVersion) {
      card.thumbVersion = thumbVersion;
      card.thumb.querySelector('img')?.remove();
      const image = node('img');
      image.alt = '';
      image.loading = 'lazy';
      image.decoding = 'async';
      image.addEventListener('error', () => image.remove(), { once: true });
      image.src = videoPath(video.id, '/thumb') + '?v=' + encodeURIComponent(thumbVersion);
      card.thumb.append(image);
    }
  }
  for (const [id, card] of state.cards) {
    if (!ids.has(id)) { card.li.remove(); state.cards.delete(id); }
  }
  $('library-count').textContent = String(ids.size);
  $('library-empty').hidden = visible > 0;
  $('library-empty').textContent = !state.listLoaded ? (state.listError ? '视频库暂不可用' : '正在读取视频库…') : titleQuery ? '没有匹配的视频' : '视频库为空';
  $('library-notice').hidden = !state.listError;
  $('library-notice-text').textContent = state.listError;
  if (!state.view) $('empty-text').textContent = !state.listLoaded && state.listError ? '视频库暂不可用，可重试或导入本地视频。' : '从视频库选择，或导入本地视频开始解析。';
}

function scheduleLibraryRefresh() {
  clearTimeout(state.listTimer);
  const interval = state.videos.some(video => busyStatuses.has(video.status)) ? 2000 : 12000;
  state.listTimer = setTimeout(() => refreshLibrary(), document.hidden ? Math.max(interval, 12000) : interval);
}

async function refreshLibrary({ preferred = null, manual = false } = {}) {
  const request = ++state.listRequest;
  try {
    const result = await jsonRequest('/api/videos');
    if (state.listRequest !== request) return;
    const firstLoad = !state.listLoaded;
    state.listLoaded = true;
    state.listError = '';
    state.videos = Array.isArray(result.videos) ? result.videos.filter(record => record?.id) : [];
    if (preferred && state.videos.some(video => video.id === preferred)) selectVideo(preferred);
    else if (state.view) {
      const selected = state.videos.find(video => video.id === state.view.id);
      if (selected) updateFromLibrary(state.view, selected);
      else selectVideo(state.videos[0]?.id ?? null);
    } else if (firstLoad || state.videos.length) {
      const last = storeGet('localStorage', 'vtomd.workbench.last-video');
      const match = state.videos.find(video => video.id === last);
      selectVideo(match?.id ?? state.videos[0]?.id ?? null);
    }
    renderLibrary();
  } catch (err) {
    if (state.listRequest !== request) return;
    state.listError = `视频库读取失败：${err.message}`;
    renderLibrary();
    if (manual || preferred) toast(state.listError, true);
  } finally {
    if (state.listRequest === request) scheduleLibraryRefresh();
  }
}

function showLibrary(open, returnFocus = true) {
  open = open && narrow.matches;
  $('workspace').classList.toggle('library-open', open);
  $('library-scrim').hidden = !open;
  $('open-library').setAttribute('aria-expanded', String(open));
  $('stage').inert = open;
  $('chat-panel').inert = open;
  if (open) $('close-library').focus();
  else if (returnFocus && narrow.matches) $('open-library').focus();
}

$('open-library').addEventListener('click', () => showLibrary($('library-scrim').hidden));
$('close-library').addEventListener('click', () => showLibrary(false));
$('library-scrim').addEventListener('click', () => showLibrary(false));
narrow.addEventListener('change', () => showLibrary(false, false));
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !$('library-scrim').hidden && !$('settings-dialog').open) showLibrary(false);
});
$('library-search').addEventListener('input', renderLibrary);
$('retry-library').addEventListener('click', () => refreshLibrary({ manual: true }));
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshLibrary(); });

function localVideoFile(file) {
  return file.type.startsWith('video/') || /\.(mp4|mov|mkv|avi|webm|m4v|ts|m2ts|flv|wmv|mpg|mpeg|3gp|ogv|vob|mts|rmvb)$/i.test(file.name);
}

async function uploadVideos(files) {
  const videos = [...files].filter(localVideoFile);
  if (!videos.length) { toast('请选择一个本地视频文件。', true); return; }
  if (videos.length !== files.length) toast('已跳过非视频文件。', true);
  if (state.uploadCount) { toast('上传正在进行，请稍候。'); return; }
  state.uploadCount = videos.length;
  if (narrow.matches) showLibrary(true);
  $('upload-feedback').hidden = false;
  $('upload-feedback').dataset.error = 'false';
  const progress = $('upload-progress');
  progress.hidden = false;
  const label = $('upload-label');
  let last = null;
  let failures = 0;
  let lastError = '';
  for (const [index, file] of videos.entries()) {
    const prefix = videos.length > 1 ? `${index + 1}/${videos.length} · ` : '';
    progress.value = 0;
    label.textContent = `${prefix}正在上传 ${file.name}`;
    try {
      const result = await new Promise((resolve, reject) => {
        const request = new XMLHttpRequest();
        // Attach upload listeners before opening to support browser progress reporting.
        request.upload.addEventListener('progress', event => {
          if (event.lengthComputable) {
            progress.value = 100 * event.loaded / event.total;
            if (progress.value >= 100) label.textContent = `${prefix}正在保存 ${file.name}`;
          } else progress.removeAttribute('value');
        });
        request.addEventListener('load', () => {
          const data = request.response;
          if (request.status >= 200 && request.status < 300 && data?.id) resolve(data);
          else reject(new Error(responseError(data, request.status)));
        });
        request.addEventListener('error', () => reject(new Error('网络连接中断')));
        request.addEventListener('abort', () => reject(new Error('上传已取消')));
        request.open('POST', '/api/videos');
        request.responseType = 'json';
        const body = new FormData();
        body.append('file', file);
        request.send(body);
      });
      last = result.id;
    } catch (err) {
      failures += 1;
      lastError = `${file.name} · ${err.message}`;
      toast(`上传失败 · ${lastError}`, true);
    }
  }
  state.uploadCount = 0;
  $('upload-feedback').hidden = !failures;
  if (failures) {
    $('upload-feedback').dataset.error = 'true';
    progress.hidden = true;
    label.textContent = videos.length === 1 ? `上传失败 · ${lastError}` : `${failures} 个视频上传失败 · ${lastError}`;
  }
  if (last) {
    if (!failures) toast(videos.length === 1 ? '视频已上传，正在准备解析。' : `已上传 ${videos.length} 个视频。`);
    $('library-search').value = '';
    await refreshLibrary({ preferred: last });
    showLibrary(false, false);
  }
}

$('video-file').addEventListener('change', event => {
  const files = [...event.target.files];
  event.target.value = '';
  if (files.length) uploadVideos(files);
});
for (const id of ['drop-zone', 'empty-upload']) $(id).addEventListener('click', () => $('video-file').click());
const drop = $('drop-zone');
function isFileDrag(event) { return Array.from(event.dataTransfer?.types ?? []).includes('Files'); }
drop.addEventListener('dragover', event => {
  if (!isFileDrag(event)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
  drop.classList.add('is-dragging');
});
drop.addEventListener('dragleave', event => { if (!drop.contains(event.relatedTarget)) drop.classList.remove('is-dragging'); });
drop.addEventListener('drop', event => {
  event.preventDefault();
  drop.classList.remove('is-dragging');
  if (event.dataTransfer.files.length) uploadVideos(event.dataTransfer.files);
});
// A file dropped off-target should not navigate away from the workspace.
for (const name of ['dragover', 'drop']) document.addEventListener(name, event => { if (isFileDrag(event)) event.preventDefault(); });

function selectVideo(id, { focusTitle = false } = {}) {
  if (id && state.view?.id === id) {
    showLibrary(false, false);
    if (focusTitle) $('video-title').focus();
    return;
  }
  const previous = state.view;
  previous?.controller.abort();
  previous?.playback.controller?.abort();
  previous?.chat.stream?.controller.abort();
  previous?.chat.historyController?.abort();
  state.view = null;
  media.pause();
  media.removeAttribute('src');
  media.removeAttribute('poster');
  media.load();
  if (id) {
    const meta = state.videos.find(video => video.id === id) || { id };
    state.view = {
      id, meta, listVersion: archiveVersion(meta), controller: new AbortController(),
      detailRequest: 0, detailError: '', detailLoading: true, action: '',
      manifest: null, segments: [], prefixEnds: [], active: null, playhead: 0, pendingSeek: null,
      tab: 'segments', markers: [], rows: [], transcriptRows: [], stripDuration: 0,
      playback: { state: 'idle', url: '', controller: null, force: false, played: false },
      chat: makeChat(id),
    };
  }
  storeSet('localStorage', 'vtomd.workbench.last-video', id);
  const view = state.view;
  $('stage-empty').hidden = !!view;
  $('video-workspace').hidden = !view;
  if (view) {
    showLibrary(false, false);
    $('stage').scrollTop = 0;
    if (mobile.matches && focusTitle) $('stage').scrollIntoView({ block: 'start' });
    renderVideoHeading(view);
    setArchiveTab(view, 'segments');
    renderManifest(view, null);
    renderDraft(view);
    renderChat(view, true);
    loadVideoDetail(view);
    loadChat(view);
    if (focusTitle) $('video-title').focus({ preventScroll: true });
  } else {
    renderDraft(null);
    renderChat(null, true);
  }
  renderLibrary();
}

function archiveVersion(meta) {
  return [meta.status, meta.finished, meta.error, meta.keep_archive].join('|');
}

function updateFromLibrary(view, meta) {
  if (state.view !== view) return;
  const signature = archiveVersion(meta);
  const changed = view.listVersion !== signature;
  view.listVersion = signature;
  view.meta = { ...view.meta, ...meta };
  if (changed && !busyStatuses.has(meta.status)) loadVideoDetail(view);
  ensurePlayback(view);
  renderVideoHeading(view);
  updateComposer(view);
}

async function loadVideoDetail(view) {
  const sequence = ++view.detailRequest;
  view.detailError = '';
  view.detailLoading = !view.manifest;
  renderVideoHeading(view);
  updateComposer(view);
  try {
    const data = await jsonRequest(videoPath(view.id), { signal: view.controller.signal });
    if (state.view !== view || sequence !== view.detailRequest) return;
    const { manifest, ...meta } = data;
    view.meta = { ...view.meta, ...meta };
    if (manifest && typeof manifest === 'object') renderManifest(view, manifest);
    else if (!busyStatuses.has(view.meta.status)) renderManifest(view, null);
    ensurePlayback(view);
  } catch (err) {
    if (state.view !== view || sequence !== view.detailRequest || view.controller.signal.aborted) return;
    view.detailError = `读取档案失败 · ${err.message}`;
    ensurePlayback(view);
  } finally {
    if (state.view === view && sequence === view.detailRequest) {
      view.detailLoading = false;
      renderVideoHeading(view);
      renderActiveSegment(view, true);
      updateComposer(view);
      renderSuggestions(view);
    }
  }
}

function archiveUsable(view) {
  return !!view?.manifest && view.meta.status === 'ready';
}

function renderVideoHeading(view) {
  const video = view.meta;
  const title = text(video.title) || text(video.filename) || '未命名视频';
  const tone = statusTone(video);
  const percentage = progressValue(video);
  const specs = [];
  const duration = number(video.duration);
  if (Number.isFinite(duration) && duration > 0) specs.push(formatTime(duration));
  if (number(video.width) > 0 && number(video.height) > 0) specs.push(`${video.width} × ${video.height}`);
  if (text(video.suffix)) specs.push(video.suffix.replace(/^\./, '').toUpperCase());
  $('video-title').textContent = title;
  $('archive-status').dataset.tone = tone;
  $('archive-status').textContent = (statusLabels[video.status] || '本地视频') + (tone === 'busy' ? ` ${Math.round(percentage)}%` : '');
  $('video-specs').textContent = specs.join(' · ');
  $('reindex-video').disabled = tone === 'busy' || !!view.action;
  $('delete-video').disabled = !!view.action;
  const warning = text(view.manifest?.warning) || text(video.warning);
  const error = view.detailError || text(video.error) || text(video.download_error);
  const stage = text(video.stage);
  const message = error || (tone === 'busy' ? [stage || '正在建立视频档案', view.manifest ? '仍可查看原档案' : ''].filter(Boolean).join(' · ') : warning || (view.detailLoading ? '正在读取视频档案…' : ''));
  $('archive-notice').hidden = !message;
  $('archive-notice').dataset.error = String(!!error);
  $('archive-notice-text').textContent = message;
  $('archive-progress').hidden = tone !== 'busy';
  if (tone === 'busy') $('archive-progress').value = percentage;
  $('retry-archive').hidden = !view.detailError;
  if (!media.hasAttribute('poster') && hasThumbnail(video)) media.poster = videoPath(view.id, '/thumb') + '?v=' + encodeURIComponent(video.finished || 'draft');
}

$('retry-archive').addEventListener('click', () => { if (state.view) loadVideoDetail(state.view); });
$('reindex-video').addEventListener('click', async () => {
  const view = state.view;
  if (!view || view.action) return;
  view.action = 'reindex';
  renderVideoHeading(view);
  try {
    await jsonRequest(videoPath(view.id, '/reindex'), { method: 'POST' });
    if (state.view === view) {
      view.meta = { ...view.meta, status: 'queued', progress: 0, stage: '重新排队', error: '', warning: '' };
      renderVideoHeading(view);
      updateComposer(view);
      toast('已加入重新解析队列。');
    }
    refreshLibrary();
  } catch (err) {
    if (state.view === view) toast(err.message, true);
  } finally {
    view.action = '';
    if (state.view === view) renderVideoHeading(view);
  }
});
$('delete-video').addEventListener('click', async () => {
  const view = state.view;
  if (!view || view.action || !confirm(`删除「${text(view.meta.title) || '此视频'}」和它的档案、问答记录？此操作无法撤销。`)) return;
  view.action = 'delete';
  const playbackTime = view.playhead;
  media.pause();
  media.removeAttribute('src');
  media.load();
  view.playback.url = '';
  view.playback.controller?.abort();
  view.chat.stream?.controller.abort();
  renderVideoHeading(view);
  renderPlayback(view);
  try {
    await jsonRequest(videoPath(view.id), { method: 'DELETE' });
    storeSet('sessionStorage', branchStorageKey(view.id), null);
    for (const branch of view.chat.branches) storeSet('sessionStorage', draftKey(view.id, branch.id), null);
    state.listRequest += 1;
    state.videos = state.videos.filter(video => video.id !== view.id);
    if (state.view === view) selectVideo(state.videos[0]?.id ?? null);
    else renderLibrary();
    toast('视频已删除。');
    refreshLibrary();
  } catch (err) {
    if (state.view === view) {
      toast(err.message, true);
      view.pendingSeek = playbackTime;
      view.action = '';
      if (busyStatuses.has(view.meta.status)) view.playback.state = 'idle';
      else preparePlayback(view);
    }
  } finally {
    view.action = '';
    if (state.view === view) { renderVideoHeading(view); renderPlayback(view); }
  }
});

/* Playback preparation and media synchronization use independent state from parsing. */
function mediaDuration(view) {
  if (view.playback.url && media.currentSrc === view.playback.url && Number.isFinite(media.duration) && media.duration > 0) return media.duration;
  const duration = number(view.meta.duration);
  return duration > 0 ? duration : view.prefixEnds.at(-1) || 0;
}

function ensurePlayback(view) {
  if (state.view !== view || view.action === 'delete') return;
  if (view.playback.state === 'idle' && !busyStatuses.has(view.meta.status) && view.meta.status) preparePlayback(view);
  else renderPlayback(view);
}

function localPlaybackUrl(input) {
  if (!text(input)) throw new Error('服务器没有返回播放地址');
  const parsed = new URL(input, location.href);
  if (parsed.origin !== location.origin || !/^https?:$/.test(parsed.protocol)) throw new Error('服务器没有返回本地播放地址');
  return parsed.href;
}

async function preparePlayback(view, force = false) {
  if (state.view !== view) return;
  const playback = view.playback;
  playback.controller?.abort();
  const controller = new AbortController();
  playback.controller = controller;
  playback.state = 'preparing';
  playback.error = '';
  playback.force = force;
  playback.played = false;
  if (playback.url) {
    view.pendingSeek = view.playhead;
    playback.url = '';
    media.removeAttribute('src');
    media.load();
  }
  renderPlayback(view);
  const active = () => state.view === view && playback.controller === controller && !controller.signal.aborted;
  const route = videoPath(view.id, '/playback');
  try {
    let info = await jsonRequest(route + (force ? '?force=true' : ''), { method: 'POST', signal: controller.signal });
    let failures = 0;
    let idle = 0;
    while (active()) {
      if (info?.status === 'ready') {
        playback.url = localPlaybackUrl(info.url);
        playback.state = 'ready';
        media.src = playback.url;
        renderPlayback(view);
        return;
      }
      if (info?.status === 'failed') throw new Error(text(info.error) || '兼容播放文件生成失败');
      if (info?.status === 'idle' && ++idle > 5) throw new Error('服务器未开始准备播放，请重试');
      if (info && !['idle', 'preparing'].includes(info.status)) throw new Error('服务器返回了未知的播放状态');
      await wait(failures ? Math.min(6000, 1200 * 2 ** failures) : 1400, controller.signal);
      try {
        info = await jsonRequest(route, { signal: controller.signal });
        failures = 0;
      } catch (err) {
        if (!active()) return;
        failures += 1;
        if (failures >= 4) throw err;
        info = null;
      }
    }
  } catch (err) {
    if (!active()) return;
    playback.state = 'failed';
    playback.error = err.message;
    renderPlayback(view);
  }
}

function renderPlayback(view) {
  const { playback } = view;
  const ready = playback.state === 'ready' && !!playback.url && view.action !== 'delete';
  const preparing = playback.state === 'preparing';
  const failed = playback.state === 'failed';
  const busy = busyStatuses.has(view.meta.status);
  const compatible = playback.force || ['.ts', '.m2ts', '.mts'].includes(text(view.meta.suffix).toLowerCase());
  const title = failed ? '暂时无法播放' : preparing ? (compatible ? '正在准备兼容播放' : '正在准备播放') : busy ? '视频正在解析' : '正在读取视频';
  const message = failed ? playback.error : preparing && compatible ? '兼容文件就绪后即可播放，原视频会保留。' : busy ? '解析完成后会自动准备播放器。' : '';
  $('playback-overlay').hidden = ready;
  $('playback-spinner').hidden = failed;
  $('playback-title').textContent = title;
  $('playback-message').textContent = message || '';
  $('playback-message').hidden = !message;
  $('retry-playback').hidden = !failed;
  for (const id of ['play-toggle', 'mute-toggle', 'volume', 'playback-rate', 'fullscreen']) $(id).disabled = !ready;
  media.classList.toggle('has-source', ready);
  $('play-overlay').hidden = !ready || !media.paused || playback.played;
  syncControlLabels(view);
  syncTimeline(view);
}

$('retry-playback').addEventListener('click', () => {
  const view = state.view;
  if (view) preparePlayback(view, view.playback.force);
});

function currentMediaView() {
  const view = state.view;
  if (!view?.playback.url || media.src !== view.playback.url || (media.currentSrc && media.currentSrc !== view.playback.url)) return null;
  return view;
}

function applyPendingSeek(view) {
  if (view.pendingSeek == null || media.readyState < 1 || currentMediaView() !== view) return;
  const duration = mediaDuration(view);
  const target = clamp(view.pendingSeek, 0, duration || view.pendingSeek);
  view.pendingSeek = null;
  try { media.currentTime = target; } catch { view.pendingSeek = target; }
}

function syncControlLabels(view) {
  const paused = media.paused || !view.playback.url;
  $('play-toggle').firstElementChild.className = paused ? 'icon icon-play' : 'icon icon-pause';
  $('play-toggle').setAttribute('aria-label', paused ? '播放' : '暂停');
  $('play-toggle').title = paused ? '播放（空格）' : '暂停（空格）';
  $('play-overlay').hidden = !view.playback.url || view.playback.state !== 'ready' || !paused || view.playback.played;
  $('mute-toggle').classList.toggle('is-muted', media.muted || media.volume === 0);
  $('mute-toggle').setAttribute('aria-pressed', String(media.muted));
  $('mute-toggle').setAttribute('aria-label', media.muted ? '取消静音' : '静音');
  $('mute-toggle').title = media.muted ? '取消静音（M）' : '静音（M）';
  $('volume').value = media.volume;
  $('playback-rate').value = String(media.playbackRate);
}

function togglePlay() {
  const view = currentMediaView();
  if (!view || view.playback.state !== 'ready') return;
  if (media.paused) media.play().catch(err => {
    if (currentMediaView() === view && err.name !== 'AbortError' && view.playback.state !== 'failed') toast('无法开始播放，请重试。', true);
  });
  else media.pause();
}

function toggleMute() {
  if (!currentMediaView()) return;
  if (media.volume === 0 && !media.muted) media.volume = .5;
  else media.muted = !media.muted;
}

async function toggleFullscreen() {
  if (!currentMediaView()) return;
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else if ($('player-card').requestFullscreen) await $('player-card').requestFullscreen();
    else if (media.webkitEnterFullscreen) media.webkitEnterFullscreen();
    else toast('当前浏览器不支持全屏。', true);
  } catch { toast('无法进入全屏。', true); }
}

$('play-toggle').addEventListener('click', togglePlay);
$('play-overlay').addEventListener('click', togglePlay);
media.addEventListener('click', togglePlay);
$('mute-toggle').addEventListener('click', toggleMute);
$('volume').addEventListener('input', event => { media.volume = Number(event.target.value); if (media.muted) media.muted = false; });
$('playback-rate').addEventListener('change', event => { media.playbackRate = Number(event.target.value); });
$('fullscreen').addEventListener('click', toggleFullscreen);
document.addEventListener('fullscreenchange', () => {
  const label = document.fullscreenElement ? '退出全屏' : '全屏';
  $('fullscreen').setAttribute('aria-label', label);
  $('fullscreen').title = `${label}（F）`;
});
$('media-viewport').addEventListener('keydown', event => {
  if (event.target !== event.currentTarget || !state.view || event.altKey || event.ctrlKey || event.metaKey) return;
  const key = event.key.toLowerCase();
  if (key === ' ' || key === 'enter') togglePlay();
  else if (key === 'arrowleft' || key === 'arrowright') seekTo(state.view.playhead + (key === 'arrowleft' ? -5 : 5));
  else if (key === 'm') toggleMute();
  else if (key === 'f') toggleFullscreen();
  else return;
  event.preventDefault();
});
for (const eventName of ['timeupdate', 'seeking', 'seeked', 'loadedmetadata', 'durationchange', 'ended']) {
  media.addEventListener(eventName, () => {
    const view = currentMediaView();
    if (!view || media.readyState < 1) return;
    if (eventName === 'loadedmetadata' || eventName === 'durationchange') {
      applyPendingSeek(view);
      updateComposer(view);
    }
    view.playhead = view.pendingSeek ?? media.currentTime;
    syncTimeline(view);
  });
}
for (const eventName of ['play', 'pause', 'ended', 'volumechange', 'ratechange']) {
  media.addEventListener(eventName, () => {
    const view = currentMediaView();
    if (!view) return;
    if (eventName === 'play') view.playback.played = true;
    syncControlLabels(view);
  });
}
media.addEventListener('error', () => {
  const view = currentMediaView();
  if (!view || !media.error) return;
  view.playback.state = 'failed';
  view.playback.force = true;
  view.playback.error = '浏览器无法读取此视频。重试将请求兼容版本。';
  renderPlayback(view);
});

function seekTo(seconds, { jumpOnMobile = false } = {}) {
  const view = state.view;
  if (!view || !Number.isFinite(seconds)) return;
  const duration = mediaDuration(view);
  view.playhead = clamp(seconds, 0, duration || Math.max(0, seconds));
  view.pendingSeek = view.playhead;
  applyPendingSeek(view);
  syncTimeline(view);
  if (jumpOnMobile && mobile.matches) $('stage').scrollIntoView({ block: 'start' });
}

scrubber.addEventListener('input', () => seekTo(Number(scrubber.value)));
scrubber.addEventListener('keydown', event => {
  if (!state.view || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
  event.preventDefault();
  const forward = event.key === 'ArrowRight' || event.key === 'ArrowUp';
  seekTo(state.view.playhead + (forward ? 5 : -5));
});
$('timeline-segments').addEventListener('click', event => {
  const view = state.view;
  if (!view || !view.segments.length) return;
  const rect = event.currentTarget.getBoundingClientRect();
  const seconds = clamp((event.clientX - rect.left) / rect.width, 0, 1) * mediaDuration(view);
  const index = segmentAt(view, seconds);
  seekTo(index < 0 ? seconds : view.segments[index].start);
});

function normalizeSegments(raw, duration) {
  if (!Array.isArray(raw)) return [];
  const sorted = raw.filter(item => item && Number.isFinite(number(item.start)) && number(item.start) >= 0)
    .map(item => ({ ...item, start: number(item.start), end: number(item.end) }))
    .sort((a, b) => a.start - b.start || (a.end || 0) - (b.end || 0));
  return sorted.map((item, index) => {
    const end = Number.isFinite(item.end) ? item.end : sorted[index + 1]?.start ?? duration;
    return { ...item, end };
  }).filter(item => Number.isFinite(item.end) && item.end > item.start);
}

function segmentAt(view, seconds) {
  const { segments, prefixEnds } = view;
  let low = 0;
  let high = segments.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (segments[mid].start <= seconds) low = mid + 1;
    else high = mid;
  }
  const index = low - 1;
  if (index < 0 || prefixEnds[index] <= seconds) return -1;
  if (segments[index].end > seconds) return index;
  // Old overlapping intervals can still cover the playhead after a shorter interval ends.
  low = 0;
  high = index;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (prefixEnds[mid] > seconds) high = mid;
    else low = mid + 1;
  }
  return low;
}

function segmentContent(segment) {
  const explanation = text(segment.explanation);
  if (explanation) return { body: explanation, source: '' };
  const gist = text(segment.gist);
  if (gist) return { body: gist, source: '片段要点' };
  const visual = text(segment.visual);
  const speech = text(segment.transcript);
  const screen = text(segment.screen_text);
  const observations = [visual && `**画面** ${visual}`, speech && `**语音** ${speech}`, screen && `**屏幕文字** ${screen}`].filter(Boolean);
  return { body: observations.join('\n'), source: observations.length ? '档案中的画面、语音或文字记录' : '' };
}

function syncTimeline(view) {
  const duration = mediaDuration(view);
  const time = Math.max(0, view.playhead || 0);
  const ready = duration > 0;
  if (Number(scrubber.max) !== duration) scrubber.max = duration;
  scrubber.disabled = !ready;
  scrubber.value = Math.min(time, duration);
  scrubber.style.setProperty('--played', `${ready ? clamp(time / duration * 100, 0, 100) : 0}%`);
  const current = formatTime(time);
  const total = ready ? formatTime(duration) : '--:--';
  if ($('current-time').textContent !== current || $('total-time').textContent !== total) {
    $('current-time').textContent = current;
    $('total-time').textContent = total;
    scrubber.setAttribute('aria-valuetext', `${current} / ${total}`);
  }
  if (view.stripDuration !== duration) renderTimelineStrip(view, duration);
  renderActiveSegment(view);
}

function renderTimelineStrip(view, duration) {
  const strip = $('timeline-segments');
  const marks = document.createDocumentFragment();
  strip.classList.toggle('has-segments', !!view.segments.length && duration > 0);
  view.stripDuration = duration;
  view.markers = view.segments.map((segment, index) => {
    if (!(duration > 0) || segment.start >= duration) return null;
    const marker = node('span');
    marker.title = rangeLabel(segment.start, segment.end);
    marker.style.left = `${segment.start / duration * 100}%`;
    marker.style.width = `${(Math.min(segment.end, duration) - segment.start) / duration * 100}%`;
    marker.classList.toggle('is-active', index === view.active);
    marks.append(marker);
    return marker;
  });
  strip.replaceChildren(marks);
  markQuestionRange(view);
  $('timeline-end').textContent = duration > 0 ? formatTime(duration) : '--:--';
}

function markActive(element, active) {
  if (!element) return;
  element.classList.toggle('is-active', active);
  if (element.matches('button')) {
    if (active) element.setAttribute('aria-current', 'true');
    else element.removeAttribute('aria-current');
  }
}

function renderActiveSegment(view, force = false) {
  let index = segmentAt(view, view.playhead);
  if (index < 0 && currentMediaView() === view && media.ended && view.segments.length) {
    // A remux can add a fraction of a second after the archived final frame.
    const end = view.prefixEnds.at(-1);
    if (view.playhead >= end && view.playhead - end <= .25) index = segmentAt(view, end - 0.000001);
  }
  if (index === view.active && !force) return;
  if (view.active != null) {
    for (const group of [view.markers, view.rows, view.transcriptRows]) markActive(group[view.active], false);
  }
  view.active = index;
  for (const group of [view.markers, view.rows, view.transcriptRows]) markActive(group[index], true);
  const segment = view.segments[index];
  const body = $('active-explanation');
  const source = $('active-source');
  const content = segment ? segmentContent(segment) : null;
  $('active-segment-time').textContent = segment ? rangeLabel(segment.start, segment.end) : '';
  body.classList.toggle('is-placeholder', !content?.body);
  if (content?.body) markdown(body, content.body);
  else body.textContent = segment ? '档案没有记录此片段的内容。' : view.segments.length ? '当前时间没有对应片段。' : view.detailLoading || busyStatuses.has(view.meta.status) ? '档案完成后，片段解析会随播放进度显示。' : '此视频没有可用的片段解析。';
  source.textContent = content?.source || '';
  source.hidden = !content?.source;
  $('ask-segment').disabled = !segment || !canCompose(view);
  $('locate-segment').hidden = !segment || view.tab !== 'segments';
}

function renderManifest(view, manifest) {
  view.manifest = manifest;
  view.segments = normalizeSegments(manifest?.segments, number(view.meta.duration));
  let maxEnd = 0;
  view.prefixEnds = view.segments.map(segment => { maxEnd = Math.max(maxEnd, segment.end); return maxEnd; });
  view.active = null;
  view.rows = [];
  view.transcriptRows = [];
  view.renderedTabs = new Set();
  $('segment-count').textContent = view.segments.length ? String(view.segments.length) : '';
  for (const id of ['segment-list', 'panel-overview', 'panel-transcript']) $(id).replaceChildren();
  renderArchiveTab(view);
  renderTimelineStrip(view, mediaDuration(view));
  syncTimeline(view);
}

function archivePlaceholder(container, label) {
  container.append(node('p', 'archive-placeholder', label));
}

function seekRow(view, segment, kind, label) {
  const row = button('', `${kind}-row`, () => { if (state.view === view) seekTo(segment.start); });
  row.dataset.start = String(segment.start);
  row.dataset.end = String(segment.end);
  row.append(node('time', '', kind === 'segment' ? rangeLabel(segment.start, segment.end) : formatTime(segment.start)), node('span', kind === 'segment' ? 'segment-preview' : '', label));
  return row;
}

function renderArchiveTab(view) {
  const tab = view.tab;
  if (view.renderedTabs.has(tab)) return;
  view.renderedTabs.add(tab);
  const manifest = view.manifest;
  const target = $(tab === 'segments' ? 'segment-list' : `panel-${tab}`);
  if (!manifest) {
    archivePlaceholder(target, view.meta.status === 'failed' ? '解析失败，档案尚未生成。' : '视频解析完成后可查看此档案。');
    return;
  }
  if (tab === 'segments') {
    const list = document.createDocumentFragment();
    view.rows = view.segments.map((segment, index) => {
      const label = text(segment.gist) || text(segment.explanation) || text(segment.visual) || text(segment.transcript) || text(segment.screen_text) || '暂无片段内容';
      const row = seekRow(view, segment, 'segment', label);
      markActive(row, index === view.active);
      list.append(row);
      return row;
    });
    if (!view.rows.length) archivePlaceholder(target, '档案没有记录视频片段。');
    else target.append(list);
  } else if (tab === 'transcript') {
    const list = document.createDocumentFragment();
    view.transcriptRows = view.segments.map((segment, index) => {
      const label = text(segment.transcript);
      if (!label) return null;
      const row = seekRow(view, segment, 'transcript', label);
      markActive(row, index === view.active);
      list.append(row);
      return row;
    });
    if (list.childNodes.length) target.append(list);
    else if (text(manifest.transcript_full)) {
      const copy = node('div', 'markdown prose-pane');
      markdown(copy, manifest.transcript_full);
      target.append(copy);
    } else archivePlaceholder(target, '这个档案没有语音转写。');
  } else {
    if (text(manifest.overview)) {
      target.append(node('h3', '', '主旨'));
      const copy = node('div', 'markdown');
      markdown(copy, manifest.overview);
      target.append(copy);
    }
    if (Array.isArray(manifest.outline) && manifest.outline.some(text)) {
      target.append(node('h3', '', '内容结构'));
      const list = node('ol', 'markdown');
      for (const item of manifest.outline.map(text).filter(Boolean)) {
        const li = node('li');
        appendInline(li, item);
        list.append(li);
      }
      target.append(list);
    }
    if (Array.isArray(manifest.entities) && manifest.entities.some(text)) {
      target.append(node('h3', '', '关键词'));
      const tags = node('div', 'overview-tags');
      for (const item of manifest.entities.map(text).filter(Boolean)) tags.append(node('span', '', item));
      target.append(tags);
    }
    if (Array.isArray(manifest.followups) && manifest.followups.some(text)) {
      target.append(node('h3', '', '可追问'));
      const prompts = node('div', 'overview-questions');
      for (const item of manifest.followups.map(text).filter(Boolean)) prompts.append(button(item, 'button button-outline', () => prefillQuestion(item)));
      target.append(prompts);
    }
    if (!target.childNodes.length) archivePlaceholder(target, '这个档案没有全片概览。');
  }
}

const archiveTabs = ['segments', 'overview', 'transcript'];
function setArchiveTab(view, tab, focus = false) {
  view.tab = tab;
  for (const name of archiveTabs) {
    const selected = name === tab;
    $(`tab-${name}`).setAttribute('aria-selected', String(selected));
    $(`tab-${name}`).tabIndex = selected ? 0 : -1;
    $(`panel-${name}`).hidden = !selected;
  }
  $('locate-segment').hidden = tab !== 'segments' || !(view.active >= 0 && view.active != null);
  if (view.renderedTabs) renderArchiveTab(view);
  if (focus) $(`tab-${tab}`).focus();
}
$('archive-tabs').addEventListener('click', event => {
  const tab = event.target.closest('[data-tab]')?.dataset.tab;
  if (tab && state.view) setArchiveTab(state.view, tab);
});
$('archive-tabs').addEventListener('keydown', event => {
  const view = state.view;
  if (!view) return;
  const position = archiveTabs.indexOf(view.tab);
  const next = { ArrowLeft: (position + 2) % 3, ArrowRight: (position + 1) % 3, Home: 0, End: 2 }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  setArchiveTab(view, archiveTabs[next], true);
});
$('locate-segment').addEventListener('click', () => {
  const view = state.view;
  const row = view?.rows[view.active];
  if (!row) return;
  const panel = $('panel-segments');
  panel.scrollTop += row.getBoundingClientRect().top - panel.getBoundingClientRect().top - 5;
  row.focus({ preventScroll: true });
});

/* Conversations render only the chain of parent IDs for the selected branch. */
function branchStorageKey(id) { return `vtomd.workbench.branch.${id}`; }
function draftKey(id, branch) { return `vtomd.workbench.draft.${id}.${branch}`; }

function makeChat(id) {
  return {
    selected: storeGet('sessionStorage', branchStorageKey(id)) || 'main',
    branches: [], turns: new Map(), path: [], loaded: false, historyController: null,
    loading: false, error: '', notice: '', stream: null, creating: false, draft: {}, editing: null,
  };
}

function loadDraft(view) {
  const chat = view.chat;
  let draft;
  try { draft = JSON.parse(storeGet('sessionStorage', draftKey(view.id, chat.selected))); } catch { /* Ignore obsolete draft data. */ }
  chat.draft = {
    question: typeof draft?.question === 'string' ? draft.question : '',
    at: typeof draft?.at === 'number' && Number.isFinite(draft.at) ? draft.at : null,
    range: timeRange(draft?.range),
    mode: chatModes.includes(draft?.mode) ? draft.mode : 'auto',
  };
}

function currentDraft(view) {
  return view?.chat.editing?.draft ?? view?.chat.draft;
}

function writeDraft(view) {
  const chat = view.chat;
  if (chat.editing) return;
  const draft = chat.draft;
  const stored = draft.question || draft.at != null || draft.range || draft.mode !== 'auto' ? JSON.stringify(draft) : null;
  storeSet('sessionStorage', draftKey(view.id, chat.selected), stored);
}

function renderDraft(view) {
  setRangePicker(false);
  if (view) loadDraft(view);
  updateDraftFields(view);
}

function updateDraftFields(view) {
  const draft = currentDraft(view);
  question.value = draft?.question || '';
  $('chat-mode').value = draft?.mode || 'auto';
  renderAttachment(view);
}

function timeRange(value) {
  return Number.isFinite(value?.start) && Number.isFinite(value?.end) && 0 <= value.start && value.start < value.end
    ? { start: value.start, end: value.end } : null;
}

function renderAttachment(view) {
  const draft = currentDraft(view);
  const range = timeRange(draft?.range);
  const at = draft?.at;
  $('attachments').hidden = !range && at == null;
  $('attached-time-label').textContent = range ? `时间段 ${rangeLabel(range.start, range.end)}`
    : at != null ? `播放位置 ${formatTime(at)}` : '';
  $('chat-mode').querySelector('option[value="full"]').textContent = range ? '整个时间段' : '全片';
  markQuestionRange(view);
}

function markQuestionRange(view) {
  const strip = $('timeline-segments');
  const range = timeRange(currentDraft(view)?.range);
  const duration = view ? mediaDuration(view) : 0;
  strip.classList.toggle('has-question-range', !!range && duration > 0);
  if (range && duration > 0) {
    const left = clamp(range.start / duration, 0, 1);
    const right = clamp(range.end / duration, left, 1);
    strip.style.setProperty('--question-start', `${100 * left}%`);
    strip.style.setProperty('--question-length', `${100 * (right - left)}%`);
  }
}

function selectedBranch(chat) {
  return chat.branches.find(branch => branch.id === chat.selected && !branch.archived_at);
}

function buildChatPath(turns, head) {
  const output = [];
  const seen = new Set();
  while (head && !seen.has(head) && turns.has(head)) {
    seen.add(head);
    const turn = turns.get(head);
    output.push(turn);
    head = turn.parent_id;
  }
  return output.reverse();
}

function readChatState(chat, data) {
  const turns = Array.isArray(data.turns) ? data.turns.filter(turn => turn?.id) : [];
  const suppliedBranches = Array.isArray(data.branches) ? data.branches.filter(branch => branch?.id) : [];
  chat.turns = new Map(turns.map(turn => [turn.id, turn]));
  chat.branches = suppliedBranches.length ? suppliedBranches : [{ id: 'main', name: '主会话', head_id: null }];
  chat.loaded = true;
}

function streamPending(turn) {
  return ['streaming', 'pending', 'running', 'in_progress', 'generating'].includes(turn?.status);
}

async function loadChat(view, { reset = false, settleTurn = null, settleHead = false } = {}) {
  if (state.view !== view) return;
  const chat = view.chat;
  chat.historyController?.abort();
  const controller = new AbortController();
  chat.historyController = controller;
  chat.loading = true;
  chat.error = '';
  const active = () => state.view === view && chat.historyController === controller && !controller.signal.aborted;
  renderChatNotice(view);
  updateComposer(view);
  try {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const data = await jsonRequest(videoPath(view.id, '/chat'), { signal: controller.signal });
      if (!active()) return;
      const last = chat.selected;
      readChatState(chat, data);
      if (!selectedBranch(chat)) {
        const activeBranches = chat.branches.filter(branch => !branch.archived_at);
        chat.selected = (activeBranches.find(branch => branch.id === 'main') || activeBranches[0]).id;
      }
      if (last !== chat.selected) {
        chat.editing = null;
        renderDraft(view);
      } else if (chat.editing && selectedBranch(chat).head_id !== chat.editing.turn.id) {
        chat.editing = null;
        renderDraft(view);
        chat.notice = '分支已增加新消息，请从最新问题开始编辑。';
      }
      storeSet('sessionStorage', branchStorageKey(view.id), chat.selected);
      const selected = selectedBranch(chat);
      const head = chat.turns.get(selected.head_id);
      renderChat(view, reset && attempt === 0);
      const latest = settleTurn ? chat.turns.get(settleTurn) : null;
      const shouldWait = settleTurn ? !latest || streamPending(latest) : streamPending(head) || (settleHead && !head && attempt < 2);
      if (!shouldWait) break;
      await wait(850, controller.signal);
    }
  } catch (err) {
    if (!active()) return;
    chat.error = `会话读取失败 · ${err.message}`;
  } finally {
    if (active()) {
      chat.loading = false;
      renderChatNotice(view);
      updateComposer(view);
      renderSuggestions(view);
    }
  }
}

function renderBranchOptions(view) {
  const list = $('branch-select');
  const chat = view?.chat;
  const options = chat?.branches.filter(branch => !branch.archived_at) || [];
  if (!options.length) options.push({ id: 'main', name: '主会话' });
  const signature = JSON.stringify(options.map(branch => [branch.id, branch.name]));
  if (list.dataset.options !== signature) {
    list.dataset.options = signature;
    list.replaceChildren(...options.map(branch => {
      const option = node('option', '', text(branch.name) || (branch.id === 'main' ? '主会话' : '会话分支'));
      option.value = branch.id;
      return option;
    }));
  }
  list.value = chat?.selected && options.some(branch => branch.id === chat.selected) ? chat.selected : options[0].id;
  list.disabled = !chat?.loaded || chat.creating;
}

function renderChatNotice(view) {
  const chat = view?.chat;
  const head = chat?.path.at(-1);
  const error = chat?.error || chat?.notice;
  const notice = error || (!chat?.loaded && chat?.loading ? '正在读取会话…' : streamPending(head) && !chat?.stream ? '服务器正在保存这一轮回答…' : '');
  $('chat-notice').hidden = !notice;
  $('chat-notice').dataset.error = String(!!error);
  $('chat-notice-text').textContent = notice;
  $('retry-history').hidden = !error && !(streamPending(head) && !chat?.loading && !chat?.stream);
}

function nearChatEnd() {
  const history = $('chat-history');
  return history.scrollHeight - history.scrollTop - history.clientHeight < 75;
}

function scrollChatToEnd() {
  const history = $('chat-history');
  history.scrollTop = history.scrollHeight;
}

function turnMeta(turn) {
  return Array.isArray(turn.meta) ? turn.meta[0] : turn.meta;
}

function turnAt(turn) {
  const value = turn.at ?? turnMeta(turn)?.at;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function turnDraft(turn) {
  const mode = turnMeta(turn)?.request_mode;
  return { question: turn.question, at: turnAt(turn), range: timeRange(turnMeta(turn)?.time_range),
    mode: chatModes.includes(mode) ? mode : 'auto' };
}

function turnElements(view, turn, live = false) {
  const pair = node('article', 'turn-pair');
  if (turn.id) pair.dataset.turnId = turn.id;
  const branch = selectedBranch(view.chat);
  const row = node('div', 'question-row');
  const prompt = node('p', 'chat-question', turn.question);
  if (!live && turn.id === branch?.head_id && !streamPending(turn) && text(turn.question)) {
    const edit = iconButton('编辑上一轮问题', 'edit', () => startQuestionEdit(view, turn));
    edit.disabled = !archiveUsable(view) || !!view.chat.stream;
    row.append(edit);
  }
  row.append(prompt);
  const answer = node('div', live ? 'chat-answer is-streaming' : 'chat-answer');
  const label = node('p', 'answer-label', '回答');
  const range = timeRange(turn.time_range ?? turnMeta(turn)?.time_range);
  const at = turnAt(turn);
  if (range) {
    const target = seekButton(range.start, rangeLabel(range.start, range.end), true);
    target.setAttribute('aria-label', `定位到时间段 ${rangeLabel(range.start, range.end)} 的起点`);
    label.append(' · ', target);
  } else if (at != null) label.append(' · ', seekButton(at, formatTime(at), true));
  const body = node('div', 'markdown answer-body');
  const answerText = text(turn.answer);
  if (answerText) markdown(body, answerText, true);
  else if (live || streamPending(turn)) body.textContent = '正在生成…';
  const status = node('p', 'answer-status');
  if (!live && turn.status && turn.status !== 'completed') {
    const truncated = turn.status === 'truncated';
    const tone = turn.status === 'error' || turn.status === 'failed' ? 'failed' : 'busy';
    status.dataset.tone = tone;
    if (truncated) {
      status.textContent = answerText ? '达到单次输出上限，已保存生成的内容。'
        : '达到单次输出上限。可以在设置中调高上限后重试。';
    } else {
      status.textContent = streamPending(turn) ? '生成中' : tone === 'failed' ? '生成失败' : '已中断';
      if (text(turn.error)) status.append(' · ', turn.error);
    }
  }
  const tools = node('div', 'answer-tools');
  if (!live && answerText && ['truncated', 'interrupted'].includes(turn.status)
      && turn.id === branch?.head_id && turn.branch_id === branch.id) {
    const resume = button('继续生成', 'button button-accent-quiet', () => sendChat(view, turn));
    resume.disabled = !archiveUsable(view) || !!view.chat.stream;
    tools.append(resume);
  }
  if (!live && answerText) tools.append(iconButton('复制回答', 'copy', () => copyAnswer(turn.answer)));
  if (!live && turn.status === 'completed') {
    const fork = iconButton('从此分支', 'branch', () => createBranch(view, turn.id));
    fork.disabled = !!view.chat.stream;
    tools.append(fork);
  }
  if (!live && !streamPending(turn) && text(turn.question)) {
    const retry = iconButton(turn.status === 'completed' ? '重新生成' : '重试此问', 'refresh', () => regenerate(view, turn));
    retry.disabled = !archiveUsable(view) || !!view.chat.stream;
    tools.append(retry);
  }
  answer.append(label, body);
  if (status.textContent) answer.append(status);
  if (tools.childNodes.length) answer.append(tools);
  pair.append(row, answer);
  return { pair, body, answer };
}

function renderChat(view, resetScroll = false) {
  const chat = view?.chat;
  const oldScroll = $('chat-history').scrollTop;
  const stayAtEnd = resetScroll || nearChatEnd();
  const edited = chat?.stream?.editing;
  const head = edited ? edited.turn.parent_id : chat ? selectedBranch(chat)?.head_id : null;
  if (chat) chat.path = buildChatPath(chat.turns, head);
  const messages = document.createDocumentFragment();
  for (const turn of chat?.path || []) {
    if (turn.id !== chat.stream?.resumeTurnId) messages.append(turnElements(view, turn).pair);
  }
  if (chat?.stream) messages.append(chat.stream.elements.pair);
  $('chat-messages').replaceChildren(messages);
  $('chat-empty').hidden = $('chat-messages').childElementCount > 0;
  if (!view) {
    $('chat-empty-title').textContent = '先打开一个视频';
    $('chat-empty-text').textContent = '视频解析完成后，就可以在这里提问。';
  } else if (!chat.loaded) {
    $('chat-empty-title').textContent = '读取会话';
    $('chat-empty-text').textContent = '当前视频的问答将显示在这里。';
  } else {
    $('chat-empty-title').textContent = '开始提问';
    $('chat-empty-text').textContent = archiveUsable(view) ? '可问全片，也可选择某个时间段。' : '视频解析完成后即可提问。';
  }
  renderBranchOptions(view);
  renderChatNotice(view);
  renderSuggestions(view);
  updateComposer(view);
  if (stayAtEnd) scrollChatToEnd();
  else $('chat-history').scrollTop = oldScroll;
}

function renderSuggestions(view) {
  const box = $('chat-suggestions');
  const available = archiveUsable(view) && view.chat.loaded && !view.chat.path.length;
  box.hidden = !available;
  if (view?.chat.loaded && !view.chat.path.length) $('chat-empty-text').textContent = archiveUsable(view) ? '可问全片，也可选择某个时间段。' : '视频解析完成后即可提问。';
  if (!available) return;
  const suggested = Array.isArray(view.manifest.followups) ? view.manifest.followups.map(text).filter(Boolean).slice(0, 3) : [];
  const items = suggested.length ? suggested : defaultPrompts;
  const key = JSON.stringify(items);
  if (box.dataset.items === key) return;
  box.dataset.items = key;
  box.replaceChildren(...items.map(prompt => button(prompt, 'button button-outline', () => prefillQuestion(prompt))));
}

function canCompose(view) {
  return archiveUsable(view) && view.chat.loaded && !view.action;
}

function updateComposer(view) {
  const chat = view?.chat;
  const canWrite = canCompose(view);
  const active = !!chat?.stream;
  const pending = streamPending(chat?.path.at(-1));
  const editing = !!chat?.editing;
  $('edit-question-banner').hidden = !editing;
  $('cancel-question-edit').disabled = active;
  $('send-question-label').textContent = editing ? '保存并重问' : '发送';
  question.disabled = !canWrite || (editing && active);
  $('chat-mode').disabled = question.disabled;
  $('attach-time').disabled = question.disabled || !(mediaDuration(view) > 0);
  $('attach-range').disabled = question.disabled || !(mediaDuration(view) > 0);
  $('send-question').disabled = !canWrite || chat.loading || !!chat.error || active || pending || chat.creating
    || !$('range-editor').hidden || !question.value.trim();
  $('send-question').hidden = active;
  $('stop-answer').hidden = !active;
  $('stop-answer').disabled = !!chat?.stream?.stopping;
  $('stop-answer').lastChild.nodeValue = chat?.stream?.stopping ? '停止中…' : '停止';
  const branchBusy = !chat?.loaded || active || chat.creating;
  $('new-branch').disabled = branchBusy;
  $('branch-select').disabled = !chat?.loaded || chat.creating;
  $('archive-branch').disabled = branchBusy || pending || chat.loading || !!chat.error || editing || !selectedBranch(chat);
  if (view) $('ask-segment').disabled = question.disabled || view.active == null || view.active < 0;
}

function prefillQuestion(prompt, at = null, range = null) {
  const view = state.view;
  if (!view || question.disabled) return;
  if (prompt && !question.value.trim()) question.value = prompt.slice(0, question.maxLength);
  const draft = currentDraft(view);
  if (at != null || range) {
    draft.at = at;
    draft.range = range;
    setRangePicker(false);
  }
  draft.question = question.value;
  writeDraft(view);
  renderAttachment(view);
  updateComposer(view);
  if (mobile.matches) $('chat-panel').scrollIntoView({ block: 'start' });
  question.focus({ preventScroll: !mobile.matches });
}

function parseRangeTime(value) {
  const input = value.trim().normalize('NFKC');
  if (!/^(?:\d{1,6}:)?\d{1,6}:[0-5]\d(?:\.\d{1,3})?$/.test(input)) return NaN;
  const parts = input.split(':').map(Number);
  if (parts.length === 3 && parts[1] >= 60) return NaN;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

function questionDuration(view) {
  const archivedDuration = number(view.manifest?.duration) || number(view.meta.duration);
  return archivedDuration > 0 ? archivedDuration : mediaDuration(view);
}

function setRangePicker(open) {
  $('range-editor').hidden = !open;
  $('attach-range').setAttribute('aria-expanded', String(open));
  $('range-error').textContent = '';
}

function openRangePicker(view) {
  const draft = currentDraft(view);
  const duration = questionDuration(view);
  if (!(duration > 0)) return;
  const playhead = clamp(view.playhead, 0, duration);
  const segment = view.segments[view.active];
  const start = draft.range?.start ?? segment?.start ?? Math.max(0, Math.min(playhead, duration - 1));
  const end = draft.range?.end ?? segment?.end ?? Math.min(duration, start + 30);
  $('range-start').value = formatPreciseTime(start);
  $('range-end').value = formatPreciseTime(Math.min(end, duration));
  setRangePicker(true);
  updateComposer(view);
  $('range-start').focus();
  $('range-start').select();
}

function applyRange() {
  const view = state.view;
  if (!view || question.disabled || $('range-editor').hidden) return;
  const start = parseRangeTime($('range-start').value);
  const end = parseRangeTime($('range-end').value);
  const duration = questionDuration(view);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    $('range-error').textContent = '请输入时间，例如 02:30 或 1:02:30。';
  } else if (!(start < Math.min(end, duration))) {
    $('range-error').textContent = '起点必须早于终点，并在视频内。';
  } else if (end > duration + 0.001) {
    $('range-error').textContent = `终点不能超过视频时长 ${formatPreciseTime(duration)}。`;
  } else {
    prefillQuestion('', null, { start, end: Math.min(end, duration) });
  }
}

function startQuestionEdit(view, turn) {
  if (state.view !== view || !canCompose(view) || view.chat.stream || view.chat.creating || view.chat.loading
      || selectedBranch(view.chat)?.head_id !== turn.id || streamPending(turn)) return;
  if (!view.chat.editing) {
    view.chat.editing = { turn, draft: turnDraft(turn) };
    setRangePicker(false);
    updateDraftFields(view);
    updateComposer(view);
  }
  question.focus();
}

$('cancel-question-edit').addEventListener('click', () => {
  const view = state.view;
  if (!view?.chat.editing || view.chat.stream) return;
  view.chat.editing = null;
  renderDraft(view);
  updateComposer(view);
  question.focus({ preventScroll: true });
});

$('open-chat').addEventListener('click', () => {
  $('chat-panel').scrollIntoView({ block: 'start' });
  $('chat-title').focus({ preventScroll: true });
});
$('ask-segment').addEventListener('click', () => {
  const view = state.view;
  const segment = view?.segments[view.active];
  if (segment) prefillQuestion('解释一下这个片段。', null, { start: segment.start, end: segment.end });
});
$('attach-time').addEventListener('click', () => { if (state.view) prefillQuestion('', state.view.playhead); });
$('attach-range').addEventListener('click', () => {
  const view = state.view;
  if (!view) return;
  if ($('range-editor').hidden) openRangePicker(view);
  else {
    setRangePicker(false);
    updateComposer(view);
  }
});
$('apply-range').addEventListener('click', applyRange);
$('cancel-range').addEventListener('click', () => {
  setRangePicker(false);
  updateComposer(state.view);
  $('attach-range').focus();
});
for (const id of ['range-start', 'range-end']) {
  $(id).addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    applyRange();
  });
  $(`${id}-current`).addEventListener('click', () => {
    const view = state.view;
    if (!view) return;
    $(id).value = formatPreciseTime(clamp(view.playhead, 0, questionDuration(view)));
    $('range-error').textContent = '';
    $(id).focus();
  });
}
$('clear-time').addEventListener('click', () => {
  const view = state.view;
  if (!view || question.disabled) return;
  const draft = currentDraft(view);
  const hadRange = !!draft.range;
  draft.at = null;
  draft.range = null;
  writeDraft(view);
  renderAttachment(view);
  $(hadRange ? 'attach-range' : 'attach-time').focus();
});
question.addEventListener('input', () => {
  const view = state.view;
  if (!view) return;
  currentDraft(view).question = question.value;
  writeDraft(view);
  updateComposer(view);
});
$('chat-mode').addEventListener('change', event => {
  const view = state.view;
  if (!view) return;
  currentDraft(view).mode = event.target.value;
  writeDraft(view);
});
question.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!$('send-question').disabled) $('chat-form').requestSubmit();
});
$('chat-form').addEventListener('submit', event => {
  event.preventDefault();
  if (state.view && !$('send-question').disabled) sendChat(state.view);
});
$('retry-history').addEventListener('click', () => {
  if (!state.view) return;
  state.view.chat.notice = '';
  loadChat(state.view);
});
$('stop-answer').addEventListener('click', () => {
  const view = state.view;
  const operation = view?.chat.stream;
  if (!operation) return;
  operation.stopping = true;
  operation.controller.abort();
  updateComposer(view);
});

function changeBranch(view, branchId) {
  const chat = view.chat;
  if (state.view !== view || chat.selected === branchId
      || !chat.branches.some(branch => branch.id === branchId && !branch.archived_at)) return;
  chat.stream?.controller.abort();
  chat.stream = null;
  chat.editing = null;
  chat.selected = branchId;
  chat.notice = '';
  storeSet('sessionStorage', branchStorageKey(view.id), branchId);
  renderDraft(view);
  renderChat(view, true);
  return loadChat(view, { reset: true });
}
$('branch-select').addEventListener('change', event => { if (state.view) changeBranch(state.view, event.target.value); });
$('new-branch').addEventListener('click', () => { if (state.view) createBranch(state.view, null); });
$('archive-branch').addEventListener('click', async () => {
  const view = state.view;
  if (!view || $('archive-branch').disabled) return;
  const chat = view.chat;
  const branch = selectedBranch(chat);
  if (!branch) return;
  chat.creating = true;
  updateComposer(view);
  try {
    const result = await jsonRequest(branchPath(view.id, branch.id), { method: 'PATCH', data: { archived: true } });
    if (state.view !== view) return;
    Object.assign(branch, result.branch);
    await loadChat(view, { reset: true });
    toast(`已归档「${branch.name}」。可在设置中恢复或删除。`);
  } catch (err) {
    if (state.view === view) toast(`无法归档分支 · ${err.message}`, true);
  } finally {
    chat.creating = false;
    if (state.view === view) updateComposer(view);
  }
});

function branchPath(videoId, branchId) {
  return videoPath(videoId, `/chat/branches/${encodeURIComponent(branchId)}`);
}

async function copyAnswer(answer) {
  try {
    await navigator.clipboard.writeText(answer);
    toast('已复制回答。');
  } catch {
    const focus = document.activeElement;
    const copy = node('textarea', 'sr-only');
    copy.value = answer;
    copy.setAttribute('readonly', '');
    document.body.append(copy);
    copy.select();
    let copied = false;
    try { copied = document.execCommand('copy'); }
    catch { /* Selection remains available for manual copying. */ }
    finally { copy.remove(); focus?.focus({ preventScroll: true }); }
    toast(copied ? '已复制回答。' : '复制失败，可选中回答手动复制。', !copied);
  }
}

function regenerate(view, turn) {
  if (!archiveUsable(view)) { toast('视频解析完成后可重新生成。', true); return; }
  let ancestor = turn.parent_id;
  const seen = new Set();
  while (ancestor && !seen.has(ancestor)) {
    seen.add(ancestor);
    const record = view.chat.turns.get(ancestor);
    if (record?.status === 'completed') break;
    ancestor = record?.parent_id ?? null;
  }
  if (ancestor && view.chat.turns.get(ancestor)?.status !== 'completed') ancestor = null;
  createBranch(view, ancestor, turn);
}

async function createBranch(view, parent, retryTurn = null) {
  if (state.view !== view) return;
  const chat = view.chat;
  if (!chat.loaded || chat.creating || chat.stream || view.action) return;
  const original = chat.selected;
  chat.creating = true;
  updateComposer(view);
  try {
    const prefix = retryTurn ? '重新生成' : parent ? '回答分支' : '新会话';
    const result = await jsonRequest(videoPath(view.id, '/chat/branches'), {
      method: 'POST', signal: view.controller.signal,
      data: { parent_turn_id: parent, name: `${prefix} ${chat.branches.length}` },
    });
    if (state.view !== view) return;
    if (!result.branch?.id) throw new Error('服务器没有返回新会话');
    chat.branches = chat.branches.filter(branch => branch.id !== result.branch.id).concat(result.branch);
    if (chat.selected !== original) { renderBranchOptions(view); return; }
    await changeBranch(view, result.branch.id);
    if (state.view !== view || chat.selected !== result.branch.id) return;
    chat.creating = false;
    if (retryTurn && !chat.error) {
      chat.draft = turnDraft(retryTurn);
      writeDraft(view);
      updateDraftFields(view);
      sendChat(view);
    } else if (!question.disabled) question.focus({ preventScroll: true });
  } catch (err) {
    if (state.view === view && chat.selected === original) toast(`无法创建会话 · ${err.message}`, true);
  } finally {
    chat.creating = false;
    if (state.view === view) updateComposer(view);
  }
}

async function readEvents(stream, onEvent) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let data = [];
  const consume = raw => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line === '' && data.length) {
      const value = data.join('\n');
      data = [];
      return onEvent(value);
    }
    if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    return true;
  };
  try {
    while (true) {
      const chunk = await reader.read();
      buffer += decoder.decode(chunk.value, { stream: !chunk.done });
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!consume(line)) { await reader.cancel().catch(() => {}); return; }
      }
      if (chunk.done) {
        if (buffer && !consume(buffer)) return;
        consume('');
        return;
      }
    }
  } finally { reader.releaseLock(); }
}

async function sendChat(view, resume = null) {
  const chat = view.chat;
  const branch = selectedBranch(chat);
  const editing = resume ? null : chat.editing;
  const draft = { ...(editing?.draft ?? chat.draft) };
  const prompt = text(resume ? resume.question : draft.question);
  if (state.view !== view || !canCompose(view) || !branch || !prompt || chat.stream || chat.loading || chat.creating || streamPending(chat.path.at(-1))) return;
  if (resume && (branch.head_id !== resume.id || resume.branch_id !== branch.id)) return;
  if (editing && branch.head_id !== editing.turn.id) return;
  const duration = questionDuration(view);
  const range = timeRange(draft.range);
  const at = draft.at == null ? null : clamp(draft.at, 0, duration || draft.at);
  const controller = new AbortController();
  const elements = turnElements(view, resume || { question: prompt, at, time_range: range }, true);
  const operation = { controller, elements, turnId: null, resumeTurnId: resume?.id, editing, branchId: branch.id,
    text: resume?.answer || '', stopping: false, frame: null };
  chat.stream = operation;
  chat.notice = '';
  const active = () => state.view === view && chat.selected === operation.branchId && chat.stream === operation;
  const flush = () => {
    operation.frame = null;
    if (!active()) return;
    const stayAtEnd = nearChatEnd();
    if (operation.text) markdown(elements.body, operation.text, true);
    if (stayAtEnd) scrollChatToEnd();
  };
  renderChat(view, true);
  let done = false;
  let failure = '';
  try {
    const payload = { video_ids: [view.id], branch_id: branch.id, expected_head_id: branch.head_id ?? null };
    if (resume) {
      payload.resume_turn_id = resume.id;
      payload.resume_updated = resume.updated ?? null;
    } else {
      payload.question = prompt;
      payload.mode = draft.mode || 'auto';
      if (editing) payload.edit_turn_id = editing.turn.id;
      if (range) payload.time_range = range;
      else if (editing || at != null) payload.at = at;
    }
    const response = await fetch('/api/chat', {
      method: 'POST', signal: controller.signal, cache: 'no-store',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' }, body: JSON.stringify(payload),
    });
    if (!response.ok || !response.body || !response.headers.get('Content-Type')?.includes('text/event-stream')) {
      throw new Error(responseError(await response.json().catch(() => null), response.status));
    }
    await readEvents(response.body, value => {
      if (!active() || controller.signal.aborted) return false;
      if (value === '[DONE]') { done = true; return false; }
      const event = JSON.parse(value);
      if (event.turn_id && !operation.turnId) {
        operation.turnId = event.turn_id;
        elements.pair.dataset.turnId = event.turn_id;
        if (editing && event.branch?.id) {
          chat.branches = chat.branches.concat(event.branch);
          operation.branchId = event.branch.id;
          chat.selected = operation.branchId;
          chat.editing = null;
          storeSet('sessionStorage', branchStorageKey(view.id), chat.selected);
          renderDraft(view);
          renderBranchOptions(view);
          updateComposer(view);
        } else if (!resume && !editing && chat.draft.question === draft.question
            && chat.draft.at === draft.at && chat.draft.range === draft.range) {
          chat.draft.question = '';
          chat.draft.at = null;
          chat.draft.range = null;
          writeDraft(view);
          updateDraftFields(view);
        }
      }
      if (typeof event.delta === 'string') {
        operation.text += event.delta;
        if (operation.frame == null) operation.frame = setTimeout(flush, 60);
      }
      if (text(event.error) && event.status !== 'truncated') failure = event.error;
      return true;
    });
    if (!done && !controller.signal.aborted) failure ||= '回答已中断，可刷新会话查看已保存的部分。';
  } catch (err) {
    if (!controller.signal.aborted) failure = err.message;
  } finally {
    clearTimeout(operation.frame);
    if (active()) {
      flush();
      elements.answer.classList.remove('is-streaming');
      chat.stream = null;
      chat.notice = failure;
      await loadChat(view, { settleTurn: operation.turnId, settleHead: operation.stopping });
    }
  }
}

/* Settings display only the presence of stored keys and never cache their values. */
const modelProtocols = [
  ['chat-completions', 'OpenAI Chat Completions'],
  ['responses', 'OpenAI Responses'],
  ['anthropic-messages', 'Anthropic Messages'],
];
const asrProtocols = [
  ['audio-transcriptions', '音频转写接口'],
  ['qianwen-asr', '通义千问 ASR'],
];
const roleDefinitions = {
  vision: { title: '片段解析', detail: '读取画面和语音，为视频片段生成解析。' },
  chat: { title: '视频问答', detail: '基于视频档案生成回答。', inheritance: '沿用片段解析模型' },
  summary: { title: '全片概览', detail: '归纳片段并生成全片概览。', inheritance: '沿用视频问答模型' },
  asr: { title: '云端转写接口', detail: '仅在选择云端 API 时使用。' },
};
const tokenLimitFields = {
  vision_input_tokens: 'settings-vision-input-tokens',
  vision_output_tokens: 'settings-vision-output-tokens',
  summary_input_tokens: 'settings-summary-input-tokens',
  summary_output_tokens: 'settings-summary-output-tokens',
  chat_input_tokens: 'settings-chat-input-tokens',
  chat_output_tokens: 'settings-chat-output-tokens',
};
const settingNumbers = {
  chunk_concurrency: ['settings-concurrency', 3],
  frame_interval_seconds: ['settings-frame-interval', 10],
  frames_per_interval: ['settings-frames-count', 1],
  image_max_side: ['settings-image-side', 1024],
  image_quality: ['settings-image-quality', 3],
};
const settings = { dialog: $('settings-dialog'), roles: new Map(), request: null, saving: false };
const whisperComponent = { reading: null, timer: null, changing: false, state: null };
const whisperUrl = '/api/components/whisper';

function renderWhisper(data, failed = '') {
  const current = data?.status;
  const busy = current === 'downloading';
  const installed = current === 'installed';
  const supported = data?.runtime_ready;
  const backend = $('settings-asr-backend');
  const canUse = installed && supported;
  backend.querySelector('option[value="whisper-local"]').disabled = !canUse && backend.value !== 'whisper-local';
  const status = $('whisper-status');
  const statusMessages = {
    downloading: '正在下载。关闭设置后仍会继续。',
    installed: supported ? '已安装并通过校验。' : '权重已安装。',
    missing: '尚未安装。',
    corrupt: '本地权重未通过校验，请重新下载。',
    cancelled: '已取消下载。',
    failed: data?.error || '下载失败，请重试。',
  };
  status.textContent = failed || statusMessages[current] || '正在检查安装状态…';
  status.dataset.error = String(!!failed || current === 'failed' || current === 'corrupt');
  const size = data?.size_bytes;
  $('whisper-size').textContent = size ? `约 ${Math.round(size / 1_000_000)} MB` : '';
  const runtime = $('whisper-runtime');
  runtime.hidden = supported !== false;
  runtime.textContent = supported === false ? '当前 FFmpeg 缺少 whisper 滤镜。Windows 可使用 FFmpeg Full，并重启工作台。' : '';
  const progress = $('whisper-progress');
  progress.hidden = !busy;
  if (busy && size > 0) {
    progress.max = size;
    progress.value = data.downloaded_bytes;
  }
  $('whisper-download').textContent = current === 'failed' || current === 'corrupt' ? '重新下载' : '下载 Whisper';
  $('whisper-download').hidden = !data || installed || busy || !!failed;
  $('whisper-cancel').hidden = !busy || !!failed;
  $('whisper-use').hidden = !canUse;
  $('whisper-use').disabled = backend.value === 'whisper-local';
  $('whisper-use').textContent = backend.value === 'whisper-local' ? '已选择本地 Whisper' : '选择本地 Whisper';
  $('whisper-refresh').hidden = !failed && supported !== false;
  for (const id of ['whisper-download', 'whisper-cancel', 'whisper-refresh']) $(id).disabled = whisperComponent.changing;
}

function showWhisper(data) {
  whisperComponent.state = data;
  renderWhisper(data);
  clearTimeout(whisperComponent.timer);
  if (data.status === 'downloading') whisperComponent.timer = setTimeout(readWhisper, 1000);
}

async function readWhisper() {
  if (!settings.dialog.open || whisperComponent.changing) return;
  whisperComponent.reading?.abort();
  const controller = new AbortController();
  whisperComponent.reading = controller;
  try {
    const data = await jsonRequest(whisperUrl, { signal: controller.signal });
    if (!controller.signal.aborted && settings.dialog.open) showWhisper(data);
  } catch (err) {
    if (!controller.signal.aborted && settings.dialog.open) {
      renderWhisper(whisperComponent.state, `无法检查组件状态 · ${err.message}`);
    }
  } finally {
    if (whisperComponent.reading === controller) whisperComponent.reading = null;
  }
}

async function changeWhisper(cancel = false) {
  if (whisperComponent.changing) return;
  whisperComponent.changing = true;
  clearTimeout(whisperComponent.timer);
  whisperComponent.reading?.abort();
  renderWhisper(whisperComponent.state);
  try {
    const data = await jsonRequest(cancel ? `${whisperUrl}/cancel` : whisperUrl, { method: 'POST' });
    if (settings.dialog.open) showWhisper(data);
  } catch (err) {
    if (settings.dialog.open) renderWhisper(whisperComponent.state, `无法${cancel ? '取消' : '开始'}下载 · ${err.message}`);
  } finally {
    whisperComponent.changing = false;
    for (const id of ['whisper-download', 'whisper-cancel', 'whisper-refresh']) $(id).disabled = false;
  }
}

const chatArchives = { controller: null, target: null, busy: false };

function clearArchiveConfirmation() {
  chatArchives.target = null;
  $('chat-archive-confirm').hidden = true;
}

async function loadChatArchives({ status = '' } = {}) {
  chatArchives.controller?.abort();
  const controller = new AbortController();
  chatArchives.controller = controller;
  const description = $('chat-archives-status');
  const list = $('chat-archives-list');
  description.dataset.error = 'false';
  description.textContent = '正在读取归档分支…';
  $('refresh-chat-archives').hidden = true;
  clearArchiveConfirmation();
  list.replaceChildren();
  try {
    const result = await jsonRequest('/api/chat/archives', { signal: controller.signal });
    if (controller.signal.aborted || !settings.dialog.open) return;
    const branches = Array.isArray(result.branches) ? result.branches : [];
    const summary = branches.length ? `${branches.length} 个归档分支` : '暂无归档分支。';
    description.textContent = [status, summary, result.unavailable ? `${result.unavailable} 个视频的会话记录读取失败。` : ''].filter(Boolean).join(' ');
    for (const branch of branches) {
      const row = node('li');
      const details = node('div');
      details.append(node('p', 'archived-branch-name', text(branch.name) || '会话分支'),
        node('p', 'field-note', text(branch.video_title)));
      const controls = node('div', 'archive-row-actions');
      const restore = button('恢复', 'button button-outline', () => changeArchivedBranch(branch, 'restore'));
      const remove = button('删除', 'button button-outline button-danger', () => showArchiveConfirmation(branch, remove));
      restore.setAttribute('aria-label', `恢复分支 ${branch.name}`);
      remove.setAttribute('aria-label', `删除分支 ${branch.name}`);
      controls.append(restore, remove);
      row.append(details, controls);
      list.append(row);
    }
  } catch (err) {
    if (controller.signal.aborted || !settings.dialog.open) return;
    description.textContent = `无法读取归档分支 · ${err.message}`;
    description.dataset.error = 'true';
    $('refresh-chat-archives').hidden = false;
  }
}

function showArchiveConfirmation(branch, trigger) {
  if (chatArchives.busy) return;
  chatArchives.target = { branch, trigger };
  $('chat-archive-confirm-text').textContent = `永久删除「${branch.name}」？其他分支共用的消息会保留。`;
  $('chat-archive-confirm').hidden = false;
  $('cancel-archive-delete').focus();
}

async function changeArchivedBranch(branch, action) {
  if (chatArchives.busy) return;
  chatArchives.busy = true;
  const remove = action === 'delete';
  const controls = [...$('chat-archives-list').querySelectorAll('button'), $('confirm-archive-delete'), $('cancel-archive-delete')];
  for (const control of controls) control.disabled = true;
  try {
    await jsonRequest(branchPath(branch.video_id, branch.id), remove ? { method: 'DELETE' }
      : { method: 'PATCH', data: { archived: false } });
    if (state.view?.id === branch.video_id) await loadChat(state.view);
    if (settings.dialog.open) await loadChatArchives({ status: remove ? '分支已删除。' : '分支已恢复。' });
  } catch (err) {
    if (!settings.dialog.open) return;
    const description = $('chat-archives-status');
    description.dataset.error = 'true';
    description.textContent = `${remove ? '删除' : '恢复'}失败 · ${err.message}`;
    $('refresh-chat-archives').hidden = false;
  } finally {
    chatArchives.busy = false;
    for (const control of controls) control.disabled = false;
  }
}
const modelPageSize = 20;
const modelCount = new Intl.NumberFormat('zh-CN');

function settingLabel(labelText, control) {
  const label = node('label', 'setting-label');
  label.append(node('span', '', labelText), control);
  return label;
}

function choiceLabel(labelText, control) {
  const label = node('label', 'setting-choice');
  label.append(control, node('span', '', labelText));
  return label;
}

function roleField(tag, role, name) {
  const field = node(tag);
  field.id = `settings-${role}-${name}`;
  return field;
}

function makeRoleCard(role, definition) {
  const card = node('fieldset', 'model-card');
  card.dataset.role = role;
  card.append(node('legend', '', definition.title), node('p', '', definition.detail));
  let inherit = null;
  if (definition.inheritance) {
    inherit = roleField('input', role, 'inherit');
    inherit.type = 'checkbox';
    card.append(choiceLabel(definition.inheritance, inherit));
  }
  const inputs = node('fieldset', 'role-inputs');
  const endpoint = roleField('input', role, 'endpoint');
  endpoint.type = 'url';
  endpoint.placeholder = 'https://…';
  endpoint.autocomplete = 'off';
  endpoint.spellcheck = false;
  const protocol = roleField('select', role, 'protocol');
  for (const [value, title] of role === 'asr' ? asrProtocols : modelProtocols) {
    const option = node('option', '', title);
    option.value = value;
    protocol.append(option);
  }
  const model = roleField('input', role, 'model');
  model.type = 'text';
  model.placeholder = '填写模型 ID';
  model.autocomplete = 'off';
  model.spellcheck = false;
  const listButton = button('获取模型', 'button button-outline', () => {
    const info = settings.roles.get(role);
    if (!info.names.length) return listModels(role);
    showModelPicker(info, info.picker.hidden);
  });
  listButton.id = `settings-${role}-fetch-models`;
  const modelRow = node('div', 'model-row');
  modelRow.append(settingLabel('模型 ID', model), listButton);
  const picker = roleField('section', role, 'model-picker');
  picker.className = 'model-picker';
  picker.hidden = true;
  listButton.setAttribute('aria-controls', picker.id);
  listButton.setAttribute('aria-expanded', 'false');
  const search = roleField('input', role, 'model-search');
  search.type = 'search';
  search.placeholder = '搜索模型 ID';
  search.autocomplete = 'off';
  search.spellcheck = false;
  search.setAttribute('aria-label', `搜索${definition.title}模型`);
  const available = roleField('ul', role, 'available-models');
  available.className = 'model-results';
  available.setAttribute('aria-label', `${definition.title}模型结果`);
  const count = node('p', 'model-count');
  count.setAttribute('role', 'status');
  const reload = button('刷新', 'button button-link', () => listModels(role));
  reload.setAttribute('aria-label', `刷新${definition.title}模型列表`);
  const previousPage = button('上一页', 'button button-outline', () => changeModelPage(info, -1));
  const nextPage = button('下一页', 'button button-outline', () => changeModelPage(info, 1));
  const page = node('span', 'model-page');
  const pagination = node('div', 'model-pagination');
  pagination.append(previousPage, page, nextPage);
  const searchRow = node('div', 'model-search-row');
  searchRow.append(search, reload);
  picker.append(searchRow, count, available, pagination);
  const listNote = node('p', 'field-note');
  listNote.setAttribute('role', 'status');
  const key = roleField('input', role, 'key');
  key.type = 'password';
  key.autocomplete = 'new-password';
  key.spellcheck = false;
  const keyNote = node('p', 'field-note');
  keyNote.id = `settings-${role}-key-note`;
  key.setAttribute('aria-describedby', keyNote.id);
  const clear = roleField('input', role, 'clear-key');
  clear.type = 'checkbox';
  const clearLabel = choiceLabel('清除已保存的密钥', clear);
  inputs.append(settingLabel('接口地址', endpoint), settingLabel('协议', protocol), modelRow, picker, listNote, settingLabel('API 密钥', key), keyNote, clearLabel);
  card.append(inputs);
  const info = {
    card, inputs, inherit, endpoint, protocol, model, key, keyNote, clear, clearLabel, listButton,
    picker, search, available, count, previousPage, nextPage, page, pagination, listNote,
    names: [], matches: [], pageIndex: 0, controller: null, originalEndpoint: '', keySet: false,
  };
  settings.roles.set(role, info);
  for (const item of [endpoint, protocol, key, clear, inherit]) {
    if (!item) continue;
    item.addEventListener(item === endpoint || item === key ? 'input' : 'change', () => {
      if (item === clear && clear.checked) key.value = '';
      if (item === key && key.value.trim()) clear.checked = false;
      clearModelResults(info);
      updateRoleCard(role);
    });
  }
  search.addEventListener('input', () => filterModels(info));
  search.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' || event.key === 'ArrowDown') {
      event.preventDefault();
      const first = available.querySelector('button');
      if (event.key === 'Enter') first?.click();
      else first?.focus();
    }
  });
  available.addEventListener('keydown', event => {
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    const item = event.target.closest('li');
    if (!item) return;
    event.preventDefault();
    if (event.key === 'ArrowDown') item.nextElementSibling?.firstElementChild.focus();
    else (item.previousElementSibling?.firstElementChild || search).focus();
  });
  picker.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    showModelPicker(info, false);
    listButton.focus();
  });
  return card;
}

function mountSettings() {
  for (const [role, definition] of Object.entries(roleDefinitions)) {
    $(role === 'asr' ? 'settings-asr-card' : 'model-grid').append(makeRoleCard(role, definition));
  }
}

function endpointValue(value) { return value.trim().replace(/\/+$/, ''); }

function showModelPicker(info, show) {
  info.picker.hidden = !show;
  info.listButton.setAttribute('aria-expanded', String(show));
  if (show) {
    filterModels(info);
    info.search.focus();
  }
}

function modelSearchText(value) {
  return value.normalize('NFKC').toLowerCase();
}

function filterModels(info) {
  const terms = modelSearchText(info.search.value).trim().split(/\s+/).filter(Boolean);
  info.matches = info.names.filter(item => terms.every(term => item.searchText.includes(term)));
  info.pageIndex = 0;
  renderModelPage(info);
}

function renderModelPage(info) {
  const { matches, names, pageIndex } = info;
  const start = pageIndex * modelPageSize;
  const end = Math.min(start + modelPageSize, matches.length);
  const pageCount = Math.ceil(matches.length / modelPageSize);
  const total = modelCount.format(names.length);
  info.count.textContent = !matches.length ? `没有匹配的模型 · 共 ${total} 个`
    : matches.length === names.length ? `共 ${total} 个模型`
    : `匹配 ${modelCount.format(matches.length)} / ${total} 个模型`;
  const items = document.createDocumentFragment();
  for (const { name } of matches.slice(start, end)) {
    const item = node('li');
    const choose = button(name, 'model-option', () => {
      info.model.value = name;
      showModelPicker(info, false);
      info.model.focus();
    });
    if (name === info.model.value) {
      choose.classList.add('is-selected');
      choose.setAttribute('aria-current', 'true');
    }
    item.append(choose);
    items.append(item);
  }
  info.available.replaceChildren(items);
  info.available.hidden = !matches.length;
  info.available.scrollTop = 0;
  info.pagination.hidden = pageCount <= 1;
  info.page.textContent = `${pageIndex + 1} / ${pageCount}`;
  info.previousPage.disabled = pageIndex === 0;
  info.nextPage.disabled = end >= matches.length;
}

function changeModelPage(info, step) {
  info.pageIndex += step;
  renderModelPage(info);
  info.available.querySelector('button')?.focus();
}

function clearModelResults(info) {
  info.controller?.abort();
  info.controller = null;
  info.names = [];
  info.matches = [];
  info.pageIndex = 0;
  info.search.value = '';
  info.available.replaceChildren();
  info.count.textContent = '';
  showModelPicker(info, false);
  info.listNote.textContent = '';
  delete info.listNote.dataset.error;
  info.listButton.textContent = '获取模型';
}

function updateRoleCard(role) {
  const info = settings.roles.get(role);
  const cloudVisible = role !== 'asr' || $('settings-asr-backend').value === 'cloud';
  const inherit = !!info.inherit?.checked;
  const supported = info.protocol.value !== 'qianwen-asr';
  const changedEndpoint = endpointValue(info.endpoint.value) !== info.originalEndpoint;
  info.card.hidden = !cloudVisible;
  info.inputs.disabled = inherit || !cloudVisible;
  info.clearLabel.hidden = !info.keySet;
  info.key.disabled = info.clear.checked;
  info.listButton.disabled = !supported || !!info.controller || !endpointValue(info.endpoint.value);
  if (!supported) info.listNote.textContent = '此协议请手动填写模型 ID。';
  if (!info.keySet) {
    info.key.placeholder = '输入 API 密钥';
    info.keyNote.textContent = '尚未保存密钥。';
  } else if (changedEndpoint) {
    info.key.placeholder = '为新地址填写密钥';
    info.keyNote.textContent = '密钥只用于原接口地址。更换地址时请填写适用的新密钥。';
  } else if (info.clear.checked) {
    info.key.placeholder = '保存后清除';
    info.keyNote.textContent = '保存设置后将移除此角色的密钥。';
  } else {
    info.key.placeholder = '已保存，留空保留';
    info.keyNote.textContent = '密钥已保存在本机服务。';
  }
}

function setSettingsMessage(message, error = false) {
  $('settings-message').textContent = message;
  $('settings-message').dataset.error = String(error);
}

function privateSettingsError(message) {
  let safe = message;
  for (const { key } of settings.roles.values()) {
    const value = key.value.trim();
    if (value) safe = safe.split(value).join('•••');
  }
  return safe;
}

async function listModels(role) {
  const info = settings.roles.get(role);
  if (info.listButton.disabled || info.inputs.disabled || settings.saving) return;
  const endpoint = endpointValue(info.endpoint.value);
  if (!info.endpoint.reportValidity()) return;
  clearModelResults(info);
  const controller = new AbortController();
  info.controller = controller;
  info.listButton.textContent = '读取中…';
  updateRoleCard(role);
  const data = { role, endpoint, protocol: info.protocol.value };
  if (info.clear.checked) data.clear_key = true;
  else if (info.key.value.trim()) data.api_key = info.key.value.trim();
  try {
    const result = await jsonRequest('/api/models', { method: 'POST', data, signal: controller.signal });
    if (info.controller !== controller || !settings.dialog.open) return;
    const names = Array.isArray(result.models) ? [...new Set(result.models.map(text).filter(Boolean))] : [];
    info.names = names.map(name => ({ name, searchText: modelSearchText(name) }));
    if (names.length) showModelPicker(info, true);
    else info.listNote.textContent = '接口未返回模型，可以直接填写模型 ID。';
  } catch (err) {
    if (info.controller === controller && settings.dialog.open) {
      info.listNote.textContent = privateSettingsError(err.message);
      info.listNote.dataset.error = 'true';
    }
  } finally {
    if (info.controller === controller) {
      info.controller = null;
      info.listButton.textContent = info.names.length ? '选模型' : '获取模型';
      updateRoleCard(role);
    }
  }
}

function updateSamplingNote() {
  const fps = Number($('settings-frames-count').value) / Number($('settings-frame-interval').value);
  const label = $('sampling-note');
  const valid = Number.isFinite(fps) && fps > 0;
  label.textContent = valid ? `当前约 ${new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 3 }).format(fps)} 帧/秒${fps > 10 ? '，上限为 10 帧/秒' : ''}。保存后用于新上传或重新解析的视频。` : '保存后用于新上传或重新解析的视频。';
  label.dataset.error = String(fps > 10);
  $('settings-frames-count').setCustomValidity(fps > 10 ? '抽帧频率上限为 10 帧/秒。' : '');
}

function fillSettings(data) {
  $('settings-asr-backend').value = data.asr_backend || 'off';
  $('settings-asr-language').value = data.asr_language || '';
  for (const [name, [id, fallback]] of Object.entries(settingNumbers)) $(id).value = data[name] ?? fallback;
  for (const [name, id] of Object.entries(tokenLimitFields)) $(id).value = data[name] ?? '';
  for (const [role, info] of settings.roles) {
    const profile = data.models?.[role] || {};
    clearModelResults(info);
    info.originalEndpoint = endpointValue(text(profile.endpoint));
    info.keySet = !!profile.api_key_set;
    info.endpoint.value = text(profile.endpoint);
    info.protocol.value = text(profile.protocol) || (role === 'asr' ? asrProtocols[0][0] : modelProtocols[0][0]);
    if (!info.protocol.value) info.protocol.selectedIndex = 0;
    info.model.value = text(profile.model);
    info.key.value = '';
    info.clear.checked = false;
    if (info.inherit) info.inherit.checked = profile.inherit ?? true;
    updateRoleCard(role);
  }
  updateSamplingNote();
  renderWhisper(whisperComponent.state);
}

async function loadSettings() {
  const controller = new AbortController();
  settings.request?.abort();
  settings.request = controller;
  $('settings-fields').disabled = true;
  $('settings-fields').hidden = true;
  $('save-settings').disabled = true;
  $('settings-load').hidden = false;
  $('settings-load-text').textContent = '正在读取设置…';
  $('retry-settings').hidden = true;
  setSettingsMessage('');
  try {
    const data = await jsonRequest('/api/settings', { signal: controller.signal });
    if (settings.request !== controller || !settings.dialog.open) return;
    fillSettings(data);
    $('settings-load').hidden = true;
    $('settings-fields').hidden = false;
    $('settings-fields').disabled = false;
    $('save-settings').disabled = false;
  } catch (err) {
    if (controller.signal.aborted || settings.request !== controller || !settings.dialog.open) return;
    $('settings-load-text').textContent = `设置读取失败 · ${err.message}`;
    $('retry-settings').hidden = false;
  }
}

async function saveSettings(event) {
  event.preventDefault();
  if (settings.saving || $('save-settings').disabled) return;
  const backend = $('settings-asr-backend').value;
  if (backend === 'whisper-local' && !(whisperComponent.state?.status === 'installed' && whisperComponent.state.runtime_ready)) {
    setSettingsMessage('本地 Whisper 尚未就绪。请先安装组件，或选择其他转写方式。', true);
    return;
  }
  const payload = { models: {}, asr_backend: backend, asr_language: $('settings-asr-language').value.trim() };
  for (const [name, [id]] of Object.entries(settingNumbers)) payload[name] = Number($(id).value);
  for (const [name, id] of Object.entries(tokenLimitFields)) {
    const input = $(id);
    if (!input.reportValidity()) return;
    const value = input.value === '' ? null : Number(input.value);
    if (value !== null && (!Number.isInteger(value) || value < 1 || value > 1_000_000_000)) {
      setSettingsMessage('Token 上限须为 1 到 1,000,000,000 之间的整数，或留空。', true);
      return;
    }
    payload[name] = value;
  }
  for (const [role, info] of settings.roles) {
    if (role === 'asr' && backend !== 'cloud') continue;
    if (info.inherit?.checked) { payload.models[role] = { inherit: true }; continue; }
    const profile = { endpoint: endpointValue(info.endpoint.value), protocol: info.protocol.value, model: info.model.value.trim() };
    if (info.inherit) profile.inherit = false;
    if (info.clear.checked) profile.clear_key = true;
    else if (info.key.value.trim()) profile.api_key = info.key.value.trim();
    payload.models[role] = profile;
  }
  settings.saving = true;
  setSettingsMessage('正在保存…');
  for (const id of ['settings-fields', 'save-settings', 'close-settings', 'cancel-settings']) $(id).disabled = true;
  try {
    await jsonRequest('/api/settings', { method: 'POST', data: payload });
    settings.dialog.close();
    toast('设置已保存。');
  } catch (err) {
    setSettingsMessage(privateSettingsError(err.message), true);
  } finally {
    settings.saving = false;
    for (const id of ['settings-fields', 'save-settings', 'close-settings', 'cancel-settings']) $(id).disabled = false;
  }
}

mountSettings();
$('settings-asr-backend').addEventListener('change', () => {
  if ($('settings-asr-backend').value !== 'cloud') clearModelResults(settings.roles.get('asr'));
  updateRoleCard('asr');
  renderWhisper(whisperComponent.state);
});
$('whisper-download').addEventListener('click', () => changeWhisper());
$('whisper-cancel').addEventListener('click', () => changeWhisper(true));
$('whisper-refresh').addEventListener('click', readWhisper);
$('whisper-use').addEventListener('click', () => {
  const backend = $('settings-asr-backend');
  backend.value = 'whisper-local';
  updateRoleCard('asr');
  renderWhisper(whisperComponent.state);
  setSettingsMessage('点击「保存设置」启用本地转写。');
});
for (const id of ['settings-frames-count', 'settings-frame-interval']) $(id).addEventListener('input', updateSamplingNote);
$('open-settings').addEventListener('click', () => {
  showLibrary(false, false);
  if (!settings.dialog.open) settings.dialog.showModal();
  loadChatArchives();
  readWhisper();
  loadSettings();
});
for (const id of ['close-settings', 'cancel-settings']) $(id).addEventListener('click', () => settings.dialog.close());
$('retry-settings').addEventListener('click', loadSettings);
$('refresh-chat-archives').addEventListener('click', () => loadChatArchives());
$('cancel-archive-delete').addEventListener('click', () => {
  const trigger = chatArchives.target?.trigger;
  clearArchiveConfirmation();
  trigger?.focus();
});
$('confirm-archive-delete').addEventListener('click', () => {
  if (chatArchives.target) changeArchivedBranch(chatArchives.target.branch, 'delete');
});
$('settings-form').addEventListener('submit', saveSettings);
settings.dialog.addEventListener('cancel', event => { if (settings.saving) event.preventDefault(); });
settings.dialog.addEventListener('close', () => {
  settings.request?.abort();
  clearTimeout(whisperComponent.timer);
  whisperComponent.reading?.abort();
  chatArchives.controller?.abort();
  clearArchiveConfirmation();
  for (const info of settings.roles.values()) {
    clearModelResults(info);
    info.key.value = '';
  }
  $('open-settings').focus({ preventScroll: true });
});
loadSavedTheme();
refreshLibrary();
