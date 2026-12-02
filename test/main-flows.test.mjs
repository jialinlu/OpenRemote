import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import protocol from '../shared/protocol.cjs';
import ssh from '../shared/ssh.cjs';

const mainFile = fileURLToPath(new URL('../app/main.cjs', import.meta.url));
const requireMain = createRequire(mainFile);
const source = await fs.readFile(mainFile, 'utf8');
const oldUrl = 'wss://old.example/', nextUrl = 'wss://next.example/';

// Exercise the real IPC handlers and signed messages using synthetic displays,
// memory-only relay transports and a temporary directory. No OS input or capture.
async function desktop(t, { openSshTerminal = async () => { throw new Error('Unexpected terminal launch'); },
  terminalDialog, desktopDialog, terminalWindows = [], clipboardText = '本地剪贴板内容' } = {}) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'openremote-flow-'));
  t.after(() => fs.rm(folder, {recursive:true, force:true}));
  const handlers = new Map(), windows = new Map(), clients = new Map(), availability = new Map();
  const clipboardWrites = [];
  const nativeEvents = [];
  let confirmRelease;
  const primary = {id:1, workArea:{x:0, y:0, width:1200, height:800}, size:{width:1000, height:700}, scaleFactor:1};
  const external = {...primary, id:2};
  let displays = [primary, external], captures = 0, saveFailure = false, clockOffset = 0;
  const screen = Object.assign(new EventEmitter(), {getPrimaryDisplay:()=>primary, getAllDisplays:()=>displays});
  class Window extends EventEmitter {
    constructor() {
      super();
      this.webContents = Object.assign(new EventEmitter(), {mainFrame:{}, send(){}, setIgnoreMenuShortcuts(){}, setWindowOpenHandler(){}});
    }
    async loadFile(filename) {
      this.webContents.mainFrame.url = pathToFileURL(filename).href;
      windows.set(path.basename(filename), this);
      this.emit('ready-to-show');
    }
    isDestroyed() { return !!this.destroyed; }
    destroy() { this.destroyed = true; }
    setMenu() {} showInactive() {} show() {} focus() {}
  }
  class Client extends EventEmitter {
    constructor() { super(); this.status = 'disconnected'; this.sent = []; }
    connect(url) {
      this.status = !url ? 'disconnected' : availability.has(url) ? 'ready' : 'reconnecting';
      this.url = url; clients.set(url, this); this.emit('status', {status:this.status});
      if (this.status === 'ready') this.emit('ready');
    }
    send(message) {
      if (this.status !== 'ready') throw new Error('offline');
      this.sent.push(message);
      if (message.type === 'probe') queueMicrotask(() => this.emit('message', {type:'presence', id:message.to, online:availability.get(this.url).has(message.to)}));
    }
    close() { this.status = 'disconnected'; this.emit('status', {status:this.status}); }
  }
  const app = Object.assign(new EventEmitter(), {isPackaged:false, requestSingleInstanceLock:()=>true,
    whenReady:()=>Promise.resolve(), getVersion:()=>'test', getPath:()=>folder, setName(){}, setAboutPanelOptions(){}, setPath(){}});
  const wakeLockModes = [], activeWakeLocks = new Map(), caffeinates = [];
  let nextWakeId = 1;
  const powerMonitor = Object.assign(new EventEmitter(), {getSystemIdleState:()=>'active'});
  const electron = {app, BrowserWindow:Window, screen, ipcMain:{handle:(name, fn)=>handlers.set(name, fn)},
    clipboard:{writeText:value=>clipboardWrites.push(value), readText:()=>clipboardText},
    safeStorage:{isEncryptionAvailable:()=>true, encryptString:value=>{ if (saveFailure) throw new Error('test disk failure'); return Buffer.from(value); }},
    Menu:{setApplicationMenu(){}, buildFromTemplate:items=>items}, Tray:class extends EventEmitter {setToolTip(){} setContextMenu(){}},
    nativeImage:{createFromPath:()=>({resize(){}})}, systemPreferences:{getMediaAccessStatus:()=>'granted'},
    powerMonitor,
    powerSaveBlocker:{
      start:mode=>{ const id = nextWakeId++; wakeLockModes.push(mode); activeWakeLocks.set(id, mode); return id; },
      isStarted:id=>activeWakeLocks.has(id),
      stop:id=>{ activeWakeLocks.delete(id); },
    },
    globalShortcut:{register:()=>true},
    shell:{openExternal:async()=>{}, openPath:async()=>''},
    dialog:{showMessageBox:async (_parent, options) => options.title === '远程终端请求' ? terminalDialog(options) : options.title === '远程桌面请求' && desktopDialog ? desktopDialog(options) : {response:1}, showErrorBox:(_title, message)=>assert.fail(message)},
    session:{defaultSession:{setPermissionRequestHandler(){}, setPermissionCheckHandler(){}, setDisplayMediaRequestHandler(){}}},
    desktopCapturer:{getSources:async()=>{ captures++; return displays.map(d=>({id:'source-'+d.id, display_id:String(d.id)})); }},
  };
  const replacements = new Map([['electron', electron], ['../shared/relay-client.cjs', {RelayClient:Client}],
    ['node:child_process', {spawn:(cmd, args)=>{ caffeinates.push([cmd, args]); return {on(){}, unref(){}}; }}],
    ['../shared/host-terminal-window.cjs', {HostTerminalWindow:class {
      constructor(options) { this.options = options; this.inputs = []; terminalWindows.push(this); }
      isCaller() { return false; }
      source(receiver) { this.receiver = receiver; return {id:'private-tab', mediaSource:'tab'}; }
      input(event) { this.inputs.push(event); }
      release() { this.inputs.push('released'); }
      dispose() { this.disposed = true; }
    }}],
    ['../shared/ssh.cjs', { normalizeSshProfile: ssh.normalizeSshProfile, openSshTerminal }],
    ['../shared/quick-connect.cjs', {QuickConnect:EventEmitter}], ['../shared/input.cjs', {NativeInput:class extends EventEmitter {
      start(){ this.trusted = true; } write(){}
      release(){ nativeEvents.push('release'); }
      inject(event){ nativeEvents.push(event); }
      confirmReleased(){ return new Promise(resolve => { confirmRelease = resolve; }); }
    }}]]);
  const timers = new Set();
  const schedule = (fn, ms) => { const timer = setTimeout(fn, ms === 20000 ? 35 : ms); timers.add(timer); return timer; };
  t.after(() => { for (const timer of timers) clearTimeout(timer); });
  const fakeClock = class extends Date { static now() { return Date.now() + clockOffset; } };
  const boot = vm.compileFunction(source, ['require', '__dirname', 'process', 'setTimeout', 'setInterval', 'Date'], {filename:mainFile});
  boot(name=>replacements.get(name) ?? requireMain(name), path.dirname(mainFile),
    {platform:'darwin', env:{OPENREMOTE_DATA_DIR:folder}}, schedule, ()=>({unref(){}}), fakeClock);
  await new Promise(resolve=>setImmediate(resolve));
  const call = (page, name, ...args) => {
    const sender = windows.get(page).webContents;
    return handlers.get('bridge:'+name)({sender, senderFrame:sender.mainFrame}, ...args);
  };
  const control = (name, ...args) => call('index.html', name, ...args);
  availability.set(oldUrl, new Set());
  const initial = await control('snapshot');
  await control('save-settings', {...initial.settings, relayUrl:oldUrl, relayOnly:true, hostEnabled:true, displayId:'2',
    iceServers:[{urls:'turn:local.example:3478', username:'test', credential:'temporary-test-password'}]});
  const identity = protocol.createIdentity(), peer = protocol.publicIdentity(identity, '测试电脑');
  function fromPeer(type, payload) {
    const client = clients.get(oldUrl);
    client.emit('message', {type:'relay', envelope:protocol.seal(identity, initial.self, type, payload)});
  }
  function received() {
    return clients.get(oldUrl).sent.filter(m=>m.type==='relay').map(m=>protocol.open(identity, initial.self, m.envelope, new Map()));
  }
  async function pair() {
    await control('pair-mode', true);
    fromPeer('pair-request', {peer, pairCode:(await control('snapshot')).pairingCode, pairNonce:randomUUID()});
    await control('approve-pair', peer.id);
  }
  function fromPeerRaw(envelope) {
    clients.get(oldUrl).emit('message', {type:'relay', envelope});
  }
  function sealSkewed(type, payload, offsetMs) {
    const realNow = Date.now;
    Date.now = () => realNow() + offsetMs;
    try { return protocol.seal(identity, initial.self, type, payload); }
    finally { Date.now = realNow; }
  }
  return {control, call, pair, fromPeer, fromPeerRaw, sealSkewed, received, peer, clients, availability, screen, clipboardWrites,
    nativeEvents, powerMonitor, wakeLockModes, activeWakeLocks, caffeinates, folder, acknowledgeRelease:()=>confirmRelease(),
    remove(display) {displays = displays.filter(d=>d.id !== display); screen.emit('display-removed', {}, {id:display});},
    captureCount:()=>captures, failWrites:()=>{saveFailure = true;}, advance:ms=>{clockOffset += ms;}};
}

test('copying a pairing code writes only the current eight digits during the pairing window', async t => {
  const app = await desktop(t);
  await assert.rejects(app.control('copy-pair-code'), /配对码已失效/);
  await app.control('pair-mode', true);
  const {pairingCode} = await app.control('snapshot');
  assert.match(pairingCode, /^[0-9]{8}$/);
  await app.control('copy-pair-code');
  await app.control('pair-mode', false);
  await assert.rejects(app.control('copy-pair-code'), /配对码已失效/);
  await app.control('pair-mode', true);
  app.advance(300001);
  await assert.rejects(app.control('copy-pair-code'), /配对码已失效/);
  assert.deepEqual(app.clipboardWrites, [pairingCode]);
});

test('SSH profiles stay local, work without a relay, and are forgotten on unpair', async t => {
  const launched = [];
  const app = await desktop(t, { openSshTerminal: async profile => launched.push(profile) });
  const profile = { host: 'server.example.test', port: 2222, username: 'operator' };
  const other = { host: 'lab.example.test', port: 22, username: '' };
  const blank = { host: '', port: 22, username: '' };
  const read = async id => ({ ...await app.control('get-ssh-profile', id) });
  assert.deepEqual(await read(null), blank);
  await assert.rejects(app.control('get-ssh-profile', app.peer.id), /配对/);
  await app.pair();
  const relay = app.clients.get(oldUrl);
  relay.close();
  assert.equal((await app.control('snapshot')).peers[0].online, null);
  assert.deepEqual(await read(app.peer.id), blank);
  assert.equal((await app.control('open-ssh', null, profile)).saved, true);
  assert.equal((await app.control('open-ssh', app.peer.id, other)).saved, true);
  assert.deepEqual(launched, [profile, other]);
  assert.deepEqual(await read(null), profile);
  assert.deepEqual(await read(app.peer.id), other);
  const snapshot = await app.control('snapshot');
  assert.equal(snapshot.session, null);
  assert.equal(app.captureCount(), 0);
  assert.equal(JSON.stringify(snapshot).includes('server.example.test'), false);
  assert.equal(JSON.stringify(snapshot).includes('lab.example.test'), false);
  await app.control('revoke', app.peer.id);
  await assert.rejects(app.control('open-ssh', app.peer.id, other), /配对/);
  relay.connect(oldUrl);
  await app.pair();
  assert.deepEqual(await read(app.peer.id), blank);
});

test('SSH launch and preference errors preserve the previous profile', async t => {
  let failLaunch = false;
  const app = await desktop(t, { openSshTerminal: async () => { if (failLaunch) throw new Error('terminal unavailable'); } });
  const first = { host: 'first.example.test', port: 22, username: '' };
  const next = { ...first, host: 'second.example.test' };
  await app.control('open-ssh', null, first);
  failLaunch = true;
  await assert.rejects(app.control('open-ssh', null, next), /terminal unavailable/);
  failLaunch = false;
  app.failWrites();
  assert.equal((await app.control('open-ssh', null, next)).saved, false, 'terminal launched even though the preference could not be written');
  assert.deepEqual({ ...await app.control('get-ssh-profile', null) }, first);
});

test('a missing selected monitor never acquires the primary screen', async t => {
  const app = await desktop(t); await app.pair(); app.remove(2);
  const id = randomUUID(); app.fromPeer('session-request', {sessionId:id});
  await assert.rejects(app.call('session.html', 'capture-source', id), /source-missing/);
  assert.equal(app.captureCount(), 0);
  await app.call('session.html', 'session-failed', id, 'source-missing');
  assert.match((await app.control('snapshot')).lastSession.reason, /所选显示器/);
});

test('hot-unplug only stops the selected display and the indicator only acts on its host session', async t => {
  const app = await desktop(t); await app.pair();
  const id = randomUUID(); app.fromPeer('session-request', {sessionId:id});
  assert.equal((await app.call('session.html', 'capture-source', id)).id, 'source-2');
  const state = await app.call('sharing.html', 'snapshot');
  assert.deepEqual(Object.keys(state), ['session']);
  assert.equal(state.session.peerName, app.peer.name);
  await assert.rejects(app.call('sharing.html', 'pause-hosting', randomUUID()), /Unauthorized/);
  await assert.rejects(app.call('sharing.html', 'save-settings', {}), /Unauthorized/);
  await assert.rejects(app.call('sharing.html', 'copy-pair-code'), /Unauthorized/);
  await assert.rejects(app.call('session.html', 'copy-pair-code'), /Unauthorized/);
  for (const caller of ['sharing.html', 'session.html']) {
    await assert.rejects(app.call(caller, 'get-ssh-profile', null), /Unauthorized/);
    await assert.rejects(app.call(caller, 'open-ssh', null, {host:'example.test'}), /Unauthorized/);
  }
  app.remove(1); assert.equal((await app.control('snapshot')).session.sessionId, id);
  app.remove(2); assert.equal((await app.control('snapshot')).session, null);
});

test('host view-only releases held input, enforces revisions, and survives a media reconnect', async t => {
  const app = await desktop(t); await app.pair();
  const id = randomUUID(); app.fromPeer('session-request', {sessionId:id, inputPolicyVersion:1});
  const remote = (name, ...args) => app.call('session.html', name, id, ...args);
  const restrict = mode => app.call('sharing.html', 'set-session-view-only', id, mode);
  await remote('capture-source'); await remote('session-connected');
  const held = {type:'key', code:'ShiftLeft', state:'down'};
  await remote('input', held);
  await assert.rejects(remote('set-session-view-only', true), /Unauthorized/);
  await assert.rejects(app.control('set-session-view-only', id, true), /Unauthorized/);
  await assert.rejects(app.call('sharing.html', 'set-session-view-only', randomUUID(), true), /Unauthorized/);
  await assert.rejects(restrict('true'), /无效/);
  const result = await restrict(true);
  assert.equal(result.session.viewOnly, true);
  assert.equal(result.session.connected, true);
  assert.deepEqual(app.nativeEvents.slice(-2), [held, 'release']);
  const count = app.nativeEvents.length;
  await restrict(true);
  await assert.rejects(remote('input', {...held, inputRevision:1}), /未获授权/);
  await assert.rejects(remote('input', {type:'release'}), /未获授权/);
  assert.equal(app.nativeEvents.length, count);
  await remote('session-connected', false); await remote('session-connected');
  assert.equal((await app.control('snapshot')).session.viewOnly, true);

  const restored = restrict(false);
  await assert.rejects(remote('input', {...held, inputRevision:2}), /未获授权/);
  app.acknowledgeRelease();
  assert.equal((await restored).session.viewOnly, false);
  await assert.rejects(remote('input', held), /未获授权/);
  await assert.rejects(remote('input', {...held, inputRevision:1}), /未获授权/);
  await remote('input', {...held, inputRevision:2});
  assert.equal(app.nativeEvents.at(-1).inputRevision, 2);
  assert.equal((await app.control('snapshot')).peers[0].allowControl, true);

  await restrict(true);
  const delayedRestore = restrict(false);
  await app.call('sharing.html', 'disconnect', id);
  const nextId = randomUUID(); app.fromPeer('session-request', {sessionId:nextId, inputPolicyVersion:1});
  app.acknowledgeRelease();
  await assert.rejects(delayedRestore, /共享权限已变化/);
  assert.equal((await app.control('snapshot')).session.inputRevision, 0);
  await assert.rejects(remote('input', {...held, inputRevision:2}), /未获授权/);
});

test('legacy viewer input is blocked in host view-only until a new session', async t => {
  const app = await desktop(t); await app.pair();
  const id = randomUUID(); app.fromPeer('session-request', {sessionId:id});
  const sharing = (name, ...args) => app.call('sharing.html', name, id, ...args);
  await app.call('session.html', 'session-connected', id);
  assert.equal((await sharing('set-session-view-only', true)).session.supportsInputPolicy, false);
  await assert.rejects(sharing('set-session-view-only', false), /重新连接/);
  await assert.rejects(app.call('session.html', 'input', id, {type:'text', text:'stale'}), /未获授权/);
  await sharing('disconnect');
  const nextId = randomUUID(); app.fromPeer('session-request', {sessionId:nextId});
  assert.equal((await app.call('sharing.html', 'snapshot')).session.viewOnly, false);
  await app.call('session.html', 'capture-source', nextId);
  await app.call('session.html', 'session-connected', nextId);
  await app.call('session.html', 'input', nextId, {type:'release'});
});

test('failed service imports keep old sessions discoverable and preserve relay-only policy', async t => {
  const app = await desktop(t); await app.pair();
  const old = app.clients.get(oldUrl);
  const invitation = protocol.exportInvitation(app.peer, nextUrl);
  await assert.rejects(app.control('pair', invitation), /连接服务/);
  app.availability.set(nextUrl, new Set());
  await assert.rejects(app.control('pair', invitation), /目标设备/);
  let state = await app.control('snapshot');
  assert.equal(old.status, 'ready'); assert.equal(state.settings.relayUrl, oldUrl);
  assert.equal(state.settings.relayOnly, true); assert.equal(state.peers.length, 1);
  app.availability.get(nextUrl).add(app.peer.id);
  await app.control('peer-control', app.peer.id, false);
  await app.control('pair', invitation);
  state = await app.control('snapshot');
  assert.equal(state.settings.relayUrl, nextUrl); assert.equal(state.settings.relayOnly, true);
  assert.equal(state.peers[0].allowControl, false);
});

test('pair rejection and cancellation retain their request identity and repair preserves revoked access', async t => {
  const app = await desktop(t);
  await app.control('pair', protocol.exportInvitation(app.peer, oldUrl), '12345678');
  function last(type) { return app.received().filter(m=>m.type===type).at(-1).payload; }
  const original = last('pair-request');
  app.fromPeer('pair-denied', {code:'declined', pairNonce:original.pairNonce});
  let [request] = (await app.control('snapshot')).outgoingPairs;
  assert.equal(request.status, 'denied'); assert.match(request.reason, /拒绝/);
  await app.control('retry-pair', app.peer.id, '00002222');
  const retried = last('pair-request'); assert.equal(retried.pairCode, '00002222');
  assert.notEqual(retried.pairNonce, original.pairNonce);
  app.fromPeer('pair-denied', {code:'declined', pairNonce:original.pairNonce});
  assert.equal((await app.control('snapshot')).outgoingPairs[0].status, 'waiting');
  await app.control('cancel-pair', app.peer.id);
  assert.equal(last('pair-cancel').pairNonce, retried.pairNonce);
  assert.equal((await app.control('snapshot')).outgoingPairs.length, 0);
  await app.pair();
  await app.control('peer-control', app.peer.id, false);
  await app.pair();
  assert.equal((await app.control('snapshot')).peers[0].allowControl, false);
});

test('a disconnected relay leaves presence unknown until it reports each peer again', async t => {
  const app = await desktop(t);
  await app.pair();
  const relay = app.clients.get(oldUrl);
  const online = async () => (await app.control('snapshot')).peers[0].online;
  assert.equal(await online(), true);
  relay.close();
  assert.equal(await online(), null);
  relay.status = 'ready';
  relay.emit('status', {status:'ready'});
  assert.equal(await online(), null);
  relay.emit('message', {type:'presence', id:app.peer.id, online:false});
  assert.equal(await online(), false);
  relay.emit('message', {type:'presence', id:app.peer.id, online:true});
  relay.emit('message', {type:'error', to:app.peer.id, code:'rate-limit'});
  assert.equal(await online(), true);
  relay.emit('message', {type:'error', to:app.peer.id, code:'peer-offline'});
  assert.equal(await online(), false);
});

test('an expired outgoing request can be retried without importing its file again', async t => {
  const app = await desktop(t);
  await app.control('pair', protocol.exportInvitation(app.peer, oldUrl), '12345678');
  app.advance(300001);
  const [expired] = (await app.control('snapshot')).outgoingPairs;
  assert.equal(expired.status, 'expired');
  await app.control('retry-pair', app.peer.id, '98765432');
  assert.equal((await app.control('snapshot')).outgoingPairs[0].status, 'waiting');
  assert.equal(app.received().at(-1).payload.pairCode, '98765432');
});

test('pausing stops the current host even if persistence fails and retains the warning on the console', async t => {
  const app = await desktop(t); await app.pair();
  const id = randomUUID(); app.fromPeer('session-request', {sessionId:id}); app.failWrites();
  await assert.rejects(app.call('sharing.html', 'pause-hosting', id), /保存失败/);
  const state = await app.control('snapshot');
  assert.equal(state.session, null); assert.equal(state.settings.hostEnabled, false);
  assert.match(state.lastSession.reason, /重启前重新保存/);
  app.fromPeer('session-request', {sessionId:randomUUID()});
  assert.equal((await app.control('snapshot')).session, null);
});

test('terminal approval belongs to one request and cannot be reused after cancellation or revocation', async t => {
  const pending = [], windows = [];
  const app = await desktop(t, { terminalDialog: options => new Promise(resolve => pending.push({options,resolve})), terminalWindows:windows });
  await app.pair();
  // Unattended peers open terminal sessions immediately without prompting the local owner.
  const unattendedId = randomUUID();
  app.fromPeer('terminal-request', { sessionId: unattendedId, inputPolicyVersion: 1 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending.length, 0);
  assert.equal((await app.control('snapshot')).session?.sessionId, unattendedId);
  assert.equal(windows.at(-1)?.options.unattended, true);
  await app.control('disconnect', unattendedId);
  windows.length = 0;

  // Confirm-mode peers still require explicit one-shot owner approval.
  await app.control('peer-desktop-access', app.peer.id, 'confirm');
  const request = () => {
    const id = randomUUID();
    app.fromPeer('terminal-request', {sessionId:id, inputPolicyVersion:1});
    return id;
  };
  const first = request();
  assert.equal(pending[0].options.defaultId, 0);
  assert.equal((await app.control('snapshot')).session, null);
  assert.equal(windows.length, 0);
  app.fromPeer('session-end', {sessionId:first});
  const second = request();
  pending[0].resolve({response:1});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(windows.length, 0);
  pending[1].resolve({response:0});
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(app.received().some(m => m.type === 'session-rejected' && m.payload.sessionId === second && /拒绝/.test(m.payload.reason)));
  request();
  await app.control('peer-control', app.peer.id, false);
  pending[2].resolve({response:1});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(windows.length, 0);
  assert.equal(app.captureCount(), 0);
});

test('terminal approval shares only its own window and scopes input to the current host policy', async t => {
  const windows = [];
  const app = await desktop(t, {terminalDialog:async () => ({response:1}), terminalWindows:windows});
  await app.pair();
  const id = randomUUID();
  app.fromPeer('terminal-request', {sessionId:id, inputPolicyVersion:1});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await app.control('snapshot')).session.kind, 'terminal');
  const [terminal] = windows;
  terminal.options.onReady();
  for (const page of ['index.html','sharing.html','session.html']) {
    for (const [method,args] of [['local-terminal-ready',[80,24]],['local-terminal-input',['oops']],
      ['local-terminal-resize',[90,30]],['local-terminal-output-ready',[]]]) {
      await assert.rejects(app.call(page, method,...args), /Unauthorized/);
    }
  }
  const remote = (name,...args) => app.call('session.html',name,id,...args);
  const viewOnly = enabled => app.call('sharing.html','set-session-view-only',id,enabled);
  assert.equal((await remote('capture-source')).id, 'private-tab');
  await remote('session-connected');
  const text = {type:'text',text:'测试'};
  await remote('input',text);
  await viewOnly(true);
  await assert.rejects(remote('input',text), /未获授权/);
  await viewOnly(false);
  await assert.rejects(remote('input',text), /未获授权/);
  await remote('input',{...text,inputRevision:2});
  assert.deepEqual(terminal.inputs, [text,'released',{...text,inputRevision:2}]);
  assert.equal(app.captureCount(), 0);
  assert.equal(app.nativeEvents.length, 0);
  app.remove(2);
  assert.equal((await app.control('snapshot')).session.kind,'terminal');
  terminal.options.onEnd('机主已关闭终端');
  assert.equal((await app.control('snapshot')).session,null);
  assert.equal(terminal.disposed,true);
  await assert.rejects(remote('input',text),/Unauthorized/);
});

test('requesting a paired terminal sends only the new message type and closing cancels that exact session', async t => {
  const app = await desktop(t);
  await app.pair();
  const result = await app.control('connect-terminal', app.peer.id);
  assert.equal(result.kind, 'terminal');
  assert.ok(app.received().some(m => m.type === 'terminal-request' && m.payload.sessionId === result.sessionId));
  assert.equal(app.received().some(m => m.type === 'session-request'),false);
  await app.control('disconnect',result.sessionId);
  assert.ok(app.received().some(m => m.type === 'session-end' && m.payload.sessionId === result.sessionId));
});

test('a failed disk write while revoking access still closes the shared terminal', async t => {
  const windows = [];
  const app = await desktop(t, {terminalDialog:async () => ({response:1}),terminalWindows:windows});
  await app.pair();
  app.fromPeer('terminal-request', {sessionId:randomUUID(),inputPolicyVersion:1});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await app.control('snapshot')).session.kind,'terminal');
  app.failWrites();
  await assert.rejects(app.control('peer-control', app.peer.id, false), /设置保存失败/);
  assert.ok(windows[0].disposed);
  assert.equal((await app.control('snapshot')).session,null);
  await assert.rejects(app.control('peer-control', app.peer.id, true), /disk failure/);
  assert.equal((await app.control('snapshot')).peers[0].allowControl,false);
});

test('desktop access policy supports terminal-only restriction and owner-confirmed desktop sessions', async t => {
  const desktopPrompts = [], terminalPrompts = [], terminalWindows = [];
  const app = await desktop(t, {
    desktopDialog: options => new Promise(resolve => desktopPrompts.push({ options, resolve })),
    terminalDialog: async options => { terminalPrompts.push(options); return { response: 1 }; },
    terminalWindows,
  });
  await app.pair();
  await app.control('peer-desktop-access', app.peer.id, 'terminal-only');
  assert.equal((await app.control('snapshot')).peers[0].desktopAccess, 'terminal-only');

  const blockedDesktop = randomUUID();
  app.fromPeer('session-request', { sessionId: blockedDesktop, inputPolicyVersion: 1 });
  assert.equal((await app.control('snapshot')).session, null);
  assert.ok(app.received().some(m => m.type === 'session-rejected' && m.payload.sessionId === blockedDesktop && /仅允许.*远程终端/.test(m.payload.reason)));

  const terminalId = randomUUID();
  app.fromPeer('terminal-request', { sessionId: terminalId, inputPolicyVersion: 1 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(terminalPrompts.length, 1);
  assert.equal((await app.control('snapshot')).session.kind, 'terminal');
  terminalWindows[0].options.onFocus(false);
  assert.equal((await app.control('snapshot')).session.terminalFocused, false);
  await app.control('disconnect', terminalId);

  await app.control('peer-desktop-access', app.peer.id, 'confirm');
  const confirmedDesktop = randomUUID();
  app.fromPeer('session-request', { sessionId: confirmedDesktop, inputPolicyVersion: 1 });
  assert.equal(desktopPrompts.length, 1);
  assert.equal((await app.control('snapshot')).session, null);
  desktopPrompts[0].resolve({ response: 1 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await app.control('snapshot')).session?.sessionId, confirmedDesktop);
  assert.equal((await app.control('snapshot')).session?.kind, 'desktop');

  // Switching to terminal-only during an active desktop session revokes desktop sharing immediately.
  await app.control('peer-desktop-access', app.peer.id, 'terminal-only');
  assert.equal((await app.control('snapshot')).session, null);
});

test('viewer clipboard helper enforces viewer-only role, size limits, and display switching respects host lock', async t => {
  const app = await desktop(t, { clipboardText: '粘贴到远端的内容' });
  await app.pair();
  const viewerSession = await app.control('connect', app.peer.id);
  assert.equal(await app.call('session.html', 'read-clipboard'), '粘贴到远端的内容');
  await app.control('disconnect', viewerSession.sessionId);

  // Locked displayId ('2') must not expose switchable displays or allow switching to display 1.
  const lockedSession = randomUUID();
  app.fromPeer('session-request', { sessionId: lockedSession, inputPolicyVersion: 1 });
  const lockedSource = await app.call('session.html', 'capture-source', lockedSession);
  assert.deepEqual(lockedSource.displays, []);
  await assert.rejects(app.call('session.html', 'capture-source', lockedSession, '1'), /不允许/);
  await app.control('disconnect', lockedSession);

  // Unlocked displayId ('') exposes all displays and allows switching between monitors.
  const current = (await app.control('snapshot')).settings;
  await app.control('save-settings', { ...current, displayId: '' });
  const unlockedSession = randomUUID();
  app.fromPeer('session-request', { sessionId: unlockedSession, inputPolicyVersion: 1 });
  const unlockedSource = await app.call('session.html', 'capture-source', unlockedSession);
  assert.equal(unlockedSource.displays.length, 2);
  const switched = await app.call('session.html', 'capture-source', unlockedSession, '2');
  assert.equal(switched.id, 'source-2');
  assert.equal(switched.displayId, '2');
});

test('authenticated clock-skewed peer messages report clock error while forged expired packets are ignored', async t => {
  const app = await desktop(t);
  await app.pair();
  const viewerSession = await app.control('connect', app.peer.id);
  const forged = app.sealSkewed('session-accept', { sessionId: viewerSession.sessionId }, -180000);
  forged.signature = Buffer.alloc(64, 1).toString('base64');
  app.fromPeerRaw(forged);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await app.control('snapshot')).session?.sessionId, viewerSession.sessionId, 'forged expired packet must not stop session');

  app.fromPeerRaw(app.sealSkewed('session-accept', { sessionId: viewerSession.sessionId }, -180000));
  await new Promise(resolve => setImmediate(resolve));
  const state = await app.control('snapshot');
  assert.equal(state.session, null);
  assert.match(state.lastSession.reason, /系统时间/);
});

test('preventDisplaySleep upgrades wake lock and allowWhenLocked scopes lock-screen access to unattended desktops', async t => {
  const app = await desktop(t);
  await app.pair();
  assert.ok([...app.activeWakeLocks.values()].includes('prevent-app-suspension'));

  const initialSettings = (await app.control('snapshot')).settings;
  await app.control('save-settings', { ...initialSettings, preventDisplaySleep: true });
  assert.deepEqual([...app.activeWakeLocks.values()], ['prevent-display-sleep']);

  // Default allowWhenLocked=false stops active session on lock-screen and rejects locked requests.
  const s1 = randomUUID();
  app.fromPeer('session-request', { sessionId: s1, inputPolicyVersion: 1 });
  assert.equal((await app.control('snapshot')).session?.sessionId, s1);
  app.powerMonitor.emit('lock-screen');
  assert.equal((await app.control('snapshot')).session, null);

  const sBlocked = randomUUID();
  app.fromPeer('session-request', { sessionId: sBlocked, inputPolicyVersion: 1 });
  assert.equal((await app.control('snapshot')).session, null);
  assert.ok(app.received().some(m => m.type === 'session-rejected' && m.payload.sessionId === sBlocked && /锁屏/.test(m.payload.reason)));

  // Enabling allowWhenLocked permits unattended desktop requests when locked and wakes local display.
  await app.control('save-settings', { ...initialSettings, preventDisplaySleep: true, allowWhenLocked: true });
  const sLockedOk = randomUUID();
  app.fromPeer('session-request', { sessionId: sLockedOk, inputPolicyVersion: 1 });
  assert.equal((await app.control('snapshot')).session?.sessionId, sLockedOk);
  assert.equal(app.caffeinates.length, 1);
  // Surviving an additional lock-screen event while unattended:
  app.powerMonitor.emit('lock-screen');
  assert.equal((await app.control('snapshot')).session?.sessionId, sLockedOk);
  await app.control('disconnect', sLockedOk);

  // Confirm-mode peers are still blocked when locked even with allowWhenLocked=true (no prompt visible on lock screen).
  await app.control('peer-desktop-access', app.peer.id, 'confirm');
  const sConfirmBlocked = randomUUID();
  app.fromPeer('session-request', { sessionId: sConfirmBlocked, inputPolicyVersion: 1 });
  assert.equal((await app.control('snapshot')).session, null);
  assert.ok(app.received().some(m => m.type === 'session-rejected' && m.payload.sessionId === sConfirmBlocked));
});

test('two-way clipboard write and file transfer IPC enforce session viewOnly and SHA-256 integrity', async t => {
  const app = await desktop(t);
  await app.pair();
  const sessionId = randomUUID();
  app.fromPeer('session-request', { sessionId, inputPolicyVersion: 1 });
  await app.call('session.html', 'session-connected', sessionId, true);

  await app.call('session.html', 'write-clipboard', sessionId, '来自远端的剪贴板文本', 0);
  assert.equal(app.clipboardWrites.at(-1), '来自远端的剪贴板文本');

  const transferId = randomUUID();
  const body = Buffer.from('OpenRemote E2E file payload\n');
  const sha256 = (await import('node:crypto')).createHash('sha256').update(body).digest('hex');
  await app.call('session.html', 'begin-receive-file', sessionId, { transferId, name: 'test-note.txt', size: body.length });
  await app.call('session.html', 'write-receive-chunk', sessionId, transferId, body.toString('base64'));
  const saved = await app.call('session.html', 'finish-receive-file', sessionId, transferId, sha256);
  assert.equal(saved.savedName, 'test-note.txt');
  const savedContent = await fs.readFile(path.join(app.folder, 'OpenRemote', 'test-note.txt'), 'utf8');
  assert.equal(savedContent, 'OpenRemote E2E file payload\n');

  // Switching to viewOnly aborts any in-progress transfer and blocks both clipboard write and new file transfers.
  const abortedTransfer = randomUUID();
  await app.call('session.html', 'begin-receive-file', sessionId, { transferId: abortedTransfer, name: 'blocked.txt', size: 10 });
  await app.call('sharing.html', 'set-session-view-only', sessionId, true);
  await assert.rejects(app.call('session.html', 'write-clipboard', sessionId, '被拒绝的写入', 1), /未获授权/);
  await assert.rejects(app.call('session.html', 'write-receive-chunk', sessionId, abortedTransfer, Buffer.from('abc').toString('base64')), /限制文件传输权限/);
});
