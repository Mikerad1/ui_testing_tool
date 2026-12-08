import { ChangeDetectionStrategy, Component, EventEmitter, Input, OnChanges, Output, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Button } from '@ui-sdk/angular/button';
import { QA_FORM_COVERAGE } from '../../src/studio/schema-coverage';
export { QA_FORM_COVERAGE };

type ProviderId = 'jira' | 'azure_devops' | 'github';
type QaProvider = { id: ProviderId; endpoint: string; credential_env?: string; acceptance_criteria_field_ids?: string[] };
type Repository = { provider: 'azure_devops' | 'github'; project_id: string; repository: string };
type Mapping = { project_id: string; repositories: Repository[] };
type Environment = { id: string; base_url: string; classification: 'local' | 'test' | 'staging'; safe_test_data: true };
type GitHubBoard = { owner: string; owner_type: 'organization'|'user'; number: number; repositories: string[]; report_credential_env?: string };
type Qa = {
  github_projects?: GitHubBoard;
  enabled: boolean;
  sources?: { allowed_providers: ProviderId[]; providers: QaProvider[]; project_repository_mappings: Mapping[] };
  limits: { max_active_runs: number; per_run_deadline_ms: number; max_result_page_size: number; max_result_page_bytes: number; max_context_tokens: number; reserved_output_tokens: number; max_input_tokens_per_run: number };
  retention_days: number;
  model?: { endpoint: string; credential_env?: string; external_data_policy?: { allow_source_data: true } };
  xray?: { enabled: boolean; endpoint: string; client_id_env?: string; api_key_env?: string };
  execution: { environments: Environment[] };
};
type Snapshot = { project_id: string; source_revision: string; draft_blocking: boolean; qa: Qa | null };

const emptyQa = (): Qa => ({
  enabled: false,
  limits: { max_active_runs: 4, per_run_deadline_ms: 120000, max_result_page_size: 20, max_result_page_bytes: 65536, max_context_tokens: 16384, reserved_output_tokens: 2000, max_input_tokens_per_run: 16384 },
  retention_days: 30, execution: { environments: [] },
});
const providerDefaults: Record<ProviderId, string> = { jira: 'https://your-domain.atlassian.net', azure_devops: 'https://dev.azure.com', github: 'https://api.github.com' };

@Component({
  selector: 'umb-qa-configuration',
  standalone: true,
  imports: [CommonModule, Button],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="qa-panel" aria-label="QA configuration">
      <header><div><h3>QA integrations &amp; policy</h3><p>Typed local configuration. Studio never contacts a provider or model.</p></div><button uiButton type="button" (click)="reload()" [disabled]="busy()">Refresh</button></header>
      @if (error()) { <p class="alert" role="alert">{{error()}}</p> }
      @if (notice()) { <p class="notice" role="status">{{notice()}}</p> }
      @if (draftBlocking()) { <p class="alert">Save or discard the open Studio draft before applying QA settings.</p> }
      @if (qa(); as q) {
        <div class="meta">Project <b>{{projectId}}</b> · Revision <code>{{sourceRevision().slice(0,12)}}</code> · Process restart required</div>
        <label class="check"><input type="checkbox" [checked]="q.enabled" (change)="setEnabled(checked($event))" [disabled]="disabled || busy()"> Enable project QA</label>
        <p class="help">Provider credentials remain environment-backed. Enabling QA does not fetch source data, test credentials, or start a run.</p>

        <details open><summary>Providers and repository mappings</summary>
          <div class="picker">@for (provider of providers; track provider.id) { <label><input type="checkbox" [checked]="hasProvider(provider.id)" (change)="toggleProvider(provider.id,checked($event))" [disabled]="disabled || busy()"> {{provider.label}}</label> }</div>
          @for (provider of q.sources?.providers ?? []; track provider.id) {
            <section class="record"><header><b>{{labelFor(provider.id)}}</b><button type="button" class="remove" (click)="removeProvider(provider.id)" [disabled]="disabled || busy()">Remove</button></header>
              <label>HTTPS endpoint<input type="url" [value]="provider.endpoint" (input)="setProvider(provider.id,'endpoint',inputValue($event))" [disabled]="disabled || busy()"><small>No URL credentials, query string, or fragment.</small></label>
              <label>Credential environment-variable name<input type="text" autocomplete="off" spellcheck="false" [value]="provider.credential_env ?? ''" (input)="setProvider(provider.id,'credential_env',inputValue($event))" [disabled]="disabled || busy()"><small>Only this reference is stored; the secret value is never read by Studio.</small></label>
              @if (provider.id === 'jira') { <label>Acceptance-criteria custom field IDs<textarea rows="2" [value]="(provider.acceptance_criteria_field_ids ?? []).join('\n')" (input)="setJiraFields(inputValue($event))" placeholder="customfield_10001, one per line" [disabled]="disabled || busy()"></textarea></label> }
            </section>
          }
          @for (mapping of q.sources?.project_repository_mappings ?? []; track $index; let mi = $index) {
            <section class="record"><header><b>Jira project mapping {{mi + 1}}</b><button type="button" class="remove" (click)="removeMapping(mi)" [disabled]="disabled || busy()">Remove</button></header>
              <label>Jira project key<input [value]="mapping.project_id" (input)="setMapping(mi,inputValue($event))" [disabled]="disabled || busy()"></label>
              @for (repo of mapping.repositories; track $index; let ri = $index) {
                <div class="repo"><label>Provider<select [value]="repo.provider" (change)="setRepo(mi,ri,'provider',inputValue($event))" [disabled]="disabled || busy()"><option value="azure_devops">Azure DevOps</option><option value="github">GitHub</option></select></label>
                <label>Repository project / owner<input [value]="repo.project_id" (input)="setRepo(mi,ri,'project_id',inputValue($event))" [disabled]="disabled || busy()"></label>
                <label>Repository<input [value]="repo.repository" (input)="setRepo(mi,ri,'repository',inputValue($event))" [disabled]="disabled || busy()"></label>
                <button type="button" class="remove" (click)="removeRepo(mi,ri)" [disabled]="disabled || busy()">Remove repo</button></div>
              }
              <button type="button" class="minor" (click)="addRepo(mi)" [disabled]="disabled || busy()">+ Repository</button>
            </section>
          }
          <button type="button" class="minor" (click)="addMapping()" [disabled]="disabled || busy()">+ Jira project mapping</button>
        </details>

        <details [open]="!!q.github_projects"><summary>GitHub Projects board</summary>
          <p class="help">Run QA using GitHub issues on one board without Jira or Xray. Only repositories listed here are allowed.</p>
          <label class="check"><input type="checkbox" [checked]="!!q.github_projects" (change)="toggleGithubBoard(checked($event))" [disabled]="disabled || busy()"> Use a GitHub Projects board</label>
          @if (q.github_projects; as board) {
            <div class="grid">
              <label>Board owner<input [value]="board.owner" (input)="updateGithubBoard('owner', inputValue($event))" [disabled]="disabled || busy()"></label>
              <label>Owner type<select [value]="board.owner_type" (change)="updateGithubBoard('owner_type', inputValue($event))" [disabled]="disabled || busy()"><option value="organization">Organization</option><option value="user">Personal account</option></select></label>
              <label>Board number<input type="number" min="1" max="2147483647" [value]="board.number" (input)="updateGithubBoard('number', inputValue($event))" [disabled]="disabled || busy()"><small>The number after /projects/ in the board URL.</small></label>
              <label>Allowed repositories<textarea rows="3" placeholder="owner/repository, one per line" [value]="board.repositories.join('\n')" (change)="updateGithubBoard('repositories', inputValue($event))" [disabled]="disabled || busy()"></textarea></label>
              <label>Evidence publishing credential variable <span>(optional)</span><input autocomplete="off" spellcheck="false" placeholder="UMB_GITHUB_ISSUES_WRITE_TOKEN" [value]="board.report_credential_env ?? ''" (change)="updateGithubBoard('report_credential_env', inputValue($event))" [disabled]="disabled || busy()"><small>Variable name only, not the token. Leave blank to disable posting. Every comment requires approval.</small></label>
            </div>
          }
        </details>

        <details><summary>Limits and retention</summary>
          <div class="grid">
            <label>Concurrent QA runs<input type="number" min="1" max="64" [value]="q.limits.max_active_runs" (input)="setLimit('max_active_runs',inputValue($event))" [disabled]="disabled || busy()"></label>
            <label>Run deadline (ms)<input type="number" min="1000" max="900000" [value]="q.limits.per_run_deadline_ms" (input)="setLimit('per_run_deadline_ms',inputValue($event))" [disabled]="disabled || busy()"></label>
            <label>Results per page<input type="number" min="1" max="100" [value]="q.limits.max_result_page_size" (input)="setLimit('max_result_page_size',inputValue($event))" [disabled]="disabled || busy()"></label>
            <label>Result page bytes<input type="number" min="1024" max="262144" [value]="q.limits.max_result_page_bytes" (input)="setLimit('max_result_page_bytes',inputValue($event))" [disabled]="disabled || busy()"></label>
            <label>Model context tokens<input type="number" min="1" max="1000000" [value]="q.limits.max_context_tokens" (input)="setLimit('max_context_tokens',inputValue($event))" [disabled]="disabled || busy()"></label>
            <label>Reserved output tokens<input type="number" min="1" max="1000000" [value]="q.limits.reserved_output_tokens" (input)="setLimit('reserved_output_tokens',inputValue($event))" [disabled]="disabled || busy()"></label>
            <label>Maximum input tokens per run<input type="number" min="1" max="1000000" [value]="q.limits.max_input_tokens_per_run" (input)="setLimit('max_input_tokens_per_run',inputValue($event))" [disabled]="disabled || busy()"></label>
            <label>Retention days<input type="number" min="1" max="3650" [value]="q.retention_days" (input)="setRetention(inputValue($event))" [disabled]="disabled || busy()"></label>
          </div>
        </details>

        <details><summary>Model and data policy</summary>
          <label class="check"><input type="checkbox" [checked]="!!q.model" (change)="toggleModel(checked($event))" [disabled]="disabled || busy()"> Configure a QA model</label>
          @if (q.model; as model) {
            <label>Model endpoint<input type="url" [value]="model.endpoint" (input)="setModel('endpoint',inputValue($event))" [disabled]="disabled || busy()"><small>HTTPS, or HTTP on loopback; no credentials, query, or fragment.</small></label>
            <label>Credential environment-variable name<input type="text" autocomplete="off" [value]="model.credential_env ?? ''" (input)="setModel('credential_env',inputValue($event))" [disabled]="disabled || busy()"></label>
            <label class="check"><input type="checkbox" [checked]="model.external_data_policy?.allow_source_data === true" (change)="setDataSharing(checked($event))" [disabled]="disabled || busy()"> Allow QA source data to be sent to this model</label>
            <p class="help">Remote models require this explicit opt-in. Changing destination while it is enabled requires a reviewed confirmation.</p>
          }
        </details>

        <details><summary>Xray Cloud references</summary>
          <label class="check"><input type="checkbox" [checked]="!!q.xray" (change)="toggleXray(checked($event))" [disabled]="disabled || busy()"> Configure Xray</label>
          @if (q.xray; as xray) {
            <label class="check"><input type="checkbox" [checked]="xray.enabled" (change)="setXrayEnabled(checked($event))" [disabled]="disabled || busy()"> Enable Xray reference</label>
            <label>Xray endpoint<input type="url" [value]="xray.endpoint" (input)="setXray('endpoint',inputValue($event))" [disabled]="disabled || busy()"><small>Only the supported Xray Cloud global endpoint is accepted.</small></label>
            <label>Client ID environment-variable name<input type="text" autocomplete="off" [value]="xray.client_id_env ?? ''" (input)="setXray('client_id_env',inputValue($event))" [disabled]="disabled || busy()"></label>
            <label>API key environment-variable name<input type="text" autocomplete="off" [value]="xray.api_key_env ?? ''" (input)="setXray('api_key_env',inputValue($event))" [disabled]="disabled || busy()"></label>
          }
        </details>

        <details><summary>Test environments ({{q.execution.environments.length}})</summary>
          <p class="help">Production-named environments are rejected. Each entry must explicitly confirm safe test data.</p>
          @for (environment of q.execution.environments; track $index; let ei = $index) {
            <section class="record grid"><header><b>Environment {{ei + 1}}</b><button type="button" class="remove" (click)="removeEnvironment(ei)" [disabled]="disabled || busy()">Remove</button></header>
              <label>ID<input [value]="environment.id" (input)="setEnvironment(ei,'id',inputValue($event))" [disabled]="disabled || busy()"></label>
              <label>Base URL<input type="url" [value]="environment.base_url" (input)="setEnvironment(ei,'base_url',inputValue($event))" [disabled]="disabled || busy()"></label>
              <label>Classification<select [value]="environment.classification" (change)="setEnvironment(ei,'classification',inputValue($event))" [disabled]="disabled || busy()"><option value="local">Local</option><option value="test">Test</option><option value="staging">Staging</option></select></label>
              <label class="check"><input type="checkbox" checked (change)="safeDataAck(checked($event))" [disabled]="disabled || busy()"> Safe test data confirmed</label>
            </section>
          }
          <button type="button" class="minor" (click)="addEnvironment()" [disabled]="disabled || busy() || q.execution.environments.length >= 20">+ Test environment</button>
        </details>

        @if (hasChanges() && !review()) { <div class="footer"><span>{{changeSummary()}} · nothing written</span><button uiButton type="button" (click)="review.set(true)" [disabled]="disabled || busy() || draftBlocking()">Review impact</button></div> }
        @if (review()) {
          <section class="review"><h4>Review QA policy changes</h4><p>Changes write validated YAML only. They do not fetch provider data, test credentials, start QA runs, or change approval gates.</p>
            <ul><li>QA providers and limits activate only after an intentional UMB restart.</li><li>Every provider, mapping, model, Xray reference, and execution environment remains project-scoped.</li><li>Credential references are environment-variable names; their values never enter Studio or YAML.</li></ul>
            @if (broadening()) { <label class="check"><input type="checkbox" [checked]="confirmImpact()" (change)="confirmImpact.set(checked($event))"><span>I reviewed the added/changed external provider, repository, model data destination, Xray, or execution environment scope.</span></label> }
            <div class="footer"><button type="button" class="minor" (click)="review.set(false)">Back to edit</button><button uiButton type="button" (click)="apply()" [disabled]="disabled || busy() || draftBlocking() || (broadening() && !confirmImpact())">{{busy() ? 'Saving…' : 'Save reviewed QA settings'}}</button></div>
          </section>
        }
      }
    </section>
  `,
  styles: [`
    :host{display:block;color:#e8eeeb;font:inherit}.qa-panel{padding:13px 0}.qa-panel>header,.record>header,.footer{display:flex;align-items:center;justify-content:space-between;gap:10px}.qa-panel h3{margin:0;font-size:12px}.qa-panel p{margin:4px 0;color:#a6b8ba;font-size:9px;line-height:1.5}.meta{padding:8px;margin:9px 0;border:1px solid #30464d;border-radius:4px;color:#b5c5c5;font-size:9px}.meta code{color:#e8aa7c}.check,.picker label{display:flex;align-items:center;gap:7px;color:#cfdbd8;font-size:10px}.check input,.picker input{accent-color:#e8a171}.help{color:#94a9ad!important}.qa-panel details{margin-top:8px;border:1px solid #30464d;border-radius:4px;background:#142630}.qa-panel summary{padding:9px 10px;color:#e1e9e5;font-size:10px;font-weight:650;cursor:pointer}.qa-panel details>label,.qa-panel details>.help,.qa-panel details>.picker,.qa-panel details>.minor,.qa-panel details>.grid,.qa-panel details>.record{margin:8px 10px}.qa-panel label:not(.check){display:grid;gap:4px;color:#c9d5d3;font-size:9px;font-weight:550}.qa-panel input:not([type=checkbox]),.qa-panel select,.qa-panel textarea{min-width:0;min-height:28px;padding:5px 7px;border:1px solid #405861;border-radius:4px;background:#172c36;color:#edf2ee;font:inherit;font-size:10px}.qa-panel small{color:#91a8aa;font-size:8px;font-weight:400}.qa-panel input:focus-visible,.qa-panel select:focus-visible,.qa-panel textarea:focus-visible,.qa-panel button:focus-visible{outline:2px solid #f0aa7c;outline-offset:2px}.picker{display:flex;flex-wrap:wrap;gap:12px;padding:5px 10px}.record{display:grid;gap:7px;margin:9px;padding:9px;border:1px solid #354b52;border-radius:4px;background:#162a33}.record>header{grid-column:1/-1;padding-bottom:6px;border-bottom:1px solid #30434a;color:#e0e9e5;font-size:9px}.repo{display:grid;grid-template-columns:1fr 1.2fr 1.2fr auto;gap:6px;align-items:end;padding:7px 0;border-bottom:1px solid #2a3f47}.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.minor,.remove{border:1px solid #405760;border-radius:4px;background:#1a303a;color:#e6b08b;padding:5px 8px;font-size:9px;cursor:pointer}.remove:hover,.minor:hover{border-color:#e6a075}.remove:disabled,.minor:disabled,.qa-panel button:disabled{opacity:.55;cursor:not-allowed}.footer{margin-top:10px;padding-top:9px;border-top:1px solid #30434c;color:#a0b3b5;font-size:9px}.review{margin-top:10px;padding:11px;border:1px solid #52665d;border-radius:4px;background:#172c32}.review h4{margin:0;font-size:11px}.review ul{padding-left:18px;color:#a9bbbb;font-size:9px;line-height:1.5}.alert,.notice{padding:8px;border:1px solid #8d5550;border-radius:4px;background:#382b2d;color:#ffc1b5!important;font-size:10px}.notice{border-color:#47725e;background:#18342d;color:#a9e3c5!important}@media(max-width:700px){.repo{grid-template-columns:1fr 1fr}.repo .remove{grid-column:2}}
  `],
})
export class QaConfigurationComponent implements OnChanges {
  @Input({ required: true }) projectId = '';
  @Input() disabled = false;
  @Output() updated = new EventEmitter<void>();
  readonly providers = [{ id: 'jira' as const, label: 'Jira' }, { id: 'azure_devops' as const, label: 'Azure DevOps' }, { id: 'github' as const, label: 'GitHub' }];
  readonly qa = signal<Qa | null>(null);
  readonly baseline = signal<Qa | null>(null);
  readonly sourceRevision = signal('');
  readonly draftBlocking = signal(false);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  readonly review = signal(false);
  readonly confirmImpact = signal(false);

  ngOnChanges(): void { void this.reload(); }
  async reload(): Promise<void> {
    if (!this.projectId) return;
    this.busy.set(true); this.error.set(''); this.notice.set(''); this.review.set(false); this.confirmImpact.set(false);
    try {
      const response = await fetch('/studio/api/runtime-config', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      const result = await response.json() as Snapshot & { message?: string };
      if (!response.ok) throw new Error(result.message ?? 'Could not load QA settings.');
      if (result.project_id !== this.projectId) throw new Error('The selected project changed. Refresh Studio before editing.');
      const value = result.qa ? structuredClone(result.qa) : emptyQa();
      this.qa.set(value); this.baseline.set(structuredClone(value)); this.sourceRevision.set(result.source_revision); this.draftBlocking.set(result.draft_blocking);
    } catch (error) { this.qa.set(null); this.error.set(error instanceof Error ? error.message : 'Could not load QA settings.'); }
    finally { this.busy.set(false); }
  }
  checked(event: Event): boolean { return (event.target as HTMLInputElement).checked; }
  inputValue(event: Event): string { return (event.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).value; }
  private mutate(edit: (value: Qa) => void): void {
    const value = this.qa(); if (!value) return;
    const next = structuredClone(value); edit(next); this.qa.set(next); this.review.set(false); this.confirmImpact.set(false); this.error.set(''); this.notice.set('');
  }
  private sources(value: Qa): NonNullable<Qa['sources']> { return value.sources ??= { allowed_providers: [], providers: [], project_repository_mappings: [] }; }
  private newProvider(id: ProviderId): QaProvider { return { id, endpoint: providerDefaults[id] }; }
  hasProvider(id: ProviderId): boolean { return this.qa()?.sources?.allowed_providers.includes(id) ?? false; }
  labelFor(id: ProviderId): string { return this.providers.find(item => item.id === id)?.label ?? id; }
  toggleProvider(id: ProviderId, enabled: boolean): void {
    this.mutate(q => {
      const source = this.sources(q);
      if (enabled) {
        if (!source.allowed_providers.includes(id)) source.allowed_providers.push(id);
        if (!source.providers.some(item => item.id === id)) source.providers.push(this.newProvider(id));
      } else {
        if (id === 'github') delete q.github_projects;
        source.allowed_providers = source.allowed_providers.filter(item => item !== id);
        source.providers = source.providers.filter(item => item.id !== id);
        for (const mapping of source.project_repository_mappings) mapping.repositories = mapping.repositories.filter(repo => repo.provider !== id);
        source.project_repository_mappings = source.project_repository_mappings.filter(mapping => mapping.repositories.length > 0);
        if (!source.providers.length && !source.project_repository_mappings.length) delete q.sources;
      }
    });
  }
  toggleGithubBoard(enabled: boolean): void {
    this.mutate(q => {
      if (!enabled) { delete q.github_projects; return; }
      const source = this.sources(q);
      if (!source.allowed_providers.includes('github')) source.allowed_providers.push('github');
      if (!source.providers.some(provider => provider.id === 'github')) source.providers.push({ ...this.newProvider('github'), credential_env: 'UMB_GITHUB_TOKEN' });
      q.github_projects ??= { owner: '', owner_type: 'organization', number: 1, repositories: [] };
    });
  }
  updateGithubBoard(key: keyof GitHubBoard, value: string): void {
    this.mutate(q => {
      const board = q.github_projects;
      if (!board) return;
      if (key === 'owner') board.owner = value.trim();
      if (key === 'owner_type' && (value === 'organization' || value === 'user')) board.owner_type = value;
      if (key === 'number') board.number = Number(value);
      if (key === 'report_credential_env') {
        if (value.trim()) board.report_credential_env = value.trim();
        else delete board.report_credential_env;
      }
      if (key === 'repositories') board.repositories = value.split(/[\n,]/).map(item => item.trim()).filter(Boolean);
    });
  }
  removeProvider(id: ProviderId): void { this.toggleProvider(id, false); }
  setEnabled(value: boolean): void { this.mutate(q => { q.enabled = value; }); }
  setProvider(id: ProviderId, key: 'endpoint' | 'credential_env', value: string): void {
    this.mutate(q => { const item = q.sources?.providers.find(provider => provider.id === id); if (!item) return; if (key === 'credential_env' && !value) delete item.credential_env; else item[key] = value; });
  }
  setJiraFields(value: string): void {
    const fields = value.split(/[\n,]/).map(item => item.trim()).filter(Boolean);
    this.mutate(q => { const jira = q.sources?.providers.find(provider => provider.id === 'jira'); if (jira) { if (fields.length) jira.acceptance_criteria_field_ids = fields; else delete jira.acceptance_criteria_field_ids; } });
  }
  addMapping(): void {
    this.mutate(q => {
      const source = this.sources(q);
      if (!source.allowed_providers.includes('jira')) { source.allowed_providers.push('jira'); source.providers.push(this.newProvider('jira')); }
      const repositoryProvider = source.allowed_providers.includes('github') ? 'github' : 'azure_devops';
      if (!source.allowed_providers.includes(repositoryProvider)) { source.allowed_providers.push(repositoryProvider); source.providers.push(this.newProvider(repositoryProvider)); }
      source.project_repository_mappings.push({ project_id: '', repositories: [{ provider: repositoryProvider, project_id: '', repository: '' }] });
    });
  }
  removeMapping(index: number): void { this.mutate(q => q.sources?.project_repository_mappings.splice(index, 1)); }
  setMapping(index: number, value: string): void { this.mutate(q => { const item = q.sources?.project_repository_mappings[index]; if (item) item.project_id = value; }); }
  addRepo(index: number): void { this.mutate(q => { const mapping = q.sources?.project_repository_mappings[index], source = q.sources; if (!mapping || !source) return; const provider = source.allowed_providers.includes('github') ? 'github' : source.allowed_providers.includes('azure_devops') ? 'azure_devops' : undefined; if (provider) mapping.repositories.push({ provider, project_id: '', repository: '' }); }); }
  removeRepo(index: number, repoIndex: number): void { this.mutate(q => { const mapping = q.sources?.project_repository_mappings[index]; if (!mapping) return; mapping.repositories.splice(repoIndex, 1); if (!mapping.repositories.length) q.sources!.project_repository_mappings.splice(index, 1); }); }
  setRepo(index: number, repoIndex: number, key: 'provider' | 'project_id' | 'repository', value: string): void {
    this.mutate(q => { const repo = q.sources?.project_repository_mappings[index]?.repositories[repoIndex]; if (!repo) return; if (key === 'provider') { if (value === 'github' || value === 'azure_devops') repo.provider = value; } else repo[key] = value; });
  }
  setLimit(key: keyof Qa['limits'], raw: string): void { if (raw !== '') this.mutate(q => { q.limits[key] = Number(raw); }); }
  setRetention(raw: string): void { if (raw !== '') this.mutate(q => { q.retention_days = Number(raw); }); }
  toggleModel(enabled: boolean): void { this.mutate(q => { if (enabled) q.model ??= { endpoint: 'http://127.0.0.1:11434' }; else delete q.model; }); }
  setModel(key: 'endpoint' | 'credential_env', value: string): void { this.mutate(q => { if (!q.model) return; if (key === 'credential_env' && !value) delete q.model.credential_env; else q.model[key] = value; }); }
  setDataSharing(enabled: boolean): void { this.mutate(q => { if (!q.model) return; if (enabled) q.model.external_data_policy = { allow_source_data: true }; else delete q.model.external_data_policy; }); }
  toggleXray(enabled: boolean): void { this.mutate(q => { if (enabled) q.xray ??= { enabled: false, endpoint: 'https://xray.cloud.getxray.app' }; else delete q.xray; }); }
  setXrayEnabled(enabled: boolean): void { this.mutate(q => { if (q.xray) q.xray.enabled = enabled; }); }
  setXray(key: 'endpoint' | 'client_id_env' | 'api_key_env', value: string): void { this.mutate(q => { if (!q.xray) return; if (key !== 'endpoint' && !value) delete q.xray[key]; else q.xray[key] = value; }); }
  addEnvironment(): void { this.mutate(q => { q.execution.environments.push({ id: '', base_url: '', classification: 'test', safe_test_data: true }); }); }
  removeEnvironment(index: number): void { this.mutate(q => { q.execution.environments.splice(index, 1); }); }
  setEnvironment(index: number, key: 'id' | 'base_url' | 'classification', value: string): void { this.mutate(q => { const env = q.execution.environments[index]; if (!env) return; if (key === 'classification') { if (value === 'local' || value === 'test' || value === 'staging') env.classification = value; } else env[key] = value; }); }
  safeDataAck(accepted: boolean): void { this.error.set(accepted ? '' : 'QA environments must use safe test data. Remove this environment or confirm it is safe.'); }
  private original(): Qa { return this.baseline() ?? emptyQa(); }
  hasChanges(): boolean { return JSON.stringify(this.qa()) !== JSON.stringify(this.baseline()); }
  broadening(): boolean {
    const before = this.original(), after = this.qa(); if (!after) return false;
    if (after.enabled && !before.enabled) return true;
    if (after.sources?.allowed_providers.some(id => !before.sources?.allowed_providers.includes(id))) return true;
    if (before.enabled && before.sources && after.sources?.providers.some(provider => {
      const prior = before.sources!.providers.find(item => item.id === provider.id);
      return !prior || prior.endpoint !== provider.endpoint || prior.credential_env !== provider.credential_env;
    })) return true;
    const oldMappings = new Map((before.sources?.project_repository_mappings ?? []).map(mapping => [mapping.project_id, new Set(mapping.repositories.map(repo => repo.provider + ':' + repo.project_id + ':' + repo.repository))]));
    if (after.sources?.project_repository_mappings.some(mapping => mapping.repositories.some(repo => !oldMappings.get(mapping.project_id)?.has(repo.provider + ':' + repo.project_id + ':' + repo.repository)))) return true;
    const oldBoard = before.github_projects, board = after.github_projects;
    if (board && (!oldBoard || oldBoard.owner.toLowerCase() !== board.owner.toLowerCase() || oldBoard.owner_type !== board.owner_type
      || oldBoard.number !== board.number || (board.report_credential_env && board.report_credential_env !== oldBoard.report_credential_env) || board.repositories.some(repo => !oldBoard.repositories.some(old => old.toLowerCase() === repo.toLowerCase())))) return true;
    if (after.model?.external_data_policy?.allow_source_data && !before.model?.external_data_policy?.allow_source_data) return true;
    if (after.model?.external_data_policy?.allow_source_data && before.model && (before.model.endpoint !== after.model.endpoint || before.model.credential_env !== after.model.credential_env)) return true;
    if (after.xray?.enabled && (!before.xray?.enabled || before.xray.endpoint !== after.xray.endpoint || before.xray.client_id_env !== after.xray.client_id_env || before.xray.api_key_env !== after.xray.api_key_env)) return true;
    const envs = new Map((before.execution.environments ?? []).map(env => [env.id, env.base_url]));
    return after.execution.environments.some(env => envs.get(env.id) !== env.base_url);
  }
  changeSummary(): string {
    const before = this.original(), after = this.qa(); if (!after) return 'No QA policy loaded';
    const changes: string[] = [];
    if (before.enabled !== after.enabled) changes.push('enabled flag');
    if (JSON.stringify(before.sources) !== JSON.stringify(after.sources)) changes.push('providers/mappings');
    if (JSON.stringify(before.github_projects) !== JSON.stringify(after.github_projects)) changes.push('GitHub Projects board');
    if (JSON.stringify(before.limits) !== JSON.stringify(after.limits)) changes.push('limits');
    if (before.retention_days !== after.retention_days) changes.push('retention');
    if (JSON.stringify(before.model) !== JSON.stringify(after.model)) changes.push('model/data policy');
    if (JSON.stringify(before.xray) !== JSON.stringify(after.xray)) changes.push('Xray');
    if (JSON.stringify(before.execution) !== JSON.stringify(after.execution)) changes.push('test environments');
    return changes.join(' · ') || 'No changes';
  }
  async apply(): Promise<void> {
    const value = this.qa(); if (!value || !this.review() || !this.hasChanges()) return;
    this.busy.set(true); this.error.set(''); this.notice.set('');
    try {
      const response = await fetch('/studio/api/runtime-config/apply', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ project_id: this.projectId, source_revision: this.sourceRevision(), changes: { qa: value }, confirm_qa_impact: this.confirmImpact() }) });
      const result = await response.json() as { message?: string };
      if (!response.ok) throw new Error(result.message ?? 'QA settings were not applied.');
      await this.reload(); this.notice.set('Reviewed QA settings saved. No provider was contacted; restart UMB deliberately to activate them.'); this.updated.emit();
    } catch (error) { this.error.set(error instanceof Error ? error.message : 'QA settings were not applied.'); }
    finally { this.busy.set(false); }
  }
}
