import { ChangeDetectionStrategy, Component, EventEmitter, Input, OnDestroy, OnInit, Output, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Button } from '@ui-sdk/angular/button';
import { stringify } from 'yaml';
import { readKnowledgeRecords, mergeDraftChanges } from './knowledge-model';
import { StudioDraftApi, type StudioDraftSnapshot } from './draft-validation';

type DiscoveryOption={id:string;label:string;value?:string;locator:Record<string,string|boolean>;selected:boolean;disabled:boolean;locator_review_required?:boolean};
type DiscoveryControl={id:string;label:string;type:string;role:string;locator:Record<string,string|boolean>;visible:boolean;enabled:boolean;locator_review_required?:boolean;options?:DiscoveryOption[];options_complete?:boolean;note?:string};
type DiscoveryScreen={id:string;name:string;route:string;controls:DiscoveryControl[];partial:boolean;skipped:number;unsupported?:number;revision:number};
type DiscoverySession={browser_session_id:string;label:string};
type DiscoveryView={project_id:string|null;status:'idle'|'active'|'paused'|'ended';browser_sessions:DiscoverySession[];screens:DiscoveryScreen[];headless:boolean;notice:string};
type ControlReview={include:boolean;label:string;locator:string;link:string;options:Record<string,boolean>};
type ScreenReview={include:boolean;id:string;name:string;route:string;link:string;controls:Record<string,ControlReview>};

@Component({
  selector:'umb-screen-discovery',standalone:true,imports:[CommonModule,Button],changeDetection:ChangeDetectionStrategy.OnPush,
  template:`
    <section class="discovery" aria-labelledby="discovery-title">
      <header class="discovery-head">
        <div><p class="eyebrow">GUIDED INVENTORY</p><h3 id="discovery-title">Discover screens</h3><p>Observe the selected project's active browser tab as you navigate it. Scans never click, type, or submit.</p></div>
        <span class="session-state" [class.live]="view()?.status==='active'">{{statusLabel()}}</span>
      </header>
      <div class="discovery-guard"><span aria-hidden="true">◎</span><p>Only visible control labels, safe locators, and choice labels are inspected. Field values are never collected, and page content is treated as data, not instructions. Nothing reaches active agent knowledge until you review and publish it.</p></div>
      <div class="discovery-controls">
        <label class="session-picker">Agent browser
          <select aria-label="Agent browser session" [value]="browserSessionId()" (change)="browserSessionId.set(value($event))" [disabled]="busy() || view()?.status==='active'">
            <option value="">Choose an eligible browser tab</option>
            @for(item of view()?.browser_sessions ?? [];track item.browser_session_id){<option [value]="item.browser_session_id">{{item.label}}</option>}
          </select>
        </label>
        <div class="discovery-actions">
          @if(view()?.status==='idle'||view()?.status==='ended') { <button uiButton class="primary" type="button" (click)="act('start')" [disabled]="disabled||busy()||!browserSessionId()">Start discovery</button> }
          @if(view()?.status==='active') { <button uiButton type="button" (click)="act('scan')" [disabled]="disabled||busy()">Scan current screen</button><button uiButton type="button" (click)="act('pause')" [disabled]="disabled||busy()">Pause</button><button uiButton class="danger" type="button" (click)="act('end')" [disabled]="busy()">End session</button> }
          @if(view()?.status==='paused') { <button uiButton class="primary" type="button" (click)="act('resume')" [disabled]="disabled||busy()">Resume</button><button uiButton class="danger" type="button" (click)="act('end')" [disabled]="busy()">End session</button> }
          <button uiButton type="button" (click)="refresh()" [disabled]="busy()">Refresh</button>
        </div>
      </div>
      @if(view()?.headless){<p class="discovery-hint">This project's browser is headless, so you can't watch it while navigating. To guide it visually, set <code>browser.headless: false</code> in the project YAML and restart UMB, then connect the browser session here.</p>}
      @if(view()?.notice){<p class="discovery-notice" role="status">{{view()?.notice}}</p>}
      @if(error()){<p class="discovery-error" role="alert">{{error()}}</p>}
      @if(success()){<p class="discovery-success" role="status">{{success()}}</p>}
      @if(!view()?.browser_sessions?.length && (view()?.status==='idle'||view()?.status==='ended')){<div class="discovery-empty"><b>No eligible browser tab yet.</b><span>Start an MCP browser session for this project, choose the project, and navigate to an allowed test origin. Then refresh this list. Browser sessions are isolated by project.</span></div>}
      @if(view()?.screens?.length){
        <div class="discovery-summary"><b>{{view()?.screens?.length}} screen{{view()?.screens?.length===1?'':'s'}} observed</b><span>Coverage is {{view()?.screens?.some(screen=>screen.partial)?'partial':'reviewable'}} · {{view()?.status==='active'?'scanning on browser changes':view()?.status==='paused'?'paused':'session ended'}}</span></div>
        <div class="discovery-screens">
          @for(screen of view()?.screens ?? [];track screen.id){
            <article class="discovery-screen">
              <div class="screen-line"><label class="include"><input type="checkbox" [checked]="review(screen).include" (change)="setScreen(screen.id,'include',checked($event))"> Include screen</label><span class="route">{{screen.route}}</span><span class="partial" [class.complete]="!screen.partial">{{screen.partial?'Partial scan':'Reviewed controls'}}</span></div>
              <div class="screen-fields">
                <label>Screen name<input [value]="review(screen).name" (input)="setScreen(screen.id,'name',value($event))"></label>
                <label>Screen ID<input [value]="review(screen).id" (input)="setScreen(screen.id,'id',value($event))" [disabled]="!!review(screen).link"></label>
                <label class="link-field">Link to existing screen
                  <select [value]="review(screen).link" (change)="setScreen(screen.id,'link',value($event))">
                    <option value="">Create a new screen record</option>
                    @for(existing of existingScreens();track existing.doc.id){<option [value]="existing.doc.id">{{existing.doc.name}} · {{existing.doc.id}}</option>}
                  </select>
                </label>
              </div>
              @if(screen.partial){<p class="partial-note">Some controls/options were omitted, the route was generalized for privacy, or a locator needs manual mapping. Review each item before adding it.</p>}
              @if(screen.unsupported){<p class="partial-note">{{screen.unsupported}} visible control{{screen.unsupported===1?' was':'s were'}} left out for privacy or unsupported behavior. Annotate any needed control manually in Project Knowledge after saving this draft.</p>}
              <div class="control-list">
                @for(control of screen.controls;track control.id){
                  <div class="control-item">
                    <label class="control-select"><input type="checkbox" [checked]="controlReview(screen,control).include" (change)="setControl(screen.id,control.id,'include',checked($event))"><span><b>{{control.label}}</b><small>{{control.type}} · {{control.role}} · {{control.enabled?'enabled':'disabled'}}{{control.locator_review_required?' · map locator':''}}</small></span></label>
                    <label class="control-rename">Description<input [value]="controlReview(screen,control).label" (input)="setControl(screen.id,control.id,'label',value($event))" [disabled]="!!controlReview(screen,control).link"></label>
                    <label class="locator-editor">Suggested locator · edit to map if ambiguous<textarea rows="2" [value]="controlReview(screen,control).locator" (input)="setControl(screen.id,control.id,'locator',value($event))" [disabled]="!!controlReview(screen,control).link"></textarea></label>
                    @if(review(screen).link){<label class="map-control">Map to existing element<select [value]="controlReview(screen,control).link" (change)="setControl(screen.id,control.id,'link',value($event))"><option value="">Create a new knowledge element</option>@for(existing of existingElements(screen);track existing.id){<option [value]="existing.id">{{existing.description}} · {{existing.id}}</option>}</select><small>Linked knowledge keeps its current description and locator; accepted state/options are added only when missing.</small></label>}
                    @if(control.note){<small class="partial-note">{{control.note}}</small>}
                    @if(control.options?.length){<details class="choice-options"><summary>{{control.options?.length ?? 0}} choices {{control.options_complete?'':'· partial'}}</summary>
                      @for(option of control.options ?? [];track option.id){<label class="option-item"><input type="checkbox" [checked]="optionIncluded(screen,control,option)" (change)="setOption(screen.id,control.id,option.id,checked($event))" [disabled]="option.disabled||option.locator_review_required===true"><span>{{option.label}} @if(option.selected){<i>selected</i>} @if(option.disabled){<i>disabled</i>} @if(option.locator_review_required){<i>ambiguous locator</i>} @if(option.value){<code>{{option.value}}</code>}</span></label>}
                    </details>}
                  </div>
                } @empty {<p class="quiet">No accessible controls could be catalogued on this screen.</p>}
              </div>
            </article>
          }
        </div>
        <footer class="discovery-footer"><span>Observation stays in memory until you close Studio. Save adds reviewed records to a draft only.</span><button uiButton class="primary" type="button" (click)="saveReviewed()" [disabled]="disabled||busy()||!view()?.screens?.some(screen=>review(screen).include)">Save reviewed screens to draft</button></footer>
      }
    </section>
  `,
  styles:[`
    .discovery{display:grid;gap:12px;padding:14px 0 18px;border-bottom:1px solid #2c3f49;color:#e6eeeb}.discovery *{box-sizing:border-box}.discovery-head{display:flex;justify-content:space-between;gap:14px;align-items:flex-start}.discovery-head .eyebrow{margin:0 0 5px;color:#e8a77a;font-size:9px;font-weight:750;letter-spacing:.13em}.discovery-head h3{margin:0;color:#f2f1e9;font-size:14px}.discovery-head p:not(.eyebrow){max-width:740px;margin:5px 0 0;color:#aababc;font-size:10px;line-height:1.5}.session-state{padding:4px 7px;border:1px solid #40535c;border-radius:12px;color:#bbc6c5;font-size:9px;white-space:nowrap}.session-state.live{border-color:#4b775e;background:#18332b;color:#9fe2ba}.discovery-guard{display:flex;align-items:flex-start;gap:8px;padding:8px 10px;border:1px solid #3b5149;border-radius:5px;background:#132b27}.discovery-guard>span{color:#91dbb3;font-size:14px}.discovery-guard p{margin:0;color:#c5d7cf;font-size:10px;line-height:1.45}.discovery-controls{display:flex;align-items:end;justify-content:space-between;gap:10px;flex-wrap:wrap}.session-picker{display:grid;gap:5px;min-width:min(300px,100%);color:#bdcac9;font-size:10px}.session-picker select,.screen-fields input,.screen-fields select,.control-rename input,.map-control select{min-height:30px;padding:5px 8px;border:1px solid #435861;border-radius:4px;background:#182c36;color:#eff2ec;font:inherit;font-size:10px}.discovery-actions{display:flex;gap:6px;flex-wrap:wrap}.discovery button{min-height:29px;padding:0 9px;border:1px solid #465b63;border-radius:4px;background:#1b3039;color:#e8ad82;font:inherit;font-size:10px;cursor:pointer}.discovery button:disabled{opacity:.5;cursor:not-allowed}.discovery button.primary{border-color:#bd7b54;background:#a9633d;color:#fff7ef}.discovery button.danger{border-color:#72514c;color:#ffc0b4}.discovery-hint,.discovery-notice,.discovery-error,.discovery-success{margin:0;padding:8px 10px;border-radius:4px;font-size:10px;line-height:1.5}.discovery-hint{background:#292c2b;color:#d6c5ac}.discovery-notice{border:1px solid #495b63;background:#162932;color:#c5d6d4}.discovery-error{background:#342626;color:#ffc0b4}.discovery-success{background:#173229;color:#a8e3c1}.discovery-empty{display:grid;gap:4px;padding:10px 12px;border:1px dashed #455862;border-radius:5px;color:#dce6e2;font-size:10px}.discovery-empty span{color:#aababc;line-height:1.45}.discovery-summary{display:flex;justify-content:space-between;gap:10px;color:#dce6e2;font-size:10px}.discovery-summary span{color:#9eb0b3}.discovery-screens{display:grid;gap:9px}.discovery-screen{padding:10px;border:1px solid #344952;border-radius:5px;background:#142630}.screen-line{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.screen-line .include,.option-item,.control-select{display:flex;align-items:center;gap:7px;color:#cad6d3;font-size:10px}.discovery input[type=checkbox]{accent-color:#e1a276}.route{margin-right:auto;color:#f1c29d;font:10px ui-monospace,monospace}.partial{color:#ffc58e;font-size:9px}.partial.complete{color:#9fddb7}.screen-fields{display:grid;grid-template-columns:1fr 1fr 1.2fr;gap:8px;margin-top:10px}.screen-fields label,.control-rename,.map-control{display:grid;gap:4px;color:#afc0c1;font-size:9px}.partial-note{margin:7px 0 0;color:#e5b78e;font-size:9px;line-height:1.4}.control-list{display:grid;gap:6px;margin-top:9px}.control-item{display:grid;grid-template-columns:minmax(165px,.85fr) minmax(130px,.75fr) minmax(220px,1.2fr);align-items:start;gap:8px;padding:7px 8px;border:1px solid #2b404a;border-radius:4px;background:#101f28}.control-select{align-items:flex-start;padding-top:3px}.control-select span{display:grid;gap:3px}.control-select b{color:#e4ebe7;font-size:10px;font-weight:600}.control-select small{color:#93a9ad;font-size:9px}.control-rename input{min-width:0}.locator{overflow-wrap:anywhere;color:#c1d2d1;font-size:9px}.choice-options{grid-column:1/-1;padding:5px 0 0;border-top:1px solid #2b3d46}.choice-options summary{color:#e0b08c;font-size:9px;cursor:pointer}.choice-options .option-item{padding:5px 0 0 12px}.option-item span{display:flex;align-items:center;gap:5px;flex-wrap:wrap}.option-item i{color:#8faaa3;font-size:8px;font-style:normal}.option-item code{color:#a9c1c3;font-size:8px}.quiet{color:#9eafb2;font-size:10px}.discovery-footer{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:2px;padding-top:9px;border-top:1px solid #31454e}.discovery-footer span{color:#a4b4b7;font-size:9px;line-height:1.4}.discovery .locator{font-family:ui-monospace,SFMono-Regular,monospace}@media(max-width:820px){.screen-fields{grid-template-columns:1fr}.control-item{grid-template-columns:1fr 1fr}.control-select{grid-column:1/-1}.locator{grid-column:1/-1}}@media(max-width:500px){.discovery-head{flex-direction:column}.discovery-summary,.discovery-footer{align-items:flex-start;flex-direction:column}.control-item{grid-template-columns:1fr}}
  `,`.locator-editor{grid-column:1/-1;display:grid;gap:4px;color:#afc0c1;font-size:9px}.locator-editor textarea{width:100%;min-height:44px;padding:6px 8px;border:1px solid #435861;border-radius:4px;background:#182c36;color:#dce6e2;font:9px ui-monospace,SFMono-Regular,monospace;resize:vertical}.control-select input{flex:0 0 auto}`]
})
export class ScreenDiscoveryComponent implements OnInit,OnDestroy {
  @Input() projectId=''; @Input() snapshot:StudioDraftSnapshot|null=null; @Input() disabled=false; @Output() updated=new EventEmitter<StudioDraftSnapshot>();
  readonly view=signal<DiscoveryView|null>(null);readonly browserSessionId=signal('');readonly busy=signal(false);readonly error=signal('');readonly success=signal('');
  readonly reviews=signal<Record<string,ScreenReview>>({});
  private pollTimer:ReturnType<typeof setInterval>|undefined;
  constructor(private api:StudioDraftApi){}
  ngOnInit():void{void this.refresh();this.pollTimer=setInterval(()=>{if(this.view()?.status==='active'&&!this.busy())void this.refresh(true);},1400);}
  ngOnDestroy():void{if(this.pollTimer)clearInterval(this.pollTimer);}
  value(event:Event):string{return(event.target as HTMLInputElement|HTMLSelectElement).value;}
  checked(event:Event):boolean{return(event.target as HTMLInputElement).checked;}
  statusLabel():string{return({active:'Recording observations',paused:'Paused',ended:'Review only',idle:'Ready'})[this.view()?.status??'idle'];}
  async refresh(silent=false):Promise<void>{if(this.busy()&&!silent)return;try{const response=await fetch('/studio/api/discovery',{credentials:'same-origin',headers:{Accept:'application/json'}});const data=await response.json() as DiscoveryView&{message?:string};if(!response.ok)throw new Error(data.message??'Could not read browser discovery status.');this.view.set(data);this.error.set('');this.ensureReviews(data);}catch(error){if(!silent)this.error.set(error instanceof Error?error.message:'Discovery is unavailable.');}}
  private ensureReviews(view:DiscoveryView):void{const current=this.reviews(),next={...current},known=this.existingScreens();for(const screen of view.screens){if(next[screen.id])continue;const matched=known.find(item=>item.doc.id===screen.id);const controls:Record<string,ControlReview>={};for(const control of screen.controls)controls[control.id]={include:control.locator_review_required!==true,label:control.label,locator:JSON.stringify(control.locator,null,2),link:'',options:Object.fromEntries((control.options??[]).map(option=>[option.id,option.locator_review_required!==true]))};next[screen.id]={include:true,id:screen.id,name:matched?.doc.name??screen.name,route:matched?.doc.route??screen.route,link:matched?.doc.id??'',controls};}this.reviews.set(next);}
  existingScreens():Array<{path:string;doc:any}>{return readKnowledgeRecords(this.snapshot?.files??[]).filter(row=>row.doc.kind==='screen');}
  existingElements(screen:DiscoveryScreen):Array<{id:string;description:string}>{const linked=this.review(screen).link,target=this.existingScreens().find(item=>item.doc.id===linked);return Array.isArray(target?.doc.elements)?target.doc.elements.map((element:any)=>({id:String(element.id),description:String(element.description??element.id)})):[];}
  review(screen:DiscoveryScreen):ScreenReview{return this.reviews()[screen.id]??{include:true,id:screen.id,name:screen.name,route:screen.route,link:'',controls:{}};}
  controlReview(screen:DiscoveryScreen,control:DiscoveryControl):ControlReview{return this.review(screen).controls[control.id]??{include:control.locator_review_required!==true,label:control.label,locator:JSON.stringify(control.locator,null,2),link:'',options:Object.fromEntries((control.options??[]).map(option=>[option.id,option.locator_review_required!==true]))};}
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
  async act(action:'start'|'pause'|'resume'|'scan'|'end'):Promise<void>{const view=this.view();if(!view||!this.projectId)return;this.busy.set(true);this.error.set('');this.success.set('');try{const body={project_id:this.projectId,...(action==='start'?{browser_session_id:this.browserSessionId()}:{})};const response=await fetch(`/studio/api/discovery/${action}`,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify(body)});const data=await response.json() as DiscoveryView&{message?:string};if(!response.ok)throw new Error(data.message??'Studio could not update discovery.');this.view.set(data);this.ensureReviews(data);if(action==='end')this.browserSessionId.set('');}catch(error){this.error.set(error instanceof Error?error.message:'Studio could not update discovery.');}finally{this.busy.set(false);}}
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
