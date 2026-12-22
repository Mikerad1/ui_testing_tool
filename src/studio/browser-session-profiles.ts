import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir, open, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

export type StudioBrowserProfileProject = { id: string; root: string };
export type StudioBrowserProfileLease = { userDataDir: string; token: symbol; release: () => Promise<void> };

const ENABLED_MARKER = 'UMB_STUDIO_BROWSER_SESSION_PROFILE_V1\n';
const execFileAsync = promisify(execFile);
const WINDOWS_PRIVATE_ACL_CHECK = [
  '$targets = @(); $targetCount = 0',
  "if (-not [int]::TryParse($env:UMB_STUDIO_PROFILE_ACL_COUNT, [ref]$targetCount) -or $targetCount -lt 1) { [Console]::Out.Write('acl-target-missing'); exit }",
  'for ($index = 0; $index -lt $targetCount; $index++) { $target = [System.Environment]::GetEnvironmentVariable("UMB_STUDIO_PROFILE_ACL_$index"); if ([string]::IsNullOrEmpty($target)) { [Console]::Out.Write(\'acl-target-missing\'); exit }; $targets += $target }',
  'try { $userSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value } catch { [Console]::Out.Write(\'acl-identity-unavailable\'); exit }',
  "$allowed = @($userSid, 'S-1-5-18', 'S-1-5-32-544', 'S-1-3-0')",
  "$allowedOwners = @($userSid, 'S-1-5-18', 'S-1-5-32-544')",
  'foreach ($target in $targets) { try { $attributes = [System.IO.File]::GetAttributes($target); $item = if (($attributes -band [System.IO.FileAttributes]::Directory) -ne 0) { [System.IO.DirectoryInfo]::new($target) } else { [System.IO.FileInfo]::new($target) }; $acl = $item.GetAccessControl() } catch { [Console]::Out.Write(\'acl-metadata-unavailable\'); exit }; try { $ownerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value } catch { [Console]::Out.Write(\'acl-owner-unavailable\'); exit }; if ($allowedOwners -notcontains $ownerSid) { [Console]::Out.Write(\'acl-owner-mismatch\'); exit }; try { $rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) } catch { [Console]::Out.Write(\'acl-rules-unavailable\'); exit }; foreach ($rule in $rules) { if ($rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow) { $sid = $rule.IdentityReference.Value; if ($allowed -notcontains $sid) { [Console]::Out.Write(\'acl-unexpected-allow\'); exit } } } }',
  "[Console]::Out.Write('private')",
].join('; ');
const WINDOWS_ACL_FAILURE_CATEGORIES = new Set([
  'acl-target-missing', 'acl-identity-unavailable', 'acl-metadata-unavailable',
  'acl-owner-unavailable', 'acl-owner-mismatch', 'acl-rules-unavailable',
  'acl-unexpected-allow', 'acl-check-failed', 'acl-timeout', 'acl-process-unavailable',
]);
const windowsAclEnvironment = (targets: string[]): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  // Keep powershell.exe (5.1) on its trusted system module tree. A parent
  // PowerShell 7 process can pass paths to incompatible modules.
  for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) throw new Error('The Windows system module path is unavailable.');
  env.PSModulePath = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
  env.UMB_STUDIO_PROFILE_ACL_COUNT = String(targets.length);
  targets.forEach((target, index) => { env[`UMB_STUDIO_PROFILE_ACL_${index}`] = target; });
  return env;
};

/** Local, opt-in Chromium profiles for Studio's dedicated operator browser. */
export class StudioBrowserSessionProfiles {
  private readonly dataDirectory: string;
  private readonly active = new Map<string, symbol>();
  private readonly queues = new Map<string, Promise<void>>();

  constructor(dataDirectory = process.env.UMB_DESKTOP_DATA || path.join(os.homedir(), '.umb')) {
    this.dataDirectory = path.resolve(dataDirectory);
  }

  async isRemembered(project: StudioBrowserProfileProject): Promise<boolean> {
    const paths = await this.paths(project, false);
    return paths ? this.markerExists(paths.profileDirectory) : false;
  }

  async remember(project: StudioBrowserProfileProject): Promise<void> {
    const paths = await this.paths(project, true);
    if (!paths) throw new Error('The Studio browser profile directory is unavailable.');
    await this.serialized(paths.key, () => this.withOperation(paths, async () => {
      if (await this.markerExists(paths.profileDirectory)) return;
      if (await this.fileLockActive(path.join(paths.profileDirectory, '.studio-session.lock'))) {
        throw new Error('The saved Studio browser session is active in another Studio window.');
      }
      await this.ensurePrivateDirectory(paths.profileDirectory);
      const marker = path.join(paths.profileDirectory, '.umb-studio-profile-enabled');
      try { await writeFile(marker, ENABLED_MARKER, { flag: 'wx', mode: 0o600 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        await this.validateMarker(marker);
      }
      if (process.platform !== 'win32') {
        await chmod(marker, 0o600);
        if (((await lstat(marker)).mode & 0o777) !== 0o600) throw new Error('The Studio browser setting is not private.');
      } else await this.assertWindowsPrivatePath(marker);
    }));
  }

  async acquire(project: StudioBrowserProfileProject): Promise<StudioBrowserProfileLease | undefined> {
    const paths = await this.paths(project, false);
    if (!paths) return undefined;
    return this.serialized(paths.key, () => this.withOperation(paths, async () => {
      if (!await this.markerExists(paths.profileDirectory)) return undefined;
      if (this.active.has(paths.key)) throw new Error('The saved Studio browser session is already open in another Studio window.');
      await this.ensurePrivateDirectory(paths.profileDirectory);
      const lease = Symbol('studio-browser-profile');
      const releaseFile = await this.acquireFileLock(path.join(paths.profileDirectory, '.studio-session.lock'));
      this.active.set(paths.key, lease);
      let released = false;
      return {
        userDataDir: paths.profileDirectory,
        token: lease,
        release: async () => {
          if (released) return;
          released = true;
          if (this.active.get(paths.key) === lease) this.active.delete(paths.key);
          await releaseFile();
        },
      };
    }));
  }

  /** Close the owning browser and remove its Chromium profile as one serialized operation. */
  async forget(project: StudioBrowserProfileProject, expectedLease: StudioBrowserProfileLease | undefined, closeOwner: () => Promise<void>): Promise<void> {
    const paths = await this.paths(project, false);
    if (!paths) { await closeOwner(); return; }
    await this.serialized(paths.key, () => this.withOperation(paths, async () => {
      const activeLease = this.active.get(paths.key);
      const ownsActiveLease = Boolean(expectedLease && activeLease === expectedLease.token);
      if (activeLease && !ownsActiveLease) throw new Error('The saved Studio browser session is active in another Studio window.');
      await closeOwner();
      if (this.active.has(paths.key)) throw new Error('The saved Studio browser session is still open.');
      await this.markerExists(paths.profileDirectory);
      const info = await lstat(paths.profileDirectory).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error));
      if (!info) return;
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('The saved Studio browser profile path is unsafe.');
      if (path.dirname(await realpath(paths.profileDirectory)) !== paths.profilesDirectory) throw new Error('The saved Studio browser profile path is unsafe.');
      if (await this.fileLockActive(path.join(paths.profileDirectory, '.studio-session.lock'))) throw new Error('The saved Studio browser session is still open.');
      await rm(paths.profileDirectory, { recursive: true, force: true });
    }));
  }

  private async withOperation<T>(paths: { key: string; profilesDirectory: string }, action: () => Promise<T>): Promise<T> {
    const release = await this.acquireFileLock(path.join(paths.profilesDirectory, `.${paths.key}.operation.lock`));
    try { return await action(); }
    finally { await release(); }
  }

  private async acquireFileLock(lockPath: string): Promise<() => Promise<void>> {
    for (let attempt = 0; attempt < 2; attempt++) {
      let handle: Awaited<ReturnType<typeof open>> | undefined;
      const contents = `${process.pid}\n${randomUUID()}\n`;
      try {
        handle = await open(lockPath, 'wx', 0o600);
        await handle.writeFile(contents, 'utf8');
        if (process.platform !== 'win32') {
          await handle.chmod(0o600);
          if (((await handle.stat()).mode & 0o777) !== 0o600) throw new Error('The Studio browser lock is not private.');
        } else await this.assertWindowsPrivatePath(lockPath);
        let released = false;
        return async () => {
          if (released) return;
          released = true;
          await handle?.close();
          const current = await readFile(lockPath, 'utf8').catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error));
          if (current === contents) await unlink(lockPath).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
        };
      } catch (error) {
        await handle?.close().catch(() => {});
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          if (handle) await unlink(lockPath).catch(() => {});
          throw error;
        }
        if (await this.fileLockActive(lockPath)) throw new Error('The saved Studio browser session is active in another Studio window.');
      }
    }
    throw new Error('The saved Studio browser session is busy.');
  }

  private async fileLockActive(lockPath: string): Promise<boolean> {
    const info = await lstat(lockPath).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error));
    if (!info) return false;
    if (info.isSymbolicLink() || !info.isFile()) throw new Error('The Studio browser lock path is unsafe.');
    if (process.platform !== 'win32' && (info.mode & 0o777) !== 0o600) throw new Error('The Studio browser lock is not private.');
    if (process.platform === 'win32') await this.assertWindowsPrivatePath(lockPath);
    const text = await readFile(lockPath, 'utf8');
    const pid = Number(text.split('\n', 1)[0]);
    if (!Number.isSafeInteger(pid) || pid < 1) return true;
    try { process.kill(pid, 0); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return true;
      await unlink(lockPath).catch((removeError: NodeJS.ErrnoException) => { if (removeError.code !== 'ENOENT') throw removeError; });
      return false;
    }
  }

  private async paths(project: StudioBrowserProfileProject, create: boolean): Promise<{ key: string; profilesDirectory: string; profileDirectory: string } | undefined> {
    const projectRoot = await realpath(project.root);
    const key = createHash('sha256').update(`${project.id}\0${projectRoot}`).digest('hex');
    if (create) await mkdir(this.dataDirectory, { recursive: true, mode: 0o700 });
    const dataInfo = await lstat(this.dataDirectory).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error));
    if (!dataInfo) return undefined;
    if (dataInfo.isSymbolicLink() || !dataInfo.isDirectory()) throw new Error('The Studio app-data directory is unsafe.');
    const dataRoot = await realpath(this.dataDirectory);
    await this.assertWindowsPrivatePaths([dataRoot]);
    const profilesDirectory = path.join(dataRoot, 'studio-browser-sessions');
    if (create) await this.ensurePrivateDirectory(profilesDirectory);
    else {
      const info = await lstat(profilesDirectory).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error));
      if (!info) return undefined;
      if (info.isSymbolicLink() || !info.isDirectory() || await realpath(profilesDirectory) !== profilesDirectory) throw new Error('The Studio browser profile root is unsafe.');
      if (process.platform !== 'win32' && (info.mode & 0o777) !== 0o700) throw new Error('The Studio browser profile root is not private.');
      await this.assertWindowsPrivatePaths([profilesDirectory]);
    }
    return { key, profilesDirectory, profileDirectory: path.join(profilesDirectory, key) };
  }

  private async markerExists(profileDirectory: string): Promise<boolean> {
    const directory = await lstat(profileDirectory).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error));
    if (!directory) return false;
    if (directory.isSymbolicLink() || !directory.isDirectory() || await realpath(profileDirectory) !== profileDirectory) throw new Error('The saved Studio browser profile path is unsafe.');
    if (process.platform !== 'win32' && (directory.mode & 0o777) !== 0o700) throw new Error('The saved Studio browser profile is not private.');
    const marker = path.join(profileDirectory, '.umb-studio-profile-enabled');
    const file = await lstat(marker).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error));
    if (!file) {
      await this.assertWindowsPrivatePaths([profileDirectory]);
      return false;
    }
    await this.validateMarker(marker, file);
    if (process.platform !== 'win32' && (file.mode & 0o777) !== 0o600) throw new Error('The Studio browser setting is not private.');
    await this.assertWindowsPrivatePaths([profileDirectory, marker]);
    return true;
  }

  private async validateMarker(marker: string, info?: Awaited<ReturnType<typeof lstat>>): Promise<void> {
    const file = info ?? await lstat(marker);
    if (file.isSymbolicLink() || !file.isFile() || await readFile(marker, 'utf8') !== ENABLED_MARKER) throw new Error('The Studio browser setting is invalid.');
  }

  private async ensurePrivateDirectory(directory: string): Promise<void> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (info.isSymbolicLink() || !info.isDirectory() || await realpath(directory) !== directory) throw new Error('The Studio browser profile directory is unsafe.');
    if (process.platform !== 'win32') {
      await chmod(directory, 0o700);
      if (((await lstat(directory)).mode & 0o777) !== 0o700) throw new Error('The Studio browser profile directory is not private.');
    } else await this.assertWindowsPrivatePaths([directory]);
  }

  private async assertWindowsPrivatePath(target: string): Promise<void> {
    await this.assertWindowsPrivatePaths([target]);
  }

  private async assertWindowsPrivatePaths(targets: string[]): Promise<void> {
    if (process.platform !== 'win32' || targets.length === 0) return;
    let result: string;
    try {
      const { stdout } = await execFileAsync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_PRIVATE_ACL_CHECK], {
        env: windowsAclEnvironment([...new Set(targets)]),
        timeout: 30000,
        windowsHide: true,
      });
      result = stdout.trim();
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string; stdout?: string };
      const marker = failure.stdout?.trim();
      result = marker && WINDOWS_ACL_FAILURE_CATEGORIES.has(marker) ? marker
        : failure.killed || failure.signal ? 'acl-timeout'
          : failure.code === 'ENOENT' || failure.code === 'EACCES' ? 'acl-process-unavailable'
            : 'acl-check-failed';
    }
    if (result !== 'private') {
      const category = WINDOWS_ACL_FAILURE_CATEGORIES.has(result) ? result : 'acl-check-failed';
      throw new Error(`The Studio browser storage is not private or could not be verified (${category}).`);
    }
  }

  private async serialized<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => current);
    this.queues.set(key, tail);
    await previous;
    try { return await action(); }
    finally {
      release();
      if (this.queues.get(key) === tail) this.queues.delete(key);
    }
  }
}
