#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opts = {};
for (let i = 0; i < args.length; i += 2) {
  if (!['--platform', '--node-runtime', '--memory-sidecar', '--output'].includes(args[i]) || !args[i + 1]) {
    throw new Error('Usage: npm run desktop:package -- --platform windows|linux --node-runtime <dir> --memory-sidecar <dir> --output <dir>');
  }
  opts[args[i].slice(2)] = args[i + 1];
}
const platform = process.platform === 'win32' ? 'windows' : process.platform === 'linux' ? 'linux' : undefined;
if (!platform || opts.platform !== platform || process.arch !== 'x64' || !opts['node-runtime'] || !opts['memory-sidecar'] || !opts.output) {
  throw new Error('Desktop packaging requires a matching Windows or Linux x64 host and all package options.');
}
if (!process.env.npm_execpath) throw new Error('Run this script through npm run desktop:package.');
const sqlite = path.join(root, 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node');
await readFile(sqlite);
const temp = await mkdtemp(path.join(os.tmpdir(), 'umb-desktop-'));
const deps = path.join(temp, 'dependencies');
const bundle = path.join(temp, 'bundle');
const artifacts = path.join(temp, 'artifacts');
const run = (args, env = process.env) => {
  const result = spawnSync(process.execPath, args, { cwd: root, env, stdio: 'inherit' });
  if (result.error || result.status !== 0) throw result.error || new Error(`Packaging command failed with exit code ${result.status}.`);
};
try {
  await mkdir(deps);
  for (const file of ['package.json', 'package-lock.json']) await copyFile(path.join(root, file), path.join(deps, file));
  run([process.env.npm_execpath, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', deps]);
  const stagedSqlite = path.join(deps, 'node_modules', 'better-sqlite3', 'build', 'Release');
  await mkdir(stagedSqlite, { recursive: true });
  await copyFile(sqlite, path.join(stagedSqlite, 'better_sqlite3.node'));
  run(['scripts/package-release.mjs', '--platform', platform, '--node-runtime', path.resolve(opts['node-runtime']),
    '--memory-sidecar', path.resolve(opts['memory-sidecar']), '--output', bundle, '--node-modules', path.join(deps, 'node_modules')]);
  const packageVersion = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).version;
  const config = JSON.stringify({ version: packageVersion, bundle: { resources: { [bundle + path.sep]: 'umb/' } } });
  run(['node_modules/@tauri-apps/cli/tauri.js', 'build', '--config', config, '--bundles', platform === 'windows' ? 'nsis' : 'appimage'],
    { ...process.env, CARGO_TARGET_DIR: artifacts });
  const packageDir = path.join(artifacts, 'release', 'bundle', platform === 'windows' ? 'nsis' : 'appimage');
  const extension = platform === 'windows' ? '.exe' : '.AppImage';
  const candidates = (await readdir(packageDir)).filter(file => file.endsWith(extension));
  if (candidates.length !== 1) throw new Error('Expected exactly one Tauri desktop package.');
  const artifact = path.join(packageDir, candidates[0]);
  const name = platform === 'windows' ? 'umb-desktop-windows-x64.exe' : 'umb-desktop-linux-x64.AppImage';
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(artifact)) hash.update(chunk);
  const output = path.resolve(opts.output);
  await mkdir(output, { recursive: true });
  await copyFile(artifact, path.join(output, name));
  if (platform === 'linux') await chmod(path.join(output, name), 0o755);
  await writeFile(path.join(output, `${name}.sha256`), `${hash.digest('hex')}  ${name}\n`);
  console.log(`Desktop release prepared in ${output}`);
} finally {
  if (path.dirname(temp) !== path.resolve(os.tmpdir()) || !path.basename(temp).startsWith('umb-desktop-')) throw new Error('Unsafe temporary directory.');
  await rm(temp, { recursive: true, force: true });
}
