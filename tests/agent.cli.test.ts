import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { CODEX_SKILL, QA_WORKFLOW_SKILL, inspectAgentSkill } from '../src/agent/codex.js';
import { registerAgentCommands } from '../src/agent/cli.js';

async function cli(args: string[]): Promise<string[]> {
  const command = new Command();
  command.exitOverride();
  registerAgentCommands(command);
  const lines: string[] = [];
  const previousLog = console.log;
  const previousError = console.error;
  console.log = (...values: unknown[]) => { lines.push(values.join(' ')); };
  console.error = (...values: unknown[]) => { lines.push(values.join(' ')); };
  try { await command.parseAsync(['node', 'umb', ...args]); }
  finally { console.log = previousLog; console.error = previousError; }
  return lines;
}

test('agent commands select, inspect, diagnose, and safely remove the QA skill while preserving the default', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-agent-cli-direct-'));
  const originalCwd = process.cwd();
  const originalExitCode = process.exitCode;
  try {
    process.chdir(root);
    const oldInstall = await cli(['agent', 'install', '--runtime', 'copilot', '--scope', 'project']);
    assert.match(oldInstall.join('\n'), /Installed copilot skill/);
    const oldPath = path.join(root, '.github/skills/umb-ui-testing/SKILL.md');
    assert.equal(await readFile(oldPath, 'utf8'), CODEX_SKILL);

    const dryRun = await cli(['agent', 'install', '--runtime', 'copilot', '--scope', 'project', '--skill', 'umb-qa-workflow', '--dry-run']);
    assert.match(dryRun.join('\n'), /Would install copilot umb-qa-workflow skill/);
    const qaPath = path.join(root, '.github/skills/umb-qa-workflow/SKILL.md');
    assert.equal((await inspectAgentSkill('copilot', 'project', { skill: 'umb-qa-workflow' })).status, 'absent');

    const installed = await cli(['agent', 'install', '--runtime', 'copilot', '--scope', 'project', '--skill', 'umb-qa-workflow']);
    assert.match(installed.join('\n'), /Installed copilot umb-qa-workflow skill/);
    assert.equal(await readFile(qaPath, 'utf8'), QA_WORKFLOW_SKILL);
    const listing = await cli(['agent', 'list', '--skill', 'umb-qa-workflow']);
    assert.ok(listing.some(line => line.includes('copilot umb-qa-workflow project: installed')));
    const diagnosis = await cli(['agent', 'doctor', '--runtime', 'copilot', '--scope', 'project', '--skill', 'umb-qa-workflow', '--json']);
    const parsed = JSON.parse(diagnosis.join('\n')) as { ok: boolean; checks: Array<{ id: string; status: string }> };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.find(check => check.id === 'copilot.skill.umb-qa-workflow.project')?.status, 'ok');
    const dryUninstall = await cli(['agent', 'uninstall', '--runtime', 'copilot', '--scope', 'project', '--skill', 'umb-qa-workflow', '--dry-run']);
    assert.match(dryUninstall.join('\n'), /Would uninstall copilot umb-qa-workflow skill/);
    assert.equal(await readFile(oldPath, 'utf8'), CODEX_SKILL);
    const uninstalled = await cli(['agent', 'uninstall', '--runtime', 'copilot', '--scope', 'project', '--skill', 'umb-qa-workflow']);
    assert.match(uninstalled.join('\n'), /Uninstalled copilot umb-qa-workflow skill/);
    assert.equal((await inspectAgentSkill('copilot', 'project', { skill: 'umb-qa-workflow' })).status, 'absent');
    assert.equal(await readFile(oldPath, 'utf8'), CODEX_SKILL);
  } finally {
    process.chdir(originalCwd);
    process.exitCode = originalExitCode;
    await rm(root, { recursive: true, force: true });
  }
});

test('Claude Code CLI manages both skills in the project without writing MCP settings', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-agent-claude-cli-'));
  const priorCwd = process.cwd();
  const priorExit = process.exitCode;
  try {
    process.chdir(root);
    for (const [skill, shared] of [
      ['umb-ui-testing', CODEX_SKILL],
      ['umb-qa-workflow', QA_WORKFLOW_SKILL],
    ] as const) {
      const flags = ['--runtime', 'claude', '--scope', 'project', '--skill', skill];
      const target = path.join(root, '.claude', 'skills', skill, 'SKILL.md');
      assert.match((await cli(['agent', 'install', ...flags, '--dry-run'])).join('\n'), /Would install claude/);
      await assert.rejects(readFile(target), { code: 'ENOENT' });
      assert.match((await cli(['agent', 'install', ...flags])).join('\n'), /Installed claude/);
      const installed = await readFile(target, 'utf8');
      assert.ok(installed.startsWith(`---\nname: ${skill}\n`));
      assert.match(installed, /operator answer the interactive MCP form/);
      assert.equal(installed.replace(/\n## Claude Code\n\n[^\n]+\n/, ''), shared);
      if (skill === 'umb-qa-workflow') assert.match(installed, /Skill tool in the current session, not a subagent/);
      const listing = await cli(['agent', 'list', '--skill', skill]);
      assert.ok(listing.some(line => line.startsWith('claude ') && line.includes('project: installed') && line.includes(target)));
      const doctor = JSON.parse((await cli(['agent', 'doctor', ...flags, '--json'])).join('\n')) as {
        ok: boolean; checks: { id: string; status: string }[];
      };
      assert.equal(doctor.ok, true);
      assert.equal(doctor.checks.find(check => check.id === 'claude.host-recognition')?.status, 'not-tested');
      assert.match((await cli(['agent', 'uninstall', ...flags])).join('\n'), /Uninstalled claude/);
      await assert.rejects(readFile(target), { code: 'ENOENT' });
    }
    await assert.rejects(readFile(path.join(root, '.mcp.json')), { code: 'ENOENT' });
    await assert.rejects(readFile(path.join(root, '.claude', 'settings.json')), { code: 'ENOENT' });
  } finally {
    process.chdir(priorCwd);
    process.exitCode = priorExit;
    await rm(root, { recursive: true, force: true });
  }
});
