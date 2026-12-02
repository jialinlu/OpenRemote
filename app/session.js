'use strict';
const $ = id => document.getElementById(id);
const api = window.bridge;
const isMacViewer = navigator.platform.startsWith('Mac');
let state, rtc = null, toastTimer;
const profiles = {
 balanced:{width:1920,height:1080,fps:60,bitrate:12000000,minKbps:3000,startKbps:6000},
 sharp:{width:3840,height:2160,fps:60,bitrate:28000000,minKbps:7000,startKbps:14000},
 smooth:{width:1920,height:1080,fps:60,bitrate:18000000,minKbps:4500,startKbps:9000},
 ultra:{width:3840,height:2160,fps:60,bitrate:48000000,minKbps:12000,startKbps:24000}
};
const normalizeClip = text => String(text || '').replace(/\r\n/g, '\n');
function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}
function setVideoContentHint(track, _quality, terminal = false) {
  if (!track) return;
  track.contentHint = terminal ? 'detail' : 'motion';
}
function boostVideoSdpBitrate(sdp, profile) {
  if (typeof sdp !== 'string' || !profile?.minKbps) return sdp;
  const maxKbps = Math.round((profile.bitrate || 12000000) / 1000);
  const flags = `x-google-min-bitrate=${profile.minKbps};x-google-start-bitrate=${profile.startKbps};x-google-max-bitrate=${maxKbps}`;
  const lines = sdp.split('\r\n');
  let inVideo = false;
  const videoPts = new Set();
  const fmtpPts = new Set();
  for (const line of lines) {
    if (line.startsWith('m=')) inVideo = line.startsWith('m=video ');
    if (!inVideo) continue;
    const rtpmap = /^a=rtpmap:(\d+)\s+(VP9|AV1|H264|VP8)\/90000/i.exec(line);
    if (rtpmap) videoPts.add(rtpmap[1]);
    const fmtp = /^a=fmtp:(\d+)\s+/.exec(line);
    if (fmtp) fmtpPts.add(fmtp[1]);
  }
  if (!videoPts.size) return sdp;
  inVideo = false;
  const out = [];
  for (const line of lines) {
    if (line.startsWith('m=')) inVideo = line.startsWith('m=video ');
    if (inVideo) {
      const fmtp = /^a=fmtp:(\d+)\s+(.*)$/.exec(line);
      if (fmtp && videoPts.has(fmtp[1]) && !/x-google-min-bitrate=/i.test(fmtp[2])) {
        out.push(`a=fmtp:${fmtp[1]} ${fmtp[2]};${flags}`);
        continue;
      }
      const rtpmap = /^a=rtpmap:(\d+)\s+/.exec(line);
      if (rtpmap && videoPts.has(rtpmap[1]) && !fmtpPts.has(rtpmap[1])) {
        out.push(line, `a=fmtp:${rtpmap[1]} ${flags}`);
        continue;
      }
    }
    out.push(line);
  }
  return out.join('\r\n');
}
function codecRank(codec, order, codecPref = 'auto') {
  const mime = String(codec.mimeType || '').toLowerCase();
  const base = order.indexOf(mime);
  if (base === -1) return 999;
  const fmtp = String(codec.sdpFmtpLine || '').toLowerCase();
  let sub = 5;
  if (mime === 'video/vp9') {
    if (codecPref === 'vp9') {
      if (/profile-id=[13]\b/.test(fmtp)) sub = 0;
      else if (/profile-id=2\b/.test(fmtp)) sub = 1;
      else if (/profile-id=0\b/.test(fmtp) || !fmtp) sub = 2;
    } else {
      if (/profile-id=0\b/.test(fmtp) || !fmtp) sub = 0;
      else if (/profile-id=2\b/.test(fmtp)) sub = 1;
      else if (/profile-id=[13]\b/.test(fmtp)) sub = 2;
    }
  } else if (mime === 'video/av1') {
    if (codecPref === 'av1') {
      if (/profile=1\b/.test(fmtp)) sub = 0;
      else if (/profile=0\b/.test(fmtp) || !fmtp) sub = 1;
    } else {
      if (/profile=0\b/.test(fmtp) || !fmtp) sub = 0;
      else if (/profile=1\b/.test(fmtp)) sub = 1;
    }
  } else if (mime === 'video/h264') {
    if (/profile-level-id=(?:64|f4)003[234]/.test(fmtp)) sub = 0;
    else if (/profile-level-id=(?:64|f4)/.test(fmtp)) sub = 1;
    else if (/profile-level-id=4d/.test(fmtp)) sub = 2;
    else sub = 3;
  } else if (mime === 'video/vp8') {
    sub = 0;
  }
  return base * 10 + sub;
}
function applyVideoCodecPreference(transceiver, codecPref = 'auto') {
  if (!transceiver || typeof transceiver.setCodecPreferences !== 'function') return;
  const capabilities = RTCRtpReceiver.getCapabilities?.('video') || RTCRtpSender.getCapabilities?.('video');
  if (!capabilities?.codecs?.length) return;
  const orderMap = {
    vp9: ['video/vp9', 'video/av1', 'video/h264', 'video/vp8'],
    av1: ['video/av1', 'video/vp9', 'video/h264', 'video/vp8'],
    h264: ['video/h264', 'video/vp9', 'video/av1', 'video/vp8'],
    auto: ['video/vp9', 'video/h264', 'video/av1', 'video/vp8'],
  };
  const order = orderMap[codecPref] || orderMap.auto;
  const aux = new Set(['video/rtx', 'video/red', 'video/ulpfec', 'video/flexfec-03']);
  const primary = [];
  const resilience = [];
  for (const codec of capabilities.codecs) {
    const mime = String(codec.mimeType || '').toLowerCase();
    if (mime === 'video/h265') continue;
    if (aux.has(mime)) resilience.push(codec);
    else if (order.includes(mime)) primary.push(codec);
  }
  if (!primary.length) return;
  primary.sort((a, b) => codecRank(a, order, codecPref) - codecRank(b, order, codecPref));
  try { transceiver.setCodecPreferences([...primary, ...resilience]); } catch {}
}
function toast(message) { $('toast').textContent=String(message); $('toast').hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').hidden=true,6000); }
async function run(task) { try {return await task();} catch(error){toast(error.message);} }
function render(next) {
  state = next;
  if (next.session?.kind === 'terminal') {
    if (!rtc) {
      showSessionIdentity(next.session);
      updateSessionView(next.session);
    } else if (rtc.sessionId === next.session.sessionId && next.session.terminalAccepted && !rtc.terminalAccepted) {
      rtc.terminalAccepted = true;
      updateSessionView();
    }
  }
  if (rtc?.role === 'host' && next.session?.sessionId === rtc.sessionId) {
    let changedPolicy = applyInputPolicy(rtc, next.session);
    if (rtc.kind === 'terminal' && typeof next.session.terminalFocused === 'boolean' && next.session.terminalFocused !== rtc.terminalFocused) {
      rtc.terminalFocused = next.session.terminalFocused;
      changedPolicy = true;
    }
    if (changedPolicy) sendHeartbeat(rtc);
  }
}
$('disconnect').addEventListener('click',()=>run(()=>api.disconnect()));
function showFullscreenMode(fullscreen) {
  $('fullscreen').textContent = fullscreen ? '退出全屏' : '全屏';
  $('fullscreen').setAttribute('aria-pressed', String(fullscreen));
}
$('fullscreen').addEventListener('click', () => run(async () => showFullscreenMode(await api.toggleFullscreen())));
$('control-enabled').addEventListener('change', () => {
  releaseInput();
  updateSessionView();
});
$('swap-cmd-ctrl').addEventListener('change', () => releaseInput());
function syncAudioButton(s = rtc) {
  const btn = $('audio-toggle');
  const visible = Boolean(s?.role === 'viewer' && s.kind === 'desktop' && (s.hostSharesAudio || s.hasRemoteAudio));
  btn.hidden = !visible;
  const active = Boolean(visible && s.audioEnabled);
  btn.setAttribute('aria-pressed', String(active));
  btn.textContent = active ? '声音：开' : '声音：关';
}
$('audio-toggle').addEventListener('click', () => {
  if (!rtc || rtc.role !== 'viewer') return;
  rtc.audioEnabled = !rtc.audioEnabled;
  const audioEl = $('remote-audio');
  audioEl.muted = !rtc.audioEnabled;
  if (rtc.audioEnabled && audioEl.srcObject) audioEl.play().catch(() => {});
  syncAudioButton(rtc);
});
async function pollClipboard(s = rtc) {
  if (!s || !isCurrent(s) || s.kind !== 'desktop' || !s.connected || s.viewOnly || s.channel?.readyState !== 'open') return;
  if (s.role === 'viewer') {
    if (!$('clipboard-sync').checked || !$('control-enabled').checked) return;
    const text = await api.readClipboard(65536).catch(() => '');
    if (!text || !isCurrent(s) || normalizeClip(text) === normalizeClip(s.lastClipboardText)) return;
    s.lastClipboardText = text;
    if (s.channel?.readyState === 'open' && s.channel.bufferedAmount < 65536) {
      s.channel.send(JSON.stringify({ type: 'clipboard-set', text, inputRevision: s.inputRevision }));
    }
  } else if (s.clipboardSync) {
    const text = await api.readClipboard(65536).catch(() => '');
    if (!text || !isCurrent(s) || s.viewOnly || normalizeClip(text) === normalizeClip(s.lastClipboardText)) return;
    s.lastClipboardText = text;
    if (s.channel?.readyState === 'open' && s.channel.bufferedAmount < 65536) {
      s.channel.send(JSON.stringify({ type: 'clipboard-push', text }));
    }
  }
}
$('clipboard-sync').addEventListener('change', () => run(async () => {
  if (!rtc || rtc.role !== 'viewer' || rtc.kind !== 'desktop') return;
  const enabled = $('clipboard-sync').checked && !rtc.viewOnly && $('control-enabled').checked;
  if (enabled) {
    rtc.lastClipboardText = await api.readClipboard(65536).catch(() => '');
  }
  if (rtc.channel?.readyState === 'open') {
    rtc.channel.send(JSON.stringify({ type: 'clipboard-sync', enabled, inputRevision: rtc.inputRevision }));
  }
}));
$('paste-clipboard').addEventListener('click', () => run(async () => {
  const text = await api.readClipboard();
  if (!text) return toast('本机剪贴板中没有可粘贴的文本。');
  if (sendInput({ type: 'text', text })) $('keyboard-input').focus({ preventScroll: true });
}));
$('display-select').addEventListener('change', () => {
  if (!rtc || rtc.role !== 'viewer' || rtc.channel?.readyState !== 'open') return;
  releaseInput();
  rtc.channel.send(JSON.stringify({ type: 'select-display', displayId: $('display-select').value }));
});
function setFileStatus(text) {
  const el = $('file-transfer-status');
  el.textContent = text || '';
  el.hidden = !text;
}
function sendFileMessage(s, message) {
  if (!isCurrent(s) || s.fileChannel?.readyState !== 'open') throw new Error('文件传输通道尚未就绪。');
  s.fileChannel.send(JSON.stringify(message));
}
function requestRemoteDir(subPath = '') {
  if (!rtc || rtc.role !== 'viewer' || rtc.fileChannel?.readyState !== 'open') return;
  sendFileMessage(rtc, { type: 'list-req', path: subPath });
}
function renderRemoteDir(s, dir) {
  s.remoteDir = dir.currentPath === '~' ? '' : String(dir.currentPath || '');
  s.remoteParentDir = dir.parentPath ?? null;
  $('remote-dir-path').textContent = dir.currentPath === '~' || !dir.currentPath ? '~' : `~/${dir.currentPath}`;
  $('remote-dir-up').disabled = s.remoteParentDir === null || s.transferBusy;
  $('remote-dir-refresh').disabled = Boolean(s.transferBusy);
  const list = $('remote-file-list');
  const entries = Array.isArray(dir.entries) ? dir.entries : [];
  if (!entries.length) {
    const empty = document.createElement('p');
    empty.className = 'remote-file-empty';
    empty.textContent = '此文件夹下没有可传输的普通文件。';
    list.replaceChildren(empty);
    return;
  }
  list.replaceChildren(...entries.map(entry => {
    const row = document.createElement('div');
    row.className = 'remote-file-item';
    row.setAttribute('role', 'listitem');
    const main = document.createElement('div');
    main.className = 'remote-file-main';
    const nameEl = document.createElement('div');
    nameEl.className = 'remote-file-name';
    nameEl.textContent = (entry.kind === 'dir' ? '📁 ' : '📄 ') + entry.name;
    nameEl.title = entry.name;
    const metaEl = document.createElement('div');
    metaEl.className = 'remote-file-meta';
    metaEl.textContent = entry.kind === 'dir' ? '文件夹' : formatBytes(entry.size);
    main.append(nameEl, metaEl);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.disabled = Boolean(s.transferBusy);
    if (entry.kind === 'dir') {
      btn.textContent = '打开';
      btn.addEventListener('click', () => run(() => requestRemoteDir(entry.relativePath)));
    } else {
      btn.textContent = '下载';
      btn.addEventListener('click', () => run(() => {
        if (!rtc || rtc.transferBusy) return;
        setFileStatus(`正在请求下载「${entry.name}」…`);
        sendFileMessage(rtc, { type: 'download-req', path: entry.relativePath });
      }));
    }
    row.append(main, btn);
    return row;
  }));
}
function syncFileBusyUi(s = rtc) {
  const busy = Boolean(s?.transferBusy);
  $('upload-files').disabled = busy;
  $('remote-dir-refresh').disabled = busy;
  $('remote-dir-up').disabled = busy || s?.remoteParentDir === null || s?.remoteParentDir === undefined;
  for (const btn of $('remote-file-list').querySelectorAll('button')) btn.disabled = busy;
}
async function waitForFileDrain(channel) {
  if (!channel || channel.readyState !== 'open' || channel.bufferedAmount <= 262144) return;
  await new Promise(resolve => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      channel.removeEventListener('bufferedamountlow', done);
      channel.removeEventListener('close', done);
      resolve();
    };
    const timer = setTimeout(done, 120);
    channel.addEventListener('bufferedamountlow', done, { once: true });
    channel.addEventListener('close', done, { once: true });
  });
}
async function streamOpenedFile(s, meta) {
  const { transferId, name, size } = meta;
  const readyPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      s.pendingReady.delete(transferId);
      reject(new Error('等待对端接收响应超时。'));
    }, 15000);
    s.pendingReady.set(transferId, {
      resolve: value => { clearTimeout(timer); resolve(value); },
      reject: error => { clearTimeout(timer); reject(error); },
    });
  });
  try {
    sendFileMessage(s, { type: 'file-start', transferId, name, size });
    await readyPromise;
    let sent = 0;
    while (isCurrent(s)) {
      await waitForFileDrain(s.fileChannel);
      const chunk = await api.readFileChunk(s.sessionId, transferId);
      if (chunk.data) {
        sendFileMessage(s, { type: 'file-chunk', transferId, data: chunk.data });
        sent += chunk.bytes || 0;
        if (s.role === 'viewer' && size > 0) {
          const pct = Math.min(100, Math.round((sent / size) * 100));
          setFileStatus(`正在发送「${name}」… ${pct}% (${formatBytes(sent)} / ${formatBytes(size)})`);
        }
      }
      if (chunk.done) {
        sendFileMessage(s, { type: 'file-end', transferId, sha256: chunk.sha256 });
        break;
      }
    }
  } catch (error) {
    s.pendingReady.delete(transferId);
    await api.abortFileTransfer(s.sessionId, transferId).catch(() => {});
    try { sendFileMessage(s, { type: 'file-abort', transferId, message: error.message }); } catch {}
    throw error;
  }
}
$('open-files').addEventListener('click', () => {
  if (!rtc || rtc.role !== 'viewer' || rtc.fileChannel?.readyState !== 'open') return;
  const dlg = $('files-dialog');
  if (!dlg.open) dlg.showModal();
  requestRemoteDir(rtc.remoteDir || '');
});
$('close-files').addEventListener('click', () => { if ($('files-dialog').open) $('files-dialog').close(); });
$('open-received-dir').addEventListener('click', () => run(() => rtc && api.openReceivedFolder(rtc.sessionId)));
$('remote-dir-refresh').addEventListener('click', () => run(() => requestRemoteDir(rtc?.remoteDir || '')));
$('remote-dir-up').addEventListener('click', () => run(() => {
  if (rtc && rtc.remoteParentDir !== null && rtc.remoteParentDir !== undefined) requestRemoteDir(rtc.remoteParentDir);
}));
$('upload-files').addEventListener('click', () => run(async () => {
  const s = rtc;
  if (!s || s.role !== 'viewer' || s.transferBusy || s.fileChannel?.readyState !== 'open') return;
  const picked = await api.pickSendFiles(s.sessionId);
  if (!picked?.length) return;
  s.transferBusy = true;
  syncFileBusyUi(s);
  try {
    for (const meta of picked) {
      if (!isCurrent(s)) break;
      setFileStatus(`准备发送「${meta.name}」(${formatBytes(meta.size)})…`);
      await streamOpenedFile(s, meta);
    }
  } finally {
    if (isCurrent(s)) {
      s.transferBusy = false;
      syncFileBusyUi(s);
      requestRemoteDir(s.remoteDir || '');
    }
  }
}));
try {
  const savedCursor = localStorage.getItem('openremote.localCursor');
  if (savedCursor !== null) $('local-cursor').checked = savedCursor !== '0';
} catch {}
$('local-cursor').addEventListener('change', () => {
  try { localStorage.setItem('openremote.localCursor', $('local-cursor').checked ? '1' : '0'); } catch {}
  updateSessionView();
});
function minimizeVideoPlayoutDelay(receiver) {
  if (!receiver) return;
  try { if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = 0; } catch {}
  try { if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 0; } catch {}
}
function showSessionIdentity(session) {
  const terminal = session.kind === 'terminal';
  const resource = terminal ? '远程终端' : '远程桌面';
  document.title = resource + ' · OpenRemote';
  $('viewport').setAttribute('aria-label', resource);
  $('session-title').textContent = terminal ? resource + ' · ' + session.peerName : session.peerName;
  $('session-title').title = $('session-title').textContent;
  $('control-label').textContent = terminal ? '终端输入' : '键鼠控制';
  $('host-banner').textContent = terminal ? '正在共享本机终端' : '正在共享本机桌面';
}
function updateSessionView(s = rtc) {
  const viewer = s?.role === 'viewer';
  const terminal = s?.kind === 'terminal';
  const resource = terminal ? '终端' : '桌面';
  const waitingForOwner = terminal && viewer && !s.terminalAccepted && !s.connected;
  const hasVideo = viewer && $('remote-video').readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
  const ready = hasVideo && s.connected && s.channel?.readyState === 'open';
  const control = $('control-enabled');
  control.disabled = !ready || s.viewOnly;
  const controlling = ready && !s.viewOnly && control.checked;
  const hostTerminalUnfocused = terminal && controlling && s.terminalFocused === false;
  $('local-cursor-wrap').hidden = !viewer || terminal;
  $('local-cursor').disabled = !controlling;
  $('viewport').classList.toggle('remote-pointer', !!controlling && !terminal && !$('local-cursor').checked);
  $('keyboard-input').disabled = !controlling;
  $('paste-clipboard').hidden = !viewer;
  $('paste-clipboard').disabled = !controlling || hostTerminalUnfocused;
  $('clipboard-sync-wrap').hidden = !viewer || terminal;
  $('clipboard-sync').disabled = !controlling;
  $('swap-cmd-wrap').hidden = !viewer || terminal || !isMacViewer;
  $('swap-cmd-ctrl').disabled = !controlling;
  const fileReady = Boolean(viewer && !terminal && controlling && s?.fileChannel?.readyState === 'open');
  $('open-files').hidden = !viewer || terminal;
  $('open-files').disabled = !fileReady;
  if (!fileReady && $('files-dialog')?.open) $('files-dialog').close();
  syncAudioButton(s);
  const showDisplaySelect = viewer && !terminal && Array.isArray(s?.displays) && s.displays.length > 1;
  $('display-select').hidden = !showDisplaySelect;
  $('display-select').disabled = !controlling;
  $('fullscreen').disabled = !viewer;
  $('video-placeholder').hidden = !!hasVideo && !s.recovering;
  let mode = 'pending', label = '连接中', status = '正在建立加密连接…';
  if (!s) {
    label = '未连接';
    status = '等待建立会话。';
  } else if (s.recovering) {
    mode = 'reconnecting'; label = '重连中'; status = '网络中断，远程输入已暂停。';
  } else if (!viewer && s.connected) {
    mode = 'sharing'; label = '正在共享'; status = '对方已连接本机' + resource + '。';
  } else if (ready) {
    if (hostTerminalUnfocused) {
      mode = 'reconnecting';
      label = '待前台';
      status = '机主当前未聚焦共享终端，远端输入已暂停；机主切回终端窗口后即可继续输入。';
    } else {
      mode = controlling ? 'control' : 'read-only';
      label = controlling ? '可控制' : '只读';
      if (s.viewOnly) status = '对方仅允许观看，本次输入权限由对方管理。';
      else if (terminal) status = controlling ? '点击终端可输入或粘贴文本。输入时，机主需将共享终端置于前台。' : '开启终端输入即可操作。';
      else status = controlling ? '点击画面操作，可直接输入中文。' : '仅观看画面。开启键鼠控制即可操作。';
    }
  } else if (viewer && hasVideo) {
    status = '已收到画面，正在建立输入通道。';
  } else if (waitingForOwner) {
    label = '待确认'; status = '等待机主确认远程终端请求…';
  } else {
    status = viewer ? '等待远端准备' + resource + '…' : '正在准备共享本机' + resource + '…';
  }
  $('session-role').dataset.mode = mode;
  $('session-role').textContent = label;
  $('session-status').textContent = status;
  $('session-status').title = status;
  $('placeholder-title').textContent = s?.recovering ? '正在恢复连接' : waitingForOwner ? '等待机主确认' : '正在进入远程' + resource;
  $('placeholder-message').textContent = s?.recovering ? '连接恢复后会继续显示远端画面。' :
    waitingForOwner ? '机主同意后，此处将显示对方的专用终端窗口。' : '正在等待远端画面。';
}
function isCurrent(s) { return rtc === s && !s.closed && !s.failing; }
function applyInputPolicy(s, policy) {
  if (typeof policy.viewOnly !== 'boolean' || !Number.isSafeInteger(policy.inputRevision) || policy.inputRevision <= s.inputRevision) return false;
  s.viewOnly = policy.viewOnly;
  s.inputRevision = policy.inputRevision;
  s.generation++;
  if (s.viewOnly) {
    s.clipboardSync = false;
    if (s.role === 'viewer') {
      $('control-enabled').checked = false;
      $('clipboard-sync').checked = false;
      releaseInput();
    }
  }
  updateSessionView();
  return true;
}
function syncDisplayOptions(s, displays, activeDisplayId) {
  if (!Array.isArray(displays)) return;
  s.displays = displays;
  s.activeDisplayId = activeDisplayId || '';
  const select = $('display-select');
  select.replaceChildren(...displays.map(d => new Option(`${d.label} (${d.width}×${d.height})${d.primary ? ' · 主屏' : ''}`, String(d.id))));
  if (s.activeDisplayId) select.value = String(s.activeDisplayId);
  updateSessionView();
}
function sendHeartbeat(s) {
  if (s.channel?.readyState !== 'open' || s.channel.bufferedAmount >= 16384) return;
  const message = {type:'heartbeat'};
  if (s.role === 'host') {
    message.viewOnly = s.viewOnly;
    message.inputRevision = s.inputRevision;
    if (s.kind === 'terminal') message.terminalFocused = s.terminalFocused !== false;
    if (s.kind === 'desktop' && Array.isArray(s.displays)) {
      message.displays = s.displays;
      message.activeDisplayId = s.activeDisplayId || '';
    }
  }
  s.channel.send(JSON.stringify(message));
}
async function signal(s, type, payload = {}) { if (isCurrent(s)) await api.signal(s.sessionId, type, payload); }
async function fail(s, reason) {
  if (!isCurrent(s)) return;
  s.failing = true;
  s.connected = false;
  try { await api.sessionFailed(s.sessionId, reason); }
  catch { await api.disconnect(s.sessionId).catch(() => {}); }
}
function endLocal(reason) {
  const s = rtc; rtc = null;
  if (s) {
    s.closed = true;
    clearInterval(s.heartbeat); clearInterval(s.statsTimer); clearInterval(s.clipboardTimer);
    clearTimeout(s.retryTimer); clearTimeout(s.failTimer); clearTimeout(s.stallTimer);
    for (const pending of s.pendingReady?.values() || []) pending.reject(new Error('远程会话已结束。'));
    s.pendingReady?.clear();
    s.mouseChannel?.close(); s.fileChannel?.close(); s.channel?.close(); s.pc?.close();
    s.audioTrack?.stop();
    s.stream?.getTracks().forEach(track => track.stop());
  }
  updateImePreedit('');
  $('remote-video').srcObject = null;
  $('remote-audio').srcObject = null;
  $('remote-audio').muted = true;
  if ($('files-dialog')?.open) $('files-dialog').close();
  setFileStatus('');
  $('remote-file-list').replaceChildren();
  $('video-placeholder').hidden = false; $('host-banner').hidden = true;
  $('session-title').textContent = '远程会话';
  $('session-title').title = '';
  updateSessionView();
  document.querySelector('.connection-spinner').hidden = !!reason;
  if (reason) {
    $('session-status').textContent = reason;
    $('placeholder-title').textContent = '远程会话已结束';
    $('placeholder-message').textContent = reason;
  }
  for (const id of ['resolution', 'fps', 'bitrate', 'codec', 'rtt', 'route']) $('stat-' + id).textContent = '—';
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}
async function captureHostAudioTrack(s, source) {
  let timedOut = false;
  const attempt = (async () => {
    if (!navigator.mediaDevices) return null;
    if (typeof navigator.mediaDevices.getDisplayMedia === 'function') {
      try {
        const displayStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
        displayStream.getVideoTracks().forEach(t => t.stop());
        const audioTrack = displayStream.getAudioTracks()[0] || null;
        if (timedOut) { audioTrack?.stop(); return null; }
        if (audioTrack) return audioTrack;
      } catch {}
    }
    if (!isMacViewer && typeof navigator.mediaDevices.getUserMedia === 'function') {
      try {
        const audioStream = await navigator.mediaDevices.getUserMedia({
          audio: { mandatory: { chromeMediaSource: 'desktop' } },
          video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: source.id, maxWidth: 320, maxHeight: 180, maxFrameRate: 1 } },
        });
        audioStream.getVideoTracks().forEach(t => t.stop());
        const audioTrack = audioStream.getAudioTracks()[0] || null;
        if (timedOut) { audioTrack?.stop(); return null; }
        return audioTrack;
      } catch {}
    }
    return null;
  })();
  let timer;
  const fallback = new Promise(resolve => {
    timer = setTimeout(() => { timedOut = true; resolve(null); }, 2500);
  });
  try { return await Promise.race([attempt, fallback]); }
  finally { clearTimeout(timer); }
}
async function startRtc(details) {
  endLocal();
  const s = {
    ...details, candidates: [], lastHeartbeat: performance.now(), closed: false, recovering: false,
    generation: 0, negotiation: Promise.resolve(), inputChain: Promise.resolve(), fileRecvChain: Promise.resolve(),
    lastInputError: 0, receivedInputs: 0, inputWindow: performance.now(), pendingInputs: 0, restartCount: 0,
    clipboardSync: false, lastClipboardText: '', hasRemoteAudio: false, hostSharesAudio: false, audioEnabled: true,
    fileChannel: null, mouseChannel: null, mouseSeq: 0, lastMouseSeq: 0, moveBusy: false, pendingMove: null,
    pendingReady: new Map(), transferBusy: false, remoteDir: '', remoteParentDir: null,
  };
  const policy = s.role === 'host' && state?.session?.sessionId === s.sessionId ? state.session : details;
  s.viewOnly = policy.viewOnly === true;
  s.inputRevision = policy.inputRevision ?? 0;
  s.terminalFocused = policy.terminalFocused !== false;
  s.displays = [];
  s.activeDisplayId = '';
  rtc = s;
  showSessionIdentity(s);
  $('control-enabled').checked = !s.viewOnly;
  $('clipboard-sync').checked = false;
  setFileStatus('');
  $('remote-dir-path').textContent = '~';
  $('remote-dir-up').disabled = true;
  $('bitrate-label').textContent = details.role === 'viewer' ? '接收码率' : '发送码率';
  $('host-banner').hidden = details.role !== 'host';
  updateSessionView();
  const pc = s.pc = new RTCPeerConnection({ iceServers: details.settings.iceServers, iceTransportPolicy: details.settings.relayOnly ? 'relay' : 'all', bundlePolicy: 'max-bundle' });
  pc.onicecandidate = event => { if (event.candidate) signal(s, 'ice', { candidate: event.candidate.toJSON() }).catch(() => { if (!s.connected) fail(s, 'negotiation-failed'); }); };
  pc.ontrack = event => {
    if (!isCurrent(s) || s.role !== 'viewer') return;
    if (event.track.kind === 'audio') {
      const audioEl = $('remote-audio');
      audioEl.srcObject = event.streams[0] || new MediaStream([event.track]);
      s.hasRemoteAudio = true;
      audioEl.muted = !s.audioEnabled;
      if (s.audioEnabled) audioEl.play().catch(() => {});
      updateSessionView();
      return;
    }
    minimizeVideoPlayoutDelay(event.receiver);
    $('remote-video').srcObject = event.streams[0] || new MediaStream([event.track]);
    $('remote-video').play().catch(() => {}); updateSessionView();
  };
  pc.onconnectionstatechange = () => {
    if (!isCurrent(s)) return;
    if (pc.connectionState === 'connected') {
      s.connected = true; s.recovering = false; s.lastHeartbeat = performance.now(); s.restartCount = 0;
      clearTimeout(s.failTimer); clearTimeout(s.retryTimer);
      api.sessionConnected(s.sessionId).catch(() => fail(s, 'negotiation-failed')); updateSessionView();
    } else if (['disconnected', 'failed'].includes(pc.connectionState)) {
      releaseHost(s); releaseInput(); s.connected = false; s.recovering = true; s.generation++; updateSessionView();
      api.sessionConnected(s.sessionId, false).catch(() => {});
      clearTimeout(s.retryTimer); s.retryTimer = setTimeout(() => recover(s).catch(() => fail(s, 'connection-lost')), pc.connectionState === 'failed' ? 0 : 1500);
      clearTimeout(s.failTimer); s.failTimer = setTimeout(() => fail(s, 'connection-lost'), 25000);
    }
  };
  if (s.role === 'viewer') {
    s.videoTransceiver = pc.addTransceiver('video', { direction: 'recvonly' });
    minimizeVideoPlayoutDelay(s.videoTransceiver.receiver);
    applyVideoCodecPreference(s.videoTransceiver, s.settings?.codec || 'auto');
    if (s.kind === 'desktop') {
      attachMouseChannel(s, pc.createDataChannel('mouse', { ordered: false, maxRetransmits: 0 }));
      attachFileChannel(s, pc.createDataChannel('files', { ordered: true }));
    }
    attachChannel(s, pc.createDataChannel('input', { ordered: true }));
  } else {
    pc.ondatachannel = event => {
      if (event.channel.label === 'input' && !s.channel) { attachChannel(s, event.channel); return; }
      if (event.channel.label === 'mouse' && s.kind === 'desktop' && !s.mouseChannel) { attachMouseChannel(s, event.channel); return; }
      if (event.channel.label === 'files' && s.kind === 'desktop' && !s.fileChannel) { attachFileChannel(s, event.channel); return; }
      event.channel.close();
    };
    let source;
    try { source = await api.captureSource(s.sessionId); }
    catch (error) {
      const code = /\[(source-missing|capture-permission)\]/.exec(error.message)?.[1];
      return fail(s, code || 'capture-failed');
    }
    if (!isCurrent(s)) return;
    const terminal = s.kind === 'terminal';
    if (terminal && (source?.mediaSource !== 'tab' || !source.id)) return fail(s, 'source-missing');
    if (!terminal) { s.displays = source.displays || []; s.activeDisplayId = source.displayId || ''; }
    const profile = profiles[s.settings?.quality] || profiles.balanced;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: { chromeMediaSource: terminal ? 'tab' : 'desktop', chromeMediaSourceId: source.id, maxWidth: Math.min(source.width, profile.width), maxHeight: Math.min(source.height, profile.height), maxFrameRate: profile.fps } } });
    } catch (error) {
      return fail(s, ['NotAllowedError', 'SecurityError'].includes(error.name) ? 'capture-permission' : 'capture-failed');
    }
    if (!isCurrent(s)) { stream.getTracks().forEach(track => track.stop()); return; }
    s.stream = stream;
    const track = stream.getVideoTracks()[0];
    setVideoContentHint(track, s.settings?.quality, terminal);
    track.addEventListener('ended', () => { if (s.stream === stream) fail(s, 'capture-stopped'); });
    pc.addTrack(track, stream);
    if (!terminal && s.settings?.shareAudio) {
      const audioTrack = await captureHostAudioTrack(s, source);
      if (!isCurrent(s)) { audioTrack?.stop(); return; }
      if (audioTrack) {
        s.audioTrack = audioTrack;
        pc.addTrack(audioTrack, stream);
      }
    }
    // Host runs in a hidden renderer; do not preview our own capture (hall-of-mirrors).
    document.body.classList.add('host-session');
    await signal(s, 'session-accept', { codec: s.settings?.codec || 'auto', audio: Boolean(s.audioTrack) });
  }
  if (!isCurrent(s)) return;
  s.heartbeat = setInterval(() => {
    if (!isCurrent(s)) return;
    api.sessionAlive(s.sessionId).catch(() => fail(s, 'connection-lost'));
    if (!s.channel || s.channel.readyState !== 'open') return;
    if (!s.recovering && performance.now() - s.lastHeartbeat > 10000) { releaseHost(s); fail(s, 'connection-lost'); return; }
    sendHeartbeat(s);
  }, 2000);
  s.statsTimer = setInterval(() => updateStats(s).catch(() => {}), 2000);
  if (s.kind === 'desktop') {
    s.clipboardTimer = setInterval(() => pollClipboard(s).catch(() => {}), 1400);
  }
}
async function switchHostDisplay(s, displayId) {
  if (!isCurrent(s) || s.role !== 'host' || s.kind !== 'desktop' || s.viewOnly || s.switchingDisplay) return;
  if (typeof displayId !== 'string' || !displayId || displayId.length > 64) return;
  s.switchingDisplay = true;
  try {
    releaseHost(s);
    const source = await api.captureSource(s.sessionId, displayId);
    if (!isCurrent(s)) return;
    const profile = profiles[s.settings?.quality] || profiles.balanced;
    const nextStream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: source.id, maxWidth: Math.min(source.width, profile.width), maxHeight: Math.min(source.height, profile.height), maxFrameRate: profile.fps } } });
    if (!isCurrent(s)) { nextStream.getTracks().forEach(t => t.stop()); return; }
    const nextTrack = nextStream.getVideoTracks()[0];
    setVideoContentHint(nextTrack, s.settings?.quality, false);
    nextTrack.addEventListener('ended', () => { if (s.stream === nextStream) fail(s, 'capture-stopped'); });
    const sender = s.pc.getSenders().find(item => item.track?.kind === 'video');
    if (sender) await sender.replaceTrack(nextTrack);
    const previousStream = s.stream;
    s.stream = nextStream;
    previousStream?.getTracks().forEach(t => t.stop());
    s.displays = source.displays || [];
    s.activeDisplayId = source.displayId || '';
    sendHeartbeat(s);
  } catch (error) {
    toast(error.message || '未能切换显示器。');
  } finally {
    s.switchingDisplay = false;
  }
}
function attachFileChannel(s, channel) {
  s.fileChannel = channel;
  try { channel.bufferedAmountLowThreshold = 65536; } catch {}
  channel.onopen = () => { if (isCurrent(s)) updateSessionView(); };
  channel.onclose = () => { if (isCurrent(s)) updateSessionView(); };
  channel.onerror = () => { if (isCurrent(s)) updateSessionView(); };
  channel.onmessage = event => {
    if (!isCurrent(s) || typeof event.data !== 'string' || event.data.length > 96000) return;
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'file-ready') {
      s.pendingReady.get(msg.transferId)?.resolve(true);
      s.pendingReady.delete(msg.transferId);
      return;
    }
    if (msg.type === 'file-abort') {
      const pending = s.pendingReady.get(msg.transferId);
      if (pending) {
        s.pendingReady.delete(msg.transferId);
        pending.reject(new Error(msg.message || '对端已中止文件传输。'));
      } else {
        s.fileRecvChain = s.fileRecvChain.then(() => api.abortFileTransfer(s.sessionId, msg.transferId)).catch(() => {});
        if (s.role === 'viewer') {
          s.transferBusy = false;
          syncFileBusyUi(s);
          setFileStatus(msg.message || '文件传输已取消。');
        }
      }
      return;
    }
    if (msg.type === 'file-error') {
      if (s.role === 'viewer') {
        s.transferBusy = false;
        syncFileBusyUi(s);
        setFileStatus(msg.message || '文件操作失败。');
      }
      return;
    }
    if (msg.type === 'list-res' && s.role === 'viewer') {
      renderRemoteDir(s, msg);
      return;
    }
    if (msg.type === 'file-done' && s.role === 'viewer') {
      setFileStatus(`已发送并存入远端「下载 / OpenRemote / ${msg.savedName}」（SHA-256 已校验）。`);
      return;
    }
    if (msg.type === 'list-req' && s.role === 'host') {
      if (!s.connected || s.viewOnly) return;
      api.listLocalDir(s.sessionId, typeof msg.path === 'string' ? msg.path : '')
        .then(dir => sendFileMessage(s, { type: 'list-res', ...dir }))
        .catch(error => { try { sendFileMessage(s, { type: 'file-error', message: error.message }); } catch {} });
      return;
    }
    if (msg.type === 'download-req' && s.role === 'host') {
      if (!s.connected || s.viewOnly || s.transferBusy || typeof msg.path !== 'string') return;
      s.transferBusy = true;
      api.openLocalFile(s.sessionId, msg.path)
        .then(meta => streamOpenedFile(s, meta))
        .catch(error => { try { sendFileMessage(s, { type: 'file-error', message: error.message }); } catch {} })
        .finally(() => { s.transferBusy = false; });
      return;
    }
    if (['file-start', 'file-chunk', 'file-end'].includes(msg.type)) {
      s.fileRecvChain = s.fileRecvChain.then(async () => {
        if (!isCurrent(s)) return;
        if (s.role === 'host' && s.viewOnly) throw new Error('当前仅允许观看，已拒绝文件写入。');
        if (msg.type === 'file-start') {
          if (s.role === 'viewer') {
            s.transferBusy = true;
            syncFileBusyUi(s);
            setFileStatus(`正在接收「${msg.name}」(${formatBytes(msg.size)})…`);
          }
          await api.beginReceiveFile(s.sessionId, { transferId: msg.transferId, name: msg.name, size: msg.size });
          sendFileMessage(s, { type: 'file-ready', transferId: msg.transferId });
        } else if (msg.type === 'file-chunk') {
          const progress = await api.writeReceiveChunk(s.sessionId, msg.transferId, msg.data);
          if (s.role === 'viewer' && progress.size > 0) {
            const pct = Math.min(100, Math.round((progress.received / progress.size) * 100));
            setFileStatus(`正在下载… ${pct}% (${formatBytes(progress.received)} / ${formatBytes(progress.size)})`);
          }
        } else if (msg.type === 'file-end') {
          const saved = await api.finishReceiveFile(s.sessionId, msg.transferId, msg.sha256);
          sendFileMessage(s, { type: 'file-done', transferId: msg.transferId, savedName: saved.savedName, size: saved.size });
          if (s.role === 'viewer') {
            s.transferBusy = false;
            syncFileBusyUi(s);
            setFileStatus(`已下载到本机「下载 / OpenRemote / ${saved.savedName}」（SHA-256 已校验）。`);
          }
        }
      }).catch(error => {
        api.abortFileTransfer(s.sessionId, msg.transferId).catch(() => {});
        try { sendFileMessage(s, { type: 'file-abort', transferId: msg.transferId, message: error.message }); } catch {}
        if (s.role === 'viewer') {
          s.transferBusy = false;
          syncFileBusyUi(s);
          setFileStatus(error.message || '接收文件失败。');
        }
      });
    }
  };
}
function dispatchHostMove(s, input) {
  if (!isCurrent(s) || s.role !== 'host' || !s.connected || s.viewOnly || (input.inputRevision ?? 0) !== s.inputRevision) return;
  if (Number.isSafeInteger(input.seq)) {
    if (input.seq <= s.lastMouseSeq) return;
    s.lastMouseSeq = input.seq;
  }
  if (typeof api.fastMove === 'function') {
    s.pendingMove = null;
    const fastPayload = input.seq === undefined ? input : { type: 'move', x: input.x, y: input.y, seq: input.seq, ...(input.inputRevision ? { inputRevision: input.inputRevision } : {}) };
    api.fastMove(s.sessionId, fastPayload);
    return;
  }
  s.pendingMove = input;
  if (s.moveBusy) return;
  s.moveBusy = true;
  const generation = s.generation;
  const pump = async () => {
    while (s.pendingMove && isCurrent(s) && s.connected && !s.viewOnly && generation === s.generation) {
      const next = s.pendingMove;
      s.pendingMove = null;
      const payload = next.seq === undefined ? next : { type: 'move', x: next.x, y: next.y, ...(next.inputRevision ? { inputRevision: next.inputRevision } : {}) };
      try { await api.input(s.sessionId, payload); }
      catch (error) {
        const now = performance.now();
        if (now - s.lastInputError > 3000) { toast(error.message); s.lastInputError = now; }
      }
    }
    s.moveBusy = false;
  };
  s.inputChain = s.inputChain.then(pump, pump);
}
function attachMouseChannel(s, channel) {
  s.mouseChannel = channel;
  channel.onmessage = event => {
    if (!isCurrent(s) || s.role !== 'host' || typeof event.data !== 'string' || event.data.length > 512) return;
    try {
      const input = JSON.parse(event.data);
      if (input?.type === 'move') dispatchHostMove(s, input);
    } catch {}
  };
}
function attachChannel(s, channel) {
  s.channel = channel;
  channel.onopen = () => { if (!isCurrent(s)) return; s.lastHeartbeat = performance.now(); sendHeartbeat(s); updateSessionView(); };
  channel.onclose = () => { if (isCurrent(s)) { releaseHost(s); fail(s, 'input-channel'); } };
  channel.onerror = () => { if (isCurrent(s)) fail(s, 'input-channel'); };
  channel.onmessage = event => {
    if (!isCurrent(s) || typeof event.data !== 'string' || event.data.length > 140000) return;
    try {
      const input = JSON.parse(event.data);
      const isClipPayload = input?.type === 'clipboard-set' || input?.type === 'clipboard-push';
      if (event.data.length > 24000 && !isClipPayload) return;
      if (input?.type === 'heartbeat') {
        s.lastHeartbeat = performance.now();
        if (s.role === 'viewer') {
          applyInputPolicy(s, input);
          if (typeof input.terminalFocused === 'boolean' && input.terminalFocused !== s.terminalFocused) {
            s.terminalFocused = input.terminalFocused;
            updateSessionView();
          }
          if (Array.isArray(input.displays) && (JSON.stringify(input.displays) !== JSON.stringify(s.displays) || input.activeDisplayId !== s.activeDisplayId)) {
            syncDisplayOptions(s, input.displays, input.activeDisplayId);
          }
        }
        return;
      }
      if (input?.type === 'select-display') {
        if (s.role === 'host' && s.connected && !s.viewOnly) switchHostDisplay(s, input.displayId);
        return;
      }
      if (input?.type === 'clipboard-sync') {
        if (s.role === 'host' && s.kind === 'desktop' && s.connected && !s.viewOnly && (input.inputRevision ?? 0) === s.inputRevision) {
          s.clipboardSync = input.enabled === true;
          if (s.clipboardSync) api.readClipboard(65536).then(text => { if (isCurrent(s)) s.lastClipboardText = text || ''; }).catch(() => {});
        }
        return;
      }
      if (input?.type === 'clipboard-set') {
        if (s.role === 'host' && s.kind === 'desktop' && s.connected && !s.viewOnly && (input.inputRevision ?? 0) === s.inputRevision && typeof input.text === 'string' && input.text) {
          s.lastClipboardText = input.text;
          api.writeClipboard(s.sessionId, input.text, input.inputRevision).catch(() => {});
        }
        return;
      }
      if (input?.type === 'clipboard-push') {
        if (s.role === 'viewer' && s.kind === 'desktop' && s.connected && !s.viewOnly && $('clipboard-sync').checked && $('control-enabled').checked && typeof input.text === 'string' && input.text) {
          s.lastClipboardText = input.text;
          api.writeClipboard(s.sessionId, input.text).catch(() => {});
        }
        return;
      }
      if (!input || s.role !== 'host' || !s.connected || s.viewOnly || (input.inputRevision ?? 0) !== s.inputRevision) return;
      const now = performance.now();
      if (now - s.inputWindow > 1000) { s.inputWindow = now; s.receivedInputs = 0; }
      if (++s.receivedInputs > 1600 || s.pendingInputs > 500) { fail(s, 'input-overload'); return; }
      if (input.type === 'move') {
        dispatchHostMove(s, input);
        return;
      }
      s.pendingInputs++;
      const generation = s.generation;
      // Preserve move/down/up order across asynchronous IPC and release races.
      s.inputChain = s.inputChain.then(async () => {
        if (!isCurrent(s) || !s.connected || generation !== s.generation) return;
        if (s.pendingMove) {
          const flushed = s.pendingMove;
          s.pendingMove = null;
          const movePayload = flushed.seq === undefined ? flushed : { type: 'move', x: flushed.x, y: flushed.y, ...(flushed.inputRevision ? { inputRevision: flushed.inputRevision } : {}) };
          await api.input(s.sessionId, movePayload);
        }
        await api.input(s.sessionId, input);
      }).catch(error => { if (now - s.lastInputError > 3000) { toast(error.message); s.lastInputError = now; } }).finally(() => { s.pendingInputs--; });
    } catch { /* Malformed data never enters the native helper. */ }
  };
}
function releaseHost(s) {
  if (!isCurrent(s) || s.role !== 'host' || !s.connected || s.viewOnly) return;
  const inputRevision = s.inputRevision;
  s.inputChain = s.inputChain.then(() => isCurrent(s) && api.input(s.sessionId, {type:'release', inputRevision})).catch(() => {});
}
async function recover(s) {
  if (!isCurrent(s) || s.pc.connectionState === 'connected') return;
  if (++s.restartCount > 3) throw new Error('网络恢复失败，请重新连接。');
  if (s.role === 'host') await signal(s, 'restart-request');
  else { s.negotiation = s.negotiation.then(() => makeOffer(s, true)); await s.negotiation; }
}
async function makeOffer(s, restart = false) {
  if (!isCurrent(s) || s.pc.signalingState !== 'stable') return;
  const offer = await s.pc.createOffer({ iceRestart: restart });
  if (!isCurrent(s)) return;
  await s.pc.setLocalDescription(offer); await signal(s, 'offer', { description: s.pc.localDescription.toJSON() });
}
async function acceptSignal(message) {
  const s = rtc;
  if (!s || message.payload.sessionId !== s.sessionId) return;
  s.negotiation = s.negotiation.then(async () => {
    if (!isCurrent(s)) return;
    const { type, payload } = message;
    if (type === 'session-accept' && s.role === 'viewer') {
      s.terminalAccepted = true;
      s.hostSharesAudio = Boolean(payload?.audio);
      if (s.kind === 'desktop' && s.hostSharesAudio && !s.audioTransceiver) {
        s.audioTransceiver = s.pc.addTransceiver('audio', { direction: 'recvonly' });
      }
      const viewerCodec = s.settings?.codec || 'auto';
      const hostCodec = ['vp9', 'av1', 'h264'].includes(payload?.codec) ? payload.codec : 'auto';
      applyVideoCodecPreference(s.videoTransceiver, viewerCodec !== 'auto' ? viewerCodec : hostCodec);
      updateSessionView();
      await makeOffer(s);
    } else if (type === 'restart-request' && s.role === 'viewer') await makeOffer(s, true);
    else if ((type === 'offer' && s.role === 'host') || (type === 'answer' && s.role === 'viewer')) {
      if (payload.description?.type !== type || typeof payload.description.sdp !== 'string' || payload.description.sdp.length > 90000) throw new Error('远端会话描述无效。');
      const profile = profiles[s.settings?.quality] || profiles.balanced;
      const remoteDesc = type === 'offer' && s.kind === 'desktop'
        ? { type: payload.description.type, sdp: boostVideoSdpBitrate(payload.description.sdp, profile) }
        : payload.description;
      await s.pc.setRemoteDescription(remoteDesc);
      for (const candidate of s.candidates.splice(0)) if (!candidate.usernameFragment || s.pc.remoteDescription.sdp.includes('a=ice-ufrag:' + candidate.usernameFragment)) await s.pc.addIceCandidate(candidate).catch(() => {});
      if (type === 'offer') {
        await s.pc.setLocalDescription(await s.pc.createAnswer());
        for (const sender of s.pc.getSenders()) if (sender.track?.kind === 'video') {
          const parameters = sender.getParameters();
          if (!parameters.encodings?.length) parameters.encodings = [{}];
          parameters.encodings.forEach(encoding => {
            encoding.maxBitrate = profile.bitrate;
            encoding.maxFramerate = profile.fps;
            if (s.kind === 'desktop') encoding.scaleResolutionDownBy = 1;
            if ('priority' in encoding) encoding.priority = 'high';
            if ('networkPriority' in encoding) encoding.networkPriority = 'high';
          });
          parameters.degradationPreference = 'maintain-resolution';
          await sender.setParameters(parameters);
        }
        await signal(s, 'answer', { description: s.pc.localDescription.toJSON() });
      }
    } else if (type === 'ice') {
      if (!payload.candidate || typeof payload.candidate.candidate !== 'string' || payload.candidate.candidate.length > 4096) throw new Error('ICE 候选无效。');
      if (s.pc.remoteDescription && (!payload.candidate.usernameFragment || s.pc.remoteDescription.sdp.includes('a=ice-ufrag:' + payload.candidate.usernameFragment))) await s.pc.addIceCandidate(payload.candidate).catch(() => {});
      else { if (s.candidates.length > 128) throw new Error('ICE 候选过多。'); s.candidates.push(payload.candidate); }
    }
  }).catch(() => fail(s, 'negotiation-failed'));
  await s.negotiation;
}
async function updateStats(s) {
  if (!isCurrent(s)) return;
  const reports = await s.pc.getStats();
  if (!isCurrent(s)) return;
  let selected;
  const health = {role:s.role,connectionState:s.pc.connectionState,iceConnectionState:s.pc.iceConnectionState,route:'unknown'};
  reports.forEach(report => {
    if (report.type === 'transport' && report.selectedCandidatePairId) selected = reports.get(report.selectedCandidatePairId);
    if (report.type === (s.role === 'viewer' ? 'inbound-rtp' : 'outbound-rtp') && report.kind === 'video') {
      $('stat-resolution').textContent = report.frameWidth && report.frameHeight ? `${report.frameWidth} × ${report.frameHeight}` : '—';
      $('stat-fps').textContent = report.framesPerSecond === undefined ? '—' : Math.round(report.framesPerSecond) + ' fps';
      const codecReport = report.codecId ? reports.get(report.codecId) : null;
      const rawCodec = codecReport?.mimeType?.split('/')[1]?.toUpperCase();
      if (['VP8', 'VP9', 'AV1', 'H264', 'H265'].includes(rawCodec)) {
        health.codec = rawCodec;
        const fmtp = String(codecReport?.sdpFmtpLine || '');
        const chromaTag = rawCodec === 'VP9' && /profile-id=[13]\b/.test(fmtp) ? ' 4:4:4'
          : rawCodec === 'AV1' && /profile=1\b/.test(fmtp) ? ' 4:4:4' : '';
        $('stat-codec').textContent = rawCodec + chromaTag;
      }
      health.width=report.frameWidth;health.height=report.frameHeight;health.fps=report.framesPerSecond;
      if(report.packetsLost!==undefined)health.packetsLost=Math.max(0,report.packetsLost);
      health.framesDecoded=report.framesDecoded;
      const bytes = s.role === 'viewer' ? report.bytesReceived : report.bytesSent;
      const previous = s.previousStats;
      if (previous && report.timestamp > previous.timestamp) $('stat-bitrate').textContent = Math.max(0, (bytes - previous.bytes) * 8 / (report.timestamp - previous.timestamp) / 1000).toFixed(1) + ' Mbps';
      if(previous && report.timestamp>previous.timestamp)health.bitrateMbps=Math.max(0,(bytes-previous.bytes)*8/(report.timestamp-previous.timestamp)/1000);
      s.previousStats = { timestamp: report.timestamp, bytes };
    }
  });
  if (selected) {
    $('stat-rtt').textContent = selected.currentRoundTripTime === undefined ? '—' : Math.round(selected.currentRoundTripTime * 1000) + ' ms';
    const local = reports.get(selected.localCandidateId), remote = reports.get(selected.remoteCandidateId);
    health.networkRttMs=selected.currentRoundTripTime===undefined?undefined:selected.currentRoundTripTime*1000;
    health.route=local?.candidateType==='relay'||remote?.candidateType==='relay'?'relay':'direct';
    $('stat-route').textContent = health.route === 'relay' ? 'TURN 中继' : '点对点直连';
  }
  await api.sessionStats(s.sessionId,health);
}
let imeAnchor = { x: 240, y: 180 };
function updateImePreedit(rawText) {
  const pill = $('ime-preedit');
  if (!pill) return;
  const text = String(rawText || '').replace(/[\r\n]+/g, ' ');
  if (!text) {
    pill.textContent = '';
    pill.hidden = true;
    return;
  }
  const box = $('viewport').getBoundingClientRect();
  const maxX = Math.max(8, (box.width || 640) - 220);
  const left = Math.max(8, Math.min(maxX, imeAnchor.x));
  const top = imeAnchor.y >= 42 ? imeAnchor.y - 34 : imeAnchor.y + 26;
  pill.style.left = left + 'px';
  pill.style.top = top + 'px';
  pill.textContent = text;
  pill.hidden = false;
}
function sendInput(input, { preferFastMouse = false } = {}) {
  const s = rtc;
  if (!s || s.role !== 'viewer' || s.viewOnly || s.channel?.readyState !== 'open' || !s.connected || (!$('control-enabled').checked && input.type !== 'release')) return false;
  const payload = s.inputRevision ? { ...input, inputRevision: s.inputRevision } : input;
  if (preferFastMouse && input.type === 'move' && s.mouseChannel?.readyState === 'open') {
    if (s.mouseChannel.bufferedAmount <= 16384) {
      s.mouseChannel.send(JSON.stringify({ ...payload, seq: ++s.mouseSeq }));
      return true;
    }
    return false;
  }
  if (s.channel.bufferedAmount > 65536) { if (input.type !== 'move') fail(s, 'input-overload'); return false; }
  if (input.type === 'move') payload.seq = ++s.mouseSeq;
  s.channel.send(JSON.stringify(payload));
  return true;
}
let lastMove = 0, moveFlushTimer = 0, queuedMove = null;
function cancelQueuedMove() {
  queuedMove = null;
  if (moveFlushTimer) { clearTimeout(moveFlushTimer); moveFlushTimer = 0; }
}
function flushQueuedMove() {
  if (moveFlushTimer) { clearTimeout(moveFlushTimer); moveFlushTimer = 0; }
  if (!queuedMove) return;
  const next = queuedMove;
  queuedMove = null;
  if (sendInput(next, { preferFastMouse: true })) lastMove = performance.now();
}
const capturedPointers = new Set();
function releaseInput() {
  cancelQueuedMove();
  sendInput({ type: 'release' });
  pressedKeys.clear();
  composing = false;
  $('keyboard-input').value = '';
  updateImePreedit('');
  const viewport = $('viewport');
  for (const id of capturedPointers) {
    capturedPointers.delete(id);
    if (viewport.hasPointerCapture(id)) viewport.releasePointerCapture(id);
  }
}
let cachedVideoRect = null, cachedVideoRectAt = 0;
function invalidateVideoRect() { cachedVideoRect = null; cachedVideoRectAt = 0; }
window.addEventListener('resize', invalidateVideoRect);
document.addEventListener('fullscreenchange', invalidateVideoRect);
$('remote-video').addEventListener('loadedmetadata', invalidateVideoRect);
$('remote-video').addEventListener('resize', invalidateVideoRect);
$('connection-details')?.addEventListener('toggle', invalidateVideoRect);
if (typeof ResizeObserver === 'function') {
  const ro = new ResizeObserver(invalidateVideoRect);
  ro.observe($('viewport'));
  ro.observe($('remote-video'));
}
function position(event) {
  const video = $('remote-video');
  if (!video.videoWidth || !video.videoHeight) return null;
  const now = performance.now();
  let rect = cachedVideoRect;
  if (!rect || !rect.width || !rect.height || now - cachedVideoRectAt > 250) {
    rect = cachedVideoRect = video.getBoundingClientRect();
    cachedVideoRectAt = now;
  }
  const scale = Math.min(rect.width / video.videoWidth, rect.height / video.videoHeight);
  const width = video.videoWidth * scale, height = video.videoHeight * scale;
  const x = (event.clientX - rect.left - (rect.width - width) / 2) / width;
  const y = (event.clientY - rect.top - (rect.height - height) / 2) / height;
  if (x < 0 || x > 1 || y < 0 || y > 1) return null;
  return { type: 'move', x: Math.round(x * 100000) / 100000, y: Math.round(y * 100000) / 100000 };
}
$('viewport').addEventListener('pointermove', event => {
  if (rtc?.kind === 'terminal') return;
  const sample = typeof event.getCoalescedEvents === 'function' ? (event.getCoalescedEvents().at(-1) || event) : event;
  const p = position(sample);
  if (!p) return;
  const elapsed = performance.now() - lastMove;
  if (elapsed >= 2) {
    cancelQueuedMove();
    if (sendInput(p, { preferFastMouse: true })) lastMove = performance.now();
  } else {
    queuedMove = p;
    if (!moveFlushTimer) moveFlushTimer = setTimeout(flushQueuedMove, Math.max(1, 2 - elapsed));
  }
});
$('viewport').addEventListener('pointerdown', event => {
  const p = position(event), buttonName = ['left', 'middle', 'right'][event.button];
  if (!p || !buttonName || rtc?.role !== 'viewer') return;
  if ($('keyboard-input').disabled) return;
  event.preventDefault();
  cancelQueuedMove();
  const box=$('viewport').getBoundingClientRect();
  const localX = Math.max(0, event.clientX - box.left);
  const localY = Math.max(0, event.clientY - box.top);
  imeAnchor = { x: localX, y: localY };
  $('keyboard-input').style.left = localX + 'px';
  $('keyboard-input').style.top = localY + 'px';
  $('keyboard-input').focus({preventScroll:true});
  if (rtc.kind === 'terminal') return;
  $('viewport').setPointerCapture(event.pointerId);
  capturedPointers.add(event.pointerId);
  sendInput(p); sendInput({ type: 'button', button: buttonName, state: 'down' });
  lastMove = performance.now();
});
$('viewport').addEventListener('pointerup', event => {
  if (!capturedPointers.delete(event.pointerId)) return;
  cancelQueuedMove();
  const p = position(event); if (p) sendInput(p);
  const buttonName = ['left', 'middle', 'right'][event.button]; if (buttonName) sendInput({ type: 'button', button: buttonName, state: 'up' });
  if ($('viewport').hasPointerCapture(event.pointerId)) $('viewport').releasePointerCapture(event.pointerId);
  lastMove = performance.now();
});
$('viewport').addEventListener('pointercancel', releaseInput);
$('viewport').addEventListener('lostpointercapture', event => {
  // A normal pointerup already released its button. Keep held modifiers for the next click.
  if (capturedPointers.delete(event.pointerId)) releaseInput();
});
$('viewport').addEventListener('contextmenu', event => event.preventDefault());
$('viewport').addEventListener('wheel', event => {
  if (rtc?.role !== 'viewer' || !position(event)) return;
  event.preventDefault();
  flushQueuedMove();
  const multiplier = event.deltaMode === 1 ? 24 : event.deltaMode === 2 ? 600 : 1;
  sendInput({ type: 'scroll', dx: Math.max(-2000, Math.min(2000, event.deltaX * multiplier)), dy: Math.max(-2000, Math.min(2000, event.deltaY * multiplier)) });
}, { passive: false });
const pressedKeys = new Map();
function mapKeyCode(code) {
  if (rtc?.kind !== 'terminal' && $('swap-cmd-ctrl')?.checked) {
    if (code === 'MetaLeft') return 'ControlLeft';
    if (code === 'MetaRight') return 'ControlRight';
  }
  return code;
}
let composing=false, compositionTail='', tailTimer;
const keyboard=$('keyboard-input');
keyboard.addEventListener('compositionstart', event => {
  releaseInput();
  composing = true;
  updateImePreedit(event.data || keyboard.value || '');
});
keyboard.addEventListener('compositionupdate', event => {
  if (!composing) composing = true;
  updateImePreedit(event.data || keyboard.value || '');
});
keyboard.addEventListener('compositionend',event=>{
 const wasComposing=composing; composing=false;
 updateImePreedit('');
 if(!wasComposing || document.activeElement!==keyboard){keyboard.value='';return;}
 const text=event.data || keyboard.value;
 if(text)sendInput({type:'text',text});
 keyboard.value='';compositionTail=text;clearTimeout(tailTimer);tailTimer=setTimeout(()=>{compositionTail='';},0);
});
keyboard.addEventListener('input',event=>{
 if(composing||event.isComposing){
  updateImePreedit(keyboard.value || event.data || '');
  return;
 }
 updateImePreedit('');
 if(document.activeElement!==keyboard){keyboard.value='';return;}
 const text=keyboard.value;keyboard.value='';
 if(text && text!==compositionTail)sendInput({type:'text',text});
 compositionTail='';
});
keyboard.addEventListener('paste', event => {
  event.preventDefault();
  if (rtc?.kind !== 'terminal' || keyboard.disabled || document.activeElement !== keyboard) return;
  const text = event.clipboardData?.getData('text/plain');
  if (!text) return;
  if (text.includes('\0')) return toast('文本含有空字符，请移除后再粘贴。');
  if (text.length > 16384 || new TextEncoder().encode(text).length > 16384 || JSON.stringify(text).length > 23000) {
    return toast('文本过长，请分段粘贴，每次最多 16 KiB。');
  }
  sendInput({type:'text', text});
});
keyboard.addEventListener('drop',event=>event.preventDefault());
for(const type of ['keydown','keyup'])keyboard.addEventListener(type,event=>{
 if(rtc?.role!=='viewer'||!$('control-enabled').checked)return;
 if(type === 'keydown' && event.key === 'Escape' && event.shiftKey) {
   if (event.ctrlKey || event.metaKey) {
     event.preventDefault();
     run(() => api.disconnect());
     return;
   }
   if (!event.altKey) {
     event.preventDefault();
     const control = $('control-enabled');
     // Focusing the toolbar fires blur on the capture field and releases held input.
     control.focus({ preventScroll: true });
     control.checked = false;
     updateSessionView();
     return;
   }
 }
 // Let the local browser produce a paste event for the terminal input.
 const localPasteKey = event.code === 'KeyV' && (isMacViewer ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey);
 if (rtc.kind === 'terminal' && !event.altKey && (localPasteKey || (event.code === 'Insert' && event.shiftKey))) return;
 if(composing||event.isComposing||event.keyCode===229||event.key==='Process'||event.key==='Dead')return;
 if(type==='keyup'){
  const mapped = pressedKeys.get(event.code);
  if(mapped){pressedKeys.delete(event.code);event.preventDefault();sendInput({type:'key',code:mapped,state:'up'});}
  return;
 }
 // Printable characters go through the local text/IME input, once. Shortcuts,
 // Alt combinations, and desktop Space use physical codes; a text key never gets a raw keyup.
 const swapCmd = rtc.kind !== 'terminal' && $('swap-cmd-ctrl')?.checked && event.metaKey;
 const desktopSpace = rtc.kind !== 'terminal' && event.code === 'Space';
 const textKey = !desktopSpace && !swapCmd && event.key.length === 1 &&
   ((!event.ctrlKey && !event.metaKey && !event.altKey) || event.getModifierState('AltGraph'));
 if(textKey)return;
 if(!event.code)return;
 const mappedCode = mapKeyCode(event.code);
 event.preventDefault(); if(sendInput({type:'key',code:mappedCode,state:'down'}))pressedKeys.set(event.code, mappedCode);
});
keyboard.addEventListener('blur',releaseInput);
$('remote-video').addEventListener('loadeddata', () => updateSessionView());
$('remote-video').addEventListener('playing', () => updateSessionView());
$('viewport').addEventListener('focus',()=>{if(rtc?.role==='viewer'&&$('control-enabled').checked)keyboard.focus({preventScroll:true});});
window.addEventListener('focus', () => { if (rtc?.role === 'viewer') pollClipboard(rtc).catch(() => {}); });
window.addEventListener('blur', releaseInput);
document.addEventListener('visibilitychange', () => { if (document.hidden) releaseInput(); });
let events = Promise.resolve();
api.onEvent(event => {
  if(event.type==='window-mode'){ showFullscreenMode(event.payload.fullscreen); return; }
  if (event.type === 'state') { render(event.payload); return; }
  if (event.type === 'notice') { toast(event.payload); return; }
  if (event.type === 'session-end') { endLocal(event.payload.reason); events = Promise.resolve(); return; }
  events = events.then(async () => {
    if (event.type === 'session-start' && state?.session?.sessionId === event.payload.sessionId) await startRtc(event.payload);
    else if (event.type === 'signal') await acceptSignal(event.payload);
  }).catch(() => {
    if (rtc && event.type === 'session-start' && rtc.sessionId === event.payload?.sessionId) return fail(rtc, 'negotiation-failed');
  });
});
api.snapshot().then(next => {render(next);return api.sessionReady();}).catch(error => toast(error.message));
