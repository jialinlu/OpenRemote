'use strict';
const { app, BrowserWindow, ipcMain, desktopCapturer, screen, safeStorage, clipboard, systemPreferences, globalShortcut, dialog, Menu, Tray, nativeImage, shell, powerSaveBlocker, powerMonitor, session } = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const protocol = require('../shared/protocol.cjs');
const { RelayClient } = require('../shared/relay-client.cjs');
const { NativeInput } = require('../shared/input.cjs');
const { SessionPolicy } = require('../shared/session-policy.cjs');
const { validateSettings } = require('../shared/settings.cjs');
const { QuickConnect } = require('../shared/quick-connect.cjs');
const { PairingCode, deviceNumber } = require('../shared/pairing-code.cjs');
const pairingCode = new PairingCode();
const { cleanSessionStats } = require('../shared/diagnostics.cjs');
const { normalizeSshProfile, openSshTerminal } = require('../shared/ssh.cjs');
const { FileTransferManager, listSafeDirectory } = require('../shared/file-transfer.cjs');

const { TerminalConsent } = require('../shared/terminal-consent.cjs');
const { HostTerminalWindow } = require('../shared/host-terminal-window.cjs');
const consent = new TerminalConsent();
let hostTerminal;
let fileTransfer;
let backgroundWakeMode = '';

app.setName('bridgedesk'); // Stable OS key-store namespace; product name is OpenRemote.
app.setAboutPanelOptions({ applicationName: 'OpenRemote', applicationVersion: app.getVersion() });
// Keep the legacy storage namespace so upgrades preserve paired identities.
app.setPath('userData', path.resolve(process.env.OPENREMOTE_DATA_DIR || process.env.BRIDGEDESK_DATA_DIR || path.join(app.getPath('appData'), 'bridgedesk')));
let remoteWin, remoteReady = false, remoteQueue = [];
let sharingWin, lastSession = null, emergencyShortcutAvailable = false;
let win, data, relay, native, pairingUntil = 0, sessionTimer, wakeLock, quitting = false, locked = false, suspended = false;
let relayState = { status: 'disconnected', message: '' };
let quickConnect, tray, backgroundWakeLock, pairBusy = false, shutdownStarted = false;
let sshOpening = false;
let localStats = null, remoteStats = null, lastStatsSentAt = 0, diagnosticTimer;
const DEFAULT_ICE = [{ urls: 'stun:stun.l.google.com:19302' }];
const DESKTOP_ACCESS_MODES = ['unattended', 'confirm', 'terminal-only'];
const MAX_PAIR_REPLAY = 256;
const gate = new SessionPolicy();
const pendingIncoming = new Map(), pendingOutgoing = new Map(), replay = new Map(), pairReplay = new Map(), online = new Map();
let consentKind = null;
const APP_URL = pathToFileURL(path.join(__dirname, 'index.html')).href;

const REMOTE_URL = pathToFileURL(path.join(__dirname, 'session.html')).href;
const SHARING_URL = pathToFileURL(path.join(__dirname, 'sharing.html')).href;
const REMOTE_ONLY = new Set(['session-start', 'signal']);
const REMOTE_METHODS = new Set([
  'snapshot', 'session-ready', 'disconnect', 'session-failed', 'signal', 'capture-source', 'input',
  'session-connected', 'session-alive', 'session-stats', 'toggle-fullscreen', 'read-clipboard', 'write-clipboard',
  'pick-send-files', 'list-local-dir', 'open-local-file', 'read-file-chunk', 'begin-receive-file',
  'write-receive-chunk', 'finish-receive-file', 'abort-file-transfer', 'open-received-folder',
]);
const failureReasons = new Map([
  ['source-missing', '所选显示器已断开，请在被控端重新选择共享屏幕。'],
  ['capture-permission', '无法采集所选屏幕，请检查被控端屏幕录制权限。'],
  ['capture-stopped', '被控端已停止屏幕共享。'],
  ['capture-failed', '无法启动屏幕共享，请检查被控端的显示器和录屏权限。'],
  ['connection-lost', '网络连接中断，未能恢复。请检查双方网络后重试。'],
  ['input-channel', '键鼠通道已关闭，请重新连接。'],
  ['input-overload', '网络输入积压，已释放按键并结束会话。'],
  ['negotiation-failed', '无法建立远程连接，请检查网络及中继配置后重试。'],
]);
function emit(type, payload) {
  const event = { type, payload };
  if (!REMOTE_ONLY.has(type) && win && !win.isDestroyed()) win.webContents.send('bridge:event', event);
  if (remoteWin && !remoteWin.isDestroyed()) {
    if (remoteReady) remoteWin.webContents.send('bridge:event', event);
    else if (type !== 'state') {
      if (remoteQueue.length >= 128) { stopSession('会话初始化消息过多。'); return; }
      remoteQueue.push(event);
    }
  }
}
function createRemoteWindow(active) {
  remoteReady = false; remoteQueue = [];
  const window = remoteWin = new BrowserWindow({ width: 1360, height: 860, minWidth: 720, minHeight: 480,
    show: false, backgroundColor: '#1f1f1f', title: `${active.peerName} — OpenRemote`, autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true,
      nodeIntegration: false, webSecurity: true, backgroundThrottling: false, spellcheck: false } });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.setIgnoreMenuShortcuts(active.role === 'viewer');
  if (active.kind === 'terminal' && active.role === 'viewer') {
    window.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || input.alt || !window.isFocused() || gate.active !== active) return;
      const pasteKey = input.code === 'KeyV' && (process.platform === 'darwin' ? input.meta && !input.control : input.control && !input.meta);
      const pasteInsert = input.code === 'Insert' && input.shift && !input.meta && !input.control;
      if (pasteKey || pasteInsert) {
        event.preventDefault();
        if (!input.isAutoRepeat) window.webContents.paste();
      }
    });
  }
  for (const event of ['enter-full-screen','leave-full-screen']) window.on(event, () => { if (remoteWin === window) window.webContents.send('bridge:event', {type:'window-mode',payload:{fullscreen:event==='enter-full-screen'}}); });
  window.on('close', () => { if (remoteWin === window && gate.active?.sessionId === active.sessionId) stopSession('远程窗口已关闭。'); });
  window.on('closed', () => { if (remoteWin === window) remoteWin = undefined; });
  window.webContents.on('render-process-gone', () => { if (remoteWin === window) stopSession('远程窗口已退出，会话结束。'); });
  window.loadFile(path.join(__dirname, 'session.html')).catch(() => { if (remoteWin === window) stopSession('无法打开远程窗口。'); });
}

function sharingState() {
  const active = gate.active;
  return { session: active?.role === 'host' ? { sessionId: active.sessionId, role: 'host', peerName: active.peerName,
    kind: active.kind, connected: active.connected, viewOnly: active.viewOnly, supportsInputPolicy: active.supportsInputPolicy } : null };
}
function showSharingIndicator(active) {
  const bounds = screen.getPrimaryDisplay().workArea;
  const indicator = sharingWin = new BrowserWindow({
    width: 430, height: 176, useContentSize: true,
    x: Math.max(bounds.x, bounds.x + bounds.width - 450),
    y: Math.max(bounds.y + 15, bounds.y + bounds.height - 192),
    show: false, resizable: false, maximizable: false, fullscreenable: false,
    alwaysOnTop: true, autoHideMenuBar: true, title: 'OpenRemote · 本机正在共享',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true },
  });
  indicator.setMenu(null);
  indicator.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  indicator.webContents.on('will-navigate', event => event.preventDefault());
  const current = () => sharingWin === indicator && gate.active?.sessionId === active.sessionId;
  indicator.once('ready-to-show', () => { if (current()) indicator.showInactive(); });
  indicator.on('close', () => { if (current()) stopSession('本机已结束共享。'); });
  indicator.webContents.on('render-process-gone', () => { if (current()) stopSession('共享提示窗口已退出，共享已停止。'); });
  indicator.loadFile(path.join(__dirname, 'sharing.html')).catch(() => { if (current()) stopSession('无法打开本机共享提示，共享已停止。'); });
}

function persist() {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('系统密钥存储不可用，无法安全保存设备身份。');
  const filename = path.join(app.getPath('userData'), 'identity.enc');
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filename + '.tmp', safeStorage.encryptString(JSON.stringify(data)), { mode: 0o600 });
  fs.renameSync(filename + '.tmp', filename);
}
function load() {
  const filename = path.join(app.getPath('userData'), 'identity.enc');
  if (fs.existsSync(filename)) {
    data = JSON.parse(safeStorage.decryptString(fs.readFileSync(filename)));
    protocol.validatePublicIdentity(protocol.publicIdentity(data.identity, data.settings.name));
    data.settings = validateSettings(data.settings);
    if (!Array.isArray(data.peers) || data.peers.length > 32) throw new Error('设备配置损坏。');
    data.peers.forEach(protocol.validatePublicIdentity);
  } else {
    data = { identity: protocol.createIdentity(), peers: [], settings: { name: os.hostname().slice(0, 80) || '我的电脑', relayUrl: '', connectionMode: 'join', quality: 'balanced', codec: 'auto', iceServers: DEFAULT_ICE, hostEnabled: false, autoLaunch: false, displayId: '', relayOnly: false, shareAudio: false, allowWhenLocked: false, preventDisplaySleep: false } };
    persist();
  }
}
function self() { return protocol.publicIdentity(data.identity, data.settings.name); }
function permissions() {
  return { screen: process.platform === 'darwin' ? systemPreferences.getMediaAccessStatus('screen') : 'granted', input: native?.trusted === true, inputError: native?.error || '', platform: process.platform };
}
function peerDesktopAccess(peer) {
  return DESKTOP_ACCESS_MODES.includes(peer?.desktopAccess) ? peer.desktopAccess : 'unattended';
}
function peerStates() {
  return data.peers.map(peer => ({
    id: peer.id, name: peer.name, allowControl: peer.allowControl === true,
    desktopAccess: peerDesktopAccess(peer),
    online: relayState.status === 'ready' ? online.get(peer.id) ?? null : null,
  }));
}
function snapshot() {
  const now = Date.now();
  for (const [id, value] of pendingIncoming) if (value.expires < now) pendingIncoming.delete(id);
  expireOutgoing(now);
  const outgoingPairs = [...pendingOutgoing.values()].map(({peer, status, reason, expires}) => ({id: peer.id, name: peer.name, status, reason, expires}));
  return { self: self(), settings: data.settings, peers: peerStates(), relay: relayState, quickConnect: quickConnect?.state || { status: 'stopped', relayUrl: '', message: '' }, permissions: permissions(), pairingUntil, pairingCode: pairingUntil > Date.now() ? pairingCode.code : '', pending: [...pendingIncoming.values()].map(p => ({ id: p.peer.id, name: p.peer.name })), outgoingPairs, session: gate.active, lastSession, emergencyShortcutAvailable, version: app.getVersion() };
}
function changed() {
  emit('state', snapshot());
  if (sharingWin && !sharingWin.isDestroyed()) sharingWin.webContents.send('bridge:event', {type:'state', payload:sharingState()});
  updateTray(); scheduleDiagnostic();
}
function scheduleDiagnostic() {
  if (diagnosticTimer || !data) return;
  diagnosticTimer = setTimeout(() => {
    diagnosticTimer = undefined;
    const filename = path.join(app.getPath('userData'), 'connection-status.json');
    const value = { version: app.getVersion(), updatedAt: new Date().toISOString(), running: !quitting,
      device: { id: data.identity.id, name: data.settings.name }, connectionMode: data.settings.connectionMode,
      relay: relayState, quickConnect: quickConnect?.state, hostEnabled: data.settings.hostEnabled,
      permissions: permissions(), pairingUntil,
      peers: peerStates(),
      pending: [...pendingIncoming.values()].map(p => ({ id: p.peer.id, name: p.peer.name })),
      session: gate.active ? { role: gate.active.role, peerId: gate.active.peerId, connected: gate.active.connected } : null,
      localStats, remoteStats };
    try { fs.writeFileSync(filename + '.tmp', JSON.stringify(value, null, 2) + '\n', { mode: 0o600 }); fs.renameSync(filename + '.tmp', filename); } catch { /* Optional local health record never stops a session. */ }
  }, 250); diagnosticTimer.unref();
}
function syncBackgroundWakeLock() {
  const preventDisplay = data.settings.hostEnabled && data.settings.preventDisplaySleep;
  const neededMode = preventDisplay ? 'prevent-display-sleep' : (data.settings.hostEnabled || data.settings.connectionMode === 'quick-host') ? 'prevent-app-suspension' : '';
  if (neededMode === backgroundWakeMode) return;
  if (backgroundWakeLock !== undefined) {
    if (powerSaveBlocker.isStarted(backgroundWakeLock)) powerSaveBlocker.stop(backgroundWakeLock);
    backgroundWakeLock = undefined;
  }
  backgroundWakeMode = neededMode;
  if (neededMode) backgroundWakeLock = powerSaveBlocker.start(neededMode);
}
function wakeLocalDisplay() {
  if (process.platform !== 'darwin') return;
  try {
    const child = spawn('/usr/bin/caffeinate', ['-u', '-t', '5'], { stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref?.();
  } catch {}
}
function showWindow() { win?.show(); win?.focus(); }
function updateTray() {
  if (!tray || !data) return;
  const active = gate.active;
  tray.setToolTip(`OpenRemote · ${active ? (active.role === 'host' ? '共享给 ' : '远程桌面 · ') + active.peerName : data.settings.hostEnabled ? '等待已配对设备' : '已暂停被控'}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开 OpenRemote', click: showWindow },
    ...(active?.role === 'host' ? [
      { label: '显示共享提示', click: () => { if (sharingWin?.isMinimized()) sharingWin.restore(); sharingWin?.show(); } },
      { label: '结束共享并暂停远程访问', click: () => { try { pauseHosting(active.sessionId); } catch (error) { emit('notice', error.message); } } },
    ] : []),
    { label: gate.active ? '立即断开远程会话' : '没有远程会话', enabled: !!gate.active, click: () => stopSession('本机已断开。') },
    { type: 'separator' }, { label: '退出 OpenRemote', click: () => app.quit() },
  ]));
}
function waitForRelay(client, timeout = 20000) {
  if (client.status === 'ready') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('连接服务尚未就绪，请稍后重试邀请。')), timeout);
    const status = value => { if (value.status === 'disconnected') finish(new Error('连接设置已更改，请重试。')); else if (value.status === 'ready') finish(); };
    const finish = error => { clearTimeout(timer); client.off('status', status); error ? reject(error) : resolve(); };
    client.on('status', status);
  });
}
function verifyInvitedPeer(client, id) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('新入口未能确认目标设备在线，已保留原服务。')), 5000);
    const finish = error => { clearTimeout(timer); client.off('message', onMessage); error ? reject(error) : resolve(); };
    const onMessage = message => {
      if (message.type === 'presence' && message.id === id) finish(message.online ? null : new Error('目标设备未接入新入口，已保留原服务。请让对方重新导出连接文件。'));
    };
    client.on('message', onMessage);
    try { client.send({type:'probe', to:id}); } catch (error) { finish(error); }
  });
}
async function startQuickConnect() {
  if (gate.active) throw new Error('请先断开会话，再启动连接服务。');
  data.settings = validateSettings({ ...data.settings, connectionMode: 'quick-host',
    iceServers: data.settings.iceServers.length ? data.settings.iceServers : DEFAULT_ICE });
  persist(); syncBackgroundWakeLock(); changed();
  await quickConnect.start();
  await waitForRelay(relay);
  return snapshot();
}
async function stopQuickConnect() {
  if (gate.active) throw new Error('请先断开会话，再停止连接服务。');
  data.settings = validateSettings({ ...data.settings, connectionMode: 'join', relayUrl: '' });
  persist(); relayConnect(); await quickConnect.stop(); syncBackgroundWakeLock(); changed(); return snapshot();
}
function peerFor(id) { return data.peers.find(p => p.id === id); }
function sshProfileKey(peerId) {
  if (peerId == null) return 'direct';
  if (!peerFor(peerId)) throw new Error('设备已解除配对，请从设备页的「SSH 终端」直接连接。');
  return peerId;
}
function cancelConsentRequest(id, kind) {
  const ticket = consent.pending;
  if (ticket?.peerId === id && (!kind || consentKind === kind)) {
    consentKind = null;
    consent.cancel(id, ticket.sessionId);
  }
}
function openPairEnvelope(peer, envelope) {
  const now = Date.now();
  for (const [entry, expiry] of pairReplay) if (expiry < now) pairReplay.delete(entry);
  if (pairReplay.size >= MAX_PAIR_REPLAY) throw new Error('Pairing replay cache full');
  return protocol.open(data.identity, peer, envelope, pairReplay);
}
function forgetPeer(id) {
  cancelConsentRequest(id);
  const peers = data.peers, profiles = data.sshProfiles;
  data.peers = peers.filter(peer => peer.id !== id);
  if (profiles && Object.hasOwn(profiles, id)) {
    data.sshProfiles = { ...profiles };
    delete data.sshProfiles[id];
  }
  try { persist(); }
  catch (error) { data.peers = peers; data.sshProfiles = profiles; throw error; }
}
function send(peer, type, payload) { relay.send({ type: 'relay', to: peer.id, envelope: protocol.seal(data.identity, peer, type, payload) }); }
function expireOutgoing(now) {
  let expired = false;
  for (const request of pendingOutgoing.values()) {
    if (request.status === 'waiting' && request.expires <= now) {
      request.status = 'expired'; request.reason = '等待确认已超时，请向对方索取新配对码再试。'; expired = true;
    }
  }
  return expired;
}
function closeIncoming(code) {
  for (const request of pendingIncoming.values()) {
    try { send(request.peer, 'pair-denied', {code, pairNonce:request.pairNonce}); } catch {}
  }
  pendingIncoming.clear(); pairReplay.clear(); pairingUntil = 0; pairingCode.close();
}
function pauseHosting(sessionId) {
  if (gate.active?.role !== 'host' || gate.active.sessionId !== sessionId) throw new Error('被控会话已结束。');
  data.settings.hostEnabled = false;
  stopSession('本机已结束共享并暂停远程访问。');
  syncBackgroundWakeLock();
  try { persist(); }
  catch {
    const reason = '本次共享已结束。本次运行期间已暂停访问，但暂停设置保存失败。请检查可用空间并在重启前重新保存设置。';
    lastSession.reason = reason; changed(); showWindow(); emit('notice', reason);
    throw new Error(reason);
  }
}
function stopSession(reason = '会话已断开。', notify = true) {
  consentKind = null;
  consent.clear();
  const current = gate.end();
  const terminal = hostTerminal; hostTerminal = undefined;
  const transfer = fileTransfer; fileTransfer = undefined;
  transfer?.dispose().catch(() => {});
  try { terminal?.dispose(); } catch { /* Finish closing the network session even if the local process already exited. */ }
  if (win && !win.isDestroyed()) win.webContents.setIgnoreMenuShortcuts(false);
  clearTimeout(sessionTimer); if (current?.kind !== 'terminal') native?.release();
  if (wakeLock !== undefined && powerSaveBlocker.isStarted(wakeLock)) powerSaveBlocker.stop(wakeLock);
  wakeLock = undefined;
  localStats = null; remoteStats = null;
  if (current && notify) { try { send(peerFor(current.peerId), 'session-end', { sessionId: current.sessionId, reason }); } catch {} }
  if (current) {
    lastSession = {peerId: current.peerId, peerName: current.peerName, role: current.role, kind: current.kind, reason, endedAt: Date.now()};
    emit('session-end', { reason });
  }
  const indicator = sharingWin; sharingWin = undefined;
  if (indicator && !indicator.isDestroyed()) indicator.destroy();
  const old = remoteWin; remoteWin = undefined; remoteReady = false; remoteQueue = [];
  if (old && !old.isDestroyed()) old.destroy();
  changed();
}
function startSession(peer, sessionId, role, inputPolicyVersion, kind = 'desktop') {
  if (consent.pending) throw new Error('本机正在确认远程访问请求。');
  const active = gate.begin({ peer, sessionId, role, kind, hostEnabled: data.settings.hostEnabled, inputPolicyVersion });
  try {
    if (kind === 'desktop') {
      let downloadsDir;
      try { downloadsDir = app.getPath('downloads'); } catch { downloadsDir = app.getPath('userData'); }
      fileTransfer = new FileTransferManager({ receiveDir: path.join(downloadsDir, 'OpenRemote'), browseRoot: os.homedir() });
    }
    if (role === 'host') showSharingIndicator(active);
    createRemoteWindow(active);
    if (role === 'host' && kind === 'terminal') {
      active.terminalAccepted = true;
      active.terminalFocused = true;
      hostTerminal = new HostTerminalWindow({ BrowserWindow, appDir: __dirname, peerName: peer.name,
        unattended: peerDesktopAccess(peer) === 'unattended',
        onReady: () => { if (gate.active === active) emit('session-start', { ...active, settings: data.settings }); },
        onFocus: focused => { if (gate.active === active && active.terminalFocused !== focused) { active.terminalFocused = focused; changed(); } },
        onEnd: reason => { if (gate.active === active) stopSession(reason); },
      });
    }
  } catch (error) { stopSession('无法打开会话窗口。', false); throw error; }
  wakeLock = powerSaveBlocker.start('prevent-display-sleep');
  sessionTimer = setTimeout(() => stopSession(kind === 'terminal' && role === 'viewer' && !active.terminalAccepted
    ? '等待机主确认已超时。请确认对方在线，并已升级至 0.3.5 或更高版本。' : '连接超时，请检查双方网络、对方确认状态及 TURN 配置。'), 45000);
  changed(); return active;
}
function newRelayClient() {
  return new RelayClient(data.identity, self(), { resolveProxy: url => session.defaultSession.resolveProxy(url.replace(/^ws:/, 'http:').replace(/^wss:/, 'https:')) });
}
function useRelay(client) {
  consentKind = null;
  consent.clear();
  const old = relay; relay = client; old?.close(); online.clear();
  relayState = {status: client.status, message: ''};
  client.on('status', state => { if (client !== relay) return; relayState = state; if (state.status !== 'ready') { online.clear(); consentKind = null; consent.clear(); } changed(); });
  const probe = () => { if (client === relay) for (const peer of data.peers) client.send({ type: 'probe', to: peer.id }); };
  client.on('ready', probe);
  client.on('message', message => {
    if (client !== relay) return;
    receive(message).catch(error => {
      if (error?.code === 'BRIDGEDESK_EXPIRED') {
        if (gate.active && !gate.active.connected && message?.envelope?.from === gate.active.peerId) {
          stopSession('两台电脑系统时间相差超过 2 分钟，请校准系统时间后重试。', false);
        }
        emit('notice', '收到已过期的加密消息，请检查两台电脑系统时间是否相差超过 2 分钟。');
        return;
      }
      emit('notice', '已忽略未通过身份验证或格式检查的消息。');
    });
  });
  if (client.status === 'ready') probe();
}
function relayConnect() {
  useRelay(newRelayClient());
  const url = data.settings.connectionMode === 'quick-host' ?
    (quickConnect?.state.status === 'ready' ? quickConnect.localRelayUrl : '') : data.settings.relayUrl;
  relay.connect(url);
}
async function useInvitationRelay(relayUrl, peerId, stillRequested) {
  const originalSettings = data.settings, originalRelay = relay;
  if (relayUrl === originalSettings.relayUrl) { await waitForRelay(originalRelay); return; }
  if (originalSettings.connectionMode === 'quick-host') throw new Error('本机正在提供连接服务，请先停止本机服务再导入其他入口。');
  const candidate = newRelayClient();
  try {
    candidate.connect(relayUrl);
    await waitForRelay(candidate);
    await verifyInvitedPeer(candidate, peerId);
    if (quitting || gate.active || !stillRequested() || relay !== originalRelay || data.settings !== originalSettings || candidate.status !== 'ready') throw new Error('连接状态已改变，请重新提交。');
    data.settings = validateSettings({ ...originalSettings, relayUrl, connectionMode: 'join' });
    try { persist(); } catch (error) { data.settings = originalSettings; throw error; }
    closeIncoming('closed');
    for (const request of pendingOutgoing.values()) {
      if (request.status === 'waiting') { request.status = 'failed'; request.reason = '连接服务已切换，请重新确认是否使用此设备的入口。'; }
    }
    useRelay(candidate); changed();
  } finally {
    if (candidate !== relay) candidate.close();
  }
}
async function requestHostConsent(peer, payload, kind) {
  const {sessionId} = payload;
  const isTerminal = kind === 'terminal';
  const permitted = () => !quitting && !locked && !suspended && powerMonitor.getSystemIdleState(1) !== 'locked' &&
    !gate.active && data.settings.hostEnabled && peerFor(peer.id) === peer && peer.allowControl === true &&
    (isTerminal || (peerDesktopAccess(peer) !== 'terminal-only' && native.trusted && permissions().screen !== 'denied'));
  if (!permitted()) {
    if (!isTerminal && peerDesktopAccess(peer) === 'terminal-only') throw new Error('机主仅允许此设备申请远程终端，未开放完整桌面访问。');
    if (!isTerminal && !native.trusted) throw new Error('被控端输入权限或组件尚未就绪。');
    if (!isTerminal && permissions().screen === 'denied') throw new Error('被控端尚未授予屏幕录制权限。');
    throw new Error(isTerminal ? '本机暂不能共享终端，请检查设备授权、锁屏和会话状态。' : '本机暂不能共享桌面，请检查设备授权、锁屏和会话状态。');
  }
  const pending = consent.pending;
  if (pending?.peerId === peer.id && pending.sessionId === sessionId) return;
  const ticket = consent.begin(peer.id, sessionId);
  if (!ticket) throw new Error('本机正在处理其他请求，或会话编号无效。');
  consentKind = kind;
  try {
    showWindow();
    const {response} = await dialog.showMessageBox(win, isTerminal ? {
      type:'question', title:'远程终端请求', message:`允许「${peer.name}」操作这台电脑的命令行？`,
      detail:`已配对设备 ${deviceNumber(peer.id)} 请求打开一个双方可见的终端。命令以你当前账户的权限执行。你可以切换到仅观看，或关闭终端结束共享。\n\n本次确认在 30 秒后过期。`,
      buttons:['拒绝', '允许本次终端'], defaultId:0, cancelId:0, noLink:true, signal:ticket.signal,
    } : {
      type:'question', title:'远程桌面请求', message:`允许「${peer.name}」查看并控制本机桌面？`,
      detail:`已配对设备 ${deviceNumber(peer.id)} 请求连接本机桌面。连接后你可以随时切换为仅观看或立即断开。\n\n本次确认在 30 秒后过期。`,
      buttons:['拒绝', '允许本次桌面'], defaultId:0, cancelId:0, noLink:true, signal:ticket.signal,
    });
    if (!consent.consume(ticket)) return;
    consentKind = null;
    if (response !== 1) throw new Error(isTerminal ? '机主已拒绝本次远程终端请求。' : '机主已拒绝本次远程桌面请求。');
    if (!permitted()) throw new Error(isTerminal ? '终端授权已失效。' : '桌面授权已失效。');
    const active = startSession(peer, sessionId, 'host', payload.inputPolicyVersion, kind);
    if (!isTerminal) emit('session-start', { ...active, settings: data.settings });
  } catch (error) { if (!ticket.signal.aborted) throw error; }
  finally { if (consent.isCurrent(ticket)) { consentKind = null; consent.clear(); } }
}
async function receive(message) {
  if (message.type === 'presence') { if (peerFor(message.id)) { online.set(message.id, message.online === true); if (message.online === false) cancelConsentRequest(message.id); changed(); } return; }
  if (message.type === 'error') {
    if (message.code === 'peer-offline' && message.to) {
      if (peerFor(message.to)) online.set(message.to, false);
      if (gate.active?.peerId === message.to && !gate.active.connected) stopSession('远端设备不在线。', false);
    }
    const messages = { 'peer-offline': '远端设备不在线，请确认另一台电脑已启动并连接相同服务。', 'device-online': '同一设备身份已在其他实例登录，请关闭重复实例。', 'session-replaced': '同一设备身份已在其他实例连接，本实例已停止自动重连。', 'rate-limit': '消息过于频繁，正在等待重连。' };
    const pending = pendingOutgoing.get(message.to);
    if (pending?.status === 'waiting' && message.code === 'peer-offline') { pending.status = 'failed'; pending.reason = messages['peer-offline']; }
    emit('notice', messages[message.code] || '协调服务拒绝了请求。'); changed(); return;
  }
  if (message.type !== 'relay' || !message.envelope) return;
  const envelope = message.envelope;
  let peer = peerFor(envelope.from);
  if (envelope.type === 'pair-cancel') {
    const request = pendingIncoming.get(envelope.from);
    if (!request) return;
    const {payload} = openPairEnvelope(request.peer, envelope);
    if (payload.pairNonce === request.pairNonce) { pendingIncoming.delete(envelope.from); changed(); }
    return;
  }
  if (envelope.type === 'pair-request') {
    if (!peer && (pairingUntil <= Date.now() || gate.active || (pendingIncoming.size >= 4 && !pendingIncoming.has(envelope.from)))) return;
    const temporaryPeer = peer || { id: envelope.from, publicKey: envelope.publicKey, boxPublicKey: envelope.boxPublicKey, name: '待配对设备' };
    const { payload } = peer ? protocol.open(data.identity, peer, envelope, replay) : openPairEnvelope(temporaryPeer, envelope);
    protocol.validatePublicIdentity(payload.peer);
    if (payload.peer.id !== temporaryPeer.id || payload.peer.publicKey !== temporaryPeer.publicKey || payload.peer.boxPublicKey !== temporaryPeer.boxPublicKey || typeof payload.pairNonce !== 'string' || !/^[a-f0-9-]{36}$/.test(payload.pairNonce)) {
      if (!peer) pairingCode.verify('');
      return;
    }
    if (peer?.pairReceipt?.nonce === payload.pairNonce && peer.pairReceipt.expires > Date.now()) { send(peer, 'pair-accepted', {pairNonce: payload.pairNonce}); return; }
    if (pairingUntil <= Date.now() || gate.active || (pendingIncoming.size >= 4 && !pendingIncoming.has(envelope.from))) {
      send(temporaryPeer, 'pair-denied', {code:'closed', pairNonce:payload.pairNonce}); return;
    }
    if (!pairingCode.verify(payload.pairCode)) {
      if (!pairingCode.code) { closeIncoming('closed'); emit('notice', '配对码错误次数过多，请重新开启配对。'); }
      send(temporaryPeer, 'pair-denied', {code:'invalid-code', pairNonce:payload.pairNonce, reason: '配对码无效或已过期，请核对后重试。'}); changed(); return;
    }
    pendingIncoming.set(payload.peer.id, { peer: payload.peer, pairNonce: payload.pairNonce, expires: Date.now() + 300000 });
    changed(); return;
  }
  if (!peer && envelope.type === 'pair-denied') {
    const pending = pendingOutgoing.get(envelope.from); if (pending?.status !== 'waiting' || pending.expires <= Date.now()) return;
    const {payload} = openPairEnvelope(pending.peer, envelope);
    if (payload.pairNonce !== undefined && payload.pairNonce !== pending.pairNonce) return;
    pending.status = 'denied';
    pending.reason = payload.code === 'declined' ? '对方已拒绝本次配对请求。' : payload.code === 'closed' ? '对方已关闭配对，请重新索取配对码。' : '配对码无效或已过期，请核对后重试。';
    changed(); return;
  }
  if (!peer && envelope.type === 'pair-accepted') {
    const pending = pendingOutgoing.get(envelope.from);
    if (pending?.status !== 'waiting' || pending.expires <= Date.now()) return;
    const { payload } = openPairEnvelope(pending.peer, envelope);
    if (payload.pairNonce !== pending.pairNonce) return;
    if (data.peers.length >= 32) { pending.status = 'failed'; pending.reason = '设备数量已达上限。'; changed(); return; }
    // Grant only the pinned identity from the invitation, never a replacement from the network.
    const originalPeers = data.peers;
    data.peers = [...originalPeers, { ...pending.peer, allowControl: true, desktopAccess: 'unattended' }];
    try { persist(); } catch (error) { data.peers = originalPeers; pending.status = 'failed'; pending.reason = '本机未能保存配对，请检查可用空间后重试。'; changed(); return; }
    pendingOutgoing.delete(envelope.from); pendingIncoming.delete(envelope.from);
    online.set(envelope.from, true); emit('notice', '配对成功。双方已互相授权，可随时撤销。'); changed(); return;
  }
  if (!peer) return;
  const { type, payload } = protocol.open(data.identity, peer, envelope, replay);
  online.set(peer.id, true);
  if (type === 'pair-accepted') return;
  if (type === 'revoke') {
    if (gate.active?.peerId === peer.id) stopSession('对方已解除配对。', false);
    forgetPeer(peer.id); changed(); return;
  }
  if (type === 'terminal-request') {
    if (gate.matches(peer.id, payload.sessionId)) return;
    try {
      if (!data.settings.hostEnabled || peer.allowControl !== true) throw new Error('此设备未获准控制本机。');
      const access = peerDesktopAccess(peer);
      if (access === 'unattended') {
        const isLocked = locked || powerMonitor.getSystemIdleState(1) === 'locked';
        if (suspended || (isLocked && !data.settings.allowWhenLocked)) {
          throw new Error('被控电脑已锁屏或休眠，请先在本机解锁（或在被控端设置开启锁屏连接）。');
        }
        if (isLocked) wakeLocalDisplay();
        startSession(peer, payload.sessionId, 'host', payload.inputPolicyVersion, 'terminal');
      } else {
        await requestHostConsent(peer, payload, 'terminal');
      }
    }
    catch (error) { if (peerFor(peer.id) === peer) send(peer, 'session-rejected', {sessionId:payload.sessionId, reason:error.message}); }
    return;
  }
  if (type === 'session-end' && consent.cancel(peer.id, payload.sessionId)) { consentKind = null; return; }
  if (type === 'session-request') {
    if (gate.matches(peer.id, payload.sessionId)) return;
    try {
      if (!data.settings.hostEnabled || peer.allowControl !== true) throw new Error('此设备未获准控制本机。');
      const access = peerDesktopAccess(peer);
      if (access === 'terminal-only') throw new Error('机主仅允许此设备申请远程终端，未开放完整桌面访问。');
      const isLocked = locked || powerMonitor.getSystemIdleState(1) === 'locked';
      if (suspended || (isLocked && !(data.settings.allowWhenLocked && access === 'unattended'))) {
        throw new Error('被控电脑已锁屏或休眠，请先在本机解锁（或在被控端设置开启锁屏连接）。');
      }
      if (isLocked) wakeLocalDisplay();
      if (!native.trusted) throw new Error('被控端输入权限或组件尚未就绪。');
      if (permissions().screen === 'denied') throw new Error('被控端尚未授予屏幕录制权限。');
      if (access === 'confirm') {
        await requestHostConsent(peer, payload, 'desktop');
        return;
      }
      const active = startSession(peer, payload.sessionId, 'host', payload.inputPolicyVersion);
      emit('session-start', { ...active, settings: data.settings });
    } catch (error) { if (peerFor(peer.id) === peer) send(peer, 'session-rejected', { sessionId: payload.sessionId, reason: error.message }); }
    return;
  }
  if (!gate.matches(peer.id, payload.sessionId)) return;
  if (type === 'session-stats') { remoteStats = { ...cleanSessionStats(payload.stats), receivedAt: new Date().toISOString() }; scheduleDiagnostic(); return; }
  if (type === 'session-end' || type === 'session-rejected') { stopSession(String(payload.reason || '对方已结束会话。').slice(0, 200), false); return; }
  if (type === 'session-accept' && gate.active.role === 'viewer' && gate.active.kind === 'terminal') {
    if (!gate.active.terminalAccepted) {
      gate.active.terminalAccepted = true;
      clearTimeout(sessionTimer);
      sessionTimer = setTimeout(() => stopSession('终端连接超时，请检查双方网络及 TURN 配置。'), 45000);
      changed();
    }
  }
  if (['session-accept', 'offer', 'answer', 'ice', 'restart-request'].includes(type)) emit('signal', { type, payload });
}
function bind(name, fn) {
  ipcMain.handle(`bridge:${name}`, async (event, ...args) => {
    const consoleCaller = event.sender === win?.webContents && event.senderFrame === win.webContents.mainFrame && event.senderFrame.url === APP_URL;
    const remoteCaller = event.sender === remoteWin?.webContents && event.senderFrame === remoteWin.webContents.mainFrame && event.senderFrame.url === REMOTE_URL;
    const sharingCaller = event.sender === sharingWin?.webContents && event.senderFrame === sharingWin.webContents.mainFrame && event.senderFrame.url === SHARING_URL;
    if (name.startsWith('local-terminal-')) {
      if (!hostTerminal?.isCaller(event) || gate.active?.kind !== 'terminal' || gate.active.role !== 'host') throw new Error('Unauthorized IPC');
      return fn(...args);
    }
    if (sharingCaller) {
      if (name === 'snapshot') return sharingState();
      if (!['disconnect', 'pause-hosting', 'set-session-view-only'].includes(name) || gate.active?.role !== 'host' || args[0] !== gate.active.sessionId) throw new Error('Unauthorized IPC');
      return fn(...args);
    }
    if (name === 'set-session-view-only' || !(consoleCaller && !REMOTE_METHODS.has(name) || consoleCaller && ['snapshot', 'disconnect'].includes(name) || remoteCaller && REMOTE_METHODS.has(name))) throw new Error('Unauthorized IPC');
    return fn(...args);
  });
}
function setupIpc() {
  bind('snapshot', snapshot);
  bind('local-terminal-ready', (cols, rows) => hostTerminal.ready(cols, rows));
  bind('local-terminal-output-ready', () => hostTerminal.outputReady());
  bind('local-terminal-input', text => hostTerminal.pty?.write(text));
  bind('local-terminal-resize', (cols, rows) => hostTerminal.pty?.resize(cols, rows));
  bind('get-ssh-profile', peerId => {
    const key = sshProfileKey(peerId);
    const saved = data.sshProfiles?.[key];
    if (saved) return normalizeSshProfile(saved);
    return { host: '', port: 22, username: '' };
  });
  bind('open-ssh', async (peerId, input) => {
    const key = sshProfileKey(peerId);
    const peer = peerFor(peerId);
    const profile = normalizeSshProfile(input);
    if (sshOpening) throw new Error('正在打开 SSH 终端，请稍候。');
    sshOpening = true;
    try {
      await openSshTerminal(profile);
      if (peer && peerFor(peerId) !== peer) return { saved: false };
      const previous = data.sshProfiles;
      data.sshProfiles = { ...previous, [key]: profile };
      try { persist(); }
      catch { data.sshProfiles = previous; return { saved: false }; }
      return { saved: true };
    } finally { sshOpening = false; }
  });
  bind('session-ready', () => {
    if (!gate.active || !remoteWin) throw new Error('会话已结束。');
    remoteReady = true;
    remoteWin.webContents.send('bridge:event', { type: 'state', payload: snapshot() });
    for (const event of remoteQueue.splice(0)) remoteWin.webContents.send('bridge:event', event);
    if (gate.active.role === 'viewer') { remoteWin.show(); remoteWin.focus(); }
    return true;
  });
  bind('show-session', () => { if (remoteWin && gate.active?.role === 'viewer') { remoteWin.show(); remoteWin.focus(); } });
  bind('toggle-fullscreen', () => { if (!remoteWin || gate.active?.role !== 'viewer') return false; const target = !remoteWin.isFullScreen(); remoteWin.setFullScreen(target); return target; });
  bind('export-connection', async () => {
    if (!data.settings.relayUrl || relay.status !== 'ready') throw new Error('请先启动连接服务。');
    const result = await dialog.showSaveDialog(win, { title: '导出连接文件', defaultPath: 'OpenRemote.openremote', filters: [{ name: 'OpenRemote 连接文件', extensions: ['openremote'] }] });
    if (result.canceled || !result.filePath) return false;
    fs.writeFileSync(result.filePath, JSON.stringify({ format: 'openremote-connection', version: 1, invitation: protocol.exportInvitation(self(), data.settings.relayUrl) }, null, 2), { mode: 0o600 });
    return true;
  });
  bind('import-connection', async () => {
    const result = await dialog.showOpenDialog(win, { title: '导入连接文件', properties: ['openFile'], filters: [{ name: 'OpenRemote 连接文件', extensions: ['openremote'] }] });
    if (result.canceled || !result.filePaths[0]) return null;
    const filename = result.filePaths[0]; const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    let value;
    try { const stat = fs.fstatSync(fd); if (!stat.isFile() || stat.size > 16384) throw new Error('连接文件格式无效。'); const bytes = Buffer.alloc(16385); const count = fs.readSync(fd, bytes, 0, bytes.length, 0); if (count > 16384) throw new Error('连接文件过大。'); value = JSON.parse(bytes.subarray(0,count).toString('utf8')); } finally { fs.closeSync(fd); }
    if (value.format !== 'openremote-connection' || value.version !== 1) throw new Error('请导入 OpenRemote 连接文件。');
    const parsed = protocol.parseInvitation(value.invitation);
    return { invitation: protocol.exportInvitation(parsed.peer, parsed.relayUrl), name: parsed.peer.name, number: deviceNumber(parsed.peer.id), paired: !!peerFor(parsed.peer.id),
      changesService: !!data.settings.relayUrl && parsed.relayUrl !== data.settings.relayUrl, affectedPeers: data.peers.filter(p => p.id !== parsed.peer.id).length };
  });
  bind('permissions', () => {
    if (process.platform === 'darwin') systemPreferences.isTrustedAccessibilityClient(true);
    native.write('ping'); return permissions();
  });
  bind('list-displays', () => screen.getAllDisplays().map(d => ({ id: String(d.id), label: d.label || `显示器 ${d.id}`, width: d.size.width, height: d.size.height, primary: d.id === screen.getPrimaryDisplay().id })));
  bind('open-permissions', async kind => {
    if (!['screen', 'input'].includes(kind)) throw new Error('权限类型无效。');
    if (process.platform !== 'darwin') return permissions();
    if (kind === 'input') systemPreferences.isTrustedAccessibilityClient(true);
    else if (permissions().screen !== 'granted') {
      // Only the local permission button can initiate this OS prompt. No frame is retained.
      await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }).catch(() => {});
    }
    await shell.openExternal(kind === 'screen' ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture' : 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
    return permissions();
  });
  bind('start-quick-connect', startQuickConnect);
  bind('stop-quick-connect', stopQuickConnect);
  bind('save-settings', async value => {
    const next = validateSettings(value);
    if (gate.active) throw new Error('请先断开会话，再修改设置。');
    if (next.connectionMode !== data.settings.connectionMode) throw new Error('请使用启动或停止连接服务、导入连接文件来切换连接方式。');
    if (next.connectionMode === 'quick-host' && next.relayUrl !== data.settings.relayUrl) throw new Error('临时连接服务的地址由软件自动管理。');
    const reconnect = next.relayUrl !== data.settings.relayUrl || next.name !== data.settings.name;
    if (!next.hostEnabled || reconnect) { consentKind = null; consent.clear(); }
    data.settings = next; persist();
    if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: next.autoLaunch });
    syncBackgroundWakeLock();
    if (reconnect) {
      closeIncoming('closed');
      for (const request of pendingOutgoing.values()) {
        if (request.status === 'waiting') { request.status = 'failed'; request.reason = '连接设置已更改，请重新发送配对请求。'; }
      }
      relayConnect();
    }
    changed(); return snapshot();
  });
  bind('copy-invitation', () => {
    if (!data.settings.relayUrl || relay.status !== 'ready') throw new Error('请先启动并连接协调服务。');
    clipboard.writeText(protocol.exportInvitation(self(), data.settings.relayUrl)); return true;
  });
  bind('copy-pair-code', () => {
    if (pairingUntil <= Date.now() || !pairingCode.code) throw new Error('配对码已失效，请重新生成。');
    clipboard.writeText(pairingCode.code);
  });
  bind('pair-mode', enabled => {
    if (gate.active) throw new Error('请先断开远程会话。');
    closeIncoming('closed');
    if (enabled === true) pairingUntil = pairingCode.open();
    changed();
  });
  async function requestPair(invitation, code) {
    if (gate.active) throw new Error('请先断开远程会话。');
    const { peer, relayUrl } = protocol.parseInvitation(invitation);
    if (peer.id === data.identity.id) throw new Error('此邀请属于本机。');
    const existing = peerFor(peer.id);
    if (!existing && (typeof code !== 'string' || !/^\d{8}$/.test(code))) throw new Error('请输入对方当前的 8 位配对码。');
    if (existing && (existing.publicKey !== peer.publicKey || existing.boxPublicKey !== peer.boxPublicKey)) throw new Error('邀请与已保存的设备身份不一致。');
    const previous = pendingOutgoing.get(peer.id);
    if (!existing && (data.peers.length >= 32 || (previous?.status !== 'waiting' && [...pendingOutgoing.values()].filter(p => p.status === 'waiting').length >= 4))) throw new Error('设备或待确认的请求已达到上限。');
    if (pairBusy) throw new Error('正在处理邀请，请稍候。');
    pairBusy = true;
    try {
      const stillRequested = () => peerFor(peer.id) === existing && pendingOutgoing.get(peer.id) === previous;
      await useInvitationRelay(relayUrl, peer.id, stillRequested);
      if (!stillRequested() || gate.active || relayUrl !== data.settings.relayUrl) throw new Error('连接状态已改变，请重新提交邀请。');
      if (existing) { relay.send({ type: 'probe', to: peer.id }); changed(); return { id: peer.id, name: peer.name, updated: true }; }
      if (!previous && pendingOutgoing.size >= 16) {
        const oldest = [...pendingOutgoing.values()].find(p => p.status !== 'waiting');
        if (oldest) pendingOutgoing.delete(oldest.peer.id);
      }
      const pairNonce = previous?.status === 'waiting' && previous.expires > Date.now() && previous.invitation === invitation ? previous.pairNonce : randomUUID();
      const request = { peer, invitation, pairNonce, expires: Date.now() + 300000, status:'waiting', reason:'' };
      pendingOutgoing.set(peer.id, request);
      try { send(peer, 'pair-request', { peer: self(), pairNonce, pairCode: code }); }
      catch (error) { request.status = 'failed'; request.reason = '请求未送达，请检查网络后重试。'; throw error; }
      finally { changed(); }
      return { id: peer.id, name: peer.name };
    } finally { pairBusy = false; }
  }
  bind('pair', requestPair);
  bind('retry-pair', (id, code) => {
    const request = pendingOutgoing.get(id);
    if (!request) throw new Error('找不到此请求，请重新导入连接文件。');
    return requestPair(request.invitation, code);
  });
  bind('cancel-pair', id => {
    const request = pendingOutgoing.get(id);
    if (request?.status === 'waiting') {
      try { send(request.peer, 'pair-cancel', {pairNonce:request.pairNonce}); } catch {}
    }
    pendingOutgoing.delete(id); changed();
  });
  bind('approve-pair', async id => {
    const pending = pendingIncoming.get(id);
    if (!pending || pending.expires < Date.now() || pairingUntil < Date.now() || gate.active) throw new Error('配对请求已过期。');
    const repairing = !!peerFor(id);
    const detail = repairing ? '一方的配对记录需要恢复。重新确认后，本机对此设备已选择的控制权限仍然有效。' : '开启“允许远程访问”后，此设备可在应用运行时访问本机桌面。';
    const { response } = await dialog.showMessageBox(win, { type: 'question', title: '确认设备配对', message: repairing ? `重新确认与「${pending.peer.name}」的配对？` : `允许「${pending.peer.name}」与你互相远程控制？`, detail: `对方已提供本机当前的 8 位配对码。\n设备编号：${deviceNumber(id)}\n\n${detail}`, buttons: ['取消', '允许配对'], defaultId: 0, cancelId: 0, noLink: true });
    if (response !== 1) return false;
    if (gate.active || pending.expires < Date.now() || pairingUntil < Date.now() || pendingIncoming.get(id) !== pending) throw new Error('配对请求已过期。');
    const existing = peerFor(id);
    if (!existing && data.peers.length >= 32) throw new Error('设备数量已达上限。');
    const originalPeers = data.peers;
    const savedPeer = { ...pending.peer, allowControl: existing ? existing.allowControl === true : true, desktopAccess: existing ? peerDesktopAccess(existing) : 'unattended', pairReceipt: { nonce: pending.pairNonce, expires: Date.now() + 300000 } };
    data.peers = [...originalPeers.filter(p => p.id !== id), savedPeer];
    try { persist(); } catch (error) { data.peers = originalPeers; throw error; }
    try { send(pending.peer, 'pair-accepted', { pairNonce: pending.pairNonce }); }
    catch (error) { data.peers = originalPeers; persist(); changed(); throw error; }
    pendingOutgoing.delete(id); pendingIncoming.delete(id); closeIncoming('closed'); online.set(id, true); changed(); return true;
  });
  bind('reject-pair', id => {
    const pending = pendingIncoming.get(id); if (!pending) return;
    try { send(pending.peer, 'pair-denied', {code:'declined', pairNonce:pending.pairNonce}); } catch {}
    pendingIncoming.delete(id); changed();
  });
  bind('revoke', id => {
    const peer = peerFor(id); if (!peer) return;
    if (gate.active?.peerId === id) stopSession('设备授权已撤销。');
    try { send(peer, 'revoke', {}); } catch {}
    forgetPeer(id); pendingOutgoing.delete(id); pendingIncoming.delete(id); changed();
  });
  bind('peer-control', (id, enabled) => {
    const peer = peerFor(id); if (!peer) throw new Error('设备未配对。');
    if (enabled === true) {
      const previous = peer.allowControl;
      peer.allowControl = true;
      try { persist(); } catch (error) { peer.allowControl = previous; throw error; }
    } else {
      peer.allowControl = false;
      cancelConsentRequest(id);
      if (gate.active?.peerId === id && gate.active.role === 'host') stopSession('本机已关闭此设备的控制权限。');
      try { persist(); } catch {
        changed();
        throw new Error('本次运行已关闭此设备的控制权限，但设置保存失败。请检查磁盘空间并在重启前重试。');
      }
    }
    changed();
  });
  bind('peer-desktop-access', (id, mode) => {
    const peer = peerFor(id); if (!peer) throw new Error('设备未配对。');
    if (!DESKTOP_ACCESS_MODES.includes(mode)) throw new Error('桌面访问策略无效。');
    const previous = peerDesktopAccess(peer);
    peer.desktopAccess = mode;
    if (mode === 'terminal-only') {
      cancelConsentRequest(id, 'desktop');
      if (gate.active?.peerId === id && gate.active.role === 'host' && gate.active.kind === 'desktop') {
        stopSession('本机已收回此设备的桌面访问权限。');
      }
      try { persist(); } catch {
        changed();
        throw new Error('本次运行已限制此设备的桌面访问，但设置保存失败。请检查磁盘空间并在重启前重试。');
      }
    } else {
      if (mode === 'confirm') cancelConsentRequest(id, 'desktop');
      try { persist(); } catch (error) { peer.desktopAccess = previous; throw error; }
    }
    changed();
  });
  bind('read-clipboard', (maxBytes = 16384) => {
    if (!gate.active) throw new Error('当前不在远程会话中。');
    if (gate.active.role === 'host' && (gate.active.kind !== 'desktop' || !gate.active.connected || gate.active.viewOnly || !data.settings.hostEnabled || !peerFor(gate.active.peerId)?.allowControl)) {
      return '';
    }
    const limit = maxBytes === 65536 ? 65536 : 16384;
    const text = clipboard.readText();
    if (!text) return '';
    if (text.includes('\0')) {
      if (limit === 16384) throw new Error('剪贴板含有空字符，请移除后再粘贴。');
      return '';
    }
    if (Buffer.byteLength(text, 'utf8') > limit || (limit === 16384 && JSON.stringify(text).length > 23000)) {
      if (limit === 16384) throw new Error('剪贴板文本过长，请分段粘贴，每次最多 16 KiB。');
      return '';
    }
    return text;
  });
  bind('write-clipboard', (sessionId, text, inputRevision = 0) => {
    if (!gate.active || gate.active.sessionId !== sessionId) throw new Error('会话已结束。');
    if (typeof text !== 'string' || !text || text.includes('\0') || Buffer.byteLength(text, 'utf8') > 65536) {
      throw new Error('剪贴板同步内容无效或过长。');
    }
    if (gate.active.role === 'host') {
      if (!gate.canInject(sessionId, inputRevision) || !data.settings.hostEnabled || !peerFor(gate.active.peerId)?.allowControl) {
        throw new Error('剪贴板写入未获授权。');
      }
    }
    clipboard.writeText(text);
    return true;
  });
  function requireTransferAccess(sessionId, { hostMustAllowControl = true } = {}) {
    const active = gate.active;
    if (!active || active.sessionId !== sessionId || active.kind !== 'desktop' || !active.connected || !fileTransfer) {
      throw new Error('当前桌面会话尚未建立文件传输通道。');
    }
    if (active.role === 'host' && hostMustAllowControl) {
      if (active.viewOnly || !data.settings.hostEnabled || !peerFor(active.peerId)?.allowControl) {
        throw new Error('当前会话已限制文件传输权限。');
      }
    }
    return active;
  }
  bind('pick-send-files', async sessionId => {
    const active = requireTransferAccess(sessionId);
    if (active.role !== 'viewer') throw new Error('仅控制端可主动选择上传文件。');
    const result = await dialog.showOpenDialog(remoteWin || win, {
      title: '选择要发送到远端电脑的文件',
      properties: ['openFile', 'multiSelections'],
    });
    if (result.canceled || !result.filePaths?.length) return [];
    const opened = [];
    for (const filePath of result.filePaths.slice(0, 8)) {
      opened.push(await fileTransfer.openSendFile(filePath));
    }
    return opened;
  });
  bind('list-local-dir', async (sessionId, subPath = '') => {
    const active = requireTransferAccess(sessionId);
    if (active.role !== 'host') throw new Error('仅被控端支持响应远端目录浏览。');
    return listSafeDirectory(fileTransfer.browseRoot, subPath);
  });
  bind('open-local-file', async (sessionId, relativePath) => {
    const active = requireTransferAccess(sessionId);
    if (active.role !== 'host') throw new Error('仅被控端支持打开被下载文件。');
    return fileTransfer.openSendFile(relativePath, { requireWithinBrowseRoot: true });
  });
  bind('read-file-chunk', (sessionId, transferId) => {
    requireTransferAccess(sessionId);
    return fileTransfer.readNextChunk(transferId);
  });
  bind('begin-receive-file', (sessionId, meta) => {
    requireTransferAccess(sessionId);
    return fileTransfer.beginReceive(meta || {});
  });
  bind('write-receive-chunk', (sessionId, transferId, data) => {
    requireTransferAccess(sessionId);
    return fileTransfer.writeReceiveChunk(transferId, data);
  });
  bind('finish-receive-file', async (sessionId, transferId, sha256) => {
    const active = requireTransferAccess(sessionId);
    const saved = await fileTransfer.finishReceive(transferId, sha256);
    if (active.role === 'host') emit('notice', `已接收文件「${saved.savedName}」，保存在下载目录 OpenRemote 文件夹。`);
    return { savedName: saved.savedName, size: saved.size };
  });
  bind('abort-file-transfer', async (sessionId, transferId) => {
    if (!gate.active || gate.active.sessionId !== sessionId || !fileTransfer) return;
    await Promise.allSettled([fileTransfer.abortSend(transferId), fileTransfer.abortReceive(transferId)]);
  });
  bind('open-received-folder', async sessionId => {
    if (!gate.active || gate.active.sessionId !== sessionId || !fileTransfer) throw new Error('会话已结束。');
    await fs.promises.mkdir(fileTransfer.receiveDir, { recursive: true, mode: 0o700 });
    await shell.openPath(fileTransfer.receiveDir);
    return true;
  });
  function requestSession(id, kind) {
    const peer = peerFor(id); if (!peer) throw new Error('设备未配对。');
    const active = startSession(peer, randomUUID(), 'viewer', undefined, kind);
    try { send(peer, kind === 'terminal' ? 'terminal-request' : 'session-request', { sessionId: active.sessionId, inputPolicyVersion: 1 }); }
    catch (e) { stopSession(e.message, false); throw e; }
    emit('session-start', { ...active, settings: data.settings }); return active;
  }
  bind('connect', id => requestSession(id, 'desktop'));
  bind('connect-terminal', id => requestSession(id, 'terminal'));
  bind('disconnect', sessionId => { if (sessionId === undefined || gate.active?.sessionId === sessionId) stopSession(); });
  bind('pause-hosting', pauseHosting);
  bind('set-session-view-only', async (sessionId, viewOnly) => {
    const active = gate.active;
    if (active.kind !== 'terminal' && viewOnly === false && active.viewOnly && active.supportsInputPolicy) {
      const revision = active.inputRevision;
      await native.confirmReleased();
      if (gate.active !== active || active.inputRevision !== revision) throw new Error('共享权限已变化。');
    }
    if (gate.setViewOnly(sessionId, viewOnly)) {
      if (viewOnly) {
        if (active.kind === 'terminal') hostTerminal?.release(); else native.release();
        if (fileTransfer) {
          for (const id of [...fileTransfer.sending.keys()]) fileTransfer.abortSend(id);
          for (const id of [...fileTransfer.receiving.keys()]) fileTransfer.abortReceive(id);
        }
      }
      changed();
    }
    return sharingState();
  });
  bind('session-failed', (sessionId, code) => { if (gate.active?.sessionId === sessionId) stopSession(gate.active.kind === 'terminal' && ['source-missing','capture-permission','capture-stopped','capture-failed'].includes(code)
      ? '终端画面共享已停止，请让机主重新打开终端会话。' : failureReasons.get(code) || '远程会话发生错误，请重新连接。'); });
  bind('signal', (sessionId, type, payload) => {
    if (!gate.active || gate.active.sessionId !== sessionId || !['session-accept', 'offer', 'answer', 'ice', 'restart-request'].includes(type)) throw new Error('无效会话消息。');
    if (!payload || typeof payload !== 'object' || JSON.stringify(payload).length > 100000) throw new Error('无效消息。');
    send(peerFor(gate.active.peerId), type, { ...payload, sessionId });
  });
  bind('capture-source', async (sessionId, requestedDisplayId) => {
    if (!gate.active || gate.active.sessionId !== sessionId || gate.active.role !== 'host') throw new Error('没有已授权的被控会话。');
    if (gate.active.kind === 'terminal') {
      if (!hostTerminal) throw new Error('本机终端已关闭。');
      return hostTerminal.source(remoteWin.webContents);
    }
    const displays = screen.getAllDisplays();
    const switchable = !data.settings.displayId;
    if (requestedDisplayId !== undefined && (!switchable || gate.active.viewOnly || typeof requestedDisplayId !== 'string')) {
      throw new Error('当前会话不允许远端切换显示器。');
    }
    const chosenId = requestedDisplayId || data.settings.displayId;
    const display = chosenId ? displays.find(d => String(d.id) === chosenId) : screen.getPrimaryDisplay();
    if (!display) throw new Error('[source-missing] ' + failureReasons.get('source-missing'));
    gate.active.displayId = display.id;
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
    const source = sources.find(s => s.display_id === String(display.id)) ||
      (!chosenId && displays.length === 1 && sources.length === 1 ? sources[0] : null);
    if (!source) throw new Error('[capture-permission] ' + failureReasons.get('capture-permission'));
    if (!gate.active || gate.active.sessionId !== sessionId) throw new Error('会话已结束。');
    const availableDisplays = switchable && displays.length > 1
      ? displays.map((d, index) => ({ id: String(d.id), label: d.label || `显示器 ${index + 1}`, width: d.size.width, height: d.size.height, primary: d.id === screen.getPrimaryDisplay().id }))
      : [];
    return {
      id: source.id,
      displayId: String(display.id),
      displays: availableDisplays,
      width: Math.round(display.size.width * display.scaleFactor),
      height: Math.round(display.size.height * display.scaleFactor),
    };
  });
  bind('session-connected', (sessionId, connected = true) => {
    if (gate.active?.sessionId !== sessionId) return;
    gate.active.connected = connected === true;
    if (!gate.active.connected) { if (gate.active.kind === 'terminal') hostTerminal?.release(); else native.release(); }
    else { clearTimeout(sessionTimer); gate.heartbeat(sessionId); }
    changed();
  });
  bind('session-alive', sessionId => gate.heartbeat(sessionId));
  bind('session-stats', (sessionId, value) => {
    if (!gate.active || gate.active.sessionId !== sessionId) return;
    const stats = cleanSessionStats(value);
    localStats = { ...stats, updatedAt: new Date().toISOString() }; scheduleDiagnostic();
    if (relay?.status === 'ready' && Date.now() - lastStatsSentAt >= 1800) {
      lastStatsSentAt = Date.now();
      try { send(peerFor(gate.active.peerId), 'session-stats', { sessionId, stats }); } catch {}
    }
  });
  let cachedBounds = null, cachedDisplayId = null, cachedAt = 0, lastFastMoveSeq = 0, lastFastMoveSession = '';
  function injectAuthorizedInput(sessionId, event) {
    if (!gate.canInject(sessionId, event?.inputRevision) || !data.settings.hostEnabled || !peerFor(gate.active.peerId)?.allowControl) throw new Error('输入未获授权。');
    if (gate.active.kind === 'terminal') return hostTerminal?.input(event);
    const now = Date.now();
    let bounds = cachedBounds;
    if (!bounds || cachedDisplayId !== gate.active.displayId || now - cachedAt > 400 || event?.type !== 'move') {
      const display = screen.getAllDisplays().find(d => d.id === gate.active.displayId);
      if (!display) { cachedBounds = null; stopSession('被控显示器已断开。'); return; }
      const scale = Number.isFinite(display.scaleFactor) && display.scaleFactor > 0 ? display.scaleFactor : 1;
      bounds = process.platform === 'win32'
        ? (typeof screen.dipToScreenRect === 'function'
            ? screen.dipToScreenRect(null, display.bounds)
            : { x: Math.round(display.bounds.x * scale), y: Math.round(display.bounds.y * scale),
                width: Math.round(display.bounds.width * scale), height: Math.round(display.bounds.height * scale) })
        : { ...display.bounds, scaleFactor: scale };
      cachedBounds = bounds;
      cachedDisplayId = gate.active.displayId;
      cachedAt = now;
    }
    native.inject(event, bounds);
  }
  bind('input', (sessionId, event) => injectAuthorizedInput(sessionId, event));
  if (typeof ipcMain.on === 'function') {
    ipcMain.on('bridge:fast-move', (ipcEvent, sessionId, event) => {
      if (ipcEvent.sender !== remoteWin?.webContents || ipcEvent.senderFrame !== remoteWin.webContents.mainFrame || ipcEvent.senderFrame.url !== REMOTE_URL) return;
      if (!event || event.type !== 'move') return;
      if (lastFastMoveSession !== sessionId) { lastFastMoveSession = sessionId; lastFastMoveSeq = 0; }
      if (Number.isSafeInteger(event.seq)) {
        if (event.seq <= lastFastMoveSeq) return;
        lastFastMoveSeq = event.seq;
      }
      try { injectAuthorizedInput(sessionId, event); } catch {}
    });
  }
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { win?.show(); win?.focus(); });
  app.whenReady().then(async () => {
    try { load(); } catch (error) { dialog.showErrorBox('无法读取设备身份', `${error.message}\n为避免意外重置配对，应用已停止。`); app.quit(); return; }
    const tunnelBinary = app.isPackaged ? path.join(process.resourcesPath, 'tunnel', `cloudflared${process.platform === 'win32' ? '.exe' : ''}`) : path.join(__dirname, '..', 'vendor', process.platform === 'win32' ? 'win32-x64' : 'darwin-arm64', `cloudflared${process.platform === 'win32' ? '.exe' : ''}`);
    quickConnect = new QuickConnect({ binaryPath: tunnelBinary, dataDir: path.join(app.getPath('userData'), 'quick-connect'), resolveProxy: url => session.defaultSession.resolveProxy(url.replace(/^wss:/, 'https:')) });
    quickConnect.on('state', value => {
      if (quitting || data.settings.connectionMode !== 'quick-host') { changed(); return; }
      if (value.status === 'ready' && value.relayUrl) {
        const changedAddress = data.settings.relayUrl && data.settings.relayUrl !== value.relayUrl;
        data.settings.relayUrl = value.relayUrl;
        try { persist(); } catch { emit('notice', '连接地址无法保存，请检查本机存储空间。'); }
        relayConnect();
        if (changedAddress && data.peers.length) emit('notice', '临时连接地址已更新。请把新邀请发给另一台电脑，原有配对会保留。');
      } else if (relay?.status === 'ready' && value.status !== 'ready') { relay.close(); online.clear(); }
      changed();
    });
    const binary = app.isPackaged ? path.join(process.resourcesPath, 'native', `input-helper${process.platform === 'win32' ? '.exe' : ''}`) : path.join(__dirname, '..', 'native', 'bin', `input-helper${process.platform === 'win32' ? '.exe' : ''}`);
    native = new NativeInput(binary);
    native.on('status', () => { if (data) changed(); }); native.start();
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: 'OpenRemote', submenu: [{ role: 'about' }, { label: '立即断开远程会话', accelerator: 'CommandOrControl+Shift+Escape', click: () => stopSession('本机已紧急断开。') }, { type: 'separator' }, { role: 'quit' }] }]));
    win = new BrowserWindow({ width: 1240, height: 850, minWidth: 900, minHeight: 650, backgroundColor: '#fafafa', title: 'OpenRemote', webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, backgroundThrottling: false, spellcheck: false } });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    win.on('close', event => { if (!quitting && tray) { event.preventDefault(); win.hide(); } });
    win.on('focus', () => { native?.write('ping'); changed(); });
    win.webContents.on('render-process-gone', () => stopSession('界面进程退出，会话已结束。'));
    function mediaPermission(contents, permission) {
      if (gate.active?.role !== 'host') return false;
      // Chromium requests permission on the *captured* WebContents for tab capture.
      if (gate.active.kind === 'terminal' && permission === 'display-capture') return hostTerminal?.permitsTabCapture(contents) === true;
      return contents === remoteWin?.webContents && ['media','display-capture'].includes(permission);
    }
    session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => callback(mediaPermission(contents, permission)));
    session.defaultSession.setPermissionCheckHandler(mediaPermission);
    if (typeof session.defaultSession.setDisplayMediaRequestHandler === 'function') {
      session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
        try {
          if (gate.active?.role !== 'host' || gate.active.kind !== 'desktop' || !data.settings.shareAudio || request.frame?.url !== REMOTE_URL) {
            callback({});
            return;
          }
          const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
          const targetId = gate.active.displayId ?? screen.getPrimaryDisplay().id;
          const source = sources.find(s => s.display_id === String(targetId)) || sources[0];
          if (!source) { callback({}); return; }
          callback({ video: source, audio: 'loopback' });
        } catch { callback({}); }
      });
    }
    const trayIcon = nativeImage.createFromPath(path.join(__dirname, 'icon.png')).resize({ width: 20, height: 20 });
    tray = new Tray(trayIcon); tray.on('click', showWindow); updateTray();
    setupIpc(); await win.loadFile(path.join(__dirname, 'index.html')); relayConnect(); syncBackgroundWakeLock();
    if (data.settings.connectionMode === 'quick-host') startQuickConnect().catch(error => emit('notice', error.message));
    emergencyShortcutAvailable = globalShortcut.register('CommandOrControl+Shift+Escape', () => stopSession('本机已紧急断开。'));
    changed();
    if (!emergencyShortcutAvailable) emit('notice', '紧急断开快捷键注册失败，可使用窗口内的断开按钮。');
    screen.on('display-removed', (_event, display) => {
      if (gate.active?.role !== 'host' || gate.active.kind === 'terminal') return;
      const target = gate.active.displayId ?? data.settings.displayId;
      if (String(target) === String(display.id)) stopSession(failureReasons.get('source-missing'));
    });
    powerMonitor.on('suspend', () => { suspended = true; stopSession('电脑即将休眠。'); });
    powerMonitor.on('resume', () => { suspended = false; });
    powerMonitor.on('lock-screen', () => {
      locked = true;
      const keepUnattended = gate.active?.role === 'host' &&
        data.settings.allowWhenLocked && peerDesktopAccess(peerFor(gate.active.peerId)) === 'unattended';
      if (!keepUnattended) stopSession('本机屏幕已锁定。');
    });
    powerMonitor.on('unlock-screen', () => { locked = false; });
    const watchdog = setInterval(() => {
      if (!gate.isStalled()) return;
      stopSession('界面响应超时，已释放输入并停止共享。');
      // The main process can end capture even when renderer JavaScript is stuck.
      // stopSession destroys the isolated session renderer and its capture tracks.
    }, 2000); watchdog.unref();
    const refresh = setInterval(() => {
      if (relay?.status === 'ready') for (const peer of data.peers) relay.send({ type: 'probe', to: peer.id });
      if (pairingUntil && pairingUntil <= Date.now()) { closeIncoming('closed'); changed(); }
      if (expireOutgoing(Date.now())) changed();
    }, 15000); refresh.unref();
  }).catch(error => { dialog.showErrorBox('启动失败', error.message); app.quit(); });
}
app.on('activate', showWindow);
app.on('window-all-closed', () => { if (!tray) app.quit(); });
app.on('before-quit', event => {
  if (shutdownStarted) return;
  event.preventDefault(); shutdownStarted = true; quitting = true;
  if (data) stopSession('应用已退出。');
  relay?.close(); native?.stop(); globalShortcut.unregisterAll();
  if (backgroundWakeLock !== undefined) powerSaveBlocker.stop(backgroundWakeLock);
  Promise.resolve(quickConnect?.stop()).catch(() => {}).finally(() => { tray?.destroy(); tray = undefined; app.quit(); });
});
