'use strict';

const crypto = require('node:crypto');
const { constants, promises: fs } = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_FILE_BYTES = 512 * 1024 * 1024;
const CHUNK_BYTES = 48 * 1024;
const MAX_CONCURRENT_TRANSFERS = 4;
const TRANSFER_ID_PATTERN = /^[a-f0-9-]{36}$/;
const RESERVED_NAMES = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

function sanitizeFileName(name) {
  if (typeof name !== 'string') throw new Error('文件名无效。');
  const trimmed = name.trim();
  if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > 200) throw new Error('文件名长度无效。');
  if (trimmed === '.' || trimmed === '..' || trimmed.startsWith('.') || trimmed.endsWith('.') || trimmed.endsWith(' ')) {
    throw new Error('文件名不安全或受系统限制。');
  }
  if (/[/\\\x00-\x1f\x7f<>:"|?*]/.test(trimmed) || RESERVED_NAMES.test(trimmed)) {
    throw new Error('文件名包含非法字符。');
  }
  return trimmed;
}

function containsHiddenSegment(rootPath, targetPath) {
  const relative = path.relative(rootPath, targetPath);
  if (!relative) return false;
  return relative.split(path.sep).some(part => part === '..' || part.startsWith('.'));
}

async function resolveWithinRoot(rootDir, subPath = '') {
  if (typeof subPath !== 'string' || subPath.includes('\0') || subPath.length > 2048) {
    throw new Error('目录路径无效。');
  }
  const realRoot = await fs.realpath(rootDir);
  const candidate = path.resolve(realRoot, subPath || '.');
  const realTarget = await fs.realpath(candidate);
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    throw new Error('不允许访问主目录以外的路径。');
  }
  if (containsHiddenSegment(realRoot, realTarget)) {
    throw new Error('不允许访问隐藏目录或隐藏文件。');
  }
  return { realRoot, realTarget, relativePath: path.relative(realRoot, realTarget) };
}

async function listSafeDirectory(rootDir = os.homedir(), subPath = '') {
  const { realRoot, realTarget, relativePath } = await resolveWithinRoot(rootDir, subPath);
  const stat = await fs.stat(realTarget);
  if (!stat.isDirectory()) throw new Error('目标不是文件夹。');
  const rawEntries = await fs.readdir(realTarget, { withFileTypes: true });
  const entries = [];
  for (const entry of rawEntries) {
    if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
    if (entries.length >= 200) break;
    const fullPath = path.join(realTarget, entry.name);
    try {
      if (entry.isDirectory()) {
        entries.push({ name: entry.name, kind: 'dir', size: 0, relativePath: path.relative(realRoot, fullPath) });
      } else if (entry.isFile()) {
        const info = await fs.stat(fullPath);
        if (info.isFile() && info.size <= MAX_FILE_BYTES) {
          entries.push({ name: entry.name, kind: 'file', size: info.size, relativePath: path.relative(realRoot, fullPath) });
        }
      }
    } catch { /* Ignore unreadable entries */ }
  }
  entries.sort((a, b) => (a.kind !== b.kind ? (a.kind === 'dir' ? -1 : 1) : a.name.localeCompare(b.name, 'zh-CN')));
  const parentRelative = realTarget === realRoot ? null : path.relative(realRoot, path.dirname(realTarget));
  return { currentPath: relativePath || '~', parentPath: parentRelative, entries };
}

async function allocateUniquePath(dir, safeName) {
  const ext = path.extname(safeName);
  const stem = ext ? safeName.slice(0, -ext.length) : safeName;
  for (let index = 0; index < 1000; index++) {
    const candidateName = index === 0 ? safeName : `${stem} (${index})${ext}`;
    const candidatePath = path.join(dir, candidateName);
    try {
      const handle = await fs.open(candidatePath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      await handle.close();
      return { candidatePath, candidateName };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('同名文件过多，请清理接收目录后重试。');
}

class FileTransferManager {
  constructor({ receiveDir, browseRoot = os.homedir() }) {
    if (!path.isAbsolute(receiveDir || '')) throw new Error('Receive directory must be absolute');
    this.receiveDir = receiveDir;
    this.browseRoot = browseRoot;
    this.sending = new Map();
    this.receiving = new Map();
    this.disposed = false;
  }

  async openSendFile(filePath, { requireWithinBrowseRoot = false } = {}) {
    if (this.disposed) throw new Error('传输通道已关闭。');
    if (this.sending.size >= MAX_CONCURRENT_TRANSFERS) throw new Error('同时发送的文件数量已达上限。');
    let targetPath = filePath;
    if (requireWithinBrowseRoot) {
      const resolved = await resolveWithinRoot(this.browseRoot, filePath);
      targetPath = resolved.realTarget;
    } else if (!path.isAbsolute(targetPath || '')) {
      throw new Error('文件路径无效。');
    }
    const before = await fs.lstat(targetPath);
    if (!before.isFile() || before.isSymbolicLink()) throw new Error('仅支持传输普通文件，不支持文件夹或符号链接。');
    if (before.size > MAX_FILE_BYTES) throw new Error('单个文件最大支持 512 MiB。');
    const name = sanitizeFileName(path.basename(targetPath));
    const handle = await fs.open(targetPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.ino !== before.ino || opened.size !== before.size) {
        throw new Error('文件状态已变化，请重试。');
      }
      const transferId = crypto.randomUUID();
      this.sending.set(transferId, {
        handle,
        size: opened.size,
        offset: 0,
        hash: crypto.createHash('sha256'),
        name,
      });
      return { transferId, name, size: opened.size };
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }

  async readNextChunk(transferId) {
    const state = this.sending.get(transferId);
    if (!state || this.disposed) throw new Error('发送任务不存在或已取消。');
    const remaining = state.size - state.offset;
    if (remaining <= 0) {
      const sha256 = state.hash.digest('hex');
      this.sending.delete(transferId);
      await state.handle.close().catch(() => {});
      return { data: '', offset: state.offset, done: true, sha256 };
    }
    const toRead = Math.min(CHUNK_BYTES, remaining);
    const buffer = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await state.handle.read(buffer, 0, toRead, state.offset);
    if (bytesRead <= 0) {
      this.sending.delete(transferId);
      await state.handle.close().catch(() => {});
      throw new Error('文件在传输过程中被截断。');
    }
    const slice = buffer.subarray(0, bytesRead);
    state.hash.update(slice);
    const chunkOffset = state.offset;
    state.offset += bytesRead;
    const done = state.offset >= state.size;
    let sha256 = '';
    if (done) {
      sha256 = state.hash.digest('hex');
      this.sending.delete(transferId);
      await state.handle.close().catch(() => {});
    }
    return { data: slice.toString('base64'), offset: chunkOffset, bytes: bytesRead, done, sha256 };
  }

  async beginReceive({ transferId, name, size }) {
    if (this.disposed) throw new Error('传输通道已关闭。');
    if (typeof transferId !== 'string' || !TRANSFER_ID_PATTERN.test(transferId)) throw new Error('传输编号无效。');
    if (this.receiving.has(transferId) || this.receiving.size >= MAX_CONCURRENT_TRANSFERS) {
      throw new Error('同时接收的文件数量已达上限。');
    }
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES) {
      throw new Error('接收文件大小超出限制（上限 512 MiB）。');
    }
    const safeName = sanitizeFileName(name);
    await fs.mkdir(this.receiveDir, { recursive: true, mode: 0o700 });
    const tempPath = path.join(this.receiveDir, `.openremote-${transferId}.part`);
    const handle = await fs.open(tempPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    this.receiving.set(transferId, {
      handle,
      tempPath,
      safeName,
      size,
      received: 0,
      hash: crypto.createHash('sha256'),
    });
    return { safeName, size };
  }

  async writeReceiveChunk(transferId, base64Data) {
    const state = this.receiving.get(transferId);
    if (!state || this.disposed) throw new Error('接收任务不存在或已取消。');
    if (typeof base64Data !== 'string' || base64Data.length > Math.ceil(CHUNK_BYTES / 3) * 4 + 16) {
      throw new Error('文件分块大小无效。');
    }
    const bytes = Buffer.from(base64Data, 'base64');
    if (state.received + bytes.length > state.size) {
      await this.abortReceive(transferId);
      throw new Error('接收字节数超出声明大小。');
    }
    if (bytes.length > 0) {
      await state.handle.write(bytes, 0, bytes.length, state.received);
      state.hash.update(bytes);
      state.received += bytes.length;
    }
    return { received: state.received, size: state.size };
  }

  async finishReceive(transferId, expectedSha256) {
    const state = this.receiving.get(transferId);
    if (!state || this.disposed) throw new Error('接收任务不存在或已取消。');
    this.receiving.delete(transferId);
    let placeholderPath = '';
    try {
      await state.handle.sync();
      await state.handle.close();
      state.handle = null;
      if (state.received !== state.size) throw new Error('文件未接收完整。');
      if (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedSha256)) {
        throw new Error('缺少有效的文件校验值。');
      }
      const actualSha256 = state.hash.digest('hex');
      if (!crypto.timingSafeEqual(Buffer.from(actualSha256, 'hex'), Buffer.from(expectedSha256.toLowerCase(), 'hex'))) {
        throw new Error('文件 SHA-256 校验失败，已丢弃损坏文件。');
      }
      const { candidatePath, candidateName } = await allocateUniquePath(this.receiveDir, state.safeName);
      placeholderPath = candidatePath;
      await fs.rename(state.tempPath, candidatePath);
      return { savedPath: candidatePath, savedName: candidateName, size: state.size, receiveDir: this.receiveDir };
    } catch (error) {
      await state.handle?.close().catch(() => {});
      await fs.unlink(state.tempPath).catch(() => {});
      if (placeholderPath) await fs.unlink(placeholderPath).catch(() => {});
      throw error;
    }
  }

  async abortSend(transferId) {
    const state = this.sending.get(transferId);
    if (!state) return;
    this.sending.delete(transferId);
    await state.handle.close().catch(() => {});
  }

  async abortReceive(transferId) {
    const state = this.receiving.get(transferId);
    if (!state) return;
    this.receiving.delete(transferId);
    await state.handle?.close().catch(() => {});
    await fs.unlink(state.tempPath).catch(() => {});
  }

  async dispose() {
    this.disposed = true;
    const tasks = [];
    for (const id of [...this.sending.keys()]) tasks.push(this.abortSend(id));
    for (const id of [...this.receiving.keys()]) tasks.push(this.abortReceive(id));
    await Promise.allSettled(tasks);
  }
}

module.exports = {
  FileTransferManager,
  sanitizeFileName,
  listSafeDirectory,
  MAX_FILE_BYTES,
  CHUNK_BYTES,
};
