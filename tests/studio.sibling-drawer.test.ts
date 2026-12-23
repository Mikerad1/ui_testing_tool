import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { BrowserController } from '../src/browser/controller.js';
import type { Config } from '../src/config/config.js';

test('recording separates repeated drawer buttons by a nested sibling header', {timeout:30000},async()=>{
  const drawer=(name:string, key:string)=>`<section class="drawer-group ${key}"><div class="outer-header"><div class="inner-header">${key==='finance'?`<mat-expansion-panel-header role="button" aria-expanded="true"><span>${name}</span><span aria-hidden="true">expand_more</span></mat-expansion-panel-header>`:`<h2>${name}</h2>`}</div></div><div class="drawer-content"><div><button aria-expanded="false" onclick="window.clicked='${key}'"><span>Accounting</span><span aria-hidden="true">expand_more</span></button></div></div></section>`;
  const fixture=createServer((_req,res)=>res.writeHead(200,{'content-type':'text/html'}).end(`<!doctype html><main><div class="drawers">${drawer('Finance','finance')}${drawer('Configuration','configuration')}</div><div class="indistinguishable"><div><button>Accounting</button></div><div><button>Accounting</button></div></div></main>`));
  fixture.listen(0,'127.0.0.1');await once(fixture,'listening');
  const origin='http://127.0.0.1:'+(fixture.address() as {port:number}).port;
  const browser=new BrowserController({project:{base_url:origin},browser:{headless:true,viewport:{width:1000,height:800},allowed_origins:[]}} as Config);
  try{
    await browser.start();await browser.navigate(origin,'domcontentloaded');
    await browser.startOperatorCapture(browser.activeId,true);
    for(const key of ['finance','configuration'])await browser.page.locator('.'+key+' .drawer-content button span[aria-hidden]').click();
    await browser.page.locator('.indistinguishable button').first().click();
    const {events}=await browser.stopOperatorCapture();
    const clicks=events.filter(event=>event.kind==='click');
    assert.equal(clicks.length,3);
    assert(clicks[0]?.target&&clicks[0].candidates?.length&&!clicks[0].ambiguous,'Finance Accounting should have a verified target');
    assert(clicks[1]?.target&&clicks[1].candidates?.length&&!clicks[1].ambiguous,'Configuration Accounting should have a verified target');
    assert(clicks[2]?.ambiguous&&!clicks[2]?.target,'truly indistinguishable controls cannot be guessed');
    assert.notDeepEqual(clicks[0].target,clicks[1].target);
    assert(clicks[0].target.scope?.some(scope=>scope.by==='branch_scope'&&scope.anchor==='disclosure'&&scope.value==='Finance'));
    assert(clicks[1].target.scope?.some(scope=>scope.by==='branch_scope'&&scope.anchor==='heading'&&scope.value==='Configuration'));
    await browser.page.evaluate(()=>{const root=document.querySelector('.drawers')!;root.prepend(root.lastElementChild!);});
    for(const [i,key] of ['finance','configuration'].entries()){
      const target=clicks[i]!.target!;
      assert.deepEqual(await browser.find(target),{count:1,visible:true});
      await browser.previewLocator(target);
      const cls=await browser.page.locator('style[data-umb-locator-preview]').last().getAttribute('data-umb-locator-preview');
      assert(cls);
      assert.equal(await browser.page.locator('.'+key+' .drawer-content button').evaluate((element,name)=>element.classList.contains(name),cls),true);
      await browser.act('click',target);
      assert.equal(await browser.page.evaluate(()=>(window as any).clicked),key);
    }
    await browser.page.locator('.finance .inner-header').evaluate(element=>element.append(element.firstElementChild!.cloneNode(true)));
    await assert.rejects(()=>browser.find(clicks[0]!.target!),/scope is ambiguous/);
    await assert.rejects(()=>browser.previewLocator(clicks[0]!.target!),/scope is ambiguous/);
    await assert.rejects(()=>browser.act('click',clicks[0]!.target!),/scope is ambiguous/);
    assert.equal(await browser.page.evaluate(()=>(window as any).clicked),'configuration');
  }finally{await browser.close();fixture.closeAllConnections();await new Promise<void>(resolve=>fixture.close(()=>resolve()));}
});
