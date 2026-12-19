import { createHash, randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const repository = 'Mikerad1/ui_testing_tool';
const assetName = () => process.platform === 'win32' ? 'umb-desktop-windows-x64.exe' : process.platform === 'linux' ? 'umb-desktop-linux-x64.AppImage' : undefined;
const versionParts = (value: string) => /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value)?.slice(1).map(Number);
function newer(latest: string, current: string) {
  const a = versionParts(latest), b = versionParts(current);
  if (!a || !b) throw Error('Unsupported release version.');
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return false;
}
export type DesktopRelease = { version: string; asset: string; checksum: string; name: string };
export async function latest(current: string): Promise<DesktopRelease | undefined> {
  const name = assetName();
  if (process.arch !== 'x64' || !name) throw Error('Desktop updates support Windows and Linux x64.');
  const response = await fetch(`https://api.github.com/repos/${repository}/releases/latest`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'umb-desktop' }, signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw Error(`Release check failed (${response.status}).`);
  const release = await response.json() as { draft: boolean; prerelease: boolean; tag_name: string; assets: { name: string; browser_download_url: string }[] };
  if (release.draft || release.prerelease || !newer(release.tag_name, current)) return undefined;
  const asset = release.assets.find(item => item.name === name);
  const checksum = release.assets.find(item => item.name === `${name}.sha256`);
  if (!asset || !checksum) throw Error('The release does not contain the desktop package and checksum.');
  for (const item of [asset, checksum]) {
    const url = new URL(item.browser_download_url);
    if (url.origin !== 'https://github.com' || !url.pathname.startsWith(`/${repository}/releases/download/`)) throw Error('Unexpected release asset location.');
  }
  return { version: release.tag_name.replace(/^v/, ''), asset: asset.browser_download_url, checksum: checksum.browser_download_url, name };
}
export async function download(release: DesktopRelease, tempRoot: string, progress: (value: string) => void) {
  const directory = await fs.mkdtemp(path.join(tempRoot, 'umb-desktop-update-'));
  const destination = path.join(directory, release.name);
  try {
    const check = await fetch(release.checksum, { signal: AbortSignal.timeout(30000) });
    if (!check.ok) throw Error('Could not download the release checksum.');
    const match = /^([a-fA-F0-9]{64})\s+\*?([^\s]+)$/.exec((await check.text()).trim());
    if (!match || match[2] !== release.name) throw Error('Invalid release checksum.');
    const response = await fetch(release.asset, { signal: AbortSignal.timeout(15 * 60 * 1000) });
    if (!response.ok || !response.body) throw Error('Could not download the desktop package.');
    const hash = createHash('sha256'); let size = 0;
    const stream = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream);
    stream.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 2_000_000_000) stream.destroy(Error('Release package is too large.'));
      else { hash.update(chunk); progress(`Downloaded ${Math.floor(size / 1048576)} MB`); }
    });
    await pipeline(stream, createWriteStream(destination, { flags: 'wx', mode: 0o700 }));
    if (!size || hash.digest('hex') !== match[1]!.toLowerCase()) throw Error('Release checksum did not match.');
    return destination;
  } catch (error) { await fs.unlink(destination).catch(() => {}); await fs.rmdir(directory).catch(() => {}); throw error; }
}
export async function replaceAppImage(downloaded: string, target: string) {
  if (!target || !path.isAbsolute(target)) throw Error('Run the installed AppImage to update it.');
  const actual = await fs.realpath(target);
  if (!(await fs.stat(actual)).isFile()) throw Error('The AppImage path is not a file.');
  await fs.access(actual, constants.W_OK);
  const staged = `${actual}.update-${randomUUID()}`;
  try { await fs.copyFile(downloaded, staged, constants.COPYFILE_EXCL); await fs.chmod(staged, 0o755); await fs.rename(staged, actual); }
  finally { await fs.unlink(staged).catch(() => {}); }
}
