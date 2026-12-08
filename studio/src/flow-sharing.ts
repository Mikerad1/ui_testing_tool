import { ChangeDetectionStrategy, ChangeDetectorRef, Component, EventEmitter, Input, OnChanges, Output, inject } from '@angular/core';
import { Button } from '@ui-sdk/angular/button';
import type { StudioDraftSnapshot } from './draft-validation';

type BundleItem = { kind: 'workflow' | 'screen' | 'element'; id: string; status: 'new' | 'matching' | 'conflict' | 'missing'; existing_ids: string[]; actions: string[] };
type BundlePreview = { bundle_version: number; valid: boolean; errors: string[]; items: BundleItem[]; missing_screens: string[]; inventory: { workflows: number; screens: number; elements:number; steps: number; actions: number } };
type Choice = { strategy: 'replace' | 'keep' | 'copy' | 'map'; id?: string };
type ExportBundle = { root_workflow_id: string; workflows: Array<{id:string}>; screens: Array<{id:string}>; missing_screens: string[]; missing_elements: Record<string,string[]>; layout?: Record<string,{x:number;y:number}> };
type PreviewResponse = { preview: BundlePreview; requires_choices: boolean; message?: string; validation?: { valid: boolean; diagnostics: Array<{ path: string; message: string }> }; imported_workflows?: string[]; layout?: Record<string, {x:number;y:number}> | null };

@Component({
  selector: 'umb-flow-sharing',
  standalone: true,
  imports: [Button],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <details class="sharing">
      <summary>Share flows <span>Export a local bundle or review one from your tester</span></summary>
      <div class="sharing-body">
        <div class="sharing-actions">
          <button uiButton type="button" class="share-button" [disabled]="!workflowId || dirty || busy" (click)="exportSelected()">Review export</button>
          <label class="layout-option"><input type="checkbox" [checked]="includeLayout" (change)="includeLayout = $any($event.target).checked"> Include diagram layout</label>
          <button uiButton type="button" class="share-button" (click)="fileInput.click()" [disabled]="busy">Import a flow bundle</button>
          <input #fileInput class="file-input" type="file" accept=".json,application/json" (change)="readFile($event)" aria-label="Choose UMB flow bundle">
        </div>
        <p class="share-note">{{dirty ? 'Save the selected flow draft before exporting it.' : 'Bundles contain workflow and screen definitions only. They never include configuration, environment values, run history, or evidence. Imports remain drafts until you validate and publish them.'}}</p>
        @if (error) { <p class="share-error" role="alert">{{error}}</p> }
        @if (notice) { <p class="share-notice" role="status">{{notice}}</p> }
        @if (exportBundle) {
          <section class="bundle-preview" aria-label="Flow export preview">
            <div class="preview-heading"><div><h3>Export preview</h3><p>Root: {{exportBundle.root_workflow_id}} · {{exportBundle.workflows.length}} workflows · {{exportBundle.screens.length}} screens</p></div><button type="button" class="clear-review" (click)="exportBundle=null">Cancel</button></div>
            <ul class="export-inventory"><li><b>Root flow</b><span>{{exportBundle.root_workflow_id}}</span></li><li><b>Linked flows</b><span>{{linkedFlowIds(exportBundle) || 'None beyond root'}}</span></li><li><b>Screens</b><span>{{ids(exportBundle.screens) || 'None'}}</span></li><li><b>Unresolved screens</b><span>{{exportBundle.missing_screens.join(', ') || 'None'}}</span></li>@if (missingElements(exportBundle)) { <li><b>Unresolved elements</b><span>{{missingElements(exportBundle)}}</span></li> }<li><b>Canvas layout</b><span>{{exportBundle.layout ? 'Included' : 'Not included'}}</span></li></ul>
            <button uiButton type="button" class="share-primary" (click)="downloadExport()" [disabled]="busy">Download JSON bundle</button>
          </section>
        }
        @if (preview) {
          <section class="bundle-preview" aria-label="Flow bundle review">
            <div class="preview-heading"><div><h3>Review bundle</h3><p>{{preview.inventory.workflows}} flows · {{preview.inventory.screens}} screens · {{preview.inventory.elements}} elements · {{preview.inventory.steps}} steps · {{preview.inventory.actions}} actions</p></div><button type="button" class="clear-review" (click)="clear()">Cancel</button></div>
            <ul class="bundle-items">
              @for (item of preview.items; track item.kind + ':' + item.id) {
                <li>
                  <div class="item-ident"><strong>{{item.id}}</strong><span>{{item.kind === 'element' ? 'screen element' : item.kind}} · {{item.status}}</span></div>
                  <div class="item-choice">
                    <label [for]="'bundle-choice-' + key(item)">Action</label>
                    <select [id]="'bundle-choice-' + key(item)" [value]="choice(item)?.strategy ?? ''" (change)="setStrategy(item, value($event))" [disabled]="item.status === 'matching' || (item.status === 'new' && !item.actions.includes('map'))">
                      <option value="" disabled>Choose an action</option>
                      @for (action of item.actions; track action) { <option [value]="action">{{actionLabel(action)}}</option> }
                    </select>
                    @if (needsId(item)) { <label [for]="'bundle-id-' + key(item)">{{choice(item)?.strategy === 'map' ? (item.kind === 'element' ? 'Local element ID' : 'Local screen ID') : 'New ID'}}</label><input [id]="'bundle-id-' + key(item)" [value]="choice(item)?.id ?? ''" (input)="setId(item, value($event))" [placeholder]="choice(item)?.strategy === 'map' ? (item.kind === 'element' ? 'Element on the mapped screen' : 'Screen in this project') : 'Choose a unique ID'"> }
                    @if (item.status === 'matching') { <span class="same-content">Same content. Keeping the local copy.</span> }
                  </div>
                </li>
              }
            </ul>
            @if (requiresChoices) { <p class="share-note">{{choiceMessage || 'Choose an action for every conflicting dependency.'}}</p> }
            @if (validation && !validation.valid) { <ul class="share-errors" aria-label="Bundle validation issues">@for (item of validation.diagnostics; track item.path + item.message) { <li><b>{{item.path}}</b><span>{{item.message}}</span></li> }</ul> }
            @if (validation?.valid) { <p class="share-valid">Bundle checks passed. Import saves a draft only; nothing is activated.</p> }
            <div class="preview-actions"><button uiButton type="button" class="share-button" (click)="refreshPreview()" [disabled]="busy">Validate choices</button><button uiButton type="button" class="share-primary" (click)="importDraft()" [disabled]="busy || !validation?.valid || requiresChoices">Import to draft</button></div>
          </section>
        }
      </div>
    </details>
  `,
  styles: [`
    :host{display:block}.sharing{margin:4px 0 10px;border:1px solid #344851;border-radius:7px;background:#14252d;color:#edf3f5}.sharing>summary{display:flex;align-items:center;gap:12px;padding:10px 13px;cursor:pointer;font-size:12px;font-weight:650}.sharing>summary span{color:#aebfc1;font-size:10px;font-weight:400}.sharing-body{padding:0 13px 14px}.sharing-actions,.preview-actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center}.layout-option{display:flex;align-items:center;gap:5px;color:#bdcaca;font-size:10px}.layout-option input{accent-color:#e8a277}.share-button,.share-primary{min-height:32px;padding:0 11px;border:1px solid #465c65;border-radius:4px;background:#203740;color:#e7f0f0;font-size:11px;font-weight:600;cursor:pointer}.share-primary{border-color:#e8a277;background:#d78b5c;color:#17242a}.share-button:hover:not(:disabled),.share-primary:hover:not(:disabled){filter:brightness(1.12)}.share-button:focus-visible,.share-primary:focus-visible,.clear-review:focus-visible,select:focus-visible,input:focus-visible,summary:focus-visible{outline:2px solid #f0ad7d;outline-offset:2px}.share-button:disabled,.share-primary:disabled{opacity:.55;cursor:not-allowed}.file-input{position:absolute;width:1px;height:1px;opacity:0;overflow:hidden}.share-note{max-width:76ch;margin:9px 0 0;color:#aebfc1;font-size:10px;line-height:1.55}.share-error,.share-errors{color:#ffc0b4;font-size:11px}.share-notice,.share-valid{color:#a7e5c5;font-size:11px}.bundle-preview{margin-top:13px;border-top:1px solid #344851;padding-top:11px}.preview-heading{display:flex;align-items:center;justify-content:space-between;gap:12px}.preview-heading h3{margin:0;font-size:13px;font-weight:650}.preview-heading p{margin:4px 0 0;color:#aebfc1;font-size:10px}.clear-review{border:0;background:transparent;color:#c8d4d4;text-decoration:underline;text-underline-offset:3px;cursor:pointer}.bundle-items,.export-inventory{display:grid;gap:5px;max-height:250px;overflow:auto;margin:10px 0;padding:0;list-style:none}.bundle-items li{display:grid;grid-template-columns:minmax(120px,.7fr) minmax(230px,1.3fr);align-items:start;gap:12px;padding:8px 0;border-bottom:1px solid #2b4048}.export-inventory li{display:grid;grid-template-columns:120px 1fr;gap:10px;padding:6px 0;border-bottom:1px solid #2b4048;font-size:10px}.export-inventory b{color:#c8d4d4}.export-inventory span{overflow-wrap:anywhere;color:#aebfc1}.item-ident{display:grid;gap:3px;min-width:0}.item-ident strong{overflow-wrap:anywhere;font-size:11px}.item-ident span{color:#aebfc1;font-size:9px;text-transform:capitalize}.item-choice{display:grid;grid-template-columns:76px minmax(90px,1fr);align-items:center;gap:6px;font-size:10px;color:#becbcb}.item-choice input,.item-choice select{width:100%;min-width:0;min-height:28px;padding:4px 7px;border:1px solid #475d65;border-radius:3px;background:#102129;color:#edf3f5;font:inherit}.same-content{grid-column:2;color:#aebfc1}.share-errors{display:grid;gap:6px;padding-left:16px}.share-errors li{padding-left:2px}.share-errors b{margin-right:8px}.preview-actions{justify-content:flex-end;margin-top:10px}@media(max-width:600px){.sharing>summary{align-items:flex-start;flex-direction:column;gap:4px}.bundle-items li{grid-template-columns:1fr;gap:7px}.item-choice{grid-template-columns:100px minmax(90px,1fr)}}@media(prefers-reduced-motion:reduce){*{scroll-behavior:auto!important;transition:none!important}}
  `],
})
export class FlowSharingComponent implements OnChanges {
  private readonly changeDetector=inject(ChangeDetectorRef);
  @Input() projectId = '';
  @Input() workflowId = '';
  @Input() snapshot: StudioDraftSnapshot | null = null;
  @Input() layout: Record<string, {x:number;y:number}> = {};
  @Input() dirty = false;
  @Output() imported = new EventEmitter<{ workflowId: string; layout?: Record<string, {x:number;y:number}> }>();
  busy = false;
  error = '';
  notice = '';
  exportBundle: ExportBundle | null = null;
  exportFilename = '';
  includeLayout = true;
  bundle: unknown = null;
  preview: BundlePreview | null = null;
  validation: PreviewResponse['validation'] | null = null;
  requiresChoices = false;
  choiceMessage = '';
  choices: Record<string, Choice> = {};

  ngOnChanges(): void {
    if (this.bundle && this.snapshot && !this.preview && !this.busy) void this.refreshPreview();
  }

  value(event: Event): string { return (event.target as HTMLInputElement | HTMLSelectElement).value; }
  key(item: BundleItem): string { return `${item.kind}:${item.id}`; }
  choice(item: BundleItem): Choice | undefined { return this.choices[this.key(item)]; }
  actionLabel(action: string): string { return ({copy:'Copy with a new ID',replace:'Replace local definition',keep:'Keep local definition',map:'Map to a local ID'} as Record<string,string>)[action]??action; }
  needsId(item: BundleItem): boolean { const strategy=this.choice(item)?.strategy;return strategy==='map'||strategy==='copy'&&item.status!=='new'; }
  private async post<T>(url: string, body: unknown): Promise<T> {
    const response = await fetch(url,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify(body)});
    const result=await response.json() as T & {message?:string};
    if(!response.ok)throw new Error(result.message??'Studio could not process the flow bundle.');
    return result;
  }
  async exportSelected(): Promise<void> {
    if(!this.workflowId||!this.snapshot)return;
    const projectId=this.projectId;
    this.busy=true;this.error='';this.notice='';
    try{
      const result=await this.post<{bundle:ExportBundle;filename:string}>('/studio/api/flow-bundle/export',{workflow_id:this.workflowId,...(this.includeLayout?{layout:this.layout}:{}),project_id:projectId});
      if(this.projectId!==projectId)throw new Error('The selected project changed. Reload Studio before reviewing this export.');
      this.exportBundle=result.bundle;this.exportFilename=result.filename;
      this.notice='Review the exact flows and screen dependencies before downloading.';
    }catch(error){this.error=error instanceof Error?error.message:'Could not export this workflow.';}finally{this.busy=false;this.changeDetector.markForCheck();}
  }
  ids(items:Array<{id:string}>):string{return items.map(item=>item.id).join(', ');}
  linkedFlowIds(bundle:ExportBundle):string{return this.ids(bundle.workflows.filter(item=>item.id!==bundle.root_workflow_id));}
  missingElements(bundle:ExportBundle):string{return Object.entries(bundle.missing_elements).flatMap(([screen,ids])=>ids.map(id=>`${screen}/${id}`)).join(', ');}
  downloadExport():void{if(!this.exportBundle)return;const file=new Blob([JSON.stringify(this.exportBundle,null,2)],{type:'application/json'}),url=URL.createObjectURL(file),anchor=document.createElement('a');anchor.href=url;anchor.download=this.exportFilename;document.body.append(anchor);anchor.click();anchor.remove();setTimeout(()=>URL.revokeObjectURL(url),0);this.notice=`Downloaded ${this.exportFilename}.`;this.changeDetector.markForCheck();}
  async readFile(event: Event): Promise<void> {
    this.error='';this.notice='';this.preview=null;this.validation=null;this.bundle=null;this.exportBundle=null;this.choices={};
    const input=event.target as HTMLInputElement,file=input.files?.[0];input.value='';
    if(!file)return;
    if(file.size>768*1024){this.error='Bundle exceeds the 768 KiB limit.';return;}
    try{this.bundle=JSON.parse(await file.text());await this.refreshPreview();}catch(error){this.error=error instanceof Error?error.message:'Could not read this flow bundle.';this.changeDetector.markForCheck();}
  }
  setStrategy(item: BundleItem, strategy: string): void {
    if(!['replace','keep','copy','map'].includes(strategy)){delete this.choices[this.key(item)];}
    else this.choices={...this.choices,[this.key(item)]:{strategy:strategy as Choice['strategy']}};
    this.validation=null;
    if(strategy==='keep'&&item.status==='matching')this.requiresChoices=false;
  }
  setId(item: BundleItem, id: string): void {
    const current=this.choice(item);if(!current)return;
    this.choices={...this.choices,[this.key(item)]:{...current,id:id.trim()}};
    this.validation=null;
  }
  clear(): void { this.bundle=null;this.preview=null;this.validation=null;this.choices={};this.requiresChoices=false;this.choiceMessage='';this.error='';this.notice=''; }
  async refreshPreview(): Promise<void> {
    if(!this.bundle||!this.snapshot)return;
    const projectId=this.projectId;
    this.busy=true;this.error='';this.validation=null;
    try{
      const result=await this.post<PreviewResponse>('/studio/api/flow-bundle/preview',{bundle:this.bundle,choices:this.choices,base_revision:this.snapshot.source_revision,draft_revision:this.snapshot.draft_revision,project_id:projectId});
      if(this.projectId!==projectId)throw new Error('The selected project changed. Reload Studio before importing.');
      this.preview=result.preview;this.requiresChoices=result.requires_choices;this.choiceMessage=result.message??'';
      if(!result.requires_choices&&result.validation)this.validation=result.validation;
      else this.validation=null;
      if(!result.preview.valid)this.error=result.preview.errors.join('; ');
      else if(result.validation&&!result.validation.valid)this.error='This bundle has validation issues. Resolve them before importing.';
    }catch(error){this.error=error instanceof Error?error.message:'Could not validate this bundle.';}finally{this.busy=false;this.changeDetector.markForCheck();}
  }
  async importDraft(): Promise<void> {
    if(!this.bundle||!this.snapshot||!this.validation?.valid||this.requiresChoices)return;
    const projectId=this.projectId;
    this.busy=true;this.error='';this.notice='';
    try{
      const result=await this.post<{saved:{draft_revision:string};imported_workflows:string[];root_workflow_id:string;layout?:Record<string,{x:number;y:number}>|null}>('/studio/api/flow-bundle/import',{bundle:this.bundle,choices:this.choices,base_revision:this.snapshot.source_revision,draft_revision:this.snapshot.draft_revision,project_id:projectId});
      if(this.projectId!==projectId)throw new Error('The selected project changed. Reload Studio before importing.');
      this.notice='Imported as a draft. Validate it, then publish explicitly when ready.';
      if(result.root_workflow_id)this.imported.emit({workflowId:result.root_workflow_id,layout:result.layout??undefined});
    }catch(error){this.error=error instanceof Error?error.message:'Could not import this bundle.';}finally{this.busy=false;this.changeDetector.markForCheck();}
  }
}
