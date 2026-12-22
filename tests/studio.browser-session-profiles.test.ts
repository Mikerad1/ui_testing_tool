import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StudioBrowserSessionProfiles } from '../src/studio/browser-session-profiles.js';
import { assertPrivateProfilePath, grantBroadProfileAccess, securePrivateProfileTestRoot } from './studio-browser-profile-privacy.js';

const privateTestRoot=process.platform==='win32'?os.homedir():os.tmpdir();

test('Studio browser profile opt-in is private, per-project, and serialized with forget', {timeout:30000}, async()=>{
  const temporary=await mkdtemp(path.join(privateTestRoot,'umb-browser-profile-manager-'));
  try{
    await securePrivateProfileTestRoot(temporary);
    const dataDirectory=path.join(temporary,'app-data'),projectRoot=path.join(temporary,'project-one'),otherProjectRoot=path.join(temporary,'project-two');
    await mkdir(projectRoot);await mkdir(otherProjectRoot);
    const profiles=new StudioBrowserSessionProfiles(dataDirectory),one={id:'profile-one',root:projectRoot},two={id:'profile-two',root:otherProjectRoot};
    assert.equal(await profiles.isRemembered(one),false);
    await assert.rejects(lstat(path.join(dataDirectory,'studio-browser-sessions')),{code:'ENOENT'},'checking the default does not create profile storage');
    await profiles.remember(one);
    assert.equal(await profiles.isRemembered(one),true);
    assert.equal(await profiles.isRemembered(two),false);
    const profileRoot=path.join(await realpath(dataDirectory),'studio-browser-sessions'),projectDirectories=await readdir(profileRoot);assert.equal(projectDirectories.length,1);
    const profileDirectory=path.join(profileRoot,projectDirectories[0]!);
    await assertPrivateProfilePath(profileRoot,0o700);
    await assertPrivateProfilePath(profileDirectory,0o700);
    await assertPrivateProfilePath(path.join(profileDirectory,'.umb-studio-profile-enabled'),0o600);
    const lease=await profiles.acquire(one);assert.ok(lease);assert.equal(lease.userDataDir,profileDirectory);
    await assert.rejects(profiles.acquire(one),/already open in another Studio window/);
    const otherManager=new StudioBrowserSessionProfiles(dataDirectory);
    await assert.rejects(otherManager.acquire(one),/active in another Studio window/,'a separate UMB process cannot open the same Chromium profile');
    await assert.rejects(otherManager.forget(one,undefined,async()=>{}));
    assert.equal(await otherManager.isRemembered(one),true,'a blocked forget leaves the remembered profile in place');
    await profiles.remember(two);
    const otherLease=await profiles.acquire(two);assert.ok(otherLease);assert.notEqual(otherLease.userDataDir,lease.userDataDir,'profiles do not cross project roots');
    await otherLease.release();
    let unblockClose!:()=>void,closeEntered!:()=>void;
    const closeGate=new Promise<void>(resolve=>{unblockClose=resolve;}),closeStarted=new Promise<void>(resolve=>{closeEntered=resolve;});
    const forgetting=profiles.forget(one,lease,async()=>{closeEntered();await closeGate;await lease.release();});
    await closeStarted;
    let acquireCompleted=false;
    const startDuringForget=profiles.acquire(one).then(value=>{acquireCompleted=true;return value;});
    await new Promise(resolve=>setTimeout(resolve,15));assert.equal(acquireCompleted,false,'a new browser cannot acquire the profile while forget is closing it');
    unblockClose();await forgetting;
    assert.equal(await profiles.isRemembered(one),false);
    assert.equal(await profiles.acquire(one),undefined,'a start queued behind forget uses the temporary-context path');
    assert.equal(await startDuringForget,undefined);
    assert.equal(await profiles.isRemembered(two),true,'forget removes only the selected project profile');
  }finally{await rm(temporary,{recursive:true,force:true});}
});

test('Studio refuses symlinked or broadly accessible saved browser profile directories', {timeout:30000}, async()=>{
  const temporary=await mkdtemp(path.join(privateTestRoot,'umb-browser-profile-permissions-'));
  try{
    await securePrivateProfileTestRoot(temporary);
    const projectRoot=path.join(temporary,'project');await mkdir(projectRoot);
    const profiles=new StudioBrowserSessionProfiles(path.join(temporary,'app-data')),project={id:'profile',root:projectRoot};
    await profiles.remember(project);const root=path.join(temporary,'app-data','studio-browser-sessions'),entry=(await readdir(root))[0]!;
    const directory=path.join(root,entry);
    if(process.platform==='win32')await grantBroadProfileAccess(directory);
    else await chmod(directory,0o755);
    const reopenedProfiles=new StudioBrowserSessionProfiles(path.join(temporary,'app-data'));
    await assert.rejects(reopenedProfiles.isRemembered(project),/not private|could not be verified/i);
    await rm(directory,{recursive:true,force:true});
    const outside=path.join(temporary,'outside-profile');await mkdir(outside);await symlink(outside,directory,process.platform==='win32'?'junction':undefined);
    await assert.rejects(profiles.isRemembered(project),/unsafe/);
  }finally{await rm(temporary,{recursive:true,force:true});}
});

test('Studio rechecks Windows profile ACLs after widening and same-path recreation', {timeout:30000,skip:process.platform!=='win32'}, async()=>{
  const temporary=await mkdtemp(path.join(privateTestRoot,'umb-browser-profile-acl-recheck-'));
  try{
    await securePrivateProfileTestRoot(temporary);
    const projectRoot=path.join(temporary,'project');await mkdir(projectRoot);
    const profiles=new StudioBrowserSessionProfiles(path.join(temporary,'app-data')),project={id:'acl-recheck',root:projectRoot};
    await profiles.remember(project);
    const profileRoot=path.join(temporary,'app-data','studio-browser-sessions'),entry=(await readdir(profileRoot))[0]!,directory=path.join(profileRoot,entry);
    await grantBroadProfileAccess(directory);
    await assert.rejects(profiles.isRemembered(project),/not private|could not be verified/i,'the same manager detects ACL widening after an earlier successful check');
    await rm(directory,{recursive:true,force:true});
    await mkdir(directory);
    await grantBroadProfileAccess(directory);
    await assert.rejects(profiles.isRemembered(project),/not private|could not be verified/i,'a recreated directory at the same path is checked again');
  }finally{await rm(temporary,{recursive:true,force:true});}
});
