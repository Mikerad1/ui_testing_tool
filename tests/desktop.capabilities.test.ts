import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file: string) => readFile(path.join(root, file), 'utf8');

test('desktop grants its native command to the launcher and loopback Studio', async () => {
  const build = await read('src-tauri/build.rs');
  const launcher = JSON.parse(await read('src-tauri/capabilities/desktop.json'));
  const studio = JSON.parse(await read('src-tauri/capabilities/studio.json'));

  assert.match(build, /AppManifest::new\(\)\.commands\(&\["desktop_call"\]\)/);
  assert.deepEqual(launcher.windows, ['main']);
  assert.equal(launcher.remote, undefined);
  assert.deepEqual(launcher.permissions, ['allow-desktop-call']);
  assert.deepEqual(studio.windows, ['studio']);
  assert.equal(studio.local, false);
  assert.deepEqual(studio.permissions, ['allow-desktop-call']);
  assert.deepEqual(studio.remote.urls, [
    'http://127.0.0.1:*/*',
    'http://localhost:*/*',
    'http://[\\:\\:1]:*/*',
  ]);
});
