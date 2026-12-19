import { ChangeDetectionStrategy, ChangeDetectorRef, Component, EventEmitter, SimpleChanges, Input, OnChanges, Output, inject } from '@angular/core';
import { Button } from '@ui-sdk/angular/button';
import type { StudioDraftSnapshot } from './draft-validation';
import { MAX_GROUP_BUNDLE_BYTES, type FlowGroup } from '../../src/knowledge/flow-groups.js';

type BundleItem = { kind: 'workflow' | 'screen' | 'element' | 'group' | 'membership'; id: string; label?: string; status: 'new' | 'matching' | 'conflict' | 'missing'; existing_ids: string[]; actions: string[] };
type BundlePreview = { bundle_version: number; valid: boolean; errors: string[]; group?: { root_group_id: string; groups: FlowGroup[] }; items: BundleItem[]; missing_screens: string[]; inventory: { workflows: number; screens: number; elements:number; steps:number; actions:number } };
type Choice = { strategy: 'replace' | 'keep' | 'copy' | 'map' | 'merge' | 'move'; id?: string };
type ExportBundle = { format: string; root_workflow_id?: string; group?: { root_group_id: string; groups: FlowGroup[]; memberships: Record<string,string> }; workflows: Array<{id:string}>; screens: Array<{id:string}>; missing_screens: string[]; missing_elements: Record<string,string[]>; layout?: Record<string,{x:number;y:number}> };
type PreviewResponse = { preview: BundlePreview; requires_choices: boolean; message?: string; validation?: { valid: boolean; diagnostics: Array<{ path: string; message: string }> }; imported_workflows?: string[]; layout?: Record<string, {x:number;y:number}> | null };

@Component({
  selector: 'umb-flow-sharing',
  standalone: true,
  imports: [Button],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="sharing">
      <header class="sharing-head">
        <div><h2>Share reviewed flows</h2><p>Move selected workflow definitions between projects with explicit mapping and validation.</p></div>
        <span class="flag">Draft safe</span>
      </header>
      <div class="sharing-grid">
        <section class="panel" aria-labelledby="import-title" [attr.aria-busy]="busy">
          <h3 id="import-title">Import a bundle</h3>
          <p>Imported content stays a draft until you validate and publish it.</p>
          <button uiButton type="button" class="file-picker" (click)="fileInput.click()" (dragover)="$event.preventDefault()" (drop)="dropFile($event)" [disabled]="busy">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20V4m-7 7 7-7 7 7"/></svg>
            <span><strong>Drop a JSON bundle here</strong><span>or choose a file from this device</span></span>
          </button>
          <input #fileInput hidden type="file" accept=".json,application/json" (change)="readFile($event)" aria-label="Choose UMB flow bundle">
          @if (importError) { <p class="callout error" role="alert">{{importError}}</p> }
          @if (importNotice) { <p class="callout positive" role="status">{{importNotice}}</p> }
        @if (preview) {
          <section class="bundle-preview" aria-label="Flow bundle review">
            <div class="preview-heading"><div><h3>{{bundleFilename}}</h3><p>{{preview.inventory.workflows}} flows · {{preview.inventory.screens}} screens · {{preview.inventory.elements}} elements · {{preview.inventory.steps}} steps · {{preview.inventory.actions}} actions</p></div><button type="button" class="clear-review" (click)="clear()" [disabled]="busy">Cancel</button></div>
            @if (preview.group; as group) {
              <details><summary>Group hierarchy · {{group.groups.length}} groups</summary>
                <ul>@for (entry of group.groups; track entry.id) { <li>{{groupPath(entry, group.groups)}}</li> }</ul>
              </details>
            }
            <h4>Screen mapping and dependency decisions</h4>
            <ul class="bundle-items">
              @for (item of preview.items; track item.kind + ':' + item.id) {
                <li>
                  <div class="item-ident"><strong>{{item.label || item.id}}</strong><span>{{item.kind === 'element' ? 'screen element' : item.kind}} <b class="flag" [class.warning]="item.status === 'missing' || item.status === 'conflict'">{{item.status}}</b></span></div>
                  <div class="item-choice">
                    <label [for]="'bundle-choice-' + key(item)">Action</label>
                    <select [id]="'bundle-choice-' + key(item)" [value]="choice(item)?.strategy ?? ''" (change)="setStrategy(item, value($event))" [disabled]="busy || item.status === 'matching' || (item.status === 'new' && !item.actions.includes('map'))">
                      <option value="" disabled>Choose an action</option>
                      @for (action of item.actions; track action) { <option [value]="action">{{actionLabel(action,item)}}</option> }
                    </select>
                    @if (needsId(item)) { <label [for]="'bundle-id-' + key(item)">{{choice(item)?.strategy === 'map' ? (item.kind === 'element' ? 'Local element ID' : 'Local screen ID') : 'New ID'}}</label><input [id]="'bundle-id-' + key(item)" [value]="choice(item)?.id ?? ''" (input)="setId(item, value($event))" [disabled]="busy" [placeholder]="choice(item)?.strategy === 'map' ? (item.kind === 'element' ? 'Element on the mapped screen' : 'Screen in this project') : 'Choose a unique ID'"> }
                    @if (item.kind === 'group' && item.status === 'conflict') { <span class="same-content">Existing group ID: {{item.existing_ids.join(', ')}}</span> }
                    @if (item.kind === 'membership' && item.status === 'conflict') { <span class="same-content">Current group: {{item.existing_ids.join(', ') || 'Ungrouped'}}</span> }
                    @if (item.status === 'matching') { <span class="same-content">Same content. Keeping the local copy.</span> }
                  </div>
                </li>
              }
            </ul>
            @if (requiresChoices) { <p class="callout warning" role="status">{{choiceMessage || 'Choose an action for every conflicting dependency.'}}</p> }
            @if (validation && !validation.valid) { <ul class="share-errors" aria-label="Bundle validation issues">@for (item of validation.diagnostics; track item.path + item.message) { <li><b>{{item.path}}</b><span>{{item.message}}</span></li> }</ul> }
            @if (validation?.valid) { <p class="callout positive" role="status">Bundle checks passed. Import saves a draft only; nothing is activated.</p> }
          </section>
        }
          <aside class="callout positive"><b>Flow + linked screen definitions</b><p>Configuration, environment values, run history, and evidence are excluded.</p></aside>
          @if (bundle) {
            <div class="preview-actions">
              <button uiButton type="button" class="outline" (click)="refreshPreview()" [disabled]="busy">Validate choices</button>
              <button uiButton type="button" class="primary" (click)="importDraft()" [disabled]="busy || !validation?.valid || requiresChoices">Import to draft</button>
            </div>
          }
        </section>
        <section class="panel" aria-labelledby="export-title" [attr.aria-busy]="busy">
          <h3 id="export-title">Export a flow or group</h3>
          <p>Choose a group to include its subgroups, flows and dependencies.</p>
          <label class="layout-option">Export
            <select [value]="selectedGroupId" (change)="selectGroup(value($event))" [disabled]="busy">
              <option value="">Selected flow</option>
              @for (group of groups; track group.id) { <option [value]="group.id">{{groupLabel(group)}}</option> }
            </select>
          </label>
          <div class="root-card">
            @if (selectedGroupId) {
              <div><span>Root group</span><strong>{{selectedGroupName()}}</strong><p>Includes all descendants and called flows.</p></div>
            } @else {
              <div><span>Root flow</span><strong>{{workflowId || 'No flow selected'}}</strong><p>{{dirty ? 'Save the selected draft before exporting.' : workflowId ? 'Selected in the Workflow Builder' : 'Select a flow in the Workflow Builder.'}}</p></div>
            }
          </div>
          <section class="manifest" aria-label="Flow export preview">
            <h4>Included definitions</h4>
            @if (exportBundle) {
              <ul>
                @if (exportBundle.group; as group) {
                  <li><b>Groups:</b> {{group.groups.length}}</li>
                  <li><b>Group flows:</b> {{memberCount(exportBundle)}}</li>
                  <li><b>Total flows with dependencies:</b> {{exportBundle.workflows.length}}</li>
                } @else {
                  <li><b>Root flow:</b> {{exportBundle.root_workflow_id}}</li>
                  <li><b>Linked flows:</b> {{linkedFlowIds(exportBundle) || 'None beyond root'}}</li>
                }
                <li><b>Screens:</b> {{ids(exportBundle.screens) || 'None'}}</li>
                @if (!exportBundle.group) { <li><b>Canvas layout:</b> {{exportBundle.layout ? 'Included' : 'Not included'}}</li> }
              </ul>
              @if (exportBundle.missing_screens.length || missingElements(exportBundle)) {
                <p class="callout warning">Unresolved dependencies: {{exportBundle.missing_screens.join(', ')}} {{missingElements(exportBundle)}}</p>
              }
            } @else { <p>Review export to see the root flow and linked definitions before downloading.</p> }
          </section>
          @if (!selectedGroupId) { <label class="layout-option"><input type="checkbox" [checked]="includeLayout" [disabled]="busy" (change)="setIncludeLayout($any($event.target).checked)"><span><strong>Include diagram layout</strong><span>Positioning only, no runtime state</span></span></label> }
          @if (exportError) { <p class="callout error" role="alert">{{exportError}}</p> }
          @if (exportNotice) { <p class="callout positive" role="status">{{exportNotice}}</p> }
          <div class="preview-actions">
            <button uiButton type="button" class="outline" [disabled]="(!workflowId && !selectedGroupId) || !snapshot || dirty || busy" (click)="exportSelected()">Review export</button>
            <button uiButton type="button" class="primary" (click)="downloadExport()" [disabled]="!exportBundle || dirty || busy">Download JSON bundle</button>
          </div>
        </section>
      </div>
    </div>
  `,
  styleUrl: './flow-sharing.css',
})
export class FlowSharingComponent implements OnChanges {
  private readonly changeDetector=inject(ChangeDetectorRef);
  @Input() projectId = '';
  @Input() workflowId = '';
  @Input() groupId = '';
  @Input() groups: FlowGroup[] = [];
  @Input() snapshot: StudioDraftSnapshot | null = null;
  @Input() layout: Record<string, {x:number;y:number}> = {};
  @Input() dirty = false;
  @Output() imported = new EventEmitter<{ workflowId: string; layout?: Record<string, {x:number;y:number}> }>();
  busy = false;
  importError = '';
  importNotice = '';
  exportError = '';
  exportNotice = '';
  bundleFilename = '';
  exportBundle: ExportBundle | null = null;
  exportFilename = '';
  selectedGroupId = '';
  private readonly groupNames = new WeakMap<FlowGroup[], Map<string, FlowGroup>>();
  includeLayout = true;
  bundle: unknown = null;
  preview: BundlePreview | null = null;
  validation: PreviewResponse['validation'] | null = null;
  requiresChoices = false;
  choiceMessage = '';
  choices: Record<string, Choice> = {};

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['projectId']) { this.clear(); this.selectedGroupId = ''; }
    if (changes['groupId']) this.selectedGroupId = this.groupId;
    if (this.selectedGroupId && !this.groups.some(group => group.id === this.selectedGroupId)) this.selectedGroupId = '';
    if (changes['projectId'] || changes['workflowId'] || changes['groupId'] || changes['groups'] || changes['snapshot'] || changes['dirty'] || changes['layout']) this.clearExport();
    if (changes['snapshot']) this.validation = null;
    if (this.bundle && this.snapshot && !this.preview && !this.busy) void this.refreshPreview();
  }

  value(event: Event): string { return (event.target as HTMLInputElement | HTMLSelectElement).value; }
  key(item: BundleItem): string { return `${item.kind}:${item.id}`; }
  choice(item: BundleItem): Choice | undefined { return this.choices[this.key(item)]; }
  actionLabel(action: string, item?: BundleItem): string { if(item?.kind==='group'&&action==='copy')return 'Create a separate group';if(item?.kind==='membership'&&action==='keep')return 'Keep local group';return ({copy:'Copy with a new ID',replace:'Replace local definition',keep:'Keep local definition',map:'Map to a local ID',merge:'Merge with existing group',move:'Move to imported group'} as Record<string,string>)[action]??action; }
  needsId(item: BundleItem): boolean { const strategy=this.choice(item)?.strategy;return item.kind!=='group'&&(strategy==='map'||strategy==='copy'&&item.status!=='new'); }
  groupPath(group: FlowGroup, groups: FlowGroup[]): string {
    let byId=this.groupNames.get(groups);
    if(!byId){byId=new Map(groups.map(g=>[g.id,g]));this.groupNames.set(groups,byId);}
    const names=[group.name]; let parent=group.parent_id;
    while(parent&&names.length<20){const next=byId.get(parent);if(!next)break;names.unshift(next.name);parent=next.parent_id;}
    return names.join(' / ');
  }
  groupLabel(group: FlowGroup): string { return this.groupPath(group,this.groups); }
  selectedGroupName(): string { const group=this.groups.find(g=>g.id===this.selectedGroupId);return group?this.groupLabel(group):this.selectedGroupId; }
  memberCount(bundle: ExportBundle): number { return Object.keys(bundle.group?.memberships??{}).length; }
  selectGroup(id: string): void { this.selectedGroupId=id;this.clearExport(); }
  private async post<T>(url: string, body: unknown): Promise<T> {
    const response = await fetch(url,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify(body)});
    const result=await response.json() as T & {message?:string};
    if(!response.ok)throw new Error(result.message??'Studio could not process the flow bundle.');
    return result;
  }
  async exportSelected(): Promise<void> {
    if((!this.workflowId&&!this.selectedGroupId)||!this.snapshot||this.dirty||this.busy)return;
    const {projectId, workflowId, snapshot, layout, selectedGroupId}=this;
    this.clearExport();this.busy=true;
    try{
      const result=await this.post<{bundle:ExportBundle;filename:string}>('/studio/api/flow-bundle/export',{...(selectedGroupId?{group_id:selectedGroupId}:{workflow_id:workflowId,...(this.includeLayout?{layout}:{})}),project_id:projectId});
      if(this.projectId!==projectId||this.workflowId!==workflowId||this.selectedGroupId!==selectedGroupId||this.snapshot!==snapshot||this.layout!==layout||this.dirty)return;
      this.exportBundle=result.bundle;this.exportFilename=result.filename;
    }catch(error){this.exportError=error instanceof Error?error.message:'Could not export this workflow.';}finally{this.busy=false;this.changeDetector.markForCheck();}
  }
  ids(items:Array<{id:string}>):string{return items.slice(0,20).map(item=>item.id).join(', ')+(items.length>20?' and '+(items.length-20)+' more':'');}
  linkedFlowIds(bundle:ExportBundle):string{return this.ids(bundle.workflows.filter(item=>item.id!==bundle.root_workflow_id));}
  missingElements(bundle:ExportBundle):string{return Object.entries(bundle.missing_elements).flatMap(([screen,ids])=>ids.map(id=>`${screen}/${id}`)).join(', ');}
  setIncludeLayout(include: boolean): void { this.includeLayout=include;this.clearExport(); }
  private clearExport(): void { this.exportBundle=null;this.exportFilename='';this.exportError='';this.exportNotice=''; }
  downloadExport():void{if(!this.exportBundle||this.dirty||this.busy)return;const file=new Blob([JSON.stringify(this.exportBundle)],{type:'application/json'}),url=URL.createObjectURL(file),anchor=document.createElement('a');anchor.href=url;anchor.download=this.exportFilename;document.body.append(anchor);anchor.click();anchor.remove();setTimeout(()=>URL.revokeObjectURL(url),0);this.exportNotice=`Downloaded ${this.exportFilename}.`;this.changeDetector.markForCheck();}
  readFile(event: Event): void {
    const input=event.target as HTMLInputElement,file=input.files?.[0];input.value='';
    if(file)void this.loadFile(file);
  }
  dropFile(event: DragEvent): void {
    event.preventDefault();
    const files=event.dataTransfer?.files;
    if(files?.length===1)void this.loadFile(files[0]!);
    else if(!this.busy)this.importError='Choose one JSON bundle at a time.';
  }
  private async loadFile(file: File): Promise<void> {
    if(this.busy)return;
    this.clear();
    if(file.size>MAX_GROUP_BUNDLE_BYTES){this.importError='Bundle exceeds the 16 MiB limit.';return;}
    const projectId=this.projectId;
    this.busy=true;
    try{
      const parsed: unknown=JSON.parse(await file.text());
      if(this.projectId!==projectId)return;
      if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new Error('Choose a UMB JSON flow bundle.');
      if((parsed as {format?:unknown}).format!=='umb-flow-group-bundle'&&file.size>768*1024){this.importError='Single flow bundles exceed the 768 KiB limit.';return;}
      this.bundle=parsed;this.bundleFilename=file.name;
    }catch{this.importError='Could not read this file. Choose a valid UMB JSON flow bundle.';}
    finally{this.busy=false;this.changeDetector.markForCheck();}
    if(this.bundle)await this.refreshPreview();
  }
  setStrategy(item: BundleItem, strategy: string): void {
    if(!item.actions.includes(strategy)){delete this.choices[this.key(item)];}
    else this.choices={...this.choices,[this.key(item)]:{strategy:strategy as Choice['strategy']}};
    this.validation=null;
  }
  setId(item: BundleItem, id: string): void {
    const current=this.choice(item);if(!current)return;
    this.choices={...this.choices,[this.key(item)]:{...current,id:id.trim()}};
    this.validation=null;
  }
  clear(): void { this.bundle=null;this.preview=null;this.validation=null;this.choices={};this.requiresChoices=false;this.choiceMessage='';this.importError='';this.importNotice='';this.bundleFilename=''; }
  async refreshPreview(): Promise<void> {
    if(!this.bundle||!this.snapshot||this.busy)return;
    const projectId=this.projectId;
    this.busy=true;this.importError='';this.validation=null;
    try{
      const result=await this.post<PreviewResponse>('/studio/api/flow-bundle/preview',{bundle:this.bundle,choices:this.choices,base_revision:this.snapshot.source_revision,draft_revision:this.snapshot.draft_revision,project_id:projectId});
      if(this.projectId!==projectId)throw new Error('The selected project changed. Reload Studio before importing.');
      this.preview=result.preview;this.requiresChoices=result.requires_choices;this.choiceMessage=result.message??'';
      if(!result.requires_choices&&result.validation)this.validation=result.validation;
      else this.validation=null;
      if(!result.preview.valid)this.importError=result.preview.errors.join('; ');
      else if(result.validation&&!result.validation.valid)this.importError='This bundle has validation issues. Resolve them before importing.';
    }catch(error){this.importError=error instanceof Error?error.message:'Could not validate this bundle.';}finally{this.busy=false;this.changeDetector.markForCheck();}
  }
  async importDraft(): Promise<void> {
    if(!this.bundle||!this.snapshot||!this.validation?.valid||this.requiresChoices||this.busy)return;
    const projectId=this.projectId;
    this.busy=true;this.importError='';this.importNotice='';
    try{
      const result=await this.post<{saved:{draft_revision:string};imported_workflows:string[];root_workflow_id:string;layout?:Record<string,{x:number;y:number}>|null}>('/studio/api/flow-bundle/import',{bundle:this.bundle,choices:this.choices,base_revision:this.snapshot.source_revision,draft_revision:this.snapshot.draft_revision,project_id:projectId});
      if(this.projectId!==projectId)throw new Error('The selected project changed. Reload Studio before importing.');
      this.clear();
      this.importNotice='Imported as a draft. Validate it, then publish explicitly when ready.';
      this.imported.emit({workflowId:result.root_workflow_id??'',layout:result.layout??undefined});
    }catch(error){this.importError=error instanceof Error?error.message:'Could not import this bundle.';}finally{this.busy=false;this.changeDetector.markForCheck();}
  }
}
