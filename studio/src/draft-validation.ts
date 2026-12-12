import { ChangeDetectionStrategy, Component, Injectable, Input } from '@angular/core';

export type StudioDiagnostic = { path: string; code: string; message: string; field_path?: Array<string|number>; line?: number; column?: number };
export type StudioValidation = { valid: boolean; diagnostics: StudioDiagnostic[]; effects: StudioDiagnostic[]; document_count: number; knowledge_scope: 'currently_configured_root' };
export type StudioDraftSaveResult = { source_revision: string; draft_revision: string | null; stale: false; changes: number; validation: StudioValidation };
export type StudioDraftPublishResult = { published: true; base_revision: string; published_revision: string; config_apply: 'restart_required' | 'unchanged'; knowledge_apply: 'live_current_project_root' | 'unchanged'; files: number };
export type StudioDraftSnapshot = {
  source_revision: string;
  draft_revision: string | null;
  stale: boolean;
  files: Array<{ path: string; content: string; is_draft: boolean }>;
  /** Original project paths distinguish removal of a newly drafted file from deletion of source. */
  source_paths: string[];
  deletions: string[];
  workflow_deletions?: Array<{ path: string; id: string; name: string }>;
  validation: StudioValidation;
  config_apply: 'restart_required' | 'unchanged';
  knowledge_apply: 'pending_publish' | 'unchanged';
};
export type StudioDraftStatus = Omit<StudioDraftSnapshot, 'files' | 'deletions' | 'workflow_deletions' | 'source_paths'>;
export type StudioWorkflowRun = { run_id: string; status: 'running' | 'failed' | 'interrupted'; workflow_id: string | null; step_id?: string; action?: string; error_code?: string; pinned_revision?: string };

export function diagnosticField(parts: Array<string|number> = []): string {
  return parts.reduce<string>((label, part) => typeof part==='number'
    ? `${label}[${part+1}]`
    : `${label?label+' · ':''}${part==='*'?'entry':part.replaceAll('_',' ')}`, '');
}
export class StudioDraftApiError extends Error {
  constructor(message: string, readonly diagnostics: StudioDiagnostic[] = []) { super(message); }
}

@Injectable({ providedIn: 'root' })
export class StudioDraftApi {
  async get(): Promise<StudioDraftSnapshot> {
    const response = await fetch('/studio/api/draft', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(response.status === 503 ? 'Drafts are unavailable for this project.' : 'Could not load project YAML status.');
    return await response.json() as StudioDraftSnapshot;
  }

  async getStatus(): Promise<StudioDraftStatus> {
    const response = await fetch('/studio/api/draft/status', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(response.status === 503 ? 'Drafts are unavailable for this project.' : 'Could not load project YAML status.');
    return await response.json() as StudioDraftStatus;
  }

  async getWorkflowRuns(): Promise<StudioWorkflowRun[]> {
    const response = await fetch('/studio/api/workflow-runs', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error('Could not load blocked workflow runs.');
    const result = await response.json() as { runs?: StudioWorkflowRun[] };
    return Array.isArray(result.runs) ? result.runs.slice(0, 12) : [];
  }

  async save(input: { base_revision: string; draft_revision: string | null; changes: Array<{ path: string; content: string | null }> }, projectId?: string): Promise<StudioDraftSaveResult> {
    return this.write<StudioDraftSaveResult>('/studio/api/draft', { ...input, ...(projectId ? { project_id: projectId } : {}) });
  }

  async changeWorkflowDeletion(input: { action: 'delete' | 'restore'; path: string; workflow_id: string; base_revision: string; draft_revision: string | null; project_id: string }) {
    return this.write<{ staged: boolean; restored: boolean }>('/studio/api/draft/workflow-deletion', input);
  }

  async validate(draftRevision: string): Promise<StudioValidation> {
    const result = await this.write<{ source_revision: string; draft_revision: string; valid: boolean; diagnostics: StudioDiagnostic[]; effects: StudioDiagnostic[]; document_count: number; knowledge_scope: 'currently_configured_root' }>('/studio/api/draft/validate', { draft_revision: draftRevision });
    return { valid: result.valid, diagnostics: result.diagnostics, effects: result.effects, document_count: result.document_count, knowledge_scope: result.knowledge_scope };
  }

  async publish(baseRevision: string, draftRevision: string, projectId?: string): Promise<StudioDraftPublishResult> {
    return this.write<StudioDraftPublishResult>('/studio/api/draft/publish', { base_revision: baseRevision, draft_revision: draftRevision, ...(projectId ? { project_id: projectId } : {}) });
  }

  async discard(): Promise<{ discarded: true }> { return this.write<{ discarded: true }>('/studio/api/draft/discard', {}); }

  private async write<T>(path: string, body: unknown): Promise<T> {
    const response = await fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
    const result = await response.json() as T & { message?: string; error?:string; details?: unknown };
    if (!response.ok) throw new StudioDraftApiError(result.message ?? 'Studio could not save the project draft.',
      result.error==='validation_failed'&&Array.isArray(result.details)?result.details:[]);
    return result;
  }
}

@Component({
  selector: 'umb-draft-validation-summary',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="draft-summary" aria-labelledby="draft-summary-title" aria-live="polite">
      <div class="summary-heading">
        <div><h2 id="draft-summary-title">Project YAML</h2><p>Drafts stay separate from the files UMB currently uses.</p></div>
        @if (loading) { <span class="state pending">Checking…</span> }
        @else if (error) { <span class="state problem">Unavailable</span> }
        @else if (stale) { <span class="state problem">Disk changed</span> }
        @else if (validation?.valid) { <span class="state ready"><i></i> Valid</span> }
        @else { <span class="state problem">Needs attention</span> }
      </div>
      @if (error) { <p class="summary-error" role="status">{{error}}</p> }
      @else if (!loading && validation) {
        <div class="summary-meta"><span>{{validation.document_count}} knowledge documents checked</span><span>Revision <code>{{sourceRevision.slice(0, 12)}}</code></span><span>{{draftRevision ? 'Draft saved' : 'No pending draft'}}</span></div>
        @if (stale) { <p class="summary-error" role="alert">Project YAML changed outside Studio. Reload it before saving or publishing this draft.</p> }
        @if (configApply === 'restart_required') { <p class="notice">Configuration edits are saved to YAML, but need a UMB restart before they take effect.</p> }
        @if (knowledgeApply === 'pending_publish') { <p class="notice">Knowledge edits are drafts until validated and published.</p> }
        @if (validation.effects.length) {
          <ul class="diagnostics" aria-label="Settings that require restart">
            @for (item of validation.effects; track item.path + item.code) { <li><b>{{item.path}}</b><span>{{item.message}}</span></li> }
          </ul>
        }
        @if (validation.diagnostics.length) {
          <ul class="diagnostics" aria-label="YAML validation issues">
            @for (item of validation.diagnostics; track $index) { <li><b>{{item.path}}@if(item.line){ · Line {{item.line}}@if(item.column){, column {{item.column}}}}</b><span>@if(item.field_path?.length){<strong>{{field(item.field_path)}}: </strong>}{{item.message}}</span></li> }
          </ul>
        }
      }
    </section>
  `,
  styles: [`
    :host{display:block}.draft-summary{padding:22px 0 20px;border-top:1px solid #40535c;border-bottom:1px solid #40535c;color:#edf3f5}.summary-heading{display:flex;align-items:center;justify-content:space-between;gap:18px}.summary-heading h2{margin:0;color:#f3f1e8;font-size:16px;font-weight:650;letter-spacing:-.015em}.summary-heading p{margin:6px 0 0;color:#b9c7c8;font-size:12px;line-height:1.5}.state{display:inline-flex;align-items:center;gap:7px;white-space:nowrap;font-size:11px;font-weight:700}.state i{width:7px;height:7px;border-radius:50%;background:#74d0a8}.ready{color:#a7e5c5}.pending{color:#c4d0d1}.problem{color:#ffc0b4}.summary-meta{display:flex;flex-wrap:wrap;gap:8px 20px;margin-top:17px;color:#b7c5c7;font-size:11px}.summary-meta code{color:#e8b58f;font:inherit;font-variant-numeric:tabular-nums}.notice{margin:14px 0 0;color:#f4caa9;font-size:11px;line-height:1.5}.diagnostics{display:grid;gap:8px;margin:15px 0 0;padding:0;list-style:none}.diagnostics li{display:flex;gap:12px;align-items:baseline;font-size:11px;line-height:1.45}.diagnostics b{flex:0 0 min(210px,42%);color:#ffc0b4;overflow-wrap:anywhere}.diagnostics span{color:#c4cecf}.summary-error{margin:14px 0 0;color:#ffc0b4;font-size:12px;line-height:1.5}@media(max-width:520px){.summary-heading{align-items:flex-start;flex-direction:column;gap:11px}.summary-meta{gap:8px 13px}.diagnostics li{display:grid;gap:3px}}
    .draft-summary{border-color:var(--studio-line);color:var(--studio-ink)}
    .summary-heading h2{color:var(--studio-ink)}
    .summary-heading p,.pending,.summary-meta,.diagnostics span{color:var(--studio-muted)}
    .ready{color:var(--studio-positive)}.state i{background:currentColor}
    .problem,.diagnostics b,.summary-error{color:var(--studio-danger)}
    .summary-meta code{color:var(--studio-course)}.notice{color:var(--studio-warning)}
  `]
})
export class DraftValidationSummaryComponent {
  readonly field=diagnosticField;
  @Input() loading = false;
  @Input() error = '';
  @Input() validation: StudioValidation | null = null;
  @Input() sourceRevision = '';
  @Input() draftRevision: string | null = null;
  @Input() stale = false;
  @Input() configApply = 'unchanged';
  @Input() knowledgeApply = 'unchanged';
}
