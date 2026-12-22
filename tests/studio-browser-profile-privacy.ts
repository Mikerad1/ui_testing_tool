import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const WINDOWS_PRIVATE_ACL_CHECK = [
  "$ErrorActionPreference = 'Stop'",
  '$target = $env:UMB_STUDIO_PROFILE_PRIVACY_TEST_PATH',
  "if ([string]::IsNullOrEmpty($target)) { throw 'Missing profile path.' }",
  '$item = [System.IO.DirectoryInfo]::new($target)',
  '$acl = $item.GetAccessControl()',
  '$userSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  '$ownerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value',
  "$allowedOwners = @($userSid, 'S-1-5-18', 'S-1-5-32-544')",
  "if ($allowedOwners -notcontains $ownerSid) { throw 'Profile path owner is not a trusted principal.' }",
  "$allowed = @($userSid, 'S-1-5-18', 'S-1-5-32-544', 'S-1-3-0')",
  'foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) { if ($rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow) { $sid = $rule.IdentityReference.Value; if ($allowed -notcontains $sid) { throw \'Profile path grants access to another principal.\' } } }',
  "[Console]::Out.Write('private')",
].join('; ');
const windowsAclEnvironment = (target: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  // Keep powershell.exe (5.1) on its trusted system module tree. A parent
  // PowerShell 7 process can pass paths to incompatible modules.
  for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (systemRoot) env.PSModulePath = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
  env.UMB_STUDIO_PROFILE_PRIVACY_TEST_PATH = target;
  return env;
};

export async function assertPrivateProfilePath(target: string, posixMode: number): Promise<void> {
  const info = await lstat(target);
  if (process.platform === 'win32') {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_PRIVATE_ACL_CHECK], {
      env: windowsAclEnvironment(target),
      timeout: 30000,
      windowsHide: true,
      encoding: 'utf8',
    });
    assert.equal(stdout, 'private', 'Windows path ACL is restricted to the current user and trusted system principals');
    return;
  }
  assert.equal(info.mode & 0o777, posixMode);
}

export async function grantBroadProfileAccess(target: string): Promise<void> {
  assert.equal(process.platform, 'win32');
  await execFileAsync('icacls.exe', [target, '/grant', '*S-1-1-0:(F)'], { timeout: 10000, windowsHide: true, encoding: 'utf8' });
}

export async function securePrivateProfileTestRoot(target: string): Promise<void> {
  if (process.platform !== 'win32') return;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$target = $env:UMB_STUDIO_PROFILE_PRIVACY_TEST_PATH',
    "if ([string]::IsNullOrEmpty($target)) { throw 'Missing profile path.' }",
    '$directory = [System.IO.DirectoryInfo]::new($target)',
    '$acl = $directory.GetAccessControl()',
    '$userSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$acl.SetAccessRuleProtection($true, $false)',
    '$acl.SetOwner($userSid)',
    'foreach ($rule in @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))) { [void]$acl.RemoveAccessRuleSpecific($rule) }',
    '$inheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit',
    '$propagation = [System.Security.AccessControl.PropagationFlags]::None',
    "foreach ($sid in @($userSid.Value, 'S-1-5-18', 'S-1-5-32-544', 'S-1-3-0')) { $identity = [System.Security.Principal.SecurityIdentifier]::new($sid); $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($identity, [System.Security.AccessControl.FileSystemRights]::FullControl, $inheritance, $propagation, [System.Security.AccessControl.AccessControlType]::Allow); [void]$acl.AddAccessRule($rule) }",
    '$directory.SetAccessControl($acl)',
    "[Console]::Out.Write('private')",
  ].join('; ');
  const { stdout } = await execFileAsync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    env: windowsAclEnvironment(target),
    timeout: 30000,
    windowsHide: true,
    encoding: 'utf8',
  });
  assert.equal(stdout, 'private', 'Windows temporary test root has only the current user and trusted system ACLs');
}
