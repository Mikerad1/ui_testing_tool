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
      <header><div><h2>Coordination rules</h2><p>Resources · Screen rules · Action rules · Workflow rules · Shared scopes</p></div><button uiButton type="button" (click)="reload()" [disabled]="busy()">Refresh rules</button></header>
      @if (error()) { <p class="alert" role="alert">{{error()}}</p> }
      @if (notice()) { <p class="notice" role="status">{{notice()}}</p> }
      @if (draftBlocking()) { <p class="alert">Save or discard the open Studio draft before applying coordination rules.</p> }
      @if (snapshot(); as state) {
        <div class="meta">Project <b>{{projectId}}</b> · {{state.configured ? state.path : state.path + ' · will be added to project config'}}</div>
        <p class="help">Choose resources and references from this project only.</p>
        @if (!rules().resources.length && !screenEntries().length && !actionEntries().length && !workflowEntries().length && !scopeEntries().length) {
          <div class="rules-empty"><strong>No coordination rules configured</strong><p>Add a resource, then assign shared or exclusive claims to screens, actions, workflows, or scopes.</p></div>
        }
        <details open><summary>Resources ({{rules().resources.length}})</summary>
          @for (resource of rules().resources; track $index; let i = $index) { <div class="row"><label>Resource ID<input [value]="resource" (input)="setResource(i,inputValue($event))" [disabled]="disabled || busy()"></label><button type="button" class="remove" (click)="removeResource(i)" [disabled]="disabled || busy()">Remove</button></div> }
          <button type="button" class="minor" (click)="addResource()" [disabled]="disabled || busy()">+ Resource</button>
        </details>
        <details><summary>Screen resource rules ({{screenEntries().length}})</summary>
          @for (entry of screenEntries(); track entry.id) {
            <section class="record"><header><b>{{entry.id}}</b><button type="button" class="remove" (click)="removeScreen(entry.id)" [disabled]="disabled || busy()">Remove</button></header>
              @for (claim of entry.rule.uses; track $index; let ci = $index) { <div class="claim"><select aria-label="Claim resource" [value]="claim.resource" (change)="setClaim('screen',entry.id,'',ci,'resource',inputValue($event))" [disabled]="disabled || busy()">@for (resource of rules().resources; track resource) { <option [value]="resource" [selected]="claim.resource === resource">{{resource}}</option> }</select><select aria-label="Claim mode" [value]="claim.mode" (change)="setClaim('screen',entry.id,'',ci,'mode',inputValue($event))" [disabled]="disabled || busy()"><option value="shared" [selected]="claim.mode === 'shared'">Shared</option><option value="exclusive" [selected]="claim.mode === 'exclusive'">Exclusive</option></select><button type="button" class="remove" aria-label="Remove claim" (click)="removeClaim('screen',entry.id,'',ci)" [disabled]="disabled || busy()">×</button></div> }
              <button type="button" class="minor" (click)="addClaim('screen',entry.id)" [disabled]="disabled || busy() || !rules().resources.length">+ Claim</button>
            </section>
          }
          <div class="add-row"><select #screenChoice aria-label="Known project screen">@for (screen of state.references.screens; track screen.id) { <option [value]="screen.id">{{screen.id}}</option> }</select><button type="button" class="minor" (click)="addScreen(screenChoice.value)" [disabled]="disabled || busy() || !state.references.screens.length">+ Screen rule</button></div>
        </details>
        <details><summary>Action resource rules ({{actionEntries().length}})</summary>
          @for (entry of actionEntries(); track entry.screen + ':' + entry.action) {
            <section class="record"><header><b>{{entry.screen}} · {{entry.action}}</b><button type="button" class="remove" (click)="removeAction(entry.screen,entry.action)" [disabled]="disabled || busy()">Remove</button></header>
              @for (claim of entry.rule.uses; track $index; let ci = $index) { <div class="claim"><select aria-label="Claim resource" [value]="claim.resource" (change)="setClaim('action',entry.screen,entry.action,ci,'resource',inputValue($event))" [disabled]="disabled || busy()">@for (resource of rules().resources; track resource) { <option [value]="resource" [selected]="claim.resource === resource">{{resource}}</option> }</select><select aria-label="Claim mode" [value]="claim.mode" (change)="setClaim('action',entry.screen,entry.action,ci,'mode',inputValue($event))" [disabled]="disabled || busy()"><option value="shared" [selected]="claim.mode === 'shared'">Shared</option><option value="exclusive" [selected]="claim.mode === 'exclusive'">Exclusive</option></select><button type="button" class="remove" aria-label="Remove claim" (click)="removeClaim('action',entry.screen,entry.action,ci)" [disabled]="disabled || busy()">×</button></div> }
              <button type="button" class="minor" (click)="addClaim('action',entry.screen,entry.action)" [disabled]="disabled || busy() || !rules().resources.length">+ Claim</button>
            </section>
          }
          <div class="add-row"><select #actionScreen aria-label="Known project screen">@for (screen of state.references.screens; track screen.id) { <option [value]="screen.id">{{screen.id}}</option> }</select><select #actionChoice aria-label="Known action">@for (action of actionsFor(actionScreen.value,state.references); track action) { <option [value]="action">{{action}}</option> }</select><button type="button" class="minor" (click)="addAction(actionScreen.value,actionChoice.value)" [disabled]="disabled || busy() || !actionsFor(actionScreen.value,state.references).length">+ Action rule</button></div>
        </details>
        <details><summary>Workflow resource rules ({{workflowEntries().length}})</summary>
          @for (entry of workflowEntries(); track entry.id) {
            <section class="record"><header><b>{{entry.id}}</b><button type="button" class="remove" (click)="removeWorkflow(entry.id)" [disabled]="disabled || busy()">Remove</button></header>
              @for (claim of entry.rule.uses; track $index; let ci = $index) { <div class="claim"><select aria-label="Claim resource" [value]="claim.resource" (change)="setClaim('workflow',entry.id,'',ci,'resource',inputValue($event))" [disabled]="disabled || busy()">@for (resource of rules().resources; track resource) { <option [value]="resource" [selected]="claim.resource === resource">{{resource}}</option> }</select><select aria-label="Claim mode" [value]="claim.mode" (change)="setClaim('workflow',entry.id,'',ci,'mode',inputValue($event))" [disabled]="disabled || busy()"><option value="shared" [selected]="claim.mode === 'shared'">Shared</option><option value="exclusive" [selected]="claim.mode === 'exclusive'">Exclusive</option></select><button type="button" class="remove" aria-label="Remove claim" (click)="removeClaim('workflow',entry.id,'',ci)" [disabled]="disabled || busy()">×</button></div> }
              <button type="button" class="minor" (click)="addClaim('workflow',entry.id)" [disabled]="disabled || busy() || !rules().resources.length">+ Claim</button>
            </section>
          }
          <div class="add-row"><select #workflowChoice aria-label="Known project workflow">@for (workflow of state.references.workflows; track workflow) { <option [value]="workflow">{{workflow}}</option> }</select><button type="button" class="minor" (click)="addWorkflow(workflowChoice.value)" [disabled]="disabled || busy() || !state.references.workflows.length">+ Workflow rule</button></div>
        </details>
        <details><summary>Shared scopes ({{scopeEntries().length}})</summary>
          @for (entry of scopeEntries(); track entry.id) {
            <section class="record"><header><label>Scope ID<input [value]="entry.id" (change)="renameScope(entry.id,inputValue($event))" [disabled]="disabled || busy()"></label><button type="button" class="remove" (click)="removeScope(entry.id)" [disabled]="disabled || busy()">Remove</button></header>
              <p class="help">Screens included in this shared scope</p><div class="screen-picks">@for (screen of state.references.screens; track screen.id) { <label><input type="checkbox" [checked]="entry.rule.screens.includes(screen.id)" (change)="toggleScopeScreen(entry.id,screen.id,checked($event))" [disabled]="disabled || busy()"> {{screen.id}}</label> }</div>
              @for (claim of entry.rule.uses; track $index; let ci = $index) { <div class="claim"><select aria-label="Claim resource" [value]="claim.resource" (change)="setClaim('scope',entry.id,'',ci,'resource',inputValue($event))" [disabled]="disabled || busy()">@for (resource of rules().resources; track resource) { <option [value]="resource" [selected]="claim.resource === resource">{{resource}}</option> }</select><select aria-label="Claim mode" [value]="claim.mode" (change)="setClaim('scope',entry.id,'',ci,'mode',inputValue($event))" [disabled]="disabled || busy()"><option value="shared" [selected]="claim.mode === 'shared'">Shared</option><option value="exclusive" [selected]="claim.mode === 'exclusive'">Exclusive</option></select><button type="button" class="remove" aria-label="Remove claim" (click)="removeClaim('scope',entry.id,'',ci)" [disabled]="disabled || busy()">×</button></div> }
              <button type="button" class="minor" (click)="addClaim('scope',entry.id)" [disabled]="disabled || busy() || !rules().resources.length">+ Claim</button>
            </section>
          }
          <button type="button" class="minor" (click)="addScope()" [disabled]="disabled || busy()">+ Scope</button>
        </details>
        <div class="claim-guide"><div><b>Shared claim</b><p>Compatible claims can coexist.</p></div><div><b>Exclusive claim</b><p>Competing claims wait until released.</p></div></div>
        @if (!review()) { <div class="footer review-ready"><span>{{hasChanges() ? 'Unsaved changes · takes effect after a restart' : 'No pending edits'}}</span><button uiButton class="primary" type="button" (click)="showReview()" [disabled]="!hasChanges() || disabled || busy() || draftBlocking()">Review impact</button></div> }
        @if (review()) { <section class="review" aria-labelledby="coord-review-title"><h3 id="coord-review-title" tabindex="-1">Review coordination changes</h3><p>{{changeSummary()}}</p><p>Valid references are checked against this project’s current YAML knowledge/workflows. Saving only updates this project file for the next restart; active sessions and leases are left untouched.</p>
          <div class="footer"><button type="button" class="minor" (click)="review.set(false)">Back to edit</button><button uiButton type="button" class="primary" (click)="apply()" [disabled]="disabled || busy() || draftBlocking()">{{busy() ? 'Saving…' : 'Save reviewed rules'}}</button></div></section> }
      } @else if (busy()) { <p role="status">Loading coordination rules…</p> }
    </section>
  `,
  styleUrl: './coordination-configuration.css',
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
  showReview(): void { this.review.set(true); this.error.set(''); requestAnimationFrame(() => document.getElementById('coord-review-title')?.focus()); }
  async apply(): Promise<void> {
    const state=this.snapshot();if(!state||!this.hasChanges()||!this.review()||this.busy()||this.disabled||this.draftBlocking())return;
    this.busy.set(true);this.error.set('');this.notice.set('');
    try{
      const response=await fetch('/studio/api/coordination/apply',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({project_id:this.projectId,source_revision:state.source_revision,rules_revision:state.rules_revision,rules:this.rules()})});
      const result=await response.json() as {message?:string};if(!response.ok)throw new Error(result.message??'Coordination rules were not applied.');
      await this.reload();this.notice.set(result.message??'Reviewed coordination rules saved for a deliberate restart.');this.updated.emit();
    }catch(error){this.error.set(error instanceof Error?error.message:'Coordination rules were not applied.');}
    finally{this.busy.set(false);}
  }
}
