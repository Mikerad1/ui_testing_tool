import { MAX_WORKFLOW_ACTION_TIMEOUT_MS } from '../workflow/timeouts.js';
import type { Browser, BrowserContext, Page, Locator, ElementHandle, Frame } from 'playwright';
import { randomUUID } from 'node:crypto';
import { mkdir, realpath, stat, readdir, unlink, lstat, link, chmod } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { safePath } from '../config/config.js';
import { screenshotProjectFolder, screenshotTicketFolder } from './screenshot-scope.js';
import { browserTypeFor } from './engine.js';
import { OperatorCapture, safeObservedRoute } from './operator-recorder.js';
import { sanitizeDiagnosticText, sanitizeDiagnosticUrl, sanitizeSourceLocation, sourceLocationFromStack, type BrowserSourceLocation } from './diagnostics.js';
import { extractFrameSnapshot, filterSnapshotElements, inferSnapshotActions, redactRawSnapshot, reliableSnapshotSelector, sanitizeSnapshotUrl, toSnapshotElement, type ExtractedSnapshotElement, type SnapshotElement, type SnapshotFilters, type SnapshotMode } from './snapshot.js';
type LocatorScope=NonNullable<import('../workflow/contract.js').WorkflowLocatorTarget['scope']>;
type LocatorFrame=NonNullable<import('../workflow/contract.js').WorkflowLocatorTarget['frame']>;
type Target={by:'ref';value?:string}|{by:'role'|'label'|'placeholder'|'test_id'|'text'|'css';value?:string;role?:string;name?:string;exact?:boolean;direct_path?:string[];scope?:LocatorScope;frame?:LocatorFrame};
export type BrowserDiagnosticKind='console_warning'|'console_error'|'page_error'|'unhandled_rejection'|'request_failed'|'http_error'|'http_success';
export type BrowserDiagnosticSeverity='info'|'warning'|'error';
export type BrowserDiagnostic={cursor:number;kind:BrowserDiagnosticKind;severity:BrowserDiagnosticSeverity;timestamp:number;at:number;tabId:string;revision:number;url?:string;origin?:string;method?:string;status?:number;resource_type?:string;duration_ms?:number;source_location?:BrowserSourceLocation;reason:string};
export type BrowserDiagnosticsQuery={afterCursor?:number;limit?:number;kinds?:BrowserDiagnosticKind[];severity?:BrowserDiagnosticSeverity;status?:number;sinceTimestamp?:number;includeSuccesses?:boolean};
const MAX_BROWSER_DIAGNOSTICS_BYTES=32_000;
const SNAPSHOT_SELECTOR='a,button,input,textarea,select,[role],h1,h2,h3';
export function visibleSnapshotIndexes(visibility:boolean[]):number[]{return visibility.flatMap((visible,index)=>visible?[index]:[]).slice(0,250);}
function isLoopbackHost(hostname:string){return hostname==='localhost'||hostname==='127.0.0.1'||hostname==='[::1]';}
export class BrowserController {
  browser!:Browser; context!:BrowserContext; page!:Page; revision=0; refs=new Map<string,{handle:ElementHandle<HTMLElement>;page:Page;revision:number;identityKey?:string;identity?:string;frameId?:string}>(); allowed:Set<string>; tabs=new Map<string,Page>(); activeId=''; private operatorCapture?:OperatorCapture; private operatorCaptureStarting=false; private operatorCaptureStop?:Promise<{events:import('./operator-recorder.js').RecordedBrowserAction[];overflow:boolean}>; private operatorCaptureInvalidated?: (result:{events:import('./operator-recorder.js').RecordedBrowserAction[];overflow:boolean})=>void; private nextId=0; private diagnosticCursor=0; private diagnosticDropped=0; private diagnostics:BrowserDiagnostic[]=[]; private dialogSummary:unknown=null; private lastError:string|null=null; private loading=false; private consoleErrors=0; private actionHistorySuppression=0; private history:Array<{action:string;at:number;target_by?:Target['by'];target?:Target;value?:string;revision:number}>=[]; private blockedAttempts=new WeakMap<Page,string>(); private lastAllowed=new WeakMap<Page,string>(); private readonly snapshotIdentityKey='umb.snapshot.'+randomUUID(); private snapshotFrameIds=new WeakMap<Frame,string>(); private snapshotFrameEpochs=new WeakMap<Frame,number>(); private nextSnapshotFrameId=0; private snapshotCursors=new Map<string,any>(); private snapshotElements=new Map<string,SnapshotElement>(); private snapshotElementSnapshots=new Map<string,string>();
 private operatorLocatorPicker?:OperatorCapture; private operatorLocatorPickerStarting=false; private operatorLocatorPickerStop?:Promise<void>; private operatorLocatorPickerRequestId?:string;
 private workflowOriginPin?:{origin:string;page:Page}; private launchHeadless:boolean|undefined; private closeConfirmed=true;
 constructor(private config:Config,private projectRoot=process.cwd()){this.allowed=new Set([new URL(config.project.base_url).origin,...config.browser.allowed_origins]);}
  async start({headless=this.config.browser.headless,userDataDir}: {headless?:boolean;userDataDir?:string}={}){
    const engine=this.config.browser.engine??'chromium';
    if(userDataDir&&engine!=='chromium')throw new Error('Remembered Studio browser sessions require Chromium.');
    this.closeConfirmed=false;
    this.launchHeadless=headless;
    if(userDataDir){
      this.context=await browserTypeFor(engine).launchPersistentContext(userDataDir,{headless,...(process.env.UMB_CHROMIUM_PATH?{executablePath:process.env.UMB_CHROMIUM_PATH}:{}),handleSIGINT:false,handleSIGTERM:false,viewport:this.config.browser.viewport,ignoreHTTPSErrors:this.config.browser.ignore_https_errors??false});
      const connectedBrowser=this.context.browser();
      if(!connectedBrowser)throw new Error('Persistent Chromium did not expose its browser process.');
      this.browser=connectedBrowser;
    }else{
      this.browser=await browserTypeFor(engine).launch({headless,...(engine==='chromium'&&process.env.UMB_CHROMIUM_PATH?{executablePath:process.env.UMB_CHROMIUM_PATH}:{}),handleSIGINT:false,handleSIGTERM:false});
      this.context=await this.browser.newContext({viewport:this.config.browser.viewport,ignoreHTTPSErrors:this.config.browser.ignore_https_errors??false});
    }
    await this.context.exposeBinding('__umbCaptureUnhandledRejection',async(source,message:unknown)=>{if(source.page)this.captureUnhandledRejection(source.page,message);});
    await this.context.addInitScript(()=>{window.addEventListener('unhandledrejection',event=>{const reason=(event as PromiseRejectionEvent).reason;let message='Unhandled promise rejection';try{message=reason instanceof Error?(reason.stack||reason.message):typeof reason==='string'?reason:String(reason);}catch{}const capture=(window as any).__umbCaptureUnhandledRejection;if(typeof capture==='function')void capture(message);});});
    const base=new URL(this.config.project.base_url);
    if(engine==='chromium'&&isLoopbackHost(base.hostname))await this.context.grantPermissions(['local-network-access'],{origin:base.origin});
    await this.context.route('**/*',async route=>{const req=route.request();if(req.isNavigationRequest()){try{this.check(req.url());const response=await route.fetch({maxRedirects:0});if(response.status()>=300&&response.status()<400){const location=response.headers().location;if(!location)throw Error('Redirect missing Location');const target=new URL(location,req.url()).href;try{this.check(target);}catch{const p=this.pageForRequest(req);if(p)this.blockedAttempts.set(p,`Navigation denied: ${new URL(target).origin} is not allowed`);await route.fulfill({status:403,contentType:'text/plain',body:'Navigation denied'});return;}}await route.fulfill({response});}catch(error){const p=this.pageForRequest(req);if(p)this.blockedAttempts.set(p,`Navigation denied: ${(error instanceof Error?error.message:'origin not allowed')}`);await route.fulfill({status:403,contentType:'text/plain',body:'Navigation denied'}).catch(()=>{});}}else await route.continue();});
    this.context.on('page',p=>this.addTab(p));
    const pages=this.context.pages();
    if(pages.length){for(const page of pages)this.addTab(page);}
    else this.addTab(await this.context.newPage());
  }
 private addTab(p:Page){const existing=[...this.tabs].find(([,page])=>page===p);if(existing)return existing[0];const id=String(this.nextId++),previousActive=this.activeId;this.tabs.set(id,p);this.activeId=id;if(this.operatorCapture&&this.operatorCapture.tabId!==id&&previousActive===this.operatorCapture.tabId)void this.invalidateOperatorCapture(this.operatorCapture.tabId);if(this.operatorLocatorPicker&&this.operatorLocatorPicker.tabId!==id&&previousActive===this.operatorLocatorPicker.tabId)void this.invalidateOperatorLocatorPick(this.operatorLocatorPicker.tabId,'The selected browser tab changed while choosing a target.');this.attach(p);return id;}
  private attach(p:Page){const requestStarted=new WeakMap<import('playwright').Request,number>();p.on('framenavigated',f=>{const entry=[...this.tabs].find(([,page])=>page===p);if(f===p.mainFrame()&&entry&&this.operatorCapture?.tabId===entry[0]){let origin='';try{origin=new URL(p.url()).origin;}catch{}if(origin!==this.operatorCapture.origin)void this.invalidateOperatorCapture(entry[0]);}this.snapshotFrameEpochs.set(f,(this.snapshotFrameEpochs.get(f)??0)+1);this.bump();if(f===p.mainFrame()&&p===this.page)this.loading=false;});p.on('load',()=>{if(p===this.page)this.loading=false;});p.on('domcontentloaded',()=>{if(p===this.page)this.loading=false;});p.on('request',r=>{requestStarted.set(r,Date.now());try{if(r.isNavigationRequest()&&r.frame()===p.mainFrame()&&p===this.page)this.loading=true;}catch{}});p.on('console',m=>{try{const type=m.type();if(type!=='error'&&type!=='warning')return;if(!this.diagnosticsEnabled('console_errors'))return;const kind=type==='error'?'console_error':'console_warning';if(type==='error')this.consoleErrors=Math.min(1000000,this.consoleErrors+1);this.pushDiagnostic(p,{kind,reason:m.text(),sourceLocation:sanitizeSourceLocation(m.location())});}catch{}});p.on('pageerror',error=>{const message=error.stack??error.message;if(this.diagnosticsEnabled('page_errors')){this.consoleErrors=Math.min(1000000,this.consoleErrors+1);this.pushDiagnostic(p,{kind:'page_error',reason:message,sourceLocation:sourceLocationFromStack(error.stack)});}this.lastError=sanitizeDiagnosticText(message,1000);});p.on('requestfailed',r=>{if(!this.diagnosticsEnabled('failed_requests'))return;try{this.pushDiagnostic(p,{kind:'request_failed',reason:r.failure()?.errorText??'Request failed',url:r.url(),method:r.method(),resourceType:r.resourceType(),durationMs:this.requestDuration(requestStarted.get(r))});}catch{}});p.on('response',r=>{if(!this.diagnosticsEnabled('http_errors'))return;try{const status=r.status();if(!Number.isInteger(status)||status<100||status>599)return;const kind=status>=400?'http_error':'http_success';const reason=status>=400?r.statusText():'';this.pushDiagnostic(p,{kind,reason,url:r.url(),method:r.request().method(),status,resourceType:r.request().resourceType(),durationMs:this.requestDuration(requestStarted.get(r.request()))});}catch{}});p.on('dialog',async d=>{this.dialogSummary={type:d.type(),message:sanitizeDiagnosticText(d.message(),500)};try{await d.dismiss();}catch{}finally{this.dialogSummary=null;}});p.on('close',()=>{const entry=[...this.tabs].find(([,page])=>page===p);if(!entry)return;const[id]=entry;if(this.operatorCapture?.tabId===id)void this.invalidateOperatorCapture(id);if(this.operatorLocatorPicker?.tabId===id)void this.invalidateOperatorLocatorPick(id,'The selected dedicated browser tab closed while choosing a target.');this.tabs.delete(id);if(this.activeId===id){const next=this.tabs.entries().next();if(next.done){this.activeId='';}else{this.activeId=next.value[0];this.page=next.value[1];this.loading=false;}}this.bump();});this.page=p;}
  private diagnosticsEnabled(key:'console_errors'|'page_errors'|'failed_requests'|'http_errors'){return this.config.browser.diagnostics?.[key]??true;}
  /** Apply a live diagnostic-buffer capacity change immediately and preserve dropped counts. */
  applyDiagnosticCapacity(capacity:number):void{if(!Number.isInteger(capacity)||capacity<1||capacity>1000)throw Error('Diagnostic capacity must be an integer from 1..1000');if(this.diagnostics.length>capacity){const excess=this.diagnostics.length-capacity;this.diagnostics.splice(0,excess);this.diagnosticDropped+=excess;}}
  private requestDuration(startedAt:number|undefined){return startedAt===undefined?undefined:Math.max(0,Date.now()-startedAt);}
  private captureUnhandledRejection(p:Page,message:unknown){if(!this.diagnosticsEnabled('page_errors'))return;this.consoleErrors=Math.min(1000000,this.consoleErrors+1);let text='Unhandled promise rejection';try{text=typeof message==='string'?message:String(message);}catch{}this.pushDiagnostic(p,{kind:'unhandled_rejection',reason:text,sourceLocation:sourceLocationFromStack(text)});}
  private pushDiagnostic(p:Page,input:{kind:BrowserDiagnosticKind;reason:string;url?:string;method?:string;status?:number;resourceType?:string;durationMs?:number;sourceLocation?:BrowserSourceLocation}){try{const severity:BrowserDiagnosticSeverity=input.kind==='http_success'?'info':input.kind==='http_error'&&input.status!==undefined&&input.status<500?'warning':input.kind==='console_warning'?'warning':'error',timestamp=Date.now();const event:BrowserDiagnostic={cursor:++this.diagnosticCursor,kind:input.kind,severity,timestamp,at:timestamp,tabId:[...this.tabs].find(([,page])=>page===p)?.[0]??'',revision:this.revision,reason:sanitizeDiagnosticText(input.reason,1000)};if(input.url){event.url=sanitizeDiagnosticUrl(input.url);try{event.origin=new URL(event.url).origin;}catch{}}if(input.method)event.method=sanitizeDiagnosticText(input.method,20);if(Number.isInteger(input.status))event.status=input.status;if(input.resourceType)event.resource_type=sanitizeDiagnosticText(input.resourceType,40);if(Number.isFinite(input.durationMs))event.duration_ms=Math.round(input.durationMs!);if(input.sourceLocation)event.source_location=input.sourceLocation;this.diagnostics.push(event);const cap=this.config.browser.diagnostics?.capacity??100;if(this.diagnostics.length>cap){const excess=this.diagnostics.length-cap;this.diagnostics.splice(0,excess);this.diagnosticDropped+=excess;}}catch{}}
  browserDiagnostics(query:BrowserDiagnosticsQuery={}){const after=query.afterCursor??0,limit=query.limit??50;if(!Number.isInteger(after)||after<0||!Number.isInteger(limit)||limit<1||limit>100)throw Error('Invalid diagnostics cursor or limit');if(query.status!==undefined&&(!Number.isInteger(query.status)||query.status<100||query.status>599))throw Error('Diagnostics status must be an HTTP status from 100..599');if(query.sinceTimestamp!==undefined&&(!Number.isFinite(query.sinceTimestamp)||query.sinceTimestamp<0))throw Error('Diagnostics timestamp must be a non-negative epoch millisecond value');const oldest=this.diagnostics[0]?.cursor??this.diagnosticCursor+1,eventsDroppedBeforeCursor=after<oldest-1,effectiveAfter=Math.max(after,oldest-1),matches=this.diagnostics.filter(event=>event.cursor>effectiveAfter&&(query.includeSuccesses||event.kind!=='http_success')&&(!query.kinds?.length||query.kinds.includes(event.kind))&&(!query.severity||event.severity===query.severity)&&(query.status===undefined||event.status===query.status)&&(query.sinceTimestamp===undefined||event.at>=query.sinceTimestamp));const selected:BrowserDiagnostic[]=[];let truncated=false;for(const event of matches){if(selected.length>=limit){truncated=true;break;}const candidate=[...selected,event],nextCursor=event.cursor,hasMore=matches.some(item=>item.cursor>nextCursor);const response={events:candidate,next_cursor:hasMore?nextCursor:Math.max(after,this.diagnosticCursor),oldest_cursor:oldest,dropped_count:this.diagnosticDropped,dropped_before_cursor:eventsDroppedBeforeCursor,truncated:false,has_more:hasMore};if(Buffer.byteLength(JSON.stringify(response),'utf8')>MAX_BROWSER_DIAGNOSTICS_BYTES){truncated=true;break;}selected.push(event);}const hasMore=matches.some(event=>event.cursor>(selected.at(-1)?.cursor??effectiveAfter));if(hasMore)truncated=true;const result={events:selected.map(event=>({...event})),next_cursor:selected.length&&hasMore?selected.at(-1)!.cursor:Math.max(after,this.diagnosticCursor),oldest_cursor:oldest,dropped_count:this.diagnosticDropped,dropped_before_cursor:eventsDroppedBeforeCursor,truncated,has_more:hasMore};if(Buffer.byteLength(JSON.stringify(result),'utf8')>MAX_BROWSER_DIAGNOSTICS_BYTES)throw Error('Diagnostics response exceeds its configured size limit');return result;}
  browserErrors(after=0,limit=100){return this.browserDiagnostics({afterCursor:after,limit});}
  private bump(){this.revision++;this.snapshotCursors.clear();}
  private pageForRequest(request:import('playwright').Request):Page|undefined{try{return request.frame().page();}catch{return undefined;}}
  async startOperatorCapture(tabId=this.activeId,testOnlyAllowHeadless=false,onInvalidated?:(result:{events:import('./operator-recorder.js').RecordedBrowserAction[];overflow:boolean})=>void){
    if((this.config.browser.engine??'chromium')!=='chromium')throw new Error('Guided recording currently requires a Chromium browser.');
    if(this.launchHeadless!==false&&!testOnlyAllowHeadless)throw new Error('Guided recording needs a visible browser. Set browser.headless to false, restart UMB, and connect to that project session.');
    if(this.operatorCapture||this.operatorCaptureStarting||this.operatorCaptureStop||this.operatorLocatorPicker||this.operatorLocatorPickerStarting||this.operatorLocatorPickerStop)throw new Error('This browser tab is already claimed by another Studio recording or locator review. Stop it before starting another.');
    const page=tabId?this.tabs.get(tabId):undefined;
    if(!tabId||tabId!==this.activeId||!page||page.isClosed())throw new Error('The selected browser tab is no longer active. Refresh the list and choose it again.');
    this.operatorCaptureStarting=true;
    try{
      const capture=await OperatorCapture.attach(page,tabId,this.allowed);
      if(this.activeId!==tabId||this.tabs.get(tabId)!==page||page.isClosed()||new URL(page.url()).origin!==capture.origin){await capture.close();throw new Error('The selected browser tab or origin changed while recording was starting. Choose the active tab again.');}
      this.operatorCapture=capture;this.operatorCaptureInvalidated=onInvalidated;
      return {tab_id:tabId,url:page.url()};
    }finally{this.operatorCaptureStarting=false;}
  }
  async operatorCaptureStatus(){return this.operatorCapture?{tab_id:this.operatorCapture.tabId,...await this.operatorCapture.drain()}:{tab_id:null,events:[],overflow:false};}
  private async invalidateOperatorCapture(tabId:string){if(this.operatorCapture?.tabId!==tabId)return;const notify=this.operatorCaptureInvalidated;const result=await this.stopOperatorCapture();notify?.(result);}
  async pauseOperatorCapture(){if(!this.operatorCapture)throw new Error('Start a recording on an eligible visible browser tab first.');await this.operatorCapture.pause();}
  async resumeOperatorCapture(tabId=this.activeId){if(!this.operatorCapture||this.operatorCapture.tabId!==tabId||this.activeId!==tabId)throw new Error('The original visible browser tab is no longer active. Start a new recording.');await this.operatorCapture.resume();}
  async stopOperatorCapture(){if(this.operatorCaptureStop)return this.operatorCaptureStop;if(!this.operatorCapture)return{events:[],overflow:false};const capture=this.operatorCapture;const stopping=(async()=>{const pending=await capture.drain();await capture.close();if(this.operatorCapture===capture){this.operatorCapture=undefined;this.operatorCaptureInvalidated=undefined;}return pending;})();this.operatorCaptureStop=stopping;try{return await stopping;}finally{if(this.operatorCaptureStop===stopping)this.operatorCaptureStop=undefined;}}
  operatorCaptureInProgress():boolean{return Boolean(this.operatorCapture||this.operatorCaptureStarting||this.operatorCaptureStop);}
  operatorLocatorPickInProgress():boolean{return Boolean(this.operatorLocatorPicker||this.operatorLocatorPickerStarting||this.operatorLocatorPickerStop);}
  private assertLocatorPickerIdle():void{if(this.operatorLocatorPickInProgress())throw new Error('Finish or cancel the Studio locator review before performing actions on this browser tab.');}
  async startOperatorLocatorPick(tabId:string,requestId:string,onPreview:(preview:import('./operator-recorder.js').OperatorPickPreview)=>void,onInvalidated:(message:string)=>void){
    if(this.operatorCapture||this.operatorCaptureStarting||this.operatorCaptureStop||this.operatorLocatorPicker||this.operatorLocatorPickerStarting||this.operatorLocatorPickerStop)throw new Error('Stop the active recording or locator review before choosing another target.');
    const page=this.tabs.get(tabId);if(!page||this.activeId!==tabId||page.isClosed())throw new Error('The selected dedicated browser tab changed. Refresh Studio and choose the active tab again.');
    this.operatorLocatorPickerStarting=true;let picker:OperatorCapture|undefined;
    try{
      picker=await OperatorCapture.attach(page,tabId,this.allowed,false);
      if(this.activeId!==tabId||this.tabs.get(tabId)!==page||page.isClosed()||new URL(page.url()).origin!==picker.origin){await picker.close();throw new Error('The selected dedicated browser tab or origin changed before target picking began.');}
      this.operatorLocatorPicker=picker;this.operatorLocatorPickerRequestId=requestId;
      await picker.beginLocatorPick(requestId,onPreview,message=>{if(this.operatorLocatorPicker!==picker)return;if(!this.operatorLocatorPickerStop)void this.invalidateOperatorLocatorPick(tabId,message);onInvalidated(message);});
      if(this.operatorLocatorPicker!==picker||this.activeId!==tabId||page.isClosed()||new URL(page.url()).origin!==picker.origin){await this.invalidateOperatorLocatorPick(tabId,'The dedicated browser changed before target picking could finish starting.');throw new Error('The dedicated browser changed before target picking could start.');}
      return{tab_id:tabId,origin:picker.origin};
    }finally{this.operatorLocatorPickerStarting=false;}
  }
  async confirmOperatorLocatorPick(requestId:string,previewId:string):Promise<import('./operator-recorder.js').OperatorPickPreview>{const picker=this.operatorLocatorPicker,page=picker?this.tabs.get(picker.tabId):undefined;if(!picker||this.operatorLocatorPickerRequestId!==requestId||picker.tabId!==this.activeId||!page||page.isClosed()||new URL(page.url()).origin!==picker.origin)throw new Error('The selected dedicated browser tab changed. Refresh Studio before choosing a target.');return picker.confirmLocatorPick(requestId,previewId);}
  async previewOperatorLocatorPick(requestId:string,previewId:string,target:import('../workflow/contract.js').WorkflowLocatorTarget):Promise<void>{
    const picker=this.operatorLocatorPicker,page=picker?this.tabs.get(picker.tabId):undefined;
    if(!picker||this.operatorLocatorPickerRequestId!==requestId||picker.tabId!==this.activeId||!page||page.isClosed()||new URL(page.url()).origin!==picker.origin)throw new Error('The selected dedicated browser tab changed. Refresh Studio before previewing an option.');
    const confirmed=await picker.confirmLocatorPick(requestId,previewId);
    if(!confirmed.candidates.some(candidate=>JSON.stringify(candidate.target)===JSON.stringify(target)))throw new Error('That verified option changed. Review the current alternatives again.');
    if(this.operatorLocatorPicker!==picker||this.operatorLocatorPickerRequestId!==requestId||this.activeId!==picker.tabId||this.tabs.get(picker.tabId)!==page||page.isClosed()||new URL(page.url()).origin!==picker.origin||!await picker.previewLocatorPick(requestId,previewId,target))throw new Error('The highlighted control changed. Review the latest preview before choosing an option.');
  }
  async stopOperatorLocatorPick(requestId?:string):Promise<void>{if(this.operatorLocatorPickerStop){await this.operatorLocatorPickerStop;return;}const picker=this.operatorLocatorPicker,currentId=this.operatorLocatorPickerRequestId;if(!picker||requestId&&requestId!==currentId)return;const stopping=(async()=>{if(this.operatorLocatorPicker===picker){this.operatorLocatorPicker=undefined;this.operatorLocatorPickerRequestId=undefined;}if(currentId)await picker.endLocatorPick(currentId);await picker.close();})();this.operatorLocatorPickerStop=stopping;try{await stopping;}finally{if(this.operatorLocatorPickerStop===stopping)this.operatorLocatorPickerStop=undefined;}}
  private async invalidateOperatorLocatorPick(tabId:string,message:string):Promise<void>{if(this.operatorLocatorPickerStop){await this.operatorLocatorPickerStop;return;}const picker=this.operatorLocatorPicker;if(!picker||picker.tabId!==tabId)return;const requestId=this.operatorLocatorPickerRequestId;const invalidating=(async()=>{if(requestId)await picker.cancelLocatorPick(requestId,message);if(this.operatorLocatorPicker===picker){this.operatorLocatorPicker=undefined;this.operatorLocatorPickerRequestId=undefined;}await picker.close();})();this.operatorLocatorPickerStop=invalidating;try{await invalidating;}finally{if(this.operatorLocatorPickerStop===invalidating)this.operatorLocatorPickerStop=undefined;}}
  async suppressOperatorCapture<T>(operation:()=>Promise<T>):Promise<T>{return this.operatorCapture?this.operatorCapture.suppress(operation):operation();}
  isConnected():boolean{if(this.browser)return this.browser.isConnected();return Boolean(this.context)&&!this.closeConfirmed;}
  async close(){this.diagnostics.length=0;this.diagnosticCursor=0;this.diagnosticDropped=0;try{const notify=this.operatorCaptureInvalidated,result=await this.stopOperatorCapture();notify?.(result);const pickerTab=this.operatorLocatorPicker?.tabId;if(pickerTab)await this.invalidateOperatorLocatorPick(pickerTab,'The dedicated browser closed while choosing a target.');else if(this.operatorLocatorPickerStop)await this.operatorLocatorPickerStop;if(this.browser)await this.browser.close();else await this.context?.close();this.closeConfirmed=true;}finally{this.diagnostics.length=0;this.diagnosticCursor=0;this.diagnosticDropped=0;}}private check(url:string){const u=new URL(url);if(!['http:','https:'].includes(u.protocol)||!this.allowed.has(u.origin))throw Error(`Navigation origin not allowed: ${u.origin}`);const pin=this.workflowOriginPin;if(pin&&(u.username||u.password||u.origin!==pin.origin))throw Error(`Navigation origin not allowed for this Studio test: ${u.origin}`);}
  private checkWorkflowOrigin(page:Page,url:string){const pin=this.workflowOriginPin;if(!pin||pin.page!==page)return;const target=new URL(url);if(target.username||target.password||target.origin!==pin.origin)throw Error(`Navigation origin not allowed for this Studio test: ${target.origin}`);}
    async navigate(url:string,waitUntil:'load'|'domcontentloaded'|'networkidle'|'commit'='load',timeoutMs=30000,scope?:'workflow'){const max=scope==='workflow'?MAX_WORKFLOW_ACTION_TIMEOUT_MS:60_000;if(!Number.isFinite(timeoutMs)||timeoutMs<1||timeoutMs>max)throw Error(`Navigation timeout must be 1..${max} ms`);const base=this.page.url().startsWith('http')?this.page.url():this.config.project.base_url;const dest=new URL(url,base).href;this.check(dest);const p=this.page;if(scope==='workflow')this.checkWorkflowOrigin(p,dest);this.blockedAttempts.delete(p);this.loading=true;try{await p.goto(dest,{waitUntil,timeout:timeoutMs});}catch(error){throw new Error(error instanceof Error?error.message:'Navigation failed');}finally{this.loading=false;}const denied=this.blockedAttempts.get(p);if(denied){const restore=this.lastAllowed.get(p);if(restore&&p.url()!==restore)await p.goto(restore,{waitUntil:'domcontentloaded',timeout:timeoutMs}).catch(()=>{});this.lastError=denied;throw Error(denied);}if(p.url().startsWith('http'))this.lastAllowed.set(p,p.url());this.lastError=null;this.bump();this.record('navigate',undefined,p.url());return this.status();}
   async createTab(url?:string){const p=await this.context.newPage(),id=this.addTab(p);this.bump();this.record('tab_create',undefined,url);if(url)await this.navigate(url);return{id,...await this.status()};}
  async listTabs(){return Promise.all([...this.tabs].map(async([id,p])=>({id,url:p.url(),active:id===this.activeId})));}
   async selectTab(id:string){const p=this.tabs.get(id);if(!p)throw Error(`Unknown tab: ${id}`);if(this.operatorCapture&&this.operatorCapture.tabId!==id)await this.invalidateOperatorCapture(this.operatorCapture.tabId);if(this.operatorLocatorPicker&&this.operatorLocatorPicker.tabId!==id)await this.invalidateOperatorLocatorPick(this.operatorLocatorPicker.tabId,'The selected browser tab changed while choosing a target.');this.activeId=id;this.page=p;this.loading=false;this.bump();this.record('tab_select');return this.status();}
   async closeTab(id=this.activeId){if(this.tabs.size===1)throw Error('Cannot close the last tab');const p=this.tabs.get(id);if(!p)throw Error(`Unknown tab: ${id}`);if(this.operatorCapture?.tabId===id)await this.invalidateOperatorCapture(id);if(this.operatorLocatorPicker?.tabId===id)await this.invalidateOperatorLocatorPick(id,'The selected browser tab closed while choosing a target.');await p.close();this.record('tab_close');return this.status();}
  async withWorkflowOriginPinned<T>(origin:string,page:Page,operation:()=>Promise<T>):Promise<T>{
    let parsed:URL;try{parsed=new URL(origin);}catch{throw Error('Studio test origin is invalid.');}
    if(!['http:','https:'].includes(parsed.protocol)||parsed.username||parsed.password||!this.allowed.has(parsed.origin)||page!==this.page||page.isClosed())throw Error('The dedicated Studio test browser changed before the run began.');
    if(this.workflowOriginPin)throw Error('A Studio test already owns this browser.');
    const pin={origin:parsed.origin,page};
    this.workflowOriginPin=pin;
    try{return await operation();}
    finally{if(this.workflowOriginPin===pin)this.workflowOriginPin=undefined;}
  }
  async withActionHistorySuppressed<T>(operation:()=>Promise<T>):Promise<T>{this.actionHistorySuppression++;try{return await operation();}finally{this.actionHistorySuppression=Math.max(0,this.actionHistorySuppression-1);}}
  private record(action:string,target?:Target,value?:string){if(this.actionHistorySuppression)return;this.history.push({action,at:Date.now(),...(target?{target_by:target.by,target:{...target}}:{}),...(value!==undefined?{value}:{}),revision:this.revision});if(this.history.length>100)this.history.splice(0,this.history.length-100);}
   actionSequence(limit=30){if(!Number.isInteger(limit)||limit<0)throw Error('Action sequence limit must be 0..100');if(limit===0)return[];return this.history.slice(-Math.min(limit,100)).map(x=>({...x}));}
  async assertCondition(condition:'visible'|'hidden'|'enabled'|'text'|'url_matches'|'count'|'value'|'present',target?:Target,expected?:string|number,timeoutMs=5000,match:'contains'|'exact'='contains',scope?:'workflow'):Promise<{passed:boolean;observedCount:number;observedValue?:string}>{
    if(!['visible','hidden','enabled','text','url_matches','count','value','present'].includes(condition))throw Error('Invalid assertion condition');const max=scope==='workflow'?MAX_WORKFLOW_ACTION_TIMEOUT_MS:30_000;if(!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>max)throw Error(`Assertion timeout must be 1..${max} ms`);if(!['contains','exact'].includes(match))throw Error('Invalid assertion match');
   if(condition==='url_matches'){if(typeof expected!=='string'||!expected||expected.length>2048)throw Error('URL assertion requires a bounded string');const observedValue=this.page.url();return{passed:observedValue.includes(expected),observedCount:1,observedValue};}
   if(!target||typeof target!=='object'||!['ref','role','label','placeholder','test_id','text','css'].includes(target.by))throw Error('Assertion requires a valid semantic target');
   if(scope==='workflow'&&condition!=='count'&&target.by!=='ref'){const locator=this.locator(target),count=await locator.count();if(count>1)throw Error(`Target is ambiguous (matches: ${count})`);}
   if((condition==='text'||condition==='value')&&typeof expected!=='string')throw Error('Assertion expected value must be a string');if(condition==='count'&&(!Number.isInteger(expected)||typeof expected!=='number'||expected<0))throw Error('Count assertion requires a non-negative integer');
    await this.assertRefFresh(target);const handle=this.refHandle(target),end=Date.now()+timeoutMs;if(handle){let passed=false,observedValue:string|undefined;do{try{const connected=await this.refSafe(target,()=>handle.evaluate(element=>element.isConnected));if(!connected)throw Error('stale_element_id: browser element detached during assertion');if(condition==='count')passed=expected===1;else if(condition==='present')passed=true;else if(condition==='visible')passed=await this.refSafe(target,()=>handle.isVisible());else if(condition==='hidden')passed=!(await this.refSafe(target,()=>handle.isVisible()));else if(condition==='enabled')passed=await this.refSafe(target,()=>handle.isEnabled());else if(condition==='text'){observedValue=await this.refSafe(target,()=>handle.innerText());passed=match==='exact'?observedValue===expected:observedValue.includes(expected as string);}else if(condition==='value'){observedValue=await this.refSafe(target,()=>handle.inputValue());passed=match==='exact'?observedValue===expected:observedValue.includes(expected as string);}}catch(error){if(error instanceof Error&&error.message.startsWith('stale_element_id:'))throw error;await this.assertRefFresh(target);passed=false;}if(passed||Date.now()>=end)break;await this.page.waitForTimeout(Math.min(50,Math.max(1,end-Date.now())));}while(true);return{passed,observedCount:1,...(observedValue!==undefined?{observedValue}:{})};}const l=this.locator(target);let n=0,passed=false,observedValue:string|undefined;do{n=await l.count();try{if(condition==='count')passed=n===expected;else if(condition==='present')passed=n>0;else if(n===1){if(condition==='visible')passed=await l.isVisible();else if(condition==='hidden')passed=!(await l.isVisible());else if(condition==='enabled')passed=await l.isEnabled();else if(condition==='text'){observedValue=await l.innerText();passed=match==='exact'?observedValue===expected:observedValue.includes(expected as string);}else if(condition==='value'){observedValue=await l.inputValue();passed=match==='exact'?observedValue===expected:observedValue.includes(expected as string);}}}catch{passed=false;}if(passed||Date.now()>=end)break;await this.page.waitForTimeout(Math.min(50,Math.max(1,end-Date.now())));}while(true);return{passed,observedCount:n,...(observedValue!==undefined?{observedValue}:{})};
  }
  /** Resolve a finite native select/radio branch atomically, without returning or recording page values. */
  async resolveChoice(target:Target,branches:Array<{id:string;match:{value:string}|{target:{by:'test_id'|'css';value:string}};next:string}>,fallback?:{next:string;reviewed:true}):Promise<string>{
    const fail=(code:string):never=>{throw new Error(`${code}: Choice could not be safely resolved; stop and review the current page.`);};
    const page=this.page,tabId=this.activeId;let origin='';try{origin=new URL(page.url()).origin;}catch{fail('choice_stale');}
    if(!tabId||page.isClosed()||!this.allowed.has(origin))fail('choice_stale');
    const assertPinned=()=>{let current='';try{current=new URL(page.url()).origin;}catch{}if(page.isClosed()||this.page!==page||this.activeId!==tabId||current!==origin||!this.allowed.has(current))fail('choice_stale');};
    await this.assertRefFresh(target);const group=this.locator(target),count=await group.count();assertPinned();if(count!==1)fail(count===0?'choice_stale':'choice_duplicate');
    const groupHandle=await group.elementHandle();assertPinned();if(!groupHandle)fail('choice_stale');
    type Matcher={value:string}|{target:{by:'test_id'|'css';value:string}};
    const result=await groupHandle.evaluate((element,data:{branches:Array<{id:string;match:Matcher;next:string}>;fallback?:{next:string;reviewed:true}})=>{
      if(!element.isConnected)return{error:'choice_stale'};
      const html=element as HTMLElement,rect=html.getBoundingClientRect(),style=getComputedStyle(html);
      if(rect.width<=0||rect.height<=0||style.display==='none'||style.visibility==='hidden'||html.closest('[hidden],[aria-hidden="true"]'))return{error:'choice_stale'};
      let options:Element[],selectedIndex=-1,kind:'select'|'radio'|'unsupported'='unsupported',groupEnabled=true;
      if(element instanceof HTMLSelectElement){
        kind='select';groupEnabled=!element.disabled&&element.getAttribute('aria-disabled')!=='true';options=Array.from(element.options).filter(option=>!option.hidden&&!(option.parentElement instanceof HTMLOptGroupElement&&option.parentElement.hidden));
        const selected=options.map((option,index)=>(option as HTMLOptionElement).selected?index:-1).filter(index=>index>=0);selectedIndex=selected.length===1?(selected[0]??-1):-1;
      }else{
        const role=element.getAttribute('role');options=element instanceof HTMLFieldSetElement?Array.from(element.querySelectorAll('input[type="radio"]')):role==='radiogroup'?Array.from(element.querySelectorAll('[role="radio"]')):[];
        if(options.length){kind='radio';groupEnabled=html.getAttribute('aria-disabled')!=='true'&&!Boolean(html.closest('fieldset:disabled'));const selected=options.map((option,index)=>(option instanceof HTMLInputElement?option.checked:option.getAttribute('aria-checked')==='true')?index:-1).filter(index=>index>=0);selectedIndex=selected.length===1?(selected[0]??-1):-1;}
      }
      if(kind==='unsupported'||!options.length)return{error:'choice_stale'};if(!groupEnabled)return{error:'choice_disabled'};if(selectedIndex<0)return{error:'choice_missing'};
      const disabled=options.map(option=>{const item=option as HTMLElement;return item.matches(':disabled')||item.getAttribute('aria-disabled')==='true'||Boolean(item.closest('fieldset:disabled'));});
      if(disabled[selectedIndex])return{error:'choice_disabled'};
      const routes=new Map<number,string>();
      for(const branch of data.branches){
        let matched=-1;const matcher=branch.match;
        if('value'in matcher){const expected=matcher.value,found=options.map((option,index)=>(option.hasAttribute('value')?option.getAttribute('value')??'':'')===expected?index:-1).filter(index=>index>=0);if(found.length>1)return{error:'choice_duplicate'};if(found.length!==1)return{error:'choice_stale'};matched=found[0]!;}
        else{
          const locator=matcher.target;let candidates:Element[]=[];try{candidates=locator.by==='test_id'?Array.from(document.querySelectorAll('[data-testid]')).filter(option=>option.getAttribute('data-testid')===locator.value):Array.from(document.querySelectorAll(locator.value));}catch{return{error:'choice_stale'};}
          if(candidates.length!==1)return{error:candidates.length?'choice_duplicate':'choice_stale'};const candidate=candidates[0]!,candidateIndex=options.indexOf(candidate);if(candidateIndex<0)return{error:'choice_stale'};
          const optionRole=candidate.getAttribute('role');if(!(candidate instanceof HTMLOptionElement||candidate instanceof HTMLInputElement&&candidate.type==='radio'||optionRole==='radio'))return{error:'choice_stale'};
          if(disabled[candidateIndex])return{error:'choice_disabled'};matched=candidateIndex;
        }
        if(disabled[matched])return{error:'choice_disabled'};if(routes.has(matched))return{error:'choice_duplicate'};routes.set(matched,branch.next);
      }
      if(options.some((_option,index)=>!disabled[index]&&!routes.has(index))&&!data.fallback)return{error:'choice_unmatched'};
      const next=routes.get(selectedIndex);if(next)return{next};if(data.fallback?.reviewed)return{next:data.fallback.next};return{error:'choice_unmatched'};
    },{branches,fallback});
    try{assertPinned();}catch(error){await groupHandle.dispose();throw error;}await groupHandle.dispose();
    const output=result as {error?:string;next?:string};if(typeof output.error==='string')fail(output.error);if(typeof output.next!=='string')fail('choice_stale');return output.next!;
  }
  async upload(target:Target,projectRelativePath:string){await this.assertRefFresh(target);const file=await safePath(this.projectRoot,projectRelativePath,false),resolved=await realpath(file),root=await realpath(this.projectRoot),relative=path.relative(root,resolved);if(relative==='..'||relative.startsWith(`..${path.sep}`)||path.isAbsolute(relative))throw Error('Upload path escapes project root');const info=await stat(resolved);if(!info.isFile()||info.size>20*1024*1024)throw Error('Upload must be a regular file no larger than 20 MiB');if(target.by==='ref'){const handle=this.refs.get(target.value||'')?.handle;if(!handle||await handle.getAttribute('type')!=='file')throw Error('Upload target must be a file input');await this.refSafe(target,()=>((handle as ElementHandle<HTMLInputElement>).setInputFiles(resolved)));}else{const l=this.locator(target);if(await l.count()!==1)throw Error('Upload target must resolve to exactly one file input');const type=await l.getAttribute('type');if(type?.toLowerCase()!=='file')throw Error('Upload target must be a file input');await l.setInputFiles(resolved);}this.bump();this.record('upload',target,projectRelativePath);return this.status();}
  async takeScreenshot(fullPage=false,fileName?:string,ticketRef?:string){if(fileName!==undefined&&(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.png$/i.test(fileName)||fileName==='.'||fileName==='..'))throw Error('Screenshot filename must be a simple PNG basename');const ticketFolder=ticketRef===undefined?undefined:screenshotTicketFolder(ticketRef);if(ticketRef!==undefined&&!ticketFolder)throw Error('Invalid screenshot ticket reference');const policy=this.config.artifacts;const maxFile=policy?.max_file_bytes??10000000,maxTotal=policy?.max_total_bytes??100000000;if(maxFile>maxTotal)throw Error('Artifact per-file limit exceeds total byte limit');const directory=policy?.directory??'./.umb/artifacts',root=await realpath(this.projectRoot),parent=await safePath(root,directory);await mkdir(parent,{recursive:true,mode:0o700});const parentInfo=await lstat(parent),canonicalParent=await realpath(parent);if(parentInfo.isSymbolicLink()||!this.within(root,canonicalParent))throw Error('Artifact directory is unsafe');const managed=path.join(canonicalParent,'.umb-managed');await mkdir(managed,{recursive:true,mode:0o700});const managedInfo=await lstat(managed),canonicalManaged=await realpath(managed);if(managedInfo.isSymbolicLink()||!managedInfo.isDirectory()||!this.within(root,canonicalManaged)||path.dirname(canonicalManaged)!==canonicalParent)throw Error('Managed artifact directory is unsafe');await chmod(canonicalManaged,0o700);const dirInfo=await lstat(canonicalManaged);if(dirInfo.isSymbolicLink()||!dirInfo.isDirectory())throw Error('Managed artifact directory is unsafe');if(process.platform!=='win32'&&(dirInfo.mode&0o777)!==0o700)throw Error('Managed artifact directory permissions are not private');const target=ticketFolder?await this.privateArtifactSubdirectory(await this.privateArtifactSubdirectory(canonicalManaged,screenshotProjectFolder(this.config.project.id)),ticketFolder):canonicalManaged;const name=fileName??`${randomUUID()}.png`,output=path.join(target,name),relative=path.relative(root,output).split(path.sep).join('/'),safeOutput=await safePath(root,relative);if(path.dirname(safeOutput)!==target)throw Error('Artifact path escapes managed directory');const temp=path.join(target,`.${randomUUID()}.tmp`);let ownsFinal=false;try{await this.page.screenshot({path:temp,type:'png',fullPage});const info=await lstat(temp);if(!info.isFile()||info.size>maxFile)throw Error('Artifact exceeds per-file byte limit');await chmod(temp,0o600);if(process.platform!=='win32'&&( (await lstat(temp)).mode&0o777)!==0o600)throw Error('Artifact file permissions are not private');await link(temp,output);ownsFinal=true;await unlink(temp);await this.retainArtifacts(canonicalManaged,output);const final=await lstat(output);if(final.isSymbolicLink()||!final.isFile())throw Error('Artifact was replaced during retention');return{artifactPath:relative};}catch(error){await unlink(temp).catch(()=>{});if(ownsFinal)await unlink(output).catch(()=>{});throw error;}}
  private within(root:string,target:string){const rel=path.relative(root,target);return rel!== '..'&&!rel.startsWith(`..${path.sep}`)&&!path.isAbsolute(rel);}
  private async privateArtifactSubdirectory(parent:string,name:string){
    const candidate=path.join(parent,name);
    await mkdir(candidate,{mode:0o700}).catch((error:NodeJS.ErrnoException)=>{if(error.code!=='EEXIST')throw error;});
    const info=await lstat(candidate),canonical=await realpath(candidate);
    if(info.isSymbolicLink()||!info.isDirectory()||canonical!==candidate||!this.within(parent,canonical))throw Error('Ticket artifact directory is unsafe');
    await chmod(candidate,0o700);
    if(process.platform!=='win32'&&( (await lstat(candidate)).mode&0o777)!==0o700)throw Error('Ticket artifact directory permissions are not private');
    return canonical;
  }
  private async retainArtifacts(dir:string,newest:string){
    const p=this.config.artifacts,files=[] as Array<{file:string;size:number;mtime:number}>;
    // Only scan legacy PNGs and our two managed scope levels. Never enter symlinks.
    const collect=async(current:string,depth:number)=>{
      for(const entry of await readdir(current,{withFileTypes:true})){
        const full=path.join(current,entry.name);
        if(entry.isSymbolicLink())continue;
        if(entry.isDirectory()&&depth<2){
          const expected=depth===0?/^project-[a-z0-9_-]{0,48}--[a-f0-9]{12}$/:/^[A-Za-z0-9][A-Za-z0-9_.~-]{0,170}$/;
          if(expected.test(entry.name)&&await realpath(full).catch(()=>null)===full)await collect(full,depth+1);
        }else if(entry.isFile()&&depth!==1&&/^[A-Za-z0-9][A-Za-z0-9._-]*\.png$/i.test(entry.name)){
          const stat=await lstat(full).catch((error:NodeJS.ErrnoException)=>{if(error.code!=='ENOENT')throw error;return undefined;});
          if(stat?.isFile()&&!stat.isSymbolicLink())files.push({file:full,size:stat.size,mtime:stat.mtimeMs});
        }
      }
    };
    await collect(dir,0);
    const now=Date.now(),expire=(p?.max_age_days??30)*86400000,maxBytes=p?.max_total_bytes??100000000,maxCount=p?.max_count??100;
    files.sort((a,b)=>a.mtime-b.mtime||a.file.localeCompare(b.file));
    let bytes=files.reduce((sum,file)=>sum+file.size,0),count=files.length;
    for(const file of files){
      if(file.file===newest||(!(now-file.mtime>expire)&&bytes<=maxBytes&&count<=maxCount))continue;
      if(await realpath(path.dirname(file.file)).catch(()=>null)!==path.dirname(file.file))continue;
      await unlink(file.file).catch((error:NodeJS.ErrnoException)=>{if(error.code!=='ENOENT')throw error;});
      bytes-=file.size;count--;
    }
    if(bytes>maxBytes||count>maxCount)throw Error('Artifact quota exceeded');
  }
    async status(){return{tabId:this.activeId,url:this.page.url(),title:await this.page.title(),loading:this.loading,pendingDialog:this.dialogSummary,lastPageError:this.lastError,revision:this.revision,viewport:this.page.viewportSize()};}
  /** Main-frame-only, passive inventory for Studio. It never uses the MCP snapshot cursor/cache. */
  async discoverySnapshot(){
    const page=this.page,activeTab=this.activeId,url=page.url(),revision=this.revision,redactSelectors=this.config.browser.snapshot?.redact_selectors??[];
    const observed=await page.mainFrame().evaluate((selectors)=>{
      function clean(value:string|null|undefined){return String(value??'').replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim().slice(0,160);}
      const secret=/(?:password|passcode|secret|token|credential|authorization|api.?key|private.?key)/i,email=/\b[^\s@]+@[^\s@]+\.[^\s@]+\b/,entropy=/(?:\b[A-Fa-f0-9]{32,}\b|\b[A-Za-z0-9_-]{32,}\b)/;
      function safeText(value:string|null|undefined){const text=clean(value);return !text||secret.test(text)||email.test(text)||entropy.test(text)?'':text;}
      function safeOptionValue(value:string|null,label:string){function words(wordText:string){return wordText.toLowerCase().replace(/[_-]+/g,' ').replace(/[^a-z0-9 ]/g,' ').split(/\s+/).filter(Boolean);}const text=String(value??''),valueWords=words(text),labelWords=new Set(words(label));return text.length<=80&&/^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/.test(text)&&!secret.test(text)&&!entropy.test(text)&&valueWords.length>0&&valueWords.every(word=>labelWords.has(word))?text:undefined;}
      function visible(element:Element){const html=element as HTMLElement,rect=html.getBoundingClientRect(),style=getComputedStyle(html);return rect.width>0&&rect.height>0&&style.visibility!=='hidden'&&style.display!=='none'&&html.getAttribute('aria-hidden')!=='true'&&!html.closest('[hidden],[aria-hidden="true"]');}
      function redacted(element:Element){return selectors.some(selector=>{let current:Element|null=element;while(current){try{if(current.matches(selector))return true;}catch{return true;}if(current.parentElement)current=current.parentElement;else{const root=current.getRootNode();current=root instanceof ShadowRoot?root.host:null;}}return false;});}
      function nameOf(element:Element){
        const html=element as HTMLElement,aria=html.getAttribute('aria-label');if(aria)return safeText(aria);
        const labelled=html.getAttribute('aria-labelledby');if(labelled){const root=html.getRootNode() as Document|ShadowRoot;const name=labelled.split(/\s+/).map(id=>{const ref=root.getElementById?.(id);return ref&&visible(ref)&&!redacted(ref)?(ref as HTMLElement).innerText??'':'';}).join(' ');if(name)return safeText(name);}
        const control=html as HTMLInputElement,labels='labels'in control?Array.from(control.labels??[]).filter(label=>visible(label)&&!redacted(label)).map(label=>label.innerText??'').join(' '):'';if(labels)return safeText(labels);
        const placeholder=html.getAttribute('placeholder');if(placeholder)return safeText(placeholder);
        if(['button','a'].includes(html.tagName.toLowerCase())||['button','link','option','radio','menuitem','menuitemcheckbox','menuitemradio','treeitem','tab'].includes(html.getAttribute('role')??''))return safeText(html.innerText);
        return safeText(html.getAttribute('title'));
      }
      function roleOf(element:Element){
        const html=element as HTMLElement,given=html.getAttribute('role')?.toLowerCase();if(given)return given;
        const tag=html.tagName.toLowerCase(),inputType=tag==='input'?((html as HTMLInputElement).getAttribute('type')||'text').toLowerCase():'';
        if(tag==='a')return 'link';if(tag==='button')return 'button';if(tag==='select')return 'combobox';if(tag==='textarea')return 'textbox';
        if(tag==='input')return ({checkbox:'checkbox',radio:'radio',search:'searchbox',number:'spinbutton',range:'slider',button:'button',submit:'button',reset:'button',image:'button'} as Record<string,string>)[inputType]??'textbox';
        return '';
      }
      function allowedControl(element:Element){const html=element as HTMLElement,tag=html.tagName.toLowerCase(),type=tag==='input'?((html as HTMLInputElement).getAttribute('type')||'text').toLowerCase():'';return['a','button','input','select','textarea'].includes(tag)&&!(tag==='input'&&['hidden','password','file'].includes(type))||['button','link','textbox','searchbox','checkbox','radio','switch','slider','spinbutton','combobox','menuitem','menuitemcheckbox','menuitemradio','treeitem','tab'].includes(html.getAttribute('role')?.toLowerCase()??'');}
      function fieldsetName(fieldset:HTMLFieldSetElement){const legend=fieldset.querySelector(':scope > legend') as HTMLLegendElement|null,text=legend&&visible(legend)&&!redacted(legend)?legend.innerText:fieldset.getAttribute('aria-label');return safeText(text);}
      const all=Array.from(document.querySelectorAll('a,button,input,select,textarea,[role="button"],[role="link"],[role="textbox"],[role="searchbox"],[role="checkbox"],[role="radio"],[role="switch"],[role="slider"],[role="spinbutton"],[role="combobox"],[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],[role="treeitem"],[role="tab"]')).filter(element=>allowedControl(element)&&visible(element)&&!redacted(element));
      const supportedRoles=['button','link','textbox','searchbox','checkbox','radio','switch','slider','spinbutton','combobox','menuitem','menuitemcheckbox','menuitemradio','treeitem','tab','option','radiogroup','group','listbox','navigation','menu','menubar','tree','treegrid'];
      const unsupported=Array.from(document.querySelectorAll('[role],[contenteditable="true"],[tabindex]')).filter(element=>{const html=element as HTMLElement,role=html.getAttribute('role')?.toLowerCase()??'',tabbable=html.hasAttribute('tabindex')&&html.tabIndex>=0;return visible(element)&&!redacted(element)&&(role&&!supportedRoles.includes(role)||html.getAttribute('contenteditable')==='true'||tabbable&&!role);}).length+Array.from(document.querySelectorAll('input[type="password"],input[type="file"]')).filter(element=>visible(element)&&!redacted(element)).length;
      function safeStable(value:string){return value.length<=80&&/^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(value)&&!secret.test(value)&&!entropy.test(value);}
      function safeOptionTarget(element:Element){const id=(element as HTMLElement).getAttribute('data-testid');return id&&safeStable(id)&&Array.from(document.querySelectorAll('[data-testid]')).filter(item=>item.getAttribute('data-testid')===id).length===1?{by:'test_id' as const,value:id}:undefined;}
      const scanLimit=1000;
      const captured=all.slice(0,scanLimit);
      const names=new Map(captured.map(element=>[element,nameOf(element)]));
      const counts=new Map<string,number>();
      const keyFor=(element:Element,name:string)=>roleOf(element)+'\0'+name;
      for(const element of all){const key=keyFor(element,names.get(element)??nameOf(element));counts.set(key,(counts.get(key)??0)+1);}
      const observedLabels=new Map<Element,{label:string;heading?:Element}>();
      function parentLabel(element:Element){
        const cached=observedLabels.get(element);if(cached!==undefined)return cached;
        const aria=element.getAttribute('aria-label')||element.getAttribute('aria-labelledby')?nameOf(element):'';
        const heading=element.matches('li,details,[role="group"],[role="menu"],mat-expansion-panel')
          ? Array.from(element.children).find(child=>child.matches('a,button,summary,mat-expansion-panel-header,[role="menuitem"],[role="button"]')&&visible(child)&&!redacted(child)) : undefined;
        const result={label:aria||(heading?safeText((heading as HTMLElement).innerText):''),heading:aria?undefined:heading};observedLabels.set(element,result);return result;
      }
      function contextFor(element:Element){const parts:string[]=[];for(let node=element.parentElement;node&&node!==document.body&&parts.length<6;node=node.parentElement){const {label,heading}=parentLabel(node);if(label&&!heading?.contains(element)&&parts.at(-1)!==label)parts.push(label);}return parts.reverse();}
      function uniqueCss(selector:string,element:Element){if(selector.length>500)return false;try{const matches=document.querySelectorAll(selector);return matches.length===1&&matches[0]===element;}catch{return false;}}
      function part(element:Element){
        const tag=element.localName,id=element.getAttribute('data-testid'),aria=element.getAttribute('aria-label');
        if(id&&safeStable(id))return tag+'[data-testid="'+CSS.escape(id)+'"]';
        if(aria&&safeText(aria)===aria)return tag+'[aria-label="'+CSS.escape(aria)+'"]';
        return tag;
      }
      function scopedSelector(element:Element){
        const path:string[]=[];let positional=false;
        for(let node:Element|null=element;node&&node!==document.body&&path.length<24;node=node.parentElement){
          const piece=part(node);path.unshift(piece);
          if(uniqueCss(path.join(' > '),element)&&path.some(step=>step.includes('[')))return{selector:path.join(' > '),review:positional};
          if(node.parentElement){const siblings=Array.from(node.parentElement.children).filter(sibling=>sibling.matches(piece));
            if(siblings.length>1){const ofType=Array.from(node.parentElement.children).filter(sibling=>sibling.localName===node?.localName);path[0]=piece+':nth-of-type('+(ofType.indexOf(node)+1)+')';positional=true;}
          }
        }
        const selector='body > '+path.join(' > ');return uniqueCss(selector,element)?{selector,review:true}:undefined;
      }
      function navItem(element:Element){return Boolean(element.closest('nav,[role="navigation"],[role="menu"],[role="menubar"],[role="tree"],aside,mat-sidenav,mat-drawer'))||['menuitem','treeitem'].includes(roleOf(element));}
      function selectorFor(element:Element,role:string,name:string){
        const testId=(element as HTMLElement).getAttribute('data-testid');
        if(testId&&safeStable(testId)&&uniqueCss('[data-testid="'+CSS.escape(testId)+'"]',element))return `getByTestId(${JSON.stringify(testId)})`;
        // Navigation keeps its scoped identity as drawers open and close.
        const count=counts.get(keyFor(element,name))??0;
        const scoped=(count>1||navItem(element))?scopedSelector(element):undefined;
        if(scoped&&(!scoped.review||count>1))return `${scoped.review?'cssReview':'css'}(${JSON.stringify(scoped.selector)})`;
        return count===1?`getByRole(${JSON.stringify(role)}, { name: ${JSON.stringify(name)}, exact: true })`:'';
      }
      const elementIds=new Map<Element,string>(captured.map((element,index)=>[element,`discovery-${index+1}`]));
      const elements=captured.map((element,index)=>{
        const html=element as HTMLElement,tag=html.tagName.toLowerCase(),inputType=tag==='input'?((html as HTMLInputElement).getAttribute('type')||'text').toLowerCase():tag==='textarea'?'textarea':undefined,role=roleOf(element),name=names.get(element),selector=name?selectorFor(element,role,name):'',disabled=html.matches(':disabled')||html.getAttribute('aria-disabled')==='true';
        const type=role==='button'?'button':role==='link'?'link':tag==='select'?'select':tag==='input'||tag==='textarea'?'input':role;
        return{umbId:`discovery-${index+1}`,selector,type,role,accessibleName:name||undefined,discoveryPath:navItem(element)?contextFor(element):undefined,label:undefined,placeholder:tag==='input'||tag==='textarea'?safeText(html.getAttribute('placeholder')):undefined,inputType,state:{visible:true,enabled:!disabled,editable:false}};
      });
      function locator(role:string,label:string){return{by:'role',role,name:label,exact:true};}
      const groups:Array<{kind:'select'|'radio'|'custom_select'|'custom_radio';label:string;locator:unknown;member_ids:string[];options:Array<{label:string;value?:string;match_target?:{by:'test_id';value:string};selected:boolean;disabled:boolean}>;complete:boolean;visible:boolean;enabled:boolean;unique:boolean}>=[];
      const selects=Array.from(document.querySelectorAll('select')).filter(item=>visible(item)&&!redacted(item));
      for(const select of selects){const label=nameOf(select);if(!label)continue;const available=Array.from(select.options).filter(option=>!option.hidden&&!(option.parentElement instanceof HTMLOptGroupElement&&option.parentElement.hidden)&&!redacted(option)),options=available.map(option=>{const text=safeText(option.label||option.innerText),value=text?safeOptionValue(option.getAttribute('value'),text):undefined,match_target=safeOptionTarget(option);return text?{label:text,...(value?{value}:{}),...(match_target?{match_target}:{}),selected:option.selected,disabled:option.disabled||option.parentElement instanceof HTMLOptGroupElement&&option.parentElement.disabled}:undefined;}).filter((option):option is {label:string;value?:string;match_target?:{by:'test_id';value:string};selected:boolean;disabled:boolean}=>Boolean(option));
        groups.push({kind:'select',label,locator:locator('combobox',label),member_ids:[elementIds.get(select)].filter((id):id is string=>Boolean(id)),options,complete:options.length===available.length,visible:true,enabled:!select.matches(':disabled')&&select.getAttribute('aria-disabled')!=='true',unique:selects.filter(item=>nameOf(item)===label).length===1});}
      const radios=new Map<string,{label:string;role:string;member_ids:string[];options:Array<{label:string;value?:string;match_target?:{by:'test_id';value:string};selected:boolean;disabled:boolean}>;expected:number;enabled:boolean;unique:boolean}>();
      for(const radio of Array.from(document.querySelectorAll('input[type="radio"]')).filter(item=>visible(item)&&!redacted(item))){const input=radio as HTMLInputElement,fieldset=input.closest('fieldset'),label=fieldset?fieldsetName(fieldset):undefined;if(!label)continue;const key=input.getAttribute('name')?`radio:${input.getAttribute('name')}`:`fieldset:${Array.from(fieldset?.parentElement?.children??[]).indexOf(fieldset!)}`;const entry=radios.get(key)??{label,role:fieldset?'group':'radio',member_ids:[],options:[],expected:0,enabled:!fieldset?.disabled,unique:true};entry.expected++;entry.enabled ||= !fieldset?.disabled&&!input.disabled;const optionLabel=safeText(input.labels?Array.from(input.labels).filter(item=>visible(item)&&!redacted(item)).map(item=>item.innerText??'').join(' '):''),value=optionLabel?safeOptionValue(input.getAttribute('value'),optionLabel):undefined,match_target=safeOptionTarget(input);if(elementIds.has(input))entry.member_ids.push(elementIds.get(input)!);if(optionLabel)entry.options.push({label:optionLabel,...(value?{value}:{}),...(match_target?{match_target}:{}),selected:input.checked,disabled:input.matches(':disabled')});radios.set(key,entry);}
      for(const entry of radios.values()){const count=Array.from(document.querySelectorAll('fieldset')).filter(field=>visible(field)&&!redacted(field)&&fieldsetName(field)===entry.label).length;groups.push({kind:'radio',label:entry.label,locator:locator(entry.role,entry.label),member_ids:entry.member_ids,options:entry.options,complete:entry.options.length===entry.expected,visible:true,enabled:entry.enabled,unique:count===1});}
      for(const group of Array.from(document.querySelectorAll('[role="radiogroup"]')).filter(item=>visible(item)&&!redacted(item))){const label=nameOf(group);if(!label)continue;const radios=Array.from(group.querySelectorAll('[role="radio"]')).filter(item=>visible(item)&&!redacted(item));if(!radios.length)continue;const groupDisabled=group.getAttribute('aria-disabled')==='true'||Boolean(group.closest('fieldset:disabled')),options=radios.map(radio=>{const name=nameOf(radio),match_target=safeOptionTarget(radio);return name?{label:name,...(match_target?{match_target}:{}),selected:radio.getAttribute('aria-checked')==='true',disabled:groupDisabled||radio.getAttribute('aria-disabled')==='true'}:undefined;}).filter((item):item is {label:string;match_target?:{by:'test_id';value:string};selected:boolean;disabled:boolean}=>Boolean(item));groups.push({kind:'custom_radio',label,locator:locator('radiogroup',label),member_ids:radios.map(radio=>elementIds.get(radio)).filter((id):id is string=>Boolean(id)),options,complete:options.length===radios.length,visible:true,enabled:!groupDisabled&&radios.some(item=>item.getAttribute('aria-disabled')!=='true'),unique:Array.from(document.querySelectorAll('[role="radiogroup"]')).filter(item=>visible(item)&&nameOf(item)===label).length===1});}
      for(const combo of Array.from(document.querySelectorAll('[role="combobox"]')).filter(item=>visible(item)&&!redacted(item)&&!(item instanceof HTMLSelectElement))){const label=nameOf(combo);if(!label)continue;const ids=(combo.getAttribute('aria-controls')||combo.getAttribute('aria-owns')||'').split(/\s+/).filter(Boolean),listboxes=ids.map(id=>document.getElementById(id)).filter((item):item is HTMLElement=>item!==null&&visible(item)&&!redacted(item)),listbox=listboxes[0]??combo.closest('[role="listbox"]') as HTMLElement|null,items=listbox?Array.from(listbox.querySelectorAll('[role="option"]')).filter(item=>visible(item)&&!redacted(item)):[],options=items.map(item=>{const text=nameOf(item),fieldsetDisabled=Boolean(item.closest('fieldset:disabled')),match_target=safeOptionTarget(item);return text?{label:text,...(match_target?{match_target}:{}),selected:item.getAttribute('aria-selected')==='true',disabled:fieldsetDisabled||item.getAttribute('aria-disabled')==='true'}:undefined;}).filter((item):item is {label:string;match_target?:{by:'test_id';value:string};selected:boolean;disabled:boolean}=>Boolean(item));groups.push({kind:'custom_select',label,locator:locator('combobox',label),member_ids:[elementIds.get(combo)].filter((id):id is string=>Boolean(id)),options,complete:Boolean(listbox)&&options.length===items.length,visible:true,enabled:combo.getAttribute('aria-disabled')!=='true'&&!Boolean((combo as HTMLInputElement).disabled)&&!Boolean(combo.closest('fieldset:disabled')),unique:Array.from(document.querySelectorAll('[role="combobox"]')).filter(item=>visible(item)&&!(item instanceof HTMLSelectElement)&&nameOf(item)===label).length===1});}
      return{elements,truncated:all.length>scanLimit||groups.length>100,unsupported,choices:groups.slice(0,100)};
    },redactSelectors);
    if(this.activeId!==activeTab||this.page!==page||this.revision!==revision||page.url()!==url)throw Error('stale_discovery_observation');
    const routeUrl=new URL(url);routeUrl.search='';routeUrl.hash='';routeUrl.username='';routeUrl.password='';
    return{url:routeUrl.href,revision,elements:observed.elements as SnapshotElement[],choices:observed.choices,truncated:observed.truncated,unsupported:observed.unsupported,tab_id:activeTab};
  }
   async setViewport(width:number,height:number){if(!Number.isInteger(width)||width<1||width>10000||!Number.isInteger(height)||height<1||height>10000)throw Error('Viewport width and height must be integers from 1..10000');await this.page.setViewportSize({width,height});this.bump();this.record('set_viewport');return this.status();}
  setActionTimeout(timeoutMs:number){if(!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>MAX_WORKFLOW_ACTION_TIMEOUT_MS)throw Error(`Action timeout must be 1..${MAX_WORKFLOW_ACTION_TIMEOUT_MS} ms`);this.page.setDefaultTimeout(timeoutMs);}
  consoleErrorCount(){return this.consoleErrors;}
  private snapshotFrameId(frame:Frame){let id=this.snapshotFrameIds.get(frame);if(!id){id='f'+this.nextSnapshotFrameId++;this.snapshotFrameIds.set(frame,id);}return id;}
  private async assertRefFresh(target:Target){
    if(target.by!=='ref'){await this.assertStructuralScope(target);return;}
    const id=target.value??'',ref=this.refs.get(id);
    if(!ref||!ref.identityKey||!ref.identity)throw Error('stale_element_id: unknown or expired browser element identifier');
    if(ref.page!==this.page)throw Error('stale_element_id: browser element belongs to an inactive tab');
    let current=false;
    try{current=await ref.handle.evaluate((element,options)=>{const state=(window as any)[Symbol.for(options.key)];return element.isConnected&&Boolean(state?.ids?.get(element)===options.id);},{key:ref.identityKey,id:ref.identity});}catch{current=false;}
    if(!current){this.refs.delete(id);this.snapshotElements.delete(id);this.snapshotElementSnapshots.delete(id);void ref.handle.dispose().catch(()=>{});throw Error('stale_element_id: browser element is detached or no longer identifies the same element');}
  }
  private refHandle(target:Target){return target.by==='ref'?this.refs.get(target.value||'')?.handle:undefined;}
  private async refSafe<T>(target:Target,action:()=>Promise<T>):Promise<T>{try{return await action();}catch(error){if(target.by==='ref')await this.assertRefFresh(target);throw error;}}
  async snapshot(options:{mode?:SnapshotMode;depth?:number;scope?:{role:string;name?:string};interactive_only?:boolean;types?:string[];parent_id?:string;text?:string;visible_only?:boolean;max_elements?:number;cursor?:string}={}){
    let mode:SnapshotMode=options.mode??'compact';
    if(!['compact','detailed','raw'].includes(mode))throw Error('Invalid snapshot mode');
    let maxElements=options.max_elements??100;
    if(!Number.isInteger(maxElements)||maxElements<1||maxElements>250)throw Error('max_elements must be 1..250');
    const filters:SnapshotFilters={interactive_only:options.interactive_only,types:options.types,parent_id:options.parent_id,text:options.text,visible_only:options.visible_only};
    let all:ExtractedSnapshotElement[],snapshotId:string,raw:string,sensitiveValues:string[],frameVersions:Record<string,{frame:Frame;version:number}>,offset:number,revision:number,filtered:boolean,activeDialogEntry:ExtractedSnapshotElement|undefined;
    if(options.cursor){
      const page=this.snapshotCursors.get(options.cursor);
      this.snapshotCursors.delete(options.cursor);
      if(!page||page.revision!==this.revision)throw Error('stale_snapshot_cursor: snapshot changed; request a new browser_snapshot');
      for(const [frameId,entry] of Object.entries(page.frameVersions) as Array<[string,{frame:Frame;version:number}]>){
        let current=-1;try{current=await entry.frame.evaluate((key)=>{const state=(window as any)[Symbol.for(key)];return state?.version??-1;},this.snapshotIdentityKey);}catch{}
        if(current!==entry.version)throw Error('stale_snapshot_cursor: page content changed; request a new browser_snapshot');
      }
      if(options.mode!==undefined&&options.mode!==page.mode)throw Error('stale_snapshot_cursor: cursor is bound to its original snapshot mode');
      if(options.max_elements!==undefined&&options.max_elements!==page.maxElements)throw Error('stale_snapshot_cursor: cursor is bound to its original page size');
      if(options.interactive_only||options.types?.length||options.parent_id||options.text||options.visible_only||options.scope)throw Error('stale_snapshot_cursor: do not change filters while paging a snapshot');
      mode=page.mode;maxElements=page.maxElements;
      all=page.all;snapshotId=page.snapshotId;raw=page.raw;sensitiveValues=page.sensitiveValues;frameVersions=page.frameVersions;offset=page.offset;revision=page.revision;filtered=page.filtered;activeDialogEntry=page.activeDialogEntry;
    }else{
      revision=this.revision;all=[];raw='';sensitiveValues=[];frameVersions={};offset=0;snapshotId='snap-'+randomUUID();filtered=false;
      const redactSelectors=this.config.browser.snapshot?.redact_selectors??[];
      for(const frame of this.page.frames()){
        const frameId=this.snapshotFrameId(frame),frameEpoch=this.snapshotFrameEpochs.get(frame)??0;
        try{
          const result=await extractFrameSnapshot(frame,{frameId,frameEpoch,identityKey:this.snapshotIdentityKey,redactSelectors});
          all.push(...result.elements);sensitiveValues.push(...result.sensitiveValues);frameVersions[frameId]={frame,version:result.mutationVersion};
          if(mode==='raw'){
            const tree=await frame.locator('body').ariaSnapshot().catch(()=> '');
            if(tree)raw+=(raw?'\n':'')+'Frame '+frameId+'\n'+tree;
          }
        }catch(error){if(frame===this.page.mainFrame())throw error;}
      }
      activeDialogEntry=all.find(item=>item.type==='dialog'&&item.state?.visible);
      if(options.scope){
        const scoped=all.filter(item=>item.role===options.scope!.role&&(!options.scope!.name||item.accessibleName===options.scope!.name));
        const ids=new Set(scoped.map(item=>item.umbId));
        let expanded=true;while(expanded){expanded=false;for(const item of all){if(!ids.has(item.umbId)&&((item.parentId&&ids.has(item.parentId))||item.context?.some(context=>ids.has(context.id)))){ids.add(item.umbId);expanded=true;}}}
        all=all.filter(item=>ids.has(item.umbId));
        filtered=true;
      }
      const result=filterSnapshotElements(all,filters);
      const requested=Boolean(options.interactive_only||options.types?.length||options.parent_id||options.text||options.visible_only);
      filtered=filtered||requested;
      all=result;
      if(mode==='raw')raw=redactRawSnapshot(raw,sensitiveValues).split('\n').slice(0,Math.min(500,Math.max(1,(options.depth??4)*50))).join('\n');
    }
    const end=Math.min(offset+maxElements,all.length),pageItems=all.slice(offset,end),elements:SnapshotElement[]=[];
    for(const item of pageItems){
      item.selector=await reliableSnapshotSelector(item._frame,item);
      const output=toSnapshotElement(item,mode);
      elements.push(output);
      const locator=item._frame.locator('body *').nth(item._index);
      const handle=await locator.elementHandle() as ElementHandle<HTMLElement>|null;
      if(!handle||!await handle.evaluate((element,options)=>{const state=(window as any)[Symbol.for(options.key)];return element.isConnected&&state?.ids?.get(element)===options.id;},{key:item._identityKey,id:item.umbId})){
        await handle?.dispose();
        throw Error('stale_element_id: page changed while creating a snapshot; request a new browser_snapshot');
      }
      const previous=this.refs.get(item.umbId);if(previous)await previous.handle.dispose().catch(()=>{});
      this.refs.set(item.umbId,{handle,page:item._frame.page(),revision:this.revision,identityKey:item._identityKey,identity:item.umbId,frameId:item.frameId});
      this.snapshotElements.set(item.umbId,toSnapshotElement(item,'detailed'));
      this.snapshotElementSnapshots.set(item.umbId,snapshotId);
    }
    const truncated=end<all.length;
    let nextCursor:string|undefined;
    if(truncated){nextCursor=randomUUID();while(this.snapshotCursors.size>=20){const oldest=this.snapshotCursors.keys().next().value as string|undefined;if(!oldest)break;this.snapshotCursors.delete(oldest);}this.snapshotCursors.set(nextCursor,{all,offset:end,revision,snapshotId,raw,sensitiveValues,frameVersions,filtered,mode,maxElements,activeDialogEntry});}
    while(this.refs.size>5000){const oldest=this.refs.keys().next().value as string|undefined;if(!oldest)break;const old=this.refs.get(oldest);this.refs.delete(oldest);this.snapshotElements.delete(oldest);this.snapshotElementSnapshots.delete(oldest);if(old)await old.handle.dispose().catch(()=>{});}
    const result:any={snapshotId,url:sanitizeSnapshotUrl(this.page.url()),title:redactRawSnapshot((await this.page.title()).slice(0,500),sensitiveValues),elementCount:all.length,elements,truncated,filtered,loading:this.loading,activeDialog:activeDialogEntry?{umbId:activeDialogEntry.umbId,...(activeDialogEntry.accessibleName?{accessibleName:activeDialogEntry.accessibleName}:{})}:null,revision};
    if(nextCursor)result.nextCursor=nextCursor;
    if(mode==='raw')result.accessibility=raw;
    return result;
  }
  async elementDetails(umbId:string){
    const ref=this.refs.get(umbId),cached=this.snapshotElements.get(umbId);
    if(!ref||!cached)throw Error('stale_element_id: request a fresh snapshot for this browser element identifier');
    await this.assertRefFresh({by:'ref',value:umbId});
    const live=await this.refSafe({by:'ref',value:umbId},()=>ref.handle.evaluate((element,selectors)=>{
      // tsx/esbuild may serialize name-preservation calls that reference a Node-only helper.
      const previousNameHelper=Object.getOwnPropertyDescriptor(window,'__name'),installNameHelper=typeof (window as any).__name!=='function';
      if(installNameHelper)Object.defineProperty(window,'__name',{value:[function(target:(...args:any[])=>any){return target;}][0],configurable:true});
      try{
      const html=element as HTMLElement,tag=html.tagName.toLowerCase(),control=html as HTMLInputElement,type=tag==='input'?(control.type||'text').toLowerCase():tag==='textarea'?'textarea':undefined;
      let configured=false;for(const selector of selectors){try{let current:Element|null=html;while(current){if(current.matches(selector)){configured=true;break;}if(current.parentElement)current=current.parentElement;else{const parent=current.getRootNode();current=parent instanceof ShadowRoot?parent.host:null;}}if(configured)break;}catch{throw new Error('Invalid browser.snapshot.redact_selectors CSS selector');}}
      const sensitiveValues:string[]=[];const candidates=[html,...html.querySelectorAll('*')];for(const candidate of candidates){const candidateType=(candidate as HTMLInputElement).type?.toLowerCase();if(candidate.tagName.toLowerCase()==='input'&&(candidateType==='password'||candidateType==='hidden')){const value='value'in candidate?String((candidate as HTMLInputElement).value??''):'';if(value)sensitiveValues.push(value);}for(const selector of selectors){try{if(candidate.matches(selector)){const walker=document.createTreeWalker(candidate,NodeFilter.SHOW_TEXT);while(walker.nextNode()){const parent=walker.currentNode.parentElement;if(parent?.closest('label,[role="label"]'))continue;const text=walker.currentNode.textContent?.replace(/\s+/g,' ').trim();if(text)sensitiveValues.push(text);}for(const descendant of candidate.querySelectorAll('input,textarea,select')){const value='value'in descendant?String((descendant as HTMLInputElement).value??''):'';if(value)sensitiveValues.push(value);}const value='value'in candidate?String((candidate as HTMLInputElement).value??''):'';if(value)sensitiveValues.push(value);break;}}catch{throw new Error('Invalid browser.snapshot.redact_selectors CSS selector');}}}
      const safeText=(value:string)=>{let text=value;for(const sensitive of sensitiveValues)if(sensitive)text=text.split(sensitive).join('[redacted]');return text;};
      const sensitive=configured||type==='password'||type==='hidden',rect=html.getBoundingClientRect(),style=getComputedStyle(html),state:Record<string,boolean>={visible:rect.width>0&&rect.height>0&&style.visibility!=='hidden'&&style.display!=='none'};
      const disabled=html.matches(':disabled')||html.getAttribute('aria-disabled')==='true';
      const role=html.getAttribute('role')?.toLowerCase()??'';
      if(['button','a','input','textarea','select','summary'].includes(tag)||html.isContentEditable||['button','link','menuitem','tab','checkbox','radio','switch','slider','spinbutton','textbox','searchbox','combobox'].includes(role))state.enabled=!disabled;
      const editable=(html.isContentEditable||['input','textarea','select'].includes(tag))&&!disabled&&html.getAttribute('aria-readonly')!=='true'&&(!(tag==='input'||tag==='textarea')||!control.readOnly);
      if(['input','textarea','select'].includes(tag)||html.isContentEditable||['textbox','searchbox','spinbutton'].includes(role))state.editable=editable;
      if('required'in html)state.required=Boolean(control.required);else if(html.hasAttribute('aria-required'))state.required=html.getAttribute('aria-required')==='true';
      if(tag==='input'&&['checkbox','radio'].includes(type??''))state.checked=Boolean(control.checked);else if(html.hasAttribute('aria-checked'))state.checked=html.getAttribute('aria-checked')==='true';
      if(tag==='option')state.selected=Boolean((html as HTMLOptionElement).selected);else if(html.hasAttribute('aria-selected'))state.selected=html.getAttribute('aria-selected')==='true';
      if(html.hasAttribute('aria-expanded'))state.expanded=html.getAttribute('aria-expanded')==='true';
      const root=html.getRootNode() as Document|ShadowRoot;if((root instanceof ShadowRoot?root.activeElement:document.activeElement)===html)state.focused=true;
      const ariaInvalid=html.getAttribute('aria-invalid'),invalid=ariaInvalid!==null&&ariaInvalid!=='false'||('validity'in html&&!control.validity.valid);if('validity'in html||ariaInvalid!==null)state.invalid=invalid;
      const direct=[...html.childNodes].filter(node=>node.nodeType===Node.TEXT_NODE).map(node=>node.textContent??'').join(' ').replace(/\s+/g,' ').trim();
      const content=configured?'':safeText(direct);
      const value='value'in html&&!sensitive?String(control.value??''):undefined;
      const validation:Record<string,string|number|boolean>={};if('required'in html&&control.required||html.getAttribute('aria-required')==='true')validation.required=true;if(tag==='input'&&type)validation.type=type;if(tag==='input'&&type==='email')validation.format='email';for(const [property,key] of [['min','min'],['max','max'],['minLength','minLength'],['maxLength','maxLength'],['pattern','pattern'],['step','step']] as const){const item=(html as any)[property];if(item!==undefined&&item!==null&&item!==''&&item!==-1)validation[key]=item;}if(invalid&&!configured){const ids=[html.getAttribute('aria-errormessage'),html.getAttribute('aria-describedby')].filter(Boolean).join(' ').split(/\s+/).filter(Boolean),appMessage=ids.map(id=>root.getElementById?.(id)?.textContent??'').map(text=>text.replace(/\s+/g,' ').trim()).filter(Boolean).join(' '),message=appMessage||('validationMessage'in html?control.validationMessage:'');if(message)validation.message=message.slice(0,300);}
      return{tag,inputType:type,content,value,state,validation,contentEditable:html.isContentEditable};
      }finally{if(installNameHelper){if(previousNameHelper)Object.defineProperty(window,'__name',previousNameHelper);else delete (window as any).__name;}}
    },this.config.browser.snapshot?.redact_selectors??[]));
    const actions=inferSnapshotActions({tag:live.tag,role:cached.role,inputType:live.inputType,enabled:live.state.enabled,editable:live.state.editable,contentEditable:live.contentEditable});
    const element={...cached,...live,state:live.state,actions} as SnapshotElement;
    if(live.value===undefined)delete element.value;
    if(live.content)element.content=live.content.slice(0,500);else delete element.content;
    if(live.inputType)element.inputType=live.inputType;else delete element.inputType;
    if(Object.keys(live.validation).length)element.validation=live.validation;else delete element.validation;
    if(!actions.length)delete element.actions;
    return{snapshotId:this.snapshotElementSnapshots.get(umbId)??'unknown',revision:this.revision,element:toSnapshotElement(element,'detailed')};
  }
 private branchAnchor(root:Page|Frame|Locator,scope:Extract<LocatorScope[number],{by:'branch_scope'}>):Locator{
   return scope.anchor==='text'?root.getByText(scope.value,{exact:true}):scope.anchor==='heading'?root.getByRole('heading',{name:scope.value,exact:true}):root.getByRole('button',{name:scope.value,exact:true}).and(root.locator('[aria-expanded]'));
 }
 private locatorScope(root:Page|Frame|Locator,scope:LocatorScope[number]):Locator{
   if(scope.by==='branch_scope'){
     if(!Array.isArray(scope.path)||scope.path.length<1||scope.path.length>10||scope.path.some(tag=>!/^[a-z][a-z0-9-]{0,49}$/.test(tag)))throw Error('Invalid branch scope');
     let current=this.branchAnchor(root,scope);
     for(const tag of scope.path) current=current.locator('..').and(root.locator(tag));
     return current;
   }
   return scope.by==='role'?root.getByRole(scope.role as any,{name:scope.name,exact:true}):scope.by==='test_id'?root.getByTestId(scope.value):scope.by==='heading_parent'?root.getByRole('heading',{name:scope.value,exact:true}).locator('..'):scope.by==='disclosure_parent'?root.getByRole('button',{name:scope.value,exact:true}).and(root.locator('[aria-expanded]')).locator('..'):root.locator(`#${scope.value}`);
 }
 private async assertStructuralScope(target:Exclude<Target,{by:'ref'}>):Promise<void>{
   if(!target.direct_path&&!target.scope?.some(scope=>scope.by==='heading_parent'||scope.by==='disclosure_parent'||scope.by==='branch_scope'))return;
   if(!target.scope?.length)throw Error('Structural locator requires a named scope');
   if(target.direct_path&&(!['role','text'].includes(target.by)||!(target.by==='role'?target.name:target.value)||!target.direct_path.length||target.direct_path.length>6||target.direct_path.some(part=>!/^[a-z][a-z0-9-]{0,49}$/.test(part))))throw Error('Invalid structural locator');
   let root:Page|Frame|Locator=this.frameFor(target);
   for(const scope of target.scope){
     const previous:Page|Frame|Locator=root;if(scope.by==='branch_scope'){const anchor=this.branchAnchor(previous,scope),count=await anchor.count();if(count!==1)throw Error(count?'Target scope is ambiguous (anchors: '+count+')':'Target scope is missing (anchors: 0)');if(!await anchor.isVisible())throw Error('Target scope anchor is not visible');}root=this.locatorScope(previous,scope);const count=await root.count();
     if(count!==1)throw Error(count?'Target scope is ambiguous (matches: '+count+')':'Target scope is missing (matches: 0)');
     if('and' in previous&&await previous.and(root).count())throw Error('Target scope no longer identifies a nested section');
     if(!await root.isVisible())throw Error('Target scope is not visible');
   }
 }
 private locator(t:Target):Locator{if(t.by==='ref')throw Error('stale_element_id: element references require their original live DOM element');let root:Page|Frame|Locator=this.frameFor(t);for(const scope of t.scope??[])root=this.locatorScope(root,scope);const guarded=(locator:Locator)=>t.direct_path?locator.and(root.locator(':scope > '+t.direct_path.join(' > '))):locator;switch(t.by){case'role':return guarded(root.getByRole(t.role as any,{name:t.name,exact:true}));case'label':return root.getByLabel(t.value||'',{exact:true});case'placeholder':return root.getByPlaceholder(t.value||'',{exact:true});case'test_id':return root.getByTestId(t.value||'');case'text':return guarded(root.getByText(t.value||'',{exact:true}));default:return root.locator(t.value||'');}}
 private frameFor(target:Exclude<Target,{by:'ref'}>):Page|Frame{if(!target.frame)return this.page.mainFrame();let origin='';try{origin=new URL(this.page.url()).origin;}catch{throw new Error('Frame locator is missing (matches: 0)');}const matches=this.page.frames().filter(frame=>{if(frame===this.page.mainFrame())return false;try{if(new URL(frame.url()).origin!==origin||safeObservedRoute(frame.url(),origin)!==target.frame!.route)return false;return !target.frame!.name||frame.name()===target.frame!.name;}catch{return false;}});if(matches.length!==1)throw new Error(matches.length?`Frame locator is ambiguous (matches: ${matches.length})`:'Frame locator is missing (matches: 0)');return matches[0]!;}
 private async candidates(){const s=await this.snapshot({interactive_only:true,max_elements:5});return (s.elements as any[]).slice(0,5).map(x=>({ref:x.umbId,role:x.role,name:x.accessibleName}));}
  async find(t:Target){await this.assertRefFresh(t);const handle=this.refHandle(t);if(handle)return{count:1,visible:await this.refSafe(t,()=>handle.isVisible())};const l=this.locator(t),n=await l.count(),visible=n===1&&await l.isVisible();return{count:n,visible,...(n!==1?{error:n?'Ambiguous locator':'No match',candidates:await this.candidates()}:{})};}
  async sameVisibleTarget(left:Target,right:Target){await this.assertRefFresh(left);await this.assertRefFresh(right);const handles:ElementHandle[]=[];const resolve=async(target:Target)=>{const retained=this.refHandle(target);if(retained)return retained;const locator=this.locator(target);if(await locator.count()!==1||!await locator.isVisible())return undefined;const handle=await locator.elementHandle();if(handle)handles.push(handle);return handle;};try{const a=await resolve(left),b=await resolve(right);if(!a||!b||!await a.isVisible()||!await b.isVisible())return false;return await this.refSafe(left,()=>this.refSafe(right,()=>a.evaluate((el,other)=>el===other,b)));}finally{await Promise.all(handles.map(handle=>handle.dispose().catch(()=>{})));}}
  async captureVisibleTarget(target:Target):Promise<ElementHandle<HTMLElement>|undefined>{await this.assertRefFresh(target);const retained=this.refHandle(target);if(retained){if(!await this.refSafe(target,()=>retained.isVisible()))return undefined;const duplicate=await this.refSafe(target,()=>retained.evaluateHandle(element=>element)),handle=duplicate.asElement() as ElementHandle<HTMLElement>|null;if(!handle){await duplicate.dispose();return undefined;}return handle;}const locator=this.locator(target);if(await locator.count()!==1||!await locator.isVisible())return undefined;const handle=await locator.elementHandle();return handle as ElementHandle<HTMLElement>|undefined;}
  async sameElement(handle:ElementHandle<HTMLElement>,target:Target){await this.assertRefFresh(target);const retained=this.refHandle(target);if(retained)return await this.refSafe(target,()=>handle.evaluate((el,other)=>el===other,retained));const locator=this.locator(target);if(await locator.count()!==1||!await locator.isVisible())return false;const current=await locator.elementHandle();if(!current)return false;try{return await handle.evaluate((el,other)=>el===other,current);}finally{await current.dispose();}}
  async capturedTargetUsable(handle:ElementHandle<HTMLElement>){try{return await handle.evaluate(el=>{const rect=el.getBoundingClientRect(),style=getComputedStyle(el);return el.isConnected&&rect.width>0&&rect.height>0&&style.visibility!=='hidden'&&style.display!=='none';});}catch{return false;}}
  async performCaptured(action:string,handle:ElementHandle<HTMLElement>,value?:string,delay=0){this.assertLocatorPickerIdle();if(!await this.capturedTargetUsable(handle))throw Error('approval_denied: captured target is no longer usable');if(action==='click')await handle.click();else if(action==='fill')await handle.fill(value||'');else if(action==='press'||action==='keyboard')await handle.press(value||'Enter');else if(action==='select')await handle.selectOption(value||'');else if(action==='type')await handle.type(value||'',{delay});else throw Error('Unsupported captured action');this.bump();this.record(action,undefined,value);return this.status();}
  async uploadCaptured(handle:ElementHandle<HTMLElement>,projectRelativePath:string){const file=await safePath(this.projectRoot,projectRelativePath,false),resolved=await realpath(file),root=await realpath(this.projectRoot),relative=path.relative(root,resolved);if(relative==='..'||relative.startsWith(`..${path.sep}`)||path.isAbsolute(relative))throw Error('Upload path escapes project root');const info=await stat(resolved);if(!info.isFile()||info.size>20*1024*1024)throw Error('Upload must be a regular file no larger than 20 MiB');if(!await this.capturedTargetUsable(handle)||await handle.getAttribute('type')!=='file')throw Error('Upload target must be a visible file input');await (handle as ElementHandle<HTMLInputElement>).setInputFiles(resolved);this.bump();this.record('upload',undefined,projectRelativePath);return this.status();}
   async act(action:string,t:Target,value?:string){this.assertLocatorPickerIdle();await this.assertRefFresh(t);const handle=this.refHandle(t);if(handle){if(!await handle.isVisible())throw Error('Target is not visible (matches: 1)');await this.refSafe(t,async()=>{if(action==='click')await handle.click();else if(action==='fill')await handle.fill(value||'');else if(action==='press')await handle.press(value||'Enter');else if(action==='select')await handle.selectOption(value||'');else throw Error('Unsupported action');});}else{const l=this.locator(t),count=await l.count();if(count!==1)throw Error(count?`Target is ambiguous (matches: ${count})`:'Target is missing (matches: 0)');if(!await l.isVisible())throw Error('Target is not visible (matches: 1)');if(action==='click')await l.click();else if(action==='fill')await l.fill(value||'');else if(action==='press')await l.press(value||'Enter');else if(action==='select')await l.selectOption(value||'');else throw Error('Unsupported action');}this.bump();this.record(action,t,value);return this.status();}
  async type(target:Target,text:string,delay=0){if(text.length>10000)throw Error('Text must be at most 10000 characters');if(!Number.isFinite(delay)||delay<0||delay>1000)throw Error('Delay must be 0..1000 ms');await this.assertRefFresh(target);const handle=this.refHandle(target);if(handle){if(!await handle.isVisible())throw Error('Target is not visible (matches: 1)');await this.refSafe(target,()=>handle.type(text,{delay}));}else{const l=this.locator(target);await this.uniqueVisible(l);await l.pressSequentially(text,{delay});}this.bump();this.record('type',target,text);return this.status();}
  async keyboard(key:string,target?:Target){if(!key||key.length>100||key.includes('\n'))throw Error('Invalid keyboard key');if(target){await this.assertRefFresh(target);const handle=this.refHandle(target);if(handle){if(!await handle.isVisible())throw Error('Target must be unique and visible (matches: 1)');await this.refSafe(target,()=>handle.press(key));}else{const l=this.locator(target);await this.uniqueVisible(l);await l.press(key);}}else await this.page.keyboard.press(key);this.bump();this.record('keyboard',target,key);return this.status();}
 async previewLocator(target:Target){this.assertLocatorPickerIdle();if(target.by==='ref')throw Error('Choose a saved locator to preview.');await this.assertStructuralScope(target);const locator=this.locator(target),count=await locator.count();if(count!==1)throw Error(count?`Locator is ambiguous (matches: ${count})`:'Locator is missing (matches: 0)');if(!await locator.isVisible())throw Error('Locator is not visible (matches: 1)');const token='umb-locator-preview-'+randomUUID().replace(/-/g,'');await locator.evaluate((element,className)=>{const style=document.createElement('style');style.setAttribute('data-umb-locator-preview',className);style.textContent='.'+className+'{outline:3px solid #6429b5 !important;outline-offset:3px !important;}';(document.head||document.documentElement).appendChild(style);element.classList.add(className);window.setTimeout(()=>{element.classList.remove(className);style.remove();},1400);},token);return{highlighted:true,matches:1};}
 private async uniqueVisible(l:Locator){const count=await l.count();if(count!==1)throw Error(count?`Target is ambiguous (matches: ${count})`:'Target is missing (matches: 0)');if(!await l.isVisible())throw Error('Target is not visible (matches: 1)');}
 async waitForWorkflow(condition:'visible'|'hidden'|'attached'|'detached'|'enabled'|'url',target:Target|string,timeoutMs=5000){if(condition==='url')return this.waitFor(condition,target,timeoutMs,'workflow');if(typeof target==='string'||target.by==='ref')throw Error('Element wait requires a semantic target');await this.assertStructuralScope(target);const locator=this.locator(target),end=Date.now()+timeoutMs;while(Date.now()<end){const count=await locator.count();if(count>1)throw Error(`Target is ambiguous (matches: ${count})`);if(count===0){if(condition==='hidden'||condition==='detached')return this.status();}else{const ready=condition==='attached'||condition==='visible'&&await locator.isVisible()||condition==='hidden'&&!await locator.isVisible()||condition==='detached'&&false||condition==='enabled'&&await locator.isEnabled();if(ready)return this.status();}await this.page.waitForTimeout(Math.min(50,Math.max(1,end-Date.now())));}const count=await locator.count();if(count>1)throw Error(`Target is ambiguous (matches: ${count})`);throw new Error(`Timed out waiting for ${condition} after ${timeoutMs} ms`);}
   async waitFor(condition:'visible'|'hidden'|'attached'|'detached'|'enabled'|'url',target?:Target|string,timeoutMs=5000,scope?:'workflow'){const max=scope==='workflow'?MAX_WORKFLOW_ACTION_TIMEOUT_MS:30_000;if(!Number.isFinite(timeoutMs)||timeoutMs<1||timeoutMs>max)throw Error(`Timeout must be 1..${max} ms`);if(condition==='url'){if(typeof target!=='string'||!target||target.length>2048)throw Error('URL wait requires a bounded URL substring');await this.page.waitForURL(url=>url.href.includes(target),{timeout:timeoutMs});return this.status();}if(!target||typeof target==='string')throw Error('Element wait requires a semantic target');await this.assertRefFresh(target);const handle=this.refHandle(target);if(handle){const end=Date.now()+timeoutMs;while(Date.now()<end){let state:{connected:boolean;visible:boolean;enabled:boolean};try{state=await handle.evaluate(element=>{const html=element as HTMLElement,rect=html.getBoundingClientRect(),style=getComputedStyle(html);return{connected:html.isConnected,visible:rect.width>0&&rect.height>0&&style.visibility!=='hidden'&&style.display!=='none',enabled:!html.matches(':disabled')&&html.getAttribute('aria-disabled')!=='true'};});}catch{if(condition==='detached')return this.status();throw Error('stale_element_id: browser element detached while waiting');}if(!state.connected){if(condition==='detached')return this.status();throw Error('stale_element_id: browser element detached while waiting');}if(condition==='attached'||condition==='visible'&&state.visible||condition==='hidden'&&!state.visible||condition==='enabled'&&state.enabled)return this.status();await this.page.waitForTimeout(Math.min(50,Math.max(1,end-Date.now())));}throw new Error(`Timed out waiting for ${condition} after ${timeoutMs} ms`);}const l=this.locator(target);if(condition==='visible'||condition==='hidden'||condition==='attached'||condition==='detached'){await l.waitFor({state:condition,timeout:timeoutMs});}else{const end=Date.now()+timeoutMs;while(Date.now()<end){if(await l.count()===1&&await l.isEnabled())return this.status();await this.page.waitForTimeout(Math.min(50,Math.max(1,end-Date.now())));}throw new Error(`Timed out waiting for enabled after ${timeoutMs} ms`);}return this.status();}
  async scroll(direction:string,amount=500){this.assertLocatorPickerIdle();if(amount<1||amount>3000)throw Error('Scroll amount must be 1..3000');await this.page.evaluate(({direction,amount})=>window.scrollBy(0,direction==='up'?-amount:amount),{direction,amount});this.bump();this.record('scroll');return this.status();}async wait(ms:number){await this.page.waitForTimeout(Math.min(ms,10000));this.record('wait');return this.status();}
  async back(){await this.page.goBack();this.bump();this.record('back');return this.status();}async forward(){await this.page.goForward();this.bump();this.record('forward');return this.status();}
}
