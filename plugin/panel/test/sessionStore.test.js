import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSessionStore } from '../src/cep/sessionStore.js';
import { createSessionController } from '../src/lib/sessionController.js';

function createMemoryPlatform() {
  const files = new Map();
  const calls = [];
  const directories = new Set();
  const fs = {
    failRename: false,
    readFileSync(path) {
      if (!files.has(path)) {
        const error = new Error('missing');
        error.code = 'ENOENT';
        throw error;
      }
      return files.get(path);
    },
    writeFileSync(path, value) {
      calls.push({ type: 'write', path });
      files.set(path, String(value));
    },
    renameSync(from, to) {
      calls.push({ type: 'rename', from, to });
      if (fs.failRename) throw new Error('rename failed');
      files.set(to, files.get(from));
      files.delete(from);
    },
    unlinkSync(path) {
      calls.push({ type: 'unlink', path });
      if (!files.has(path)) {
        const error = new Error('missing');
        error.code = 'ENOENT';
        throw error;
      }
      files.delete(path);
    },
    mkdirSync(path) {
      calls.push({ type: 'mkdir', path });
      directories.add(path);
    },
    chmodSync(path, mode) {
      calls.push({ type: 'chmod', path, mode });
    },
    existsSync(path) {
      return files.has(path) || directories.has(path);
    },
    readdirSync() {
      return [];
    },
    rmSync(path) {
      files.delete(path);
    },
  };
  return {
    files,
    calls,
    fs,
    paths: {
      configRoot: '/home/test/.ae-mcp',
      join: (parts) => parts.join('/').replace(/\/+/g, '/'),
    },
  };
}

test('session store round-trips index and transcripts through atomic private writes', () => {
  const platform = createMemoryPlatform();
  const store = createSessionStore({ platform });
  const index = {
    version: 1,
    activeId: 'chat-one',
    sessions: [{ id: 'chat-one', title: 'One' }],
  };
  store.saveIndex(index);
  const saved = store.saveTranscript('chat-one', [{ id: 'user-1', type: 'user-text', text: 'hello' }]);
  assert.deepEqual(store.loadIndex(), index);
  assert.deepEqual(store.loadTranscript('chat-one'), saved);
  assert.equal(saved.entries[0].sid, 'chat-one:1');
  assert.ok(platform.calls.some((call) => call.type === 'rename' && call.to.endsWith('/index.json')));
  assert.ok(platform.calls.some((call) => call.type === 'chmod' && call.mode === 0o600));
});

test('two panel stores serialize index mutations and keep unrelated session changes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-sessions-concurrent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const platform = { fs, paths: { configRoot: root, join: (parts) => path.join(...parts) } };
  const a = createSessionStore({ platform });
  const b = createSessionStore({ platform });
  const makeController = (store, suffix) => createSessionController({ store, uuid: () => suffix, deps: {
    currentBackend: () => 'codex', currentChannel: () => 'cli', currentModel: () => 'model',
  } });
  const first = makeController(a, 'one');
  const second = makeController(b, 'two');
  await first.boot();
  await second.boot();
  first.recordEntries([{ type: 'user-text', text: 'one' }], { type: 'turn-end' });
  second.recordEntries([{ type: 'user-text', text: 'two' }], { type: 'turn-end' });
  first.rename('chat-one', 'First');
  second.rename('chat-two', 'Second');
  assert.deepEqual(a.loadIndex().sessions.map((meta) => [meta.id, meta.title]).sort(),
    [['chat-one', 'First'], ['chat-two', 'Second']]);
  await second.remove('chat-one');
  first.flush();
  assert.deepEqual(a.loadIndex().sessions.map((meta) => meta.id), ['chat-two']);
  a.mutateIndex((latest) => {
    assert.throws(() => b.mutateIndex(() => {}), { code: 'SESSION_STORE_BUSY' });
    return latest;
  });
  assert.equal(fs.existsSync(path.join(root, 'sessions', 'index.json.lock')), false);
});

async function sharedChat(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-shared-chat-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const platform = { fs, paths: { configRoot: root, join: (parts) => path.join(...parts) } };
  const store = createSessionStore({ platform });
  const logs = [];
  let sequence = 0;
  function panel() {
    return createSessionController({
      store: createSessionStore({ platform }), uuid: () => String(++sequence), now: () => 100,
      deps: { currentBackend: () => 'codex', currentChannel: () => 'cli',
        currentModel: () => 'model', log: line => logs.push(line) },
    });
  }
  function edit(controller, ...texts) {
    controller.recordEntries(texts.map(text => ({ type: 'user-text', text })), { type: 'turn-end' });
  }
  const a = panel();
  await a.boot();
  edit(a, 'original');
  const id = a.snapshot().activeId;
  const b = panel();
  await b.boot();
  assert.equal(b.snapshot().activeId, id);
  const texts = key => store.loadTranscript(key)?.entries.map(entry => entry.text);
  return { store, id, a, b, edit, texts, logs, root };
}

test('idle flush and switching away cannot overwrite newer messages or resurrect a deleted chat', async t => {
  const { store, id, a, b, edit, texts } = await sharedChat(t);
  edit(a, 'original', 'new');
  b.flush();
  assert.deepEqual(texts(id), ['original', 'new']);
  assert.equal(store.loadIndex().sessions[0].entryCount, 2);
  await a.remove(id);
  b.flush();
  b.flush();
  await b.createSession();
  assert.equal(texts(id), undefined);
  assert.deepEqual(store.loadIndex().sessions, []);
});

test('same-chat edits preserve both histories even with equal timestamps or a concurrent deletion', async t => {
  for (const deleted of [false, true]) {
    const { store, id, a, b, edit, texts, logs } = await sharedChat(t);
    if (deleted) await a.remove(id);
    else edit(a, 'original', 'panel A');
    b.recordEntries([{ type: 'user-text', text: 'panel B' }]);
    b.recordBackendRef({ kind: 'codex-thread', id: 'thread-b' });
    b.flush();
    const copyId = b.snapshot().activeId;
    assert.notEqual(copyId, id);
    assert.deepEqual(texts(copyId), ['panel B']);
    edit(b, 'panel B', 'continued');
    assert.deepEqual(texts(copyId), ['panel B', 'continued']);
    assert.deepEqual(texts(id), deleted ? undefined : ['original', 'panel A']);
    const index = store.loadIndex();
    assert.equal(index.sessions.length, deleted ? 1 : 2);
    assert.equal(index.sessions.find(s => s.id === copyId).backendRef.id, 'thread-b');
    assert.equal(index.sessions.find(s => s.id === id)?.backendRef ?? null, null);
    assert.ok(logs.some(line => /conflict/i.test(line)));
  }
});

test('a stale delete cannot remove another panel’s newer transcript', async t => {
  const { store, id, a, b, edit, texts } = await sharedChat(t);
  edit(a, 'original', 'new');
  await assert.rejects(b.remove(id), /changed/i);
  assert.deepEqual(texts(id), ['original', 'new']);
  assert.equal(store.loadIndex().sessions[0].id, id);
  assert.equal(b.snapshot().activeId, id);
});

test('a pending local edit that forks during delete cannot delete either history', async t => {
  const { id, a, b, edit, texts } = await sharedChat(t);
  edit(a, 'original', 'panel A');
  b.recordEntries([{ type: 'user-text', text: 'panel B' }]);
  await assert.rejects(b.remove(id), /both copies/);
  assert.deepEqual(texts(id), ['original', 'panel A']);
  assert.deepEqual(texts(b.snapshot().activeId), ['panel B']);
});

test('flushing a different draft cannot silently approve deletion of a newer chat revision', async t => {
  const { id, a, b, edit, texts } = await sharedChat(t);
  const draft = await b.createSession();
  edit(a, 'changed in A');
  b.recordEntries([{ type: 'user-text', text: 'draft in B' }]);
  await assert.rejects(b.remove(id), /changed/i);
  assert.deepEqual(texts(id), ['changed in A']);
  assert.deepEqual(texts(draft), ['draft in B']);
});

test('a delayed backend reference alone cannot replace or resurrect another panel’s transcript', async t => {
  const { store, id, a, b, edit, texts } = await sharedChat(t);
  edit(a, 'original', 'new');
  b.recordBackendRef({ kind: 'codex-thread', id: 'late' });
  b.flush();
  assert.deepEqual(texts(id), ['original', 'new']);
  assert.equal(store.loadIndex().sessions[0].backendRef, null);
  await a.remove(id);
  b.recordBackendRef({ kind: 'codex-thread', id: 'later' });
  b.flush();
  assert.equal(texts(id), undefined);
  assert.deepEqual(store.loadIndex().sessions, []);
});

test('a busy writer retries against the latest revision without leaking uncommitted entries', async t => {
  const { store, id, a, b, edit, texts } = await sharedChat(t);
  store.mutateIndex(latest => {
    edit(b, 'waiting for lock');
    assert.deepEqual(texts(id), ['original']);
    return latest;
  });
  edit(a, 'written first');
  for (let i = 0; i < 100 && b.snapshot().activeId === id; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.deepEqual(texts(id), ['written first']);
  assert.deepEqual(texts(b.snapshot().activeId), ['waiting for lock']);
});

test('metadata merges cannot advance a stale transcript or roll back its on-disk revision', async t => {
  const { store, id, a, b, edit, texts } = await sharedChat(t);
  edit(a, 'original', 'new');
  const revision = store.loadIndex().sessions[0].transcriptRevision;
  b.rename(id, 'One');
  b.rename(id, 'Two');
  const saved = store.loadIndex().sessions[0];
  assert.equal(saved.title, 'Two');
  assert.equal(saved.entryCount, 2);
  assert.equal(saved.transcriptRevision, revision);
  edit(b, 'my change');
  assert.notEqual(b.snapshot().activeId, id);
  assert.deepEqual(texts(id), ['original', 'new']);
});

test('a legacy chat accepts its first edit and copies keep a shared provider thread on deletion', async () => {
  const platform = createMemoryPlatform();
  const store = createSessionStore({ platform });
  const id = 'chat-legacy';
  const ref = { kind: 'codex-thread', id: 'shared' };
  store.saveTranscript(id, [{ type: 'user-text', text: 'old' }]);
  store.saveIndex({ version: 1, activeId: id, sessions: [{ id, backend: 'codex', backendRef: ref }] });
  let sequence = 0;
  const conflicts = [];
  const panel = () => createSessionController({ store, uuid: () => String(++sequence), deps: {
    currentBackend: () => 'codex', currentModel: () => 'model', currentChannel: () => 'cli',
    onConflict: key => conflicts.push(key),
  } });
  const a = panel();
  const b = panel();
  await a.boot();
  await b.boot();
  a.recordEntries([{ text: 'one' }], { type: 'turn-end' });
  assert.equal(a.snapshot().activeId, id);
  b.recordEntries([{ text: 'two' }], { type: 'turn-end' });
  const copy = b.snapshot().activeId;
  assert.deepEqual(conflicts, [copy]);
  assert.match(b.snapshot().sessions.find(s => s.id === copy).title, /Conflict copy/);
  assert.equal(await b.remove(copy), null);
  assert.deepEqual(store.loadIndex().sessions[0].backendRef, ref);
  assert.equal(store.loadTranscript(id).entries[0].text, 'one');
});

test('failure to commit index rolls back transcript writes and deletion under the lock', () => {
  const platform = createMemoryPlatform();
  const store = createSessionStore({ platform });
  const id = 'chat-original';
  store.saveIndex({ version: 1, activeId: id, sessions: [{ id }] });
  const original = store.saveTranscript(id, [{ text: 'one' }]);
  const rename = platform.fs.renameSync;
  platform.fs.renameSync = (from, to) => {
    if (to.endsWith('/index.json')) throw new Error('cannot commit');
    assert.equal(platform.fs.existsSync('/home/test/.ae-mcp/sessions/index.json.lock'), true);
    rename(from, to);
  };
  for (const operation of [{ entries: [{ text: 'two' }] }, { deleteId: id }]) {
    assert.throws(() => store.mutateIndex(latest => latest, operation), /cannot commit/);
    assert.deepEqual(store.loadTranscript(id), original);
    assert.equal(platform.fs.existsSync('/home/test/.ae-mcp/sessions/index.json.lock'), false);
  }
});

test('session store removes a failed atomic temp write and tags the error', () => {
  const platform = createMemoryPlatform();
  const store = createSessionStore({ platform });
  platform.fs.failRename = true;
  assert.throws(() => store.saveIndex({ version: 1, activeId: null, sessions: [] }), (error) => {
    assert.equal(error.code, 'SESSION_STORE_UNAVAILABLE');
    return true;
  });
  assert.ok(platform.calls.some((call) => call.type === 'unlink' && call.path.endsWith('.tmp')));
});

test('session store fails open for corrupt or unsupported index data and logs it', () => {
  const platform = createMemoryPlatform();
  const logs = [];
  const store = createSessionStore({ platform, log: (line) => logs.push(line) });
  platform.files.set('/home/test/.ae-mcp/sessions/index.json', '{broken');
  assert.deepEqual(store.loadIndex(), { version: 1, activeId: null, sessions: [] });
  platform.files.set('/home/test/.ae-mcp/sessions/index.json', JSON.stringify({ version: 9, sessions: [] }));
  assert.deepEqual(store.loadIndex(), { version: 1, activeId: null, sessions: [] });
  assert.ok(logs.length >= 2);
});

test('session transcripts retain at most four hundred entries and stay within 1.5 MB', () => {
  const platform = createMemoryPlatform();
  const store = createSessionStore({ platform });
  const countLimited = store.saveTranscript('chat-many', Array.from({ length: 405 }, (_, index) => ({
    type: 'ai-text',
    text: String(index),
  })));
  assert.equal(countLimited.entries.length, 400);
  assert.equal(countLimited.entries[0].text, '5');
  assert.equal(countLimited.truncated, true);

  const sizeLimited = store.saveTranscript('chat-large', Array.from({ length: 5 }, (_, index) => ({
    type: 'ai-text',
    text: `${index}:${'x'.repeat(500_000)}`,
  })));
  assert.equal(sizeLimited.truncated, true);
  const serialized = platform.files.get('/home/test/.ae-mcp/sessions/chat-large.json');
  assert.ok(Buffer.byteLength(serialized, 'utf8') <= 1.5 * 1024 * 1024);
  assert.ok(sizeLimited.entries.length < 5);
});

test('deleteTranscript removes the local transcript and ignores ENOENT', () => {
  const platform = createMemoryPlatform();
  const store = createSessionStore({ platform });
  store.saveTranscript('chat-delete', [{ type: 'user-text', text: 'bye' }]);
  assert.equal(store.deleteTranscript('chat-delete'), true);
  assert.equal(store.loadTranscript('chat-delete'), null);
  assert.equal(store.deleteTranscript('chat-delete'), false);
});
