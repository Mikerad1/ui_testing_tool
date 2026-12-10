import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,rm,symlink,utimes,writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { BrowserController } from '../src/browser/controller.js';
import { screenshotProjectFolder, screenshotTicketFolder } from '../src/browser/screenshot-scope.js';
import type {Config} from '../src/config/config.js';

test('screenshot identities are canonical, bounded, and not caller-provided paths',()=>{
  assert.equal(screenshotTicketFolder('qa-12'),'QA-12');
  assert.equal(screenshotTicketFolder('Example/Web.App#12'),'github~example~web.app~12');
  assert.equal(screenshotTicketFolder('ado:12'),'azure~12');
  assert.notEqual(screenshotProjectFolder('Store'),screenshotProjectFolder('store'));
  for(const invalid of ['../secret','owner/../file#1','owner/..#1','QA-01','ado:2147483648','https://github.com/o/r/issues/1','o/r#1/']) {
    assert.equal(screenshotTicketFolder(invalid),undefined,invalid);
  }
});

test('ticket screenshots separate duplicate names by project and ticket and retain across all scopes',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'umb-ticket-shot-'));
  const outside=await mkdtemp(path.join(os.tmpdir(),'umb-ticket-outside-'));
  const artifacts={directory:'./artifacts',max_file_bytes:1000,max_total_bytes:1000,max_count:4,max_age_days:30};
  const make=(id:string)=>{
    const browser=new BrowserController({project:{id,base_url:'http://127.0.0.1:3000'},browser:{allowed_origins:[]},artifacts} as Config,root);
    browser.page={screenshot:async({path:file}:{path:string})=>{await writeFile(file,'fixture image');}} as any;
    return browser;
  };
  try {
    const first=make('shop'),second=make('shop-admin');
    const legacy=await first.takeScreenshot(false,'legacy.png');
    const a=await first.takeScreenshot(false,'evidence.png','QA-101');
    const b=await first.takeScreenshot(false,'evidence.png','QA-102');
    const c=await second.takeScreenshot(false,'evidence.png','QA-101');
    assert.match(a.artifactPath,/\/project-shop--[a-f0-9]{12}\/QA-101\/evidence\.png$/);
    assert.match(b.artifactPath,/\/QA-102\/evidence\.png$/);
    assert.match(c.artifactPath,/\/project-shop-admin--[a-f0-9]{12}\/QA-101\/evidence\.png$/);
    await assert.rejects(first.takeScreenshot(false,'evidence.png','qa-101'));
    await assert.rejects(first.takeScreenshot(false,'bad.png','../outside'),/Invalid screenshot ticket/);
    for(const v of [legacy,a,b,c])assert.equal(await readFile(path.join(root,v.artifactPath),'utf8'),'fixture image');
    await utimes(path.join(root,legacy.artifactPath),new Date(0),new Date(0));
    if(process.platform!=='win32'){
      const file=path.join(outside,'external.png');
      await writeFile(file,'untouched');
      const leaf=path.join(root,'artifacts','.umb-managed',screenshotProjectFolder('shop'),'QA-999');
      await mkdir(path.dirname(leaf),{recursive:true});
      await symlink(outside,leaf,'dir');
      await assert.rejects(first.takeScreenshot(false,'external.png','QA-999'),/unsafe/);
      assert.equal(await readFile(file,'utf8'),'untouched');
    }
    const d=await first.takeScreenshot(false,'evidence.png','Example/Web#5');
    await assert.rejects(readFile(path.join(root,legacy.artifactPath)));
    for(const v of [a,b,c,d])assert.equal(await readFile(path.join(root,v.artifactPath),'utf8'),'fixture image');
  } finally {await rm(root,{recursive:true,force:true});await rm(outside,{recursive:true,force:true});}
});
