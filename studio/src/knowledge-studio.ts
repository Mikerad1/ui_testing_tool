import {ChangeDetectionStrategy,Component,EventEmitter,Input,Output,signal} from '@angular/core';
import {CommonModule} from '@angular/common';
import {parse,stringify} from 'yaml';
import {Button} from '@ui-sdk/angular/button';
import {StudioDraftApi,type StudioDraftSnapshot} from './draft-validation';
import {findKnowledgeReferences,mergeDraftChanges,newKnowledgeDocument,readKnowledgeRecords,rewriteKnowledgeReferences,type KnowledgeRecord} from './knowledge-model';

type Kind='application'|'role'|'screen'|'navigation_rules';
@Component({selector:'umb-knowledge-studio',standalone:true,imports:[CommonModule,Button],changeDetection:ChangeDetectionStrategy.OnPush,
styleUrl: "./knowledge-studio.css",
template: `
<section class="knowledge" aria-label="Project knowledge editor">
  <header><div><h2>Project knowledge</h2><p>Edit application, roles, screens, locators and navigation rules. Changes stay in draft until published.</p></div>
    <span class="editor-state" role="status">{{busy() ? 'Saving…' : dirty() ? 'Unsaved changes' : snapshot?.draft_revision ? 'Draft saved' : 'All changes saved'}}</span>
    <button uiButton type="button" (click)="reload()" [disabled]="busy() || disabled">Reload</button>
    <button uiButton class="primary" type="button" (click)="save()" [disabled]="busy() || !dirty() || disabled">Save draft</button>
  </header>
  @if(disabled){<p class="notice" role="status">Save the current flow to draft before editing project knowledge. This protects both sets of changes.</p>}
  @if(error()){<p class="error" role="alert">{{error()}}</p>}
  @if(notice()){<p class="notice" role="status">{{notice()}}</p>}
  @if(createOpen()){
    <section class="create-panel" aria-label="Create knowledge record">
      <label>Record type<select [value]="newKind()" (change)="setNewKind(value($event))"><option value="application">Application</option><option value="role">Role</option><option value="screen">Screen</option><option value="navigation_rules">Navigation rules</option></select></label>
      <label>Stable ID<input [value]="newId()" (input)="newId.set(value($event))" placeholder="e.g. billing-home"></label>
      <button type="button" class="add" (click)="createRecord()">Create draft</button>
      <button type="button" class="quiet" (click)="createOpen.set(false)">Cancel</button>
    </section>
  }
  <fieldset class="grid" [disabled]="disabled">
    <aside aria-label="Knowledge records">
      <div class="rail-title">PROJECT RECORDS <button uiButton type="button" (click)="beginCreate()" aria-label="Add record">+</button></div>
      @for(kind of kinds;track kind){<section><h3>{{kindLabel(kind)}}</h3>
        @for(item of recordsOf(kind);track item.path){<button uiButton type="button" class="record" [class.active]="item.path===selectedPath()" [attr.aria-pressed]="item.path===selectedPath()" (click)="select(item.path)"><b>{{item.doc.name || item.doc.id}}</b> <small>{{item.doc.id}}</small>@if(item.isDraft){<span class="record-state">Draft</span>}</button>}
      </section>}
      <p class="record-types">Record types: Application, Role, Screen, Navigation rules</p>
    </aside>
    @if(selected(); as row){
      <section class="record-editor" aria-label="Knowledge record form">
        <div class="record-heading"><div><h3>{{row.doc.name || row.doc.id}}</h3><div class="record-metadata"><span>{{kindLabel(row.doc.kind)}}</span>@if(row.isDraft){<span class="record-state">{{dirty() ? 'Draft · unsaved' : snapshot?.validation?.valid ? 'Draft · valid' : 'Draft'}}</span>}<small>{{row.path}}</small></div></div><button uiButton type="button" class="delete" (click)="requestDelete()">Delete</button></div>
        <div class="form" [class.screen-form]="row.doc.kind==='screen'">
          <label>Record ID<input [value]="row.doc.id" (input)="setField('id',value($event))"></label>
          <label>Name<input [value]="row.doc.name || ''" (input)="setField('name',value($event))"></label>
          @if(row.doc.kind==='application'){
            <label>Base URL<input [value]="row.doc.base_url || ''" (input)="setField('base_url',value($event))" placeholder="https://example.test"></label>
            <label>Start screen<select [value]="row.doc.start_screen || ''" (change)="setField('start_screen',value($event))"><option value="">None</option>@for(screen of screens();track screen.doc.id){<option [value]="screen.doc.id" [selected]="screen.doc.id===row.doc.start_screen">{{screen.doc.name}} · {{screen.doc.id}}</option>}</select></label>
            <section class="wide form-section"><h4>Route patterns</h4>
              @for(route of row.doc.route_patterns ?? [];track $index){<div class="route"><label>Path<input [value]="route.path" (input)="setArray('route_patterns',$index,'path',value($event))"></label><label>Screen<select [value]="route.screen" (change)="setArray('route_patterns',$index,'screen',value($event))"><option value="">Choose screen</option>@for(screen of screens();track screen.doc.id){<option [value]="screen.doc.id" [selected]="screen.doc.id===route.screen">{{screen.doc.name}} · {{screen.doc.id}}</option>}</select></label><button type="button" class="delete" (click)="remove('route_patterns',$index)">Remove</button></div>}
              <button type="button" class="add" (click)="addRoute()">+ Add route</button>
            </section>
          }
          @if(row.doc.kind==='role'){
            <label class="wide">Permissions<textarea rows="6" [value]="json(row.doc.permissions)" (input)="setJson('permissions',value($event))"></textarea><small>Permission names remain part of the role record; workflows refer to the role by its stable ID.</small></label>
          }
          @if(row.doc.kind==='screen'){
            <label>Route<input [value]="row.doc.route || ''" (input)="setField('route',value($event))"></label>
            <label>Landmarks (locator JSON)<textarea rows="5" [value]="json(row.doc.landmarks)" (input)="setJson('landmarks',value($event))"></textarea></label>
            <section class="wide form-section element-panel"><div class="panel-heading"><h4>Elements and locators</h4><button uiButton type="button" class="add" (click)="addElement()">+ Add element</button></div>
              @for(element of row.doc.elements ?? [];track $index){<details class="element-row"><summary>{{element.description || element.id}} · {{element.id}} <code class="locator-preview">{{compactLocator(element.locator)}}</code></summary><div class="form">
                <label>Element ID<input [value]="element.id" (input)="setElementId(element.id,value($event))"></label>
                <label>Description<input [value]="element.description || ''" (input)="setNested('elements',$index,'description',value($event))"></label>
                <label class="wide">Primary locator<textarea rows="3" [value]="json(element.locator)" (input)="setNestedJson('elements',$index,'locator',value($event))"></textarea><small>Choose by role, label, placeholder, test ID, text or CSS in the JSON object.</small></label>
                <label class="wide">Fallback locators<textarea rows="3" [value]="json(element.fallback_locators)" (input)="setNestedJson('elements',$index,'fallback_locators',value($event))"></textarea></label>
                <button type="button" class="delete" (click)="requestDeleteElement(element.id)">Remove element</button>
              </div></details>} @empty {<p class="empty-note">No elements yet. Add an element to define its locators.</p>}
            </section>
            <section class="wide form-section action-panel"><div class="panel-heading"><h4>Actions</h4><button uiButton type="button" class="add" (click)="addAction()">+ Add action</button></div>
              @for(action of row.doc.actions ?? [];track $index){<div class="route"><label>Action ID<input [value]="action.id" (input)="setNested('actions',$index,'id',value($event))"></label><label>Element<select [value]="action.element" (change)="setNested('actions',$index,'element',value($event))"><option value="">Choose element</option>@for(element of row.doc.elements ?? [];track element.id){<option [value]="element.id" [selected]="element.id===action.element">{{element.description || element.id}}</option>}</select></label><label>Navigates to<select [value]="action.effect?.navigates_to || ''" (change)="setActionTarget($index,value($event))"><option value="">No navigation</option>@for(screen of screens();track screen.doc.id){<option [value]="screen.doc.id" [selected]="screen.doc.id===action.effect?.navigates_to">{{screen.doc.name}} · {{screen.doc.id}}</option>}</select></label><button type="button" class="delete" (click)="remove('actions',$index)">Remove</button></div>}
            </section>
          }
          @if(row.doc.kind==='navigation_rules'){
            <section class="wide form-section"><h4>Navigation rules</h4>
              @for(rule of row.doc.rules ?? [];track $index;let ruleIndex=$index){<details open><summary>{{rule.id}} · {{rule.from}} → {{rule.to}}</summary><div class="form">
                <label>Rule ID<input [value]="rule.id" (input)="setNested('rules',$index,'id',value($event))"></label>
                <label>From screen<select [value]="rule.from" (change)="setNested('rules',$index,'from',value($event))"><option value="">Choose screen</option>@for(screen of screens();track screen.doc.id){<option [value]="screen.doc.id" [selected]="screen.doc.id===rule.from">{{screen.doc.name}} · {{screen.doc.id}}</option>}</select></label>
                <label>To screen<select [value]="rule.to" (change)="setNested('rules',$index,'to',value($event))"><option value="">Choose screen</option>@for(screen of screens();track screen.doc.id){<option [value]="screen.doc.id" [selected]="screen.doc.id===rule.to">{{screen.doc.name}} · {{screen.doc.id}}</option>}</select></label>
                <label>Trigger<select [value]="rule.via?.action" (change)="setViaAction($index,value($event))"><option value="click" [selected]="rule.via?.action==='click'">Click</option><option value="navigate" [selected]="rule.via?.action==='navigate'">Navigate</option></select></label>
                @if(rule.via?.action){<label>Trigger locator JSON (optional)<textarea rows="3" [value]="json(rule.via?.target || {})" (input)="setViaTarget($index,value($event))"></textarea><small>Applies to click and navigate triggers. Fields: by and value, plus optional role, name, exact.</small></label>}
                <section class="wide form-section"><h4>Preconditions</h4>
                  @for(check of rule.preconditions ?? [];track $index;let checkIndex=$index){<div class="route"><label>Check name<input [value]="preconditionKey(check)" (input)="setPrecondition(ruleIndex,checkIndex,'key',value($event))"></label><label>Expected value<input [value]="preconditionValue(check)" (input)="setPrecondition(ruleIndex,checkIndex,'value',value($event))"></label><button type="button" class="delete" (click)="removeRulePrecondition(ruleIndex,checkIndex)">Remove</button></div>}
                  <button type="button" class="add" (click)="addPrecondition(ruleIndex)">+ Add precondition</button>
                  <details><summary>Advanced preconditions JSON</summary><label class="wide">All checks as JSON<textarea rows="4" [value]="json(rule.preconditions || [])" (input)="setPreconditions(ruleIndex,value($event))"></textarea></label></details>
                </section>
                <section class="wide form-section"><h4>Verification</h4><label>Condition<input [value]="rule.verify?.condition || ''" (input)="setVerify(ruleIndex,'condition',value($event))" placeholder="visible, url_matches, text_contains"></label><label>Pattern (optional)<input [value]="rule.verify?.pattern || ''" (input)="setVerify(ruleIndex,'pattern',value($event))" placeholder="/reports"></label></section>
                <button type="button" class="delete" (click)="remove('rules',$index)">Remove rule</button>
              </div></details>}
              <button type="button" class="add" (click)="addRule()">+ Add navigation rule</button>
            </section>
          }
        </div>
        @if(idImpact().length){<section class="impact"><b>Rename impact · {{idImpact().length}} references</b><p>Saving updates the typed references below in this same draft.</p><ul>@for(ref of idImpact();track ref.path+ref.field){<li><code>{{ref.path}}</code> · {{ref.field}}</li>}</ul></section>}
        @if(deletePreview()!==null){<section class="impact warning"><b>Delete impact · {{deletePreview()!.length}} references</b><p>Removing {{pendingDelete?.label}}. Remaining references stay visible; the server validator blocks publication if any remain.</p><ul>@for(ref of deletePreview()!;track ref.path+ref.field){<li><code>{{ref.path}}</code> · {{ref.field}}</li>}</ul><button type="button" class="delete" (click)="confirmDelete()">Confirm delete</button><button type="button" class="quiet" (click)="deletePreview.set(null);pendingDelete=null">Cancel</button></section>}
        @if(rawError()){<p class="error" role="alert">Fix malformed JSON before saving.</p>}
        <footer><span>Draft files are separate from active agent knowledge. Stable ID changes update references in the same draft.</span><button uiButton class="primary" type="button" (click)="save()" [disabled]="busy() || !dirty()">Save draft</button></footer>
      </section>
    }@else{<section class="empty"><h3>No knowledge records yet</h3><p>Add an application, role, screen or navigation-rules record.</p><button type="button" class="add" (click)="beginCreate()">Add record</button></section>}
  </fieldset>
</section>`
})
export class KnowledgeStudioComponent {
  @Input() projectId=''; @Input() snapshot:StudioDraftSnapshot|null=null; @Input() disabled=false; @Output() updated=new EventEmitter<StudioDraftSnapshot>();
  readonly kinds:Kind[]=['application','role','screen','navigation_rules'];
  readonly createOpen=signal(false);readonly newKind=signal<Kind>('screen');readonly newId=signal('');
  readonly selectedPath=signal('');readonly dirty=signal(false);readonly busy=signal(false);readonly error=signal('');readonly notice=signal('');readonly rawError=signal('');readonly deletePreview=signal<ReturnType<typeof findKnowledgeReferences>|null>(null);
  private overrides=new Map<string,string|null>();private created=new Map<string,any>();private lastImpact:ReturnType<typeof findKnowledgeReferences>=[];pendingDelete:{type:'record'|'element';path:string;id?:string;owner?:string;label:string}|null=null;
  constructor(private api:StudioDraftApi){}
  compactLocator(locator:unknown):string {
    if(!locator)return 'No primary locator';
    return JSON.stringify(locator);
  }
  records():KnowledgeRecord[]{const files=(this.snapshot?.files??[]).flatMap(file=>{const content=this.overrides.has(file.path)?this.overrides.get(file.path):file.content;return content===null?[]:[{...file,content:content??file.content}];});const base=readKnowledgeRecords(files);for(const [path,doc] of this.created)if(!base.some(x=>x.path===path)&&this.overrides.get(path)!==null)base.push({path,doc,isDraft:true});return base.sort((a,b)=>a.doc.kind.localeCompare(b.doc.kind)||String(a.doc.name??a.doc.id).localeCompare(String(b.doc.name??b.doc.id)));}
  recordsOf(kind:Kind):KnowledgeRecord[]{return this.records().filter(x=>x.doc.kind===kind);}
  selected():KnowledgeRecord|undefined{return this.records().find(x=>x.path===this.selectedPath());}
  screens():KnowledgeRecord[]{return this.records().filter(x=>x.doc.kind==='screen');}
  kindLabel(kind:string):string{return({application:'Application',role:'Roles',screen:'Screens',navigation_rules:'Navigation rules',workflow:'Workflows'}as Record<string,string>)[kind]??kind;}
  value(e:Event):string{return(e.target as HTMLInputElement|HTMLSelectElement|HTMLTextAreaElement).value;}
  setNewKind(value:string):void{if(this.kinds.includes(value as Kind)){this.newKind.set(value as Kind);this.newId.set('new_'+value);}}
  json(v:unknown):string{return JSON.stringify(v??[],null,2);}
  select(path:string):void{if(this.dirty()&&!confirm('Discard unsaved knowledge edits and select another record?'))return;const r=this.records().find(x=>x.path===path);if(!r)return;this.selectedPath.set(path);this.dirty.set(false);this.deletePreview.set(null);this.pendingDelete=null;this.lastImpact=[];this.error.set('');}
  beginCreate():void{if(this.dirty()&&!confirm('Discard unsaved edits and add a record?'))return;this.dirty.set(false);this.createOpen.set(true);this.newId.set('new_'+this.newKind());this.error.set('');}
  createRecord():void{const kind=this.newKind(),id=this.newId().trim();if(!/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/.test(id)){this.error.set('Use a stable ID with letters, numbers, underscores, or hyphens.');return;}if(this.records().some(x=>x.doc.kind===kind&&x.doc.id===id)){this.error.set('That record ID already exists.');return;}const path='knowledge/studio/'+id+'.yaml';if(this.records().some(x=>x.path===path)){this.error.set('That file already exists.');return;}const doc=newKnowledgeDocument(kind,id);this.created.set(path,doc);this.overrides.set(path,stringify(doc,{indent:2}));this.selectedPath.set(path);this.dirty.set(true);this.createOpen.set(false);this.error.set('');this.notice.set('New record will be saved as a draft.');}
  private mutate(f:(d:any)=>void):void{const r=this.selected();if(!r)return;const d=structuredClone(r.doc);f(d);this.overrides.set(r.path,stringify(d,{indent:2,lineWidth:108}));this.dirty.set(true);this.error.set('');this.notice.set('');this.rawError.set('');}
  setField(k:string,v:string):void{const row=this.selected();if(!row)return;if(k==='id'&&!/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/.test(v)){this.error.set('Record IDs use letters, numbers, underscores, and hyphens.');return;}if(k==='id'&&v!==row.doc.id&&this.records().some(x=>x.path!==row.path&&x.doc.kind===row.doc.kind&&x.doc.id===v)){this.error.set('That ID is already used by another record of this type.');return;}if(k==='id'&&v!==row.doc.id&&['screen','role'].includes(row.doc.kind)){const refs=findKnowledgeReferences(this.records(),row.doc.kind,row.doc.id,row.doc.kind==='screen'?row.doc.id:undefined);this.lastImpact=[...this.lastImpact,...refs];for(const [p,c]of rewriteKnowledgeReferences(this.records(),row.doc.kind,row.doc.id,v,row.doc.kind==='screen'?row.doc.id:undefined))this.overrides.set(p,c);}this.mutate(d=>{if(v==='')delete d[k];else d[k]=v;});}
  setArray(field:string,i:number,k:string,v:string):void{this.mutate(d=>{if(d[field]?.[i])d[field][i][k]=v;});}
  addRoute():void{this.mutate(d=>{d.route_patterns??=[];d.route_patterns.push({path:'/',screen:''});});}
  remove(field:string,i:number):void{this.mutate(d=>d[field]?.splice(i,1));}
  setJson(k:string,v:string):void{try{const value=JSON.parse(v);this.mutate(d=>d[k]=value);}catch{this.rawError.set('Malformed JSON');}}
  addElement():void{this.mutate(d=>{d.elements??=[];d.elements.push({id:'element_'+(d.elements.length+1),description:'',locator:{by:'test_id',value:'replace-with-test-id'},fallback_locators:[]});});}
  setNested(field:string,i:number,k:string,v:string):void{this.mutate(d=>{if(d[field]?.[i]){if(v)d[field][i][k]=v;else delete d[field][i][k];}});}
  setElementId(oldId:string,newId:string):void{const row=this.selected();if(!row||row.doc.kind!=='screen')return;if(!/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/.test(newId)){this.error.set('Element IDs use letters, numbers, underscores, and hyphens.');return;}if(row.doc.elements?.some((e:any)=>e.id!==oldId&&e.id===newId)){this.error.set('That element ID is already used on this screen.');return;}if(oldId!==newId){const refs=findKnowledgeReferences(this.records(),'element',oldId,row.doc.id);this.lastImpact=[...this.lastImpact,...refs];for(const [p,c]of rewriteKnowledgeReferences(this.records(),'element',oldId,newId,row.doc.id))this.overrides.set(p,c);}this.mutate(d=>{const element=d.elements?.find((e:any)=>e.id===oldId);if(element)element.id=newId;});}
  setNestedJson(field:string,i:number,k:string,v:string):void{try{const value=JSON.parse(v);this.mutate(d=>{if(d[field]?.[i])d[field][i][k]=value;});}catch{this.rawError.set('Malformed JSON');}}
  addAction():void{this.mutate(d=>{d.actions??=[];d.actions.push({id:'action_'+(d.actions.length+1),element:d.elements?.[0]?.id??''});});}
  setActionTarget(i:number,v:string):void{this.mutate(d=>{const a=d.actions?.[i];if(!a)return;a.effect??={};if(v)a.effect.navigates_to=v;else{delete a.effect.navigates_to;if(!Object.keys(a.effect).length)delete a.effect;}});}
  addRule():void{this.mutate(d=>{d.rules??=[];const s=this.screens()[0]?.doc.id??'';d.rules.push({id:'rule_'+(d.rules.length+1),from:s,to:s,via:{action:'click',target:{by:'test_id',value:'replace-with-test-id'}},preconditions:[],verify:{condition:'visible'}});});}
  setViaAction(i:number,value:string):void{this.mutate(d=>{const r=d.rules?.[i];if(r){r.via??={};r.via.action=value;}});}
  setViaTarget(i:number,value:string):void{try{const target=JSON.parse(value);this.mutate(d=>{const r=d.rules?.[i];if(r?.via)r.via.target=target;});}catch{this.rawError.set('Malformed locator JSON');}}
  preconditionKey(check:any):string{return check&&typeof check==='object'?String(Object.keys(check)[0]??'state'):'';}
  preconditionValue(check:any):string{if(!check||typeof check!=='object')return'';const key=Object.keys(check)[0];const value=check[key];return typeof value==='string'?value:JSON.stringify(value);}
  addPrecondition(i:number):void{this.mutate(d=>{const r=d.rules?.[i];if(r){r.preconditions??=[];r.preconditions.push({state:'authenticated'});}});}
  setPrecondition(i:number,j:number,field:'key'|'value',value:string):void{this.mutate(d=>{const check=d.rules?.[i]?.preconditions?.[j];if(!check||typeof check!=='object')return;const prior=this.preconditionKey(check);if(field==='key'){if(!/^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(value))return;const previous=check[prior];delete check[prior];check[value]=previous;}else{let parsed:any=value;try{parsed=JSON.parse(value);}catch{}check[prior||'state']=parsed;}});}
  removeRulePrecondition(i:number,j:number):void{this.mutate(d=>d.rules?.[i]?.preconditions?.splice(j,1));}
  setPreconditions(i:number,value:string):void{try{const checks=JSON.parse(value);if(!Array.isArray(checks))throw new Error();this.mutate(d=>{if(d.rules?.[i])d.rules[i].preconditions=checks;});}catch{this.rawError.set('Preconditions must be a JSON array.');}}
  setVerify(i:number,key:'condition'|'pattern',value:string):void{this.mutate(d=>{const r=d.rules?.[i];if(!r)return;r.verify??={condition:''};if(value)r.verify[key]=value;else delete r.verify[key];if(!r.verify.condition&&!r.verify.pattern)delete r.verify;});}
  idImpact():ReturnType<typeof findKnowledgeReferences>{return[...new Map(this.lastImpact.map(ref=>[ref.path+'|'+ref.field,ref])).values()];}
  requestDelete():void{const r=this.selected();if(!r)return;const kind=r.doc.kind==='role'?'role':r.doc.kind==='screen'?'screen':r.doc.kind==='workflow'?'workflow':undefined;this.pendingDelete={type:'record',path:r.path,label:`${this.kindLabel(r.doc.kind)} “${r.doc.name||r.doc.id}”`};this.deletePreview.set(kind?findKnowledgeReferences(this.records(),kind,r.doc.id,kind==='screen'?r.doc.id:undefined):[]);}
  requestDeleteElement(id:string):void{const r=this.selected();if(!r||r.doc.kind!=='screen')return;this.pendingDelete={type:'element',path:r.path,id,owner:r.doc.id,label:`element “${id}”`};this.deletePreview.set(findKnowledgeReferences(this.records(),'element',id,r.doc.id));}
  confirmDelete():void{const pending=this.pendingDelete;if(!pending)return;if(pending.type==='element'){const r=this.selected();if(!r||r.path!==pending.path)return;const index=r.doc.elements?.findIndex((e:any)=>e.id===pending.id)??-1;if(index>=0)this.mutate(d=>d.elements.splice(index,1));}else{if(this.created.has(pending.path)){this.created.delete(pending.path);this.overrides.delete(pending.path);}else this.overrides.set(pending.path,null);this.selectedPath.set('');this.dirty.set(true);this.notice.set('Delete staged. The project validator blocks publication if references remain.');}this.pendingDelete=null;this.deletePreview.set(null);}
  allChanges():Array<{path:string;content:string|null}>{const state=this.snapshot;if(!state)throw new Error('Reload before saving.');return mergeDraftChanges(state,this.overrides);}
  async save():Promise<void>{const s=this.snapshot;if(!s||s.stale){this.error.set('Project files changed. Reload before saving.');return;}if(this.rawError()){this.error.set('Fix malformed JSON first.');return;}this.busy.set(true);this.error.set('');try{const result=await this.api.save({base_revision:s.source_revision,draft_revision:s.draft_revision,changes:this.allChanges()},this.projectId);if(!result.draft_revision)throw new Error('Nothing changed. Reload and try again.');const updated=await this.api.get();this.updated.emit(updated);this.overrides.clear();this.created.clear();this.dirty.set(false);this.lastImpact=[];this.pendingDelete=null;this.notice.set(updated.validation.valid?'Draft saved and validated. Publish when ready.':'Draft saved. Fix validation issues before publishing.');}catch(e){this.error.set(e instanceof Error?e.message:'Could not save knowledge.');}finally{this.busy.set(false);}}
  async reload():Promise<void>{if(this.dirty()&&!confirm('Discard unsaved edits and reload?'))return;this.busy.set(true);try{const s=await this.api.get();this.updated.emit(s);this.overrides.clear();this.created.clear();this.dirty.set(false);this.lastImpact=[];const rows=readKnowledgeRecords(s.files),first=rows.find(x=>x.path===this.selectedPath())??rows[0];this.selectedPath.set(first?.path??'');this.createOpen.set(false);this.notice.set('Reloaded the latest project draft.');}catch(e){this.error.set(e instanceof Error?e.message:'Could not reload.');}finally{this.busy.set(false);}}
}
