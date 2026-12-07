import { ChangeDetectionStrategy, Component, EventEmitter, Input, OnChanges, Output, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Button } from '@ui-sdk/angular/button';

type Claim = { resource: string; mode: 'shared' | 'exclusive' };
type Rules = {
  version: 1; resources: string[];
  screens: Record<string, { uses: Claim[] }>;
  actions: Record<string, Record<string, { uses: Claim[] }>>;
  workflows: Record<string, { uses: Claim[] }>;
  scopes: Record<string, { screens: string[]; uses: Claim[] }>;
};
type Catalog = { screens: Array<{ id: string; actions: string[] }>; workflows: string[] };
type Snapshot = { project_id: string; path: string; configured: boolean; source_revision: string; rules_revision: string; rules: Rules; references: Catalog; draft_blocking: boolean };
const emptyRules = (): Rules => ({ version: 1, resources: [], screens: {}, actions: {}, workflows: {}, scopes: {} });

@Component({
  selector: 'umb-coordination-configuration',
  standalone: true,
  imports: [CommonModule, Button],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="coord-panel" aria-label="Project coordination rules">
      <header><div><h3>Coordination rules</h3><p>Project-scoped resource sharing and lease rules.</p></div><button uiButton type="button" (click)="reload()" [disabled]="busy()">Refresh rules</button></header>
      @if (error()) { <p class="alert" role="alert">{{error()}}</p> }
      @if (notice()) { <p class="notice" role="status">{{notice()}}</p> }
      @if (draftBlocking()) { <p class="alert">Save or discard the open Studio draft before applying coordination rules.</p> }
      @if (snapshot(); as state) {
        <div class="meta">Project <b>{{projectId}}</b> · {{state.configured ? state.path : state.path + ' · will be added to project config'}}</div>
        <p class="help">This editor only reads and writes the selected project’s local coordination file. Cross-project references are not offered. Changes are restart-only: no active lease is reset or replaced.</p>
        <details open><summary>Resources ({{rules().resources.length}})</summary>
          @for (resource of rules().resources; track $index; let i = $index) { <div class="row"><label>Resource ID<input [value]="resource" (input)="setResource(i,inputValue($event))" [disabled]="disabled || busy()"></label><button type="button" class="remove" (click)="removeResource(i)" [disabled]="disabled || busy()">Remove</button></div> }
          <button type="button" class="minor" (click)="addResource()" [disabled]="disabled || busy()">+ Resource</button>
        </details>
        <details><summary>Screen resource rules ({{screenEntries().length}})</summary>
          @for (entry of screenEntries(); track entry.id) {
            <section class="record"><header><b>{{entry.id}}</b><button type="button" class="remove" (click)="removeScreen(entry.id)" [disabled]="disabled || busy()">Remove</button></header>
              @for (claim of entry.rule.uses; track $index; let ci = $index) { <div class="claim"><select [value]="claim.resource" (change)="setClaim('screen',entry.id,'',ci,'resource',inputValue($event))" [disabled]="disabled || busy()">@for (resource of rules().resources; track resource) { <option [value]="resource">{{resource}}</option> }</select><select [value]="claim.mode" (change)="setClaim('screen',entry.id,'',ci,'mode',inputValue($event))" [disabled]="disabled || busy()"><option value="shared">Shared</option><option value="exclusive">Exclusive</option></select><button type="button" class="remove" (click)="removeClaim('screen',entry.id,'',ci)" [disabled]="disabled || busy()">×</button></div> }
              <button type="button" class="minor" (click)="addClaim('screen',entry.id)" [disabled]="disabled || busy() || !rules().resources.length">+ Claim</button>
            </section>
          }
          <div class="add-row"><select #screenChoice aria-label="Known project screen">@for (screen of state.references.screens; track screen.id) { <option [value]="screen.id">{{screen.id}}</option> }</select><button type="button" class="minor" (click)="addScreen(screenChoice.value)" [disabled]="disabled || busy() || !state.references.screens.length">+ Screen rule</button></div>
        </details>
        <details><summary>Action resource rules ({{actionEntries().length}})</summary>
          @for (entry of actionEntries(); track entry.screen + ':' + entry.action) {
            <section class="record"><header><b>{{entry.screen}} · {{entry.action}}</b><button type="button" class="remove" (click)="removeAction(entry.screen,entry.action)" [disabled]="disabled || busy()">Remove</button></header>
              @for (claim of entry.rule.uses; track $index; let ci = $index) { <div class="claim"><select [value]="claim.resource" (change)="setClaim('action',entry.screen,entry.action,ci,'resource',inputValue($event))" [disabled]="disabled || busy()">@for (resource of rules().resources; track resource) { <option [value]="resource">{{resource}}</option> }</select><select [value]="claim.mode" (change)="setClaim('action',entry.screen,entry.action,ci,'mode',inputValue($event))" [disabled]="disabled || busy()"><option value="shared">Shared</option><option value="exclusive">Exclusive</option></select><button type="button" class="remove" (click)="removeClaim('action',entry.screen,entry.action,ci)" [disabled]="disabled || busy()">×</button></div> }
              <button type="button" class="minor" (click)="addClaim('action',entry.screen,entry.action)" [disabled]="disabled || busy() || !rules().resources.length">+ Claim</button>
            </section>
          }
          <div class="add-row"><select #actionScreen aria-label="Known project screen">@for (screen of state.references.screens; track screen.id) { <option [value]="screen.id">{{screen.id}}</option> }</select><select #actionChoice aria-label="Known action">@for (action of actionsFor(actionScreen.value,state.references); track action) { <option [value]="action">{{action}}</option> }</select><button type="button" class="minor" (click)="addAction(actionScreen.value,actionChoice.value)" [disabled]="disabled || busy() || !actionsFor(actionScreen.value,state.references).length">+ Action rule</button></div>
        </details>
        <details><summary>Workflow resource rules ({{workflowEntries().length}})</summary>
          @for (entry of workflowEntries(); track entry.id) {
            <section class="record"><header><b>{{entry.id}}</b><button type="button" class="remove" (click)="removeWorkflow(entry.id)" [disabled]="disabled || busy()">Remove</button></header>
              @for (claim of entry.rule.uses; track $index; let ci = $index) { <div class="claim"><select [value]="claim.resource" (change)="setClaim('workflow',entry.id,'',ci,'resource',inputValue($event))" [disabled]="disabled || busy()">@for (resource of rules().resources; track resource) { <option [value]="resource">{{resource}}</option> }</select><select [value]="claim.mode" (change)="setClaim('workflow',entry.id,'',ci,'mode',inputValue($event))" [disabled]="disabled || busy()"><option value="shared">Shared</option><option value="exclusive">Exclusive</option></select><button type="button" class="remove" (click)="removeClaim('workflow',entry.id,'',ci)" [disabled]="disabled || busy()">×</button></div> }
              <button type="button" class="minor" (click)="addClaim('workflow',entry.id)" [disabled]="disabled || busy() || !rules().resources.length">+ Claim</button>
            </section>
          }
          <div class="add-row"><select #workflowChoice aria-label="Known project workflow">@for (workflow of state.references.workflows; track workflow) { <option [value]="workflow">{{workflow}}</option> }</select><button type="button" class="minor" (click)="addWorkflow(workflowChoice.value)" [disabled]="disabled || busy() || !state.references.workflows.length">+ Workflow rule</button></div>
        </details>
        <details><summary>Shared scopes ({{scopeEntries().length}})</summary>
          @for (entry of scopeEntries(); track entry.id) {
            <section class="record"><header><label>Scope ID<input [value]="entry.id" (input)="renameScope(entry.id,inputValue($event))" [disabled]="disabled || busy()"></label><button type="button" class="remove" (click)="removeScope(entry.id)" [disabled]="disabled || busy()">Remove</button></header>
              <p class="help">Screens included in this shared scope</p><div class="screen-picks">@for (screen of state.references.screens; track screen.id) { <label><input type="checkbox" [checked]="entry.rule.screens.includes(screen.id)" (change)="toggleScopeScreen(entry.id,screen.id,checked($event))" [disabled]="disabled || busy()"> {{screen.id}}</label> }</div>
              @for (claim of entry.rule.uses; track $index; let ci = $index) { <div class="claim"><select [value]="claim.resource" (change)="setClaim('scope',entry.id,'',ci,'resource',inputValue($event))" [disabled]="disabled || busy()">@for (resource of rules().resources; track resource) { <option [value]="resource">{{resource}}</option> }</select><select [value]="claim.mode" (change)="setClaim('scope',entry.id,'',ci,'mode',inputValue($event))" [disabled]="disabled || busy()"><option value="shared">Shared</option><option value="exclusive">Exclusive</option></select><button type="button" class="remove" (click)="removeClaim('scope',entry.id,'',ci)" [disabled]="disabled || busy()">×</button></div> }
              <button type="button" class="minor" (click)="addClaim('scope',entry.id)" [disabled]="disabled || busy() || !rules().resources.length">+ Claim</button>
            </section>
          }
          <button type="button" class="minor" (click)="addScope()" [disabled]="disabled || busy()">+ Scope</button>
        </details>
        @if (hasChanges() && !review()) { <div class="footer"><span>Unpublished · nothing written</span><button uiButton type="button" (click)="review.set(true)" [disabled]="disabled || busy() || draftBlocking()">Review impact</button></div> }
        @if (review()) { <section class="review"><h4>Review coordination changes</h4><p>{{changeSummary()}}</p><p>Valid references are checked against this project’s current YAML knowledge/workflows. Saving only updates this project file for the next restart; active sessions and leases are left untouched.</p>
          <div class="footer"><button type="button" class="minor" (click)="review.set(false)">Back to edit</button><button uiButton type="button" (click)="apply()" [disabled]="disabled || busy() || draftBlocking()">{{busy() ? 'Saving…' : 'Save reviewed rules'}}</button></div></section> }
      }
    </section>
  `,
  styles: [`
    .coord-panel>header>button{font:inherit;font-size:12px;min-height:32px;padding:0 10px;border:1px solid #47616a;border-radius:5px;color:#ecdfd0;background:#233a45;cursor:pointer}.coord-panel>header>button:hover:not(:disabled){background:#2f4853}.coord-panel>header>button:focus-visible{outline:2px solid #f2b185;outline-offset:3px}.coord-panel>header>button:disabled{opacity:.58;cursor:default}
    :host{display:block;color:#e8eeeb;font:inherit}.coord-panel{padding:13px 0}.coord-panel>header,.record>header,.footer,.row{display:flex;align-items:center;justify-content:space-between;gap:9px}.coord-panel h3{margin:0;font-size:12px}.coord-panel p{margin:4px 0;color:#a6b8ba;font-size:9px;line-height:1.5}.meta,.record{padding:9px;border:1px solid #354b52;border-radius:4px;background:#162a33;color:#bdccca;font-size:9px}.meta{margin:9px 0}.meta b{color:#e4ebe7}.help{color:#9db1b2!important}.coord-panel details{margin-top:8px;border:1px solid #30464d;border-radius:4px;background:#142630}.coord-panel summary{padding:9px;color:#e1e9e5;font-size:10px;font-weight:650;cursor:pointer}.coord-panel label{display:grid;gap:4px;color:#c9d5d3;font-size:9px}.coord-panel input:not([type=checkbox]),.coord-panel select{min-width:0;min-height:28px;padding:5px 7px;border:1px solid #405861;border-radius:4px;background:#172c36;color:#edf2ee;font:inherit;font-size:9px}.coord-panel input[type=checkbox]{accent-color:#e8a171}.row,.claim,.add-row{margin:8px;padding:7px;border-bottom:1px solid #2c4148}.row label{flex:1}.record{display:grid;gap:7px;margin:8px}.record>header{padding-bottom:6px;border-bottom:1px solid #30434a;color:#e0e9e5}.claim{display:grid;grid-template-columns:1fr 1fr auto;gap:5px;padding:4px;margin:4px 0}.add-row{display:flex;gap:6px;align-items:end}.add-row select{flex:1}.screen-picks{display:flex;flex-wrap:wrap;gap:8px}.screen-picks label{display:flex;align-items:center}.minor,.remove{border:1px solid #405760;border-radius:4px;background:#1a303a;color:#e6b08b;padding:5px 8px;font-size:9px;cursor:pointer}.remove{flex:none}.minor:hover,.remove:hover{border-color:#e6a075}.footer{margin-top:10px;padding-top:9px;border-top:1px solid #30434c;color:#a0b3b5;font-size:9px}.review{margin-top:10px;padding:11px;border:1px solid #52665d;border-radius:4px;background:#172c32}.review h4{margin:0;font-size:11px}.alert,.notice{padding:8px;border:1px solid #8d5550;border-radius:4px;background:#382b2d;color:#ffc1b5!important;font-size:10px}.notice{border-color:#47725e;background:#18342d;color:#a9e3c5!important}@media(max-width:650px){.claim{grid-template-columns:1fr 1fr auto}.add-row{flex-wrap:wrap}}
  `],
})
export class CoordinationConfigurationComponent implements OnChanges {
  @Input({ required: true }) projectId = '';
  @Input() disabled = false;
  @Output() updated = new EventEmitter<void>();
  readonly snapshot = signal<Snapshot | null>(null);
  readonly rules = signal<Rules>(emptyRules());
  readonly baseline = signal('');
  readonly busy = signal(false);
  readonly draftBlocking = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  readonly review = signal(false);
  ngOnChanges(): void { void this.reload(); }
  async reload(): Promise<void> {
    if (!this.projectId) return;
    this.busy.set(true); this.error.set(''); this.notice.set(''); this.review.set(false);
    try {
      const response = await fetch('/studio/api/coordination', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      const result = await response.json() as Snapshot & { message?: string };
      if (!response.ok) throw new Error(result.message ?? 'Could not load project coordination rules.');
      if (result.project_id !== this.projectId) throw new Error('The selected project changed. Refresh Studio before editing.');
      this.snapshot.set(result); this.rules.set(structuredClone(result.rules)); this.baseline.set(JSON.stringify(result.rules)); this.draftBlocking.set(result.draft_blocking);
    } catch (error) { this.snapshot.set(null); this.error.set(error instanceof Error ? error.message : 'Could not load coordination rules.'); }
    finally { this.busy.set(false); }
  }
  checked(event: Event): boolean { return (event.target as HTMLInputElement).checked; }
  inputValue(event: Event): string { return (event.target as HTMLInputElement | HTMLSelectElement).value; }
  private mutate(change: (rules: Rules) => void): void { const next = structuredClone(this.rules()); change(next); this.rules.set(next); this.review.set(false); this.error.set(''); }
  hasChanges(): boolean { return JSON.stringify(this.rules()) !== this.baseline(); }
  changeSummary(): string {
    const rules = this.rules();
    return rules.resources.length + ' resources · ' + Object.keys(rules.screens).length + ' screens · ' + Object.values(rules.actions).reduce((count, actions) => count + Object.keys(actions).length, 0) + ' actions · ' + Object.keys(rules.workflows).length + ' workflows · ' + Object.keys(rules.scopes).length + ' scopes';
  }
  screenEntries(): Array<{id:string;rule:{uses:Claim[]}}> { return Object.entries(this.rules().screens).map(([id,rule])=>({id,rule})); }
  actionEntries(): Array<{screen:string;action:string;rule:{uses:Claim[]}}> { return Object.entries(this.rules().actions).flatMap(([screen,actions])=>Object.entries(actions).map(([action,rule])=>({screen,action,rule}))); }
  workflowEntries(): Array<{id:string;rule:{uses:Claim[]}}> { return Object.entries(this.rules().workflows).map(([id,rule])=>({id,rule})); }
  scopeEntries(): Array<{id:string;rule:{screens:string[];uses:Claim[]}}> { return Object.entries(this.rules().scopes).map(([id,rule])=>({id,rule})); }
  actionsFor(screenId: string, catalog: Catalog): string[] { return catalog.screens.find(item=>item.id===screenId)?.actions ?? []; }
  addResource(): void { this.mutate(rules=>{let index=rules.resources.length+1,id='resource-'+index;while(rules.resources.includes(id))id='resource-'+(++index);rules.resources.push(id);}); }
  setResource(index:number,value:string): void { this.mutate(rules=>{if(index>=0&&index<rules.resources.length)rules.resources[index]=value;}); }
  removeResource(index:number): void { this.mutate(rules=>{const [id]=rules.resources.splice(index,1);if(!id)return;for(const rule of Object.values(rules.screens))rule.uses=rule.uses.filter(claim=>claim.resource!==id);for(const actions of Object.values(rules.actions))for(const rule of Object.values(actions))rule.uses=rule.uses.filter(claim=>claim.resource!==id);for(const rule of Object.values(rules.workflows))rule.uses=rule.uses.filter(claim=>claim.resource!==id);for(const rule of Object.values(rules.scopes))rule.uses=rule.uses.filter(claim=>claim.resource!==id);}); }
  addScreen(id:string): void { if(!id)return;this.mutate(rules=>{if(!Object.hasOwn(rules.screens,id))rules.screens[id]={uses:[]};}); }
  removeScreen(id:string): void { this.mutate(rules=>{delete rules.screens[id];delete rules.actions[id];for(const scope of Object.values(rules.scopes))scope.screens=scope.screens.filter(screen=>screen!==id);}); }
  addAction(screen:string,action:string): void { if(!screen||!action)return;this.mutate(rules=>{rules.actions[screen]??={};if(!Object.hasOwn(rules.actions[screen]!,action))rules.actions[screen]![action]={uses:[]};}); }
  removeAction(screen:string,action:string): void { this.mutate(rules=>{delete rules.actions[screen]?.[action];if(rules.actions[screen]&&!Object.keys(rules.actions[screen]!).length)delete rules.actions[screen];}); }
  addWorkflow(id:string): void { if(!id)return;this.mutate(rules=>{if(!Object.hasOwn(rules.workflows,id))rules.workflows[id]={uses:[]};}); }
  removeWorkflow(id:string): void { this.mutate(rules=>{delete rules.workflows[id];}); }
  addScope(): void { this.mutate(rules=>{let index=Object.keys(rules.scopes).length+1,id='scope-'+index;while(Object.hasOwn(rules.scopes,id))id='scope-'+(++index);rules.scopes[id]={screens:[],uses:[]};}); }
  renameScope(oldId:string,newId:string): void { this.mutate(rules=>{if(!Object.hasOwn(rules.scopes,oldId)||!newId||Object.hasOwn(rules.scopes,newId))return;const rule=rules.scopes[oldId]!;delete rules.scopes[oldId];rules.scopes[newId]=rule;}); }
  removeScope(id:string): void { this.mutate(rules=>{delete rules.scopes[id];}); }
  toggleScopeScreen(id:string,screen:string,on:boolean): void { this.mutate(rules=>{const rule=rules.scopes[id];if(!rule)return;if(on&&!rule.screens.includes(screen))rule.screens.push(screen);else if(!on)rule.screens=rule.screens.filter(item=>item!==screen);}); }
  private claims(kind:'screen'|'action'|'workflow'|'scope',id:string,action:string):Claim[]|undefined {
    const rules=this.rules();return kind==='screen'?rules.screens[id]?.uses:kind==='action'?rules.actions[id]?.[action]?.uses:kind==='workflow'?rules.workflows[id]?.uses:rules.scopes[id]?.uses;
  }
  private setClaims(rules:Rules,kind:'screen'|'action'|'workflow'|'scope',id:string,action:string,claims:Claim[]):void {
    if(kind==='screen'&&rules.screens[id])rules.screens[id]!.uses=claims;
    else if(kind==='action'&&rules.actions[id]?.[action])rules.actions[id]![action]!.uses=claims;
    else if(kind==='workflow'&&rules.workflows[id])rules.workflows[id]!.uses=claims;
    else if(kind==='scope'&&rules.scopes[id])rules.scopes[id]!.uses=claims;
  }
  addClaim(kind:'screen'|'action'|'workflow'|'scope',id:string,action=''):void {
    if(!this.rules().resources.length)return;
    this.mutate(rules=>{const claims=kind==='screen'?rules.screens[id]?.uses:kind==='action'?rules.actions[id]?.[action]?.uses:kind==='workflow'?rules.workflows[id]?.uses:rules.scopes[id]?.uses;if(claims)claims.push({resource:rules.resources[0]!,mode:'exclusive'});});
  }
  setClaim(kind:'screen'|'action'|'workflow'|'scope',id:string,action:string,index:number,key:'resource'|'mode',value:string):void {
    this.mutate(rules=>{const claims=kind==='screen'?rules.screens[id]?.uses:kind==='action'?rules.actions[id]?.[action]?.uses:kind==='workflow'?rules.workflows[id]?.uses:rules.scopes[id]?.uses;const claim=claims?.[index];if(!claim)return;if(key==='resource'){if(rules.resources.includes(value))claim.resource=value;}else if(value==='shared'||value==='exclusive')claim.mode=value;});
  }
  removeClaim(kind:'screen'|'action'|'workflow'|'scope',id:string,action:string,index:number):void { this.mutate(rules=>{const claims=kind==='screen'?rules.screens[id]?.uses:kind==='action'?rules.actions[id]?.[action]?.uses:kind==='workflow'?rules.workflows[id]?.uses:rules.scopes[id]?.uses;claims?.splice(index,1);}); }
  async apply(): Promise<void> {
    const state=this.snapshot();if(!state||!this.hasChanges()||!this.review())return;
    this.busy.set(true);this.error.set('');this.notice.set('');
    try{
      const response=await fetch('/studio/api/coordination/apply',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({project_id:this.projectId,source_revision:state.source_revision,rules_revision:state.rules_revision,rules:this.rules()})});
      const result=await response.json() as {message?:string};if(!response.ok)throw new Error(result.message??'Coordination rules were not applied.');
      await this.reload();this.notice.set(result.message??'Reviewed coordination rules saved for a deliberate restart.');this.updated.emit();
    }catch(error){this.error.set(error instanceof Error?error.message:'Coordination rules were not applied.');}
    finally{this.busy.set(false);}
  }
}
