import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { acquireProjectLock } from '../src/security/project-lock.js';

test('lock gate is published only after owner metadata is complete', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-gate-write-'));
  // mkdtemp can return a path alias (for example, macOS /var -> /private/var
  // or Windows' short temp path). The lock implementation resolves the root
  // before building the gate path, so compare against that same canonical path.
  const gate = path.join(await realpath(root), '.umb', '.memory.sqlite.umb-lock.gate');
  let ready!: () => void;
  let allowPublish!: () => void;
  const gateReady = new Promise<void>(resolve => { ready = resolve; });
  const publishGate = new Promise<void>(resolve => { allowPublish = resolve; });
  const acquisition = acquireProjectLock(root, 'gate-write', './.umb/memory.sqlite', {
    async beforeGatePublish(file) { if (file === gate) { ready(); await publishGate; } },
  });
  try {
    await Promise.race([
      gateReady,
      acquisition.then(() => {
        throw new Error('Project lock acquisition completed without reaching the expected gate.');
      }),
    ]);
    await assert.rejects(readFile(gate), { code: 'ENOENT' }, 'an empty gate must not be visible while metadata is being prepared');
    allowPublish();
    const lock = await acquisition;
    await lock.release();
  } finally {
    allowPublish();
    await acquisition.then(lock => lock.release()).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test('concurrent stale-lock reclaim preserves the winning owner token', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-reclaim-race-'));
  try {
    const lockDir = path.join(root, '.umb', 'locks');
    await mkdir(lockDir, { recursive: true });
    const projectLock = path.join(lockDir, `${createHash('sha256').update(`project:${await realpath(root)}:race`).digest('hex')}.lock`);
    await writeFile(projectLock, JSON.stringify({ token: 'stale-owner', pid: 2147483647, host: os.hostname(), acquiredAt: new Date(0).toISOString() }));
    const attempts = await Promise.allSettled([
      acquireProjectLock(root, 'race', './.umb/memory.sqlite'),
      acquireProjectLock(root, 'race', './.umb/memory.sqlite'),
    ]);
    const winners = attempts.filter((result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof acquireProjectLock>>> => result.status === 'fulfilled');
    const losers = attempts.filter(result => result.status === 'rejected');
    assert.equal(winners.length, 1, 'exactly one contender must own both locks');
    assert.equal(losers.length, 1, 'the competing contender must fail closed');
    assert.match(String((losers[0] as PromiseRejectedResult).reason), /locked|gate.*busy/i);
    const current = JSON.parse(await readFile(projectLock, 'utf8')) as { token: string; pid: number };
    assert.notEqual(current.token, 'stale-owner');
    assert.equal(current.pid, process.pid);
    await winners[0].value.release();
    const next = await acquireProjectLock(root, 'race', './.umb/memory.sqlite');
    await next.release();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a gate removed after conflict is retried without treating it as malformed', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-gate-release-'));
  try {
    const canonicalRoot = await realpath(root);
    await mkdir(path.join(canonicalRoot, '.umb'), { recursive: true });
    const gate = path.join(canonicalRoot, '.umb', '.memory.sqlite.umb-lock.gate');
    await writeFile(gate, JSON.stringify({ token: 'released-owner', pid: process.pid, host: os.hostname(), acquiredAt: new Date().toISOString() }));
    let conflicts = 0;
    const lock = await acquireProjectLock(root, 'gate-release', './.umb/memory.sqlite', {
      async afterGateConflict(file) {
        assert.equal(file, gate);
        conflicts++;
        await rm(file);
      },
    });
    assert.equal(conflicts, 1);
    await lock.release();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a persistent malformed gate still fails closed', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-gate-malformed-'));
  try {
    const canonicalRoot = await realpath(root);
    await mkdir(path.join(canonicalRoot, '.umb'), { recursive: true });
    const gate = path.join(canonicalRoot, '.umb', '.memory.sqlite.umb-lock.gate');
    await writeFile(gate, '{');
    await assert.rejects(acquireProjectLock(root, 'gate-malformed', './.umb/memory.sqlite'), /malformed or unsafe owner metadata/);
    assert.equal(await readFile(gate, 'utf8'), '{');
  } finally { await rm(root, { recursive: true, force: true }); }
});
