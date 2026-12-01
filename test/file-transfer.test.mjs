import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  FileTransferManager,
  sanitizeFileName,
  listSafeDirectory,
  CHUNK_BYTES,
} = require('../shared/file-transfer.cjs');

test('sanitizeFileName rejects traversal, hidden dotfiles, reserved names and control characters', () => {
  assert.equal(sanitizeFileName('季度报表 2026.pdf'), '季度报表 2026.pdf');
  for (const bad of [
    '', '   ', '.', '..', '.env', '.ssh', '../passwd', 'sub/file.txt', 'sub\\file.txt',
    'CON', 'con.txt', 'NUL.json', 'LPT1.log', 'bad:name.txt', 'bad|name.txt',
    'file\0name.txt', 'file\nname.txt', 'trailing.', 'x'.repeat(201),
  ]) {
    assert.throws(() => sanitizeFileName(bad), `expected ${JSON.stringify(bad)} to throw`);
  }
});

test('listSafeDirectory confines browsing to root and hides dotfiles and symlinks', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openremote-browse-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'Documents'));
  await fs.mkdir(path.join(root, '.secret-dir'));
  await fs.writeFile(path.join(root, 'notes.txt'), 'hello world');
  await fs.writeFile(path.join(root, '.env'), 'SECRET=1');
  await fs.writeFile(path.join(root, 'Documents', 'inside.md'), '# doc');
  await fs.symlink(path.join(root, 'notes.txt'), path.join(root, 'link.txt'));

  const top = await listSafeDirectory(root, '');
  assert.equal(top.currentPath, '~');
  assert.equal(top.parentPath, null);
  assert.deepEqual(top.entries.map(e => [e.kind, e.name]), [
    ['dir', 'Documents'],
    ['file', 'notes.txt'],
  ]);

  const sub = await listSafeDirectory(root, 'Documents');
  assert.equal(sub.currentPath, 'Documents');
  assert.equal(sub.parentPath, '');
  assert.deepEqual(sub.entries.map(e => e.name), ['inside.md']);

  await assert.rejects(listSafeDirectory(root, '../'), /不允许访问主目录以外/);
  await assert.rejects(listSafeDirectory(root, '.secret-dir'), /隐藏/);
});

test('FileTransferManager streams multi-chunk files with SHA-256 verification and non-overwriting save', async t => {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'openremote-xfer-'));
  t.after(() => fs.rm(work, { recursive: true, force: true }));
  const srcDir = path.join(work, 'src');
  const recvDir = path.join(work, 'recv');
  await fs.mkdir(srcDir, { recursive: true });

  // Create a payload spanning 3 chunks (> 96 KiB) with deterministic random bytes.
  const payload = crypto.randomBytes(CHUNK_BYTES * 2 + 7777);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  const srcFile = path.join(srcDir, 'archive.bin');
  await fs.writeFile(srcFile, payload);

  const sender = new FileTransferManager({ receiveDir: path.join(work, 'sender-recv'), browseRoot: srcDir });
  const receiver = new FileTransferManager({ receiveDir: recvDir, browseRoot: srcDir });
  t.after(async () => { await sender.dispose(); await receiver.dispose(); });

  for (const expectedName of ['archive.bin', 'archive (1).bin']) {
    const meta = await sender.openSendFile('archive.bin', { requireWithinBrowseRoot: true });
    assert.equal(meta.size, payload.length);
    await receiver.beginReceive(meta);
    let sha256 = '';
    let chunkCount = 0;
    while (true) {
      const chunk = await sender.readNextChunk(meta.transferId);
      if (chunk.data) {
        chunkCount++;
        await receiver.writeReceiveChunk(meta.transferId, chunk.data);
      }
      if (chunk.done) {
        sha256 = chunk.sha256;
        break;
      }
    }
    assert.equal(chunkCount, 3);
    assert.equal(sha256, expectedSha);
    const saved = await receiver.finishReceive(meta.transferId, sha256);
    assert.equal(saved.savedName, expectedName);
    const diskBytes = await fs.readFile(saved.savedPath);
    assert.equal(Buffer.compare(diskBytes, payload), 0);
  }
});

test('FileTransferManager discards corrupted files on SHA-256 mismatch and cleans up .part files on dispose', async t => {
  const recvDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openremote-corrupt-'));
  t.after(() => fs.rm(recvDir, { recursive: true, force: true }));
  const receiver = new FileTransferManager({ receiveDir: recvDir });

  const badId = crypto.randomUUID();
  await receiver.beginReceive({ transferId: badId, name: 'tampered.txt', size: 5 });
  await receiver.writeReceiveChunk(badId, Buffer.from('hello').toString('base64'));
  await assert.rejects(receiver.finishReceive(badId, '0'.repeat(64)), /SHA-256 校验失败/);
  assert.deepEqual(await fs.readdir(recvDir), []);

  const abortedId = crypto.randomUUID();
  await receiver.beginReceive({ transferId: abortedId, name: 'partial.txt', size: 100 });
  await receiver.writeReceiveChunk(abortedId, Buffer.from('part').toString('base64'));
  assert.equal((await fs.readdir(recvDir)).length, 1);
  await receiver.dispose();
  assert.deepEqual(await fs.readdir(recvDir), []);
});
