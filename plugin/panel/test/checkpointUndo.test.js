import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import mountMcp from '../../host/mcp/index.js';
import { CheckpointStore } from '../../host/mcp/checkpoint-store.js';
import { createInstanceService } from '../../host/instance-service.js';
import { createMcpClient } from '../src/cep/mcpClient.js';
import { revertToPreviousCheckpoint } from '../src/lib/activityModel.js';

test('Activity uses the mounted tool registry and requires a backup before replacing the project', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-checkpoint-ui-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project.aep');
  const store = new CheckpointStore({ root: path.join(root, 'store'), keep: 1 });
  fs.writeFileSync(project, 'current');
  const id = store.makeId();
  store.writeMeta({ sourceProjectPath: project, id });
  fs.writeFileSync(store.aepPath(project, id), 'before');
  const calls = [];
  let fail = true;
  let generation = 1;
  const reply = value => ({ payload: { ok: true, result: JSON.stringify(value) } });
  const service = createInstanceService({
    workDir: root, registry: { async update() {} },
    executeJsx: async () => reply({ projectPath: project, projectGeneration: generation, revision: 1 }),
  });
  const mcp = mountMcp({ get() {}, post() {}, delete() {}, use() {}, all() {} }, {
    statePaths: {}, checkpointStore: store, routeTool: service.routeTool,
    executeJsx: async ({ code }) => {
      if (code.includes('path: app.project.file')) return reply({ ok: true, path: project });
      if (code.includes('app.project.save();')) {
        calls.push('backup');
        if (fail) return reply({ ok: false, stage: 'copy', disposition: 'not_dispatched', saveCompleted: true });
        fs.copyFileSync(project, JSON.parse(/var dstPath = (.+);/.exec(code)[1]));
        return reply({ ok: true, sourceProjectPath: project, sizeBytes: 7 });
      }
      if (code.includes('DO_NOT_SAVE_CHANGES')) {
        calls.push('close');
        return reply({ ok: true, closed: true });
      }
      assert.match(code, /app\.open\(f\)/);
      calls.push('open');
      return reply({ ok: true, openedPath: project, projectGeneration: ++generation });
    },
  });
  const client = createMcpClient({ getHost: () => ({ mcp }) });
  t.after(() => client.stop());
  await assert.rejects(revertToPreviousCheckpoint(client), /backup failed/);
  assert.deepEqual(calls, ['backup']);
  assert.equal(fs.readFileSync(project, 'utf8'), 'current');
  fail = false;
  const result = await revertToPreviousCheckpoint(client);
  assert.deepEqual(calls, ['backup', 'backup', 'close', 'open']);
  assert.equal(fs.readFileSync(project, 'utf8'), 'before');
  assert.equal(fs.readFileSync(store.lookupAep(project, result.branchedFromId), 'utf8'), 'current');
});

function makeMcp(checkpoints) {
  const calls = [];
  return {
    calls,
    callTool: async (name, args) => {
      calls.push({ name, args });
      if (name === 'ae_checkpoint') {
        return { ok: true, checkpoints };
      }
      return { ok: true, reverted: true };
    },
  };
}

test('revertToPreviousCheckpoint lists the latest checkpoint then reverts to its id', async () => {
  const mcp = makeMcp([{ id: 'cp-latest', label: 'Before edit' }]);

  const result = await revertToPreviousCheckpoint(mcp);

  assert.deepEqual(result, { ok: true, reverted: true });
  assert.deepEqual(mcp.calls, [
    { name: 'ae_checkpoint', args: { action: 'list', limit: 1 } },
    { name: 'ae_revert', args: { checkpoint_id: 'cp-latest', branch_before_revert: true } },
  ]);
});

test('revertToPreviousCheckpoint reads checkpoint lists from MCP text content', async () => {
  const calls = [];
  const mcp = {
    calls,
    callTool: async (name, args) => {
      calls.push({ name, args });
      if (name === 'ae_checkpoint') {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, checkpoints: [{ id: 'cp-text' }] }) }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, reverted: true }) }] };
    },
  };

  await revertToPreviousCheckpoint(mcp, { branchBeforeRevert: false });

  assert.deepEqual(calls, [
    { name: 'ae_checkpoint', args: { action: 'list', limit: 1 } },
    { name: 'ae_revert', args: { checkpoint_id: 'cp-text', branch_before_revert: false } },
  ]);
});

test('revertToPreviousCheckpoint rejects when no checkpoint exists', async () => {
  const mcp = makeMcp([]);

  await assert.rejects(
    revertToPreviousCheckpoint(mcp),
    /No checkpoint available/,
  );
  assert.deepEqual(mcp.calls, [
    { name: 'ae_checkpoint', args: { action: 'list', limit: 1 } },
  ]);
});
