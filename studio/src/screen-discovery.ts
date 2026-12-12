import { ChangeDetectionStrategy, Component, EventEmitter, Input, OnDestroy, OnInit, Output, computed, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Button } from '@ui-sdk/angular/button';
import { stringify } from 'yaml';
import { readKnowledgeRecords, mergeDraftChanges } from './knowledge-model';
import { StudioDraftApi, type StudioDraftSnapshot } from './draft-validation';

type DiscoveryOption={id:string;label:string;value?:string;match_target?:{by:'test_id';value:string};locator:Record<string,string|boolean>;selected:boolean;disabled:boolean;locator_review_required?:boolean};
type DiscoveryControl={id:string;label:string;type:string;role:string;locator:Record<string,string|boolean>;visible:boolean;enabled:boolean;locator_review_required?:boolean;hierarchy?:string[];options?:DiscoveryOption[];options_complete?:boolean;note?:string};
type DiscoveryScreen={id:string;name:string;route:string;controls:DiscoveryControl[];partial:boolean;truncated?:boolean;skipped:number;unsupported?:number;revision:number};
type DiscoverySession={browser_session_id:string;label:string;operator_owned?:boolean};
type DiscoveryView={project_id:string|null;status:'idle'|'active'|'paused'|'ended';browser_sessions:DiscoverySession[];screens:DiscoveryScreen[];headless:boolean;notice:string;current_browser_session_id?:string;current_tab_id?:string;current_screen_id?:string;current_revision?:number};
export type CurrentChoiceInventory={browserSessionId:string;tabId:string;revision:number;screen:DiscoveryScreen};
type ControlReview={include:boolean;label:string;locator:string;link:string;options:Record<string,boolean>};
type ScreenReview={include:boolean;id:string;name:string;route:string;link:string;controls:Record<string,ControlReview>};

@Component({
  selector:'umb-screen-discovery',standalone:true,imports:[CommonModule,Button],changeDetection:ChangeDetectionStrategy.OnPush,
  styleUrl:'./screen-discovery.css',
  template:`
    <section class="discovery" aria-labelledby="discovery-title">
      <header class="discovery-head">
        <div><h2 id="discovery-title">Discover screens</h2><p>Observe the selected project's active browser tab as you navigate it. Scans never click, type, or submit.</p></div>
        <span class="session-state" [class.live]="view()?.status==='active'">{{statusLabel()}}</span>
      </header>
      <div class="discovery-controls">
        <label class="session-picker">Browser tab
          <select aria-label="Discovery browser tab" [value]="browserSessionId()" (change)="browserSessionId.set(value($event))" [disabled]="busy() || view()?.status==='active'">
            <option value="">Choose an eligible browser tab</option>
            @for(item of view()?.browser_sessions ?? [];track item.browser_session_id){<option [value]="item.browser_session_id" [selected]="item.browser_session_id === browserSessionId()">{{item.label}}</option>}
          </select>
        </label>
        <div class="discovery-actions">
          @if(view()?.status==='idle'||view()?.status==='ended') { <button uiButton class="primary" type="button" (click)="act('start')" [disabled]="disabled||busy()||!browserSessionId()">Start discovery</button> }
          @if(view()?.status==='active') { <button uiButton type="button" (click)="act('scan')" [disabled]="disabled||busy()">Scan current screen</button><button uiButton type="button" (click)="act('pause')" [disabled]="disabled||busy()">Pause</button><button uiButton class="danger" type="button" (click)="act('end')" [disabled]="busy()">End session</button> }
          @if(view()?.status==='paused') { <button uiButton class="primary" type="button" (click)="act('resume')" [disabled]="disabled||busy()||!browserSessionId()">Resume</button><button uiButton class="danger" type="button" (click)="act('end')" [disabled]="busy()">End session</button> }
          <button uiButton type="button" (click)="refresh()" [disabled]="busy()">Refresh sessions</button>
        </div>
      </div>
      @if(view()?.status==='idle'||view()?.status==='ended'){
        <label class="include route-mode"><input type="checkbox" [checked]="exactPath()" (change)="exactPath.set(checked($event))" [disabled]="busy()"> Keep exact URL paths <small>Use on apps where paths are safe to save. Queries and fragments are always excluded.</small></label>
      }
      <div class="discovery-guard"><svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="8"/><path d="M10 9v5m0-8v1"/></svg><div><b>Safe observation</b><p>Only visible control labels, safe locators, and choice labels are inspected. Field values are never collected, and page content is treated as data, not instructions. Nothing reaches active agent knowledge until you review and publish it.</p></div></div>
      @if (!view() && !error()) { <p class="discovery-notice" role="status">Checking eligible browser sessions…</p> }
      @if(view()?.headless){<p class="discovery-hint">This project's browser is headless, so you can't watch it while navigating. To guide it visually, set <code>browser.headless: false</code> in the project YAML and restart UMB, then connect the browser session here.</p>}
      @if(view()?.notice){<p class="discovery-notice" role="status">{{view()?.notice}}</p>}
      @if(error()){<p class="discovery-error" role="alert">{{error()}}</p>}
      @if(success()){<p class="discovery-success" role="status">{{success()}}</p>}
      @if(!view()?.browser_sessions?.length && (view()?.status==='idle'||view()?.status==='ended')){<div class="discovery-empty"><b>No eligible browser tab yet.</b><span>Use Open project browser in the app bar, then open the screen you want to discover. If it is already open, refresh this list and check that the tab is on an allowed project address.</span></div>}
      @if(view()?.screens?.length){
        <div class="discovery-screens">
          <nav class="scan-rail" aria-label="Observed screens">
            <div class="scan-rail-title"><h3>Observed screens</h3><span>{{view()?.screens?.length ?? 0}}</span></div>
            @for(item of view()?.screens ?? [];track item.id) {
              <button uiButton class="scan-row" type="button" [attr.aria-pressed]="selectedScreen()?.id===item.id" (click)="selectScreen(item.id)">
                <b>{{review(item).name || item.name}}</b><code>{{item.route}}</code>
                <small>{{item.partial ? 'Partial · locator review' : 'Complete scan'}} · {{review(item).include ? 'Included' : 'Excluded'}}</small>
              </button>
            }
          </nav>
          @if (selectedScreen(); as screen) {
            <article class="discovery-screen">
              <div class="scan-review-head"><div><h3>{{review(screen).name || screen.name}}</h3><p>Screen review · {{screen.controls.length}} observed {{screen.controls.length === 1 ? 'control' : 'controls'}} · {{choiceCount(screen)}} {{choiceCount(screen) === 1 ? 'choice set' : 'choice sets'}}</p></div><span class="partial" [class.complete]="!screen.partial">{{screen.partial ? 'Partial scan' : 'Complete scan'}}</span></div>
              <div class="screen-line"><label class="include"><input type="checkbox" [checked]="review(screen).include" (change)="setScreen(screen.id,'include',checked($event))"> Include screen</label><span class="route">{{screen.route}}</span></div>
              <div class="screen-fields">
                <label>Screen name<input [value]="review(screen).name" (input)="setScreen(screen.id,'name',value($event))"></label>
                <label>Stable screen ID<input [value]="review(screen).id" (input)="setScreen(screen.id,'id',value($event))" [disabled]="!!review(screen).link"></label>
                <label>Route for knowledge<input class="route-value" [value]="review(screen).route" (input)="setScreen(screen.id,'route',value($event))" [disabled]="!!review(screen).link"></label>
                <label class="link-field">Link to existing screen
                  <select [value]="review(screen).link" (change)="setScreen(screen.id,'link',value($event))">
                    <option value="">Create a new screen record</option>
                    @for(existing of existingScreens();track existing.doc.id){<option [value]="existing.doc.id">{{existing.doc.name}} · {{existing.doc.id}}</option>}
                  </select>
                </label>
              </div>
              @if(screen.partial){<p class="partial-note">Some controls/options were omitted, the route was generalized for privacy, or a locator needs manual mapping. Review each item before adding it.</p>}
              @if(screen.unsupported){<p class="partial-note">{{screen.unsupported}} visible control{{screen.unsupported===1?' was':'s were'}} left out for privacy or unsupported behavior. Annotate any needed control manually in Project Knowledge after saving this draft.</p>}
              <div class="observed-heading"><h3>Observed controls</h3><span>Edit suggested locators and mappings before saving.</span></div>
              @if(screen.truncated){<p class="partial-note">This scan reached its capture limit. Open a smaller part of the menu or screen and scan again.</p>}
              @if(screen.controls.length){
                <nav class="control-pagination" aria-label="Observed controls pagination">
                  <label>Controls per page
                    <select [value]="pageSizeMode()" (change)="setPageSizeMode(value($event))">
                      @for(size of pageSizes;track size){<option [value]="size">{{size}}</option>}
                      <option value="custom">Custom</option>
                    </select>
                  </label>
                  @if(pageSizeMode()==='custom'){
                    <label>Custom page size<input type="number" min="1" max="1000" step="1" [value]="customSize()" (input)="setCustomSize(value($event))" [attr.aria-invalid]="customInvalid()||null"></label>
                    @if(customInvalid()){<small role="alert">Enter a whole number from 1 to 1000.</small>}
                  }
                  <span class="page-range" aria-live="polite">{{pageStart()+1}}–{{pageEnd()}} of {{screen.controls.length}}</span>
                  <div class="page-actions">
                    <button uiButton type="button" (click)="movePage(-1)" [disabled]="pageNumber()<=1">Previous</button>
                    <button uiButton type="button" (click)="movePage(1)" [disabled]="pageNumber()>=pageCount()">Next</button>
                  </div>
                </nav>
              }
              <div class="control-list">
                @for(control of pagedControls();track control.id){
                  <div class="control-item">
                    <label class="control-select"><input type="checkbox" [checked]="controlReview(screen,control).include" (change)="setControl(screen.id,control.id,'include',checked($event))"><span><b>{{control.label}}</b>@if(control.hierarchy?.length){<small class="control-path">{{control.hierarchy?.join(' › ')}} › {{control.label}}</small>}<small>{{control.type}} · {{control.role}} · {{control.enabled?'enabled':'disabled'}}{{control.locator_review_required?' · map locator':''}}</small></span></label>
                    <label class="control-rename">Description<input [value]="controlReview(screen,control).label" (input)="setControl(screen.id,control.id,'label',value($event))" [disabled]="!!controlReview(screen,control).link"></label>
                    <label class="locator-editor">Suggested locator · edit to map if ambiguous<textarea rows="2" [value]="controlReview(screen,control).locator" (input)="setControl(screen.id,control.id,'locator',value($event))" [disabled]="!!controlReview(screen,control).link"></textarea></label>
                    @if(review(screen).link){<label class="map-control">Map to existing element<select [value]="controlReview(screen,control).link" (change)="setControl(screen.id,control.id,'link',value($event))"><option value="">Create a new knowledge element</option>@for(existing of existingElements(screen);track existing.id){<option [value]="existing.id">{{existing.description}} · {{existing.id}}</option>}</select><small>Linked knowledge keeps its current description and locator; accepted state/options are added only when missing.</small></label>}
                    @if(control.note){<small class="partial-note">{{control.note}}</small>}
                    @if(control.options?.length){<details class="choice-options"><summary>Choice inventory · {{control.options?.length ?? 0}} choices {{control.options_complete?'':'· partial'}}</summary>
                      @for(option of control.options ?? [];track option.id){<label class="option-item"><input type="checkbox" [checked]="optionIncluded(screen,control,option)" (change)="setOption(screen.id,control.id,option.id,checked($event))" [disabled]="option.disabled||option.locator_review_required===true"><span>{{option.label}} @if(option.selected){<i>selected</i>} @if(option.disabled){<i>disabled</i>} @if(option.locator_review_required){<i>ambiguous locator</i>} @if(option.value){<code>{{option.value}}</code>}</span></label>}
                    </details>}
                  </div>
                } @empty {<p class="quiet">No accessible controls could be catalogued on this screen.</p>}
              </div>
            </article>
          }
        </div>
        <footer class="discovery-footer"><span>{{includedCount()}} of {{view()?.screens?.length ?? 0}} screens included. Save adds reviewed records to a draft only.</span><button uiButton class="primary" type="button" (click)="saveReviewed()" [disabled]="disabled||busy()||!view()?.screens?.some(screen=>review(screen).include)">Save reviewed screens to draft</button></footer>
      }
    </section>
  `
})
export class ScreenDiscoveryComponent implements OnInit,OnDestroy {
  @Input() projectId=''; @Input() snapshot:StudioDraftSnapshot|null=null; @Input() disabled=false; @Output() updated=new EventEmitter<StudioDraftSnapshot>(); @Output() currentChoices=new EventEmitter<CurrentChoiceInventory|null>();
  readonly view=signal<DiscoveryView|null>(null);readonly browserSessionId=signal('');readonly busy=signal(false);readonly error=signal('');readonly success=signal('');
  readonly reviews=signal<Record<string,ScreenReview>>({});
  readonly selectedScreenId=signal('');
  readonly selectedScreen=computed(() => {
    const view=this.view();
    return view?.screens.find(screen=>screen.id===this.selectedScreenId())
      ?? view?.screens.find(screen=>screen.id===view.current_screen_id)
      ?? view?.screens[0];
  });
  readonly exactPath=signal(true);
  readonly pageSizes=['10','25','50','100'];
  readonly pageSizeMode=signal('25');
  readonly customSize=signal('25');
  private readonly pageSize=signal(25);
  private readonly pageIndex=signal(1);
  readonly pageCount=computed(()=>Math.max(1,Math.ceil((this.selectedScreen()?.controls.length??0)/this.pageSize())));
  readonly pageNumber=computed(()=>Math.min(this.pageIndex(),this.pageCount()));
  readonly pageStart=computed(()=>(this.pageNumber()-1)*this.pageSize());
  readonly pageEnd=computed(()=>Math.min(this.pageStart()+this.pageSize(),this.selectedScreen()?.controls.length??0));
  readonly pagedControls=computed(()=>this.selectedScreen()?.controls.slice(this.pageStart(),this.pageEnd())??[]);
  readonly customInvalid=computed(()=>this.parsePageSize(this.customSize())===null);
  private parsePageSize(value:string):number|null{const size=Number(value);return /^\d+$/.test(value)&&Number.isInteger(size)&&size>=1&&size<=1000?size:null;}
  selectScreen(id:string):void{this.selectedScreenId.set(id);this.pageIndex.set(1);}
  movePage(delta:number):void{this.pageIndex.set(Math.max(1,Math.min(this.pageCount(),this.pageNumber()+delta)));}
  setPageSizeMode(value:string):void{if(value!=='custom'&&!this.pageSizes.includes(value))return;this.pageSizeMode.set(value);const size=this.parsePageSize(value==='custom'?this.customSize():value);if(size!==null)this.pageSize.set(size);this.pageIndex.set(1);}
  setCustomSize(value:string):void{this.customSize.set(value);const size=this.parsePageSize(value);if(size!==null){this.pageSize.set(size);this.pageIndex.set(1);}}
  includedCount():number{return this.view()?.screens.filter(screen=>this.review(screen).include).length??0;}
  choiceCount(screen:DiscoveryScreen):number{return screen.controls.filter(control=>control.options?.length).length;}
  private pollTimer:ReturnType<typeof setInterval>|undefined;
  constructor(private api:StudioDraftApi){}
  ngOnInit():void{void this.refresh();this.pollTimer=setInterval(()=>{if(this.view()?.status==='active'&&!this.busy())void this.refresh(true);},1400);}
  ngOnDestroy():void{if(this.pollTimer)clearInterval(this.pollTimer);}
  value(event:Event):string{return(event.target as HTMLInputElement|HTMLSelectElement).value;}
  checked(event:Event):boolean{return(event.target as HTMLInputElement).checked;}
  statusLabel():string{return({active:'Recording observations',paused:'Paused',ended:'Review only',idle:'Ready'})[this.view()?.status??'idle'];}
  async refresh(silent=false, preferOperator=false):Promise<void>{if(this.busy()&&!silent)return;try{const response=await fetch('/studio/api/discovery',{credentials:'same-origin',headers:{Accept:'application/json'}});const data=await response.json() as DiscoveryView&{message?:string};if(!response.ok)throw new Error(data.message??'Could not read browser discovery status.');this.view.set(data);if(data.current_browser_session_id)this.browserSessionId.set(data.current_browser_session_id);else if((preferOperator&&data.status!=='paused')||!data.browser_sessions.some(item=>item.browser_session_id===this.browserSessionId()))this.browserSessionId.set((data.browser_sessions.find(item=>item.operator_owned)??data.browser_sessions[0])?.browser_session_id??'');this.error.set('');this.ensureReviews(data);this.emitCurrentChoices(data);}catch(error){this.currentChoices.emit(null);if(!silent)this.error.set(error instanceof Error?error.message:'Discovery is unavailable.');}}
  private emitCurrentChoices(data:DiscoveryView):void{const screen=data.current_screen_id?data.screens.find(item=>item.id===data.current_screen_id):undefined;if(data.status!=='active'||!data.current_browser_session_id||data.current_browser_session_id!==this.browserSessionId()||!data.current_tab_id||!screen||screen.revision!==data.current_revision){this.currentChoices.emit(null);return;}this.currentChoices.emit({browserSessionId:data.current_browser_session_id,tabId:data.current_tab_id,revision:data.current_revision!,screen});}
  private defaultControl(control:DiscoveryControl):ControlReview{return {include:control.locator_review_required!==true,label:[...(control.hierarchy??[]),control.label].join(' › '),locator:JSON.stringify(control.locator,null,2),link:'',options:Object.fromEntries((control.options??[]).map(option=>[option.id,option.locator_review_required!==true]))};}
  private ensureReviews(view:DiscoveryView):void{
    const current=this.reviews(),next={...current},known=this.existingScreens();
    for(const screen of view.screens){
      const prior=next[screen.id],matched=known.find(item=>item.doc.id===screen.id);
      const controls={...prior?.controls};
      for(const control of screen.controls)controls[control.id]??=this.defaultControl(control);
      next[screen.id]=prior?{...prior,controls}:{include:true,id:screen.id,name:matched?.doc.name??screen.name,route:matched?.doc.route??screen.route,link:matched?.doc.id??'',controls};
    }
    this.reviews.set(next);
  }
  existingScreens():Array<{path:string;doc:any}>{return readKnowledgeRecords(this.snapshot?.files??[]).filter(row=>row.doc.kind==='screen');}
  existingElements(screen:DiscoveryScreen):Array<{id:string;description:string}>{const linked=this.review(screen).link,target=this.existingScreens().find(item=>item.doc.id===linked);return Array.isArray(target?.doc.elements)?target.doc.elements.map((element:any)=>({id:String(element.id),description:String(element.description??element.id)})):[];}
  review(screen:DiscoveryScreen):ScreenReview{return this.reviews()[screen.id]??{include:true,id:screen.id,name:screen.name,route:screen.route,link:'',controls:{}};}
  controlReview(screen:DiscoveryScreen,control:DiscoveryControl):ControlReview{return this.review(screen).controls[control.id]??this.defaultControl(control);}
  optionIncluded(screen:DiscoveryScreen,control:DiscoveryControl,option:DiscoveryOption):boolean{return this.controlReview(screen,control).options[option.id]??option.locator_review_required!==true;}
  setScreen(id:string,field:'include'|'id'|'name'|'route'|'link',value:string|boolean):void{const current=this.reviews()[id];if(!current)return;this.reviews.set({...this.reviews(),[id]:{...current,[field]:value}});}
  setControl(screenId:string,controlId:string,field:'include'|'label'|'locator'|'link',value:string|boolean):void{const all=this.reviews(),screen=all[screenId];if(!screen)return;const existing=screen.controls[controlId];this.reviews.set({...all,[screenId]:{...screen,controls:{...screen.controls,[controlId]:{...existing,[field]:value}}}});}
  setOption(screenId:string,controlId:string,optionId:string,value:boolean):void{const all=this.reviews(),screen=all[screenId],control=screen?.controls[controlId];if(!screen||!control)return;this.reviews.set({...all,[screenId]:{...screen,controls:{...screen.controls,[controlId]:{...control,options:{...control.options,[optionId]:value}}}}});}
  private reviewedLocator(value:string,control:DiscoveryControl):Record<string,unknown>{
    let locator:unknown;try{locator=JSON.parse(value);}catch{throw new Error(`The locator for “${control.label}” is not valid JSON.`);}
    if(!locator||typeof locator!=='object'||Array.isArray(locator))throw new Error(`The locator for “${control.label}” must be an object.`);
    const data=locator as Record<string,unknown>,validBy=['role','label','placeholder','test_id','text','css'];
    if(typeof data['by']!=='string'||!validBy.includes(data['by'])||Object.keys(data).some(key=>!['by','role','name','value','exact'].includes(key))||['role','name','value'].some(key=>data[key]!==undefined&&(typeof data[key]!=='string'||!(data[key] as string).trim()||(data[key] as string).length>500))||data['exact']!==undefined&&typeof data['exact']!=='boolean'||data['by']==='role'&&typeof data['role']!=='string'||data['by']!=='role'&&typeof data['value']!=='string')throw new Error(`The locator for “${control.label}” needs a supported by/role/name or by/value mapping.`);
    return data;
  }
  async act(action:'start'|'pause'|'resume'|'scan'|'end'):Promise<void>{const view=this.view();if(!view||!this.projectId)return;this.busy.set(true);this.error.set('');this.success.set('');try{const body={project_id:this.projectId,...(action==='start'||action==='resume'?{browser_session_id:this.browserSessionId()}:{}),...(action==='start'?{exact_path:this.exactPath()}:{})};const response=await fetch(`/studio/api/discovery/${action}`,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify(body)});const data=await response.json() as DiscoveryView&{message?:string};if(!response.ok)throw new Error(data.message??'Studio could not update discovery.');if(action==='start'){this.reviews.set({});this.selectScreen('');}this.view.set(data);this.ensureReviews(data);this.emitCurrentChoices(data);if(action==='end')this.browserSessionId.set('');}catch(error){this.currentChoices.emit(null);this.error.set(error instanceof Error?error.message:'Studio could not update discovery.');}finally{this.busy.set(false);}}
  async saveReviewed():Promise<void>{const view=this.view();if(!view||!this.projectId)return;this.busy.set(true);this.error.set('');this.success.set('');try{
      const latest=await this.api.get(),records=readKnowledgeRecords(latest.files),changes=new Map<string,string|null>(),linkedDocs=new Map<string,any>(),selected=view.screens.filter(screen=>this.review(screen).include);
      if(!selected.length)throw new Error('Choose at least one screen to add.');
      for(const screen of selected){
        const draft=this.review(screen),id=draft.link||draft.id;
        if(!/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/.test(id))throw new Error(`“${id}” is not a valid screen ID.`);
        const selectedControls=screen.controls.filter(control=>draft.controls[control.id]?.include).map(control=>{const reviewed=draft.controls[control.id],locator=this.reviewedLocator(reviewed?.locator??JSON.stringify(control.locator),control),options=(control.options??[]).filter(option=>reviewed?.options[option.id]!==false&&!option.locator_review_required).map(option=>({id:option.id,label:option.label,...(option.value?{value:option.value}:{}),locator:option.locator,selected:option.selected,disabled:option.disabled}));if(reviewed?.link&&!draft.link)throw new Error(`Link screen “${screen.route}” to existing knowledge before mapping a control.`);return{id:control.id,description:reviewed?.label||control.label,locator,state:{visible:control.visible,enabled:control.enabled},...(reviewed?.link?{linkedElementId:reviewed.link}:{}),...(options.length?{options}:{} )};});
        const target=records.find(row=>row.doc.kind==='screen'&&row.doc.id===draft.link);
        if(draft.link){if(!target)throw new Error(`The linked screen ${draft.link} no longer exists. Refresh before saving.`);const doc=linkedDocs.get(target.path)??structuredClone(target.doc),elements=Array.isArray(doc.elements)?doc.elements:[],ids=new Set(elements.map((element:any)=>element.id));for(const observed of selectedControls){if(observed.linkedElementId){const existing=elements.find((element:any)=>element.id===observed.linkedElementId);if(!existing)throw new Error(`The mapped element ${observed.linkedElementId} is not part of screen ${draft.link}.`);if(!existing.state)existing.state=observed.state;if(observed.options?.length){const oldOptions=Array.isArray(existing.options)?existing.options:[],optionIds=new Set(oldOptions.map((option:any)=>option.id));existing.options=[...oldOptions,...observed.options.filter((option:any)=>!optionIds.has(option.id))];}continue;}if(!ids.has(observed.id)){elements.push(observed);ids.add(observed.id);}}doc.elements=elements;linkedDocs.set(target.path,doc);changes.set(target.path,stringify(doc,{indent:2,lineWidth:108}));continue;}
        if(records.some(row=>row.doc.kind==='screen'&&row.doc.id===id))throw new Error(`Screen ID ${id} already exists. Link this observation to the existing screen instead.`);
        if(selectedControls.some(element=>element.linkedElementId))throw new Error(`Link screen “${screen.route}” to existing knowledge before mapping controls.`);
        const path=`knowledge/screens/${id}.yaml`;
        if(latest.source_paths.includes(path)&&!latest.deletions.includes(path))throw new Error(`The file ${path} already exists. Choose another ID or link to its screen.`);
        const doc={schema_version:1,kind:'screen',id,name:draft.name.trim()||`Discovered screen · ${screen.route}`,route:draft.route.trim()||'/',elements:selectedControls,actions:[]};
        changes.set(path,stringify(doc,{indent:2,lineWidth:108}));
      }
      const combined=mergeDraftChanges(latest,new Map(changes)),saved=await this.api.save({base_revision:latest.source_revision,draft_revision:latest.draft_revision,changes:combined},this.projectId);if(!saved.validation.valid)throw new Error('The observations were saved as a draft, but validation found issues. Review the Project YAML diagnostics before publishing.');const refreshed=await this.api.get();this.updated.emit(refreshed);this.snapshot=refreshed;this.success.set('Reviewed screens were saved as a validated draft. Publish when ready.');this.ensureReviews(view);
    }catch(error){this.error.set(error instanceof Error?error.message:'The reviewed observations were not saved.');}finally{this.busy.set(false);}}
}
