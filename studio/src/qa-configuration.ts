import { ChangeDetectionStrategy, Component, EventEmitter, Input, OnChanges, Output, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Button } from '@ui-sdk/angular/button';
import { QA_FORM_COVERAGE } from '../../src/studio/schema-coverage';
export { QA_FORM_COVERAGE };

type ProviderId = 'jira' | 'azure_devops' | 'github';
type QaProvider = { id: ProviderId; endpoint: string; credential_env?: string; acceptance_criteria_field_ids?: string[] };
type Repository = { provider: 'azure_devops' | 'github'; project_id: string; repository: string };
type Mapping = { project_id: string; repositories: Repository[] };
type Environment = { id: string; base_url: string; classification: 'local' | 'test' | 'staging'; safe_test_data: boolean };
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
      <header><div><h2>QA policy</h2><p>Configure issue sources, safe test environments, model use, and run limits for this project.</p></div><button uiButton type="button" (click)="reload()" [disabled]="busy()">Refresh</button></header>
      @if (error()) { <p class="alert" role="alert">{{error()}}</p> }
      @if (notice()) { <p class="notice" role="status">{{notice()}}</p> }
      @if (draftBlocking()) { <p class="alert">Save or discard the open Studio draft before applying QA settings.</p> }
      @if (qa(); as q) {
        <div class="meta"><span class="badge positive">Project scoped</span><b>{{projectId}}</b><label class="check"><input type="checkbox" [checked]="q.enabled" (change)="setEnabled(checked($event))" [disabled]="disabled || busy()"> Enable project QA</label><span>Validated YAML · activates after intentional restart</span></div>

        <div class="qa-grid">
          <div class="qa-column">
            <section class="settings-card" aria-labelledby="qa-issue-source">
              <h3 id="qa-issue-source">Issue source</h3>
              <p>Choose the settings to review. Switching views does not change enabled providers.</p>
              <div class="source-picker" role="group" aria-labelledby="qa-issue-source">
                <button uiButton type="button" [attr.aria-pressed]="sourcePanel() === 'jira'" (click)="sourcePanel.set('jira')">
                  <strong>Jira</strong><span class="badge" [class.positive]="hasProvider('jira')">{{hasProvider('jira') ? 'Configured' : 'Not configured'}}</span>
                  <small>Use Jira tickets and link source repositories through project mappings.</small>
                </button>
                <button uiButton type="button" [attr.aria-pressed]="sourcePanel() === 'github'" (click)="sourcePanel.set('github')">
                  <strong>GitHub Projects</strong><span class="badge" [class.positive]="!!q.github_projects">{{q.github_projects ? 'Configured' : 'Not configured'}}</span>
                  <small>Use one project board and its repository allowlist.</small>
                </button>
              </div>
              @if (sourcePanel() === 'jira') {
        <div class="source-form" id="qa-jira-settings"><h4>Jira connection and repository mappings</h4>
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
        </div>


              } @else {
        <div class="source-form" id="qa-github-settings"><h4>GitHub Projects board</h4>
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
        </div>


              }
            </section>
        <section class="settings-card"><h3>Test environments <span class="badge">{{q.execution.environments.length}}</span></h3>
          <p class="help">Production-named environments are rejected. Each entry must explicitly confirm safe test data.</p>
          @for (environment of q.execution.environments; track $index; let ei = $index) {
            <section class="record grid"><header><b>{{environment.id || 'New test environment'}}</b><span class="badge" [class.positive]="environment.safe_test_data" [class.warning]="!environment.safe_test_data">{{environment.safe_test_data ? 'Safe data confirmed' : 'Confirm safe data'}}</span><button type="button" class="remove" (click)="removeEnvironment(ei)" [disabled]="disabled || busy()">Remove</button></header>
              <label>ID<input [value]="environment.id" (input)="setEnvironment(ei,'id',inputValue($event))" [disabled]="disabled || busy()"></label>
              <label>Base URL<input type="url" [value]="environment.base_url" (input)="setEnvironment(ei,'base_url',inputValue($event))" [disabled]="disabled || busy()"></label>
              <label>Classification<select [value]="environment.classification" (change)="setEnvironment(ei,'classification',inputValue($event))" [disabled]="disabled || busy()"><option value="local">Local</option><option value="test">Test</option><option value="staging">Staging</option></select></label>
              <label class="check"><input type="checkbox" [checked]="environment.safe_test_data" (change)="safeDataAck(ei,checked($event))" [disabled]="disabled || busy()"> Safe test data confirmed</label>
            </section>
          }
          @if (unconfirmedEnvironment()) { <p class="warning-box" role="status">Confirm safe test data for every listed environment before reviewing.</p> }
          <button type="button" class="minor" (click)="addEnvironment()" [disabled]="disabled || busy() || q.execution.environments.length >= 20">+ Test environment</button>
        </section>


          </div>
          <div class="qa-column">
            <section class="settings-card model-policy" aria-label="Model and Xray policy">
        <details open><summary>Model and data policy <span class="badge">{{q.model ? 'Configured' : 'Not configured'}}</span></summary>
          <label class="check"><input type="checkbox" [checked]="!!q.model" (change)="toggleModel(checked($event))" [disabled]="disabled || busy()"> Configure a QA model</label>
          @if (q.model; as model) {
            <label>Model endpoint<input type="url" [value]="model.endpoint" (input)="setModel('endpoint',inputValue($event))" [disabled]="disabled || busy()"><small>HTTPS, or HTTP on loopback; no credentials, query, or fragment.</small></label>
            <label>Credential environment-variable name<input type="text" autocomplete="off" [value]="model.credential_env ?? ''" (input)="setModel('credential_env',inputValue($event))" [disabled]="disabled || busy()"></label>
            <label class="check"><input type="checkbox" [checked]="model.external_data_policy?.allow_source_data === true" (change)="setDataSharing(checked($event))" [disabled]="disabled || busy()"> Allow QA source data to be sent to this model</label>
            <p class="help">Remote models require this explicit opt-in. Changing destination while it is enabled requires a reviewed confirmation.</p>
          }
        </details>

        <details><summary>Xray Cloud references <span class="badge">{{q.xray?.enabled ? 'Enabled' : 'Disabled'}}</span></summary>
          <label class="check"><input type="checkbox" [checked]="!!q.xray" (change)="toggleXray(checked($event))" [disabled]="disabled || busy()"> Configure Xray</label>
          @if (q.xray; as xray) {
            <label class="check"><input type="checkbox" [checked]="xray.enabled" (change)="setXrayEnabled(checked($event))" [disabled]="disabled || busy()"> Enable Xray reference</label>
            <label>Xray endpoint<input type="url" [value]="xray.endpoint" (input)="setXray('endpoint',inputValue($event))" [disabled]="disabled || busy()"><small>Only the supported Xray Cloud global endpoint is accepted.</small></label>
            <label>Client ID environment-variable name<input type="text" autocomplete="off" [value]="xray.client_id_env ?? ''" (input)="setXray('client_id_env',inputValue($event))" [disabled]="disabled || busy()"></label>
            <label>API key environment-variable name<input type="text" autocomplete="off" [value]="xray.api_key_env ?? ''" (input)="setXray('api_key_env',inputValue($event))" [disabled]="disabled || busy()"></label>
          }
        </details>


            </section>
            <section class="settings-card limits-overview">
              <h3>Run limits</h3>
              <dl class="limit-grid">
                <div><dt>Max active runs</dt><dd>{{q.limits.max_active_runs}}</dd></div>
                <div><dt>Run deadline</dt><dd>{{q.limits.per_run_deadline_ms / 1000}} s</dd></div>
                <div><dt>Result retention</dt><dd>{{q.retention_days}} days</dd></div>
                <div><dt>Max input tokens</dt><dd>{{q.limits.max_input_tokens_per_run}}</dd></div>
              </dl>
        <details class="settings-card"><summary>Run limits and retention</summary>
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


              <p>Approval gates are unchanged by this policy.</p>
            </section>
        @if (!review()) { <div class="footer settings-card"><span>{{hasChanges() ? changeSummary() + ' · Nothing written' : 'No changes to review'}}</span><button uiButton type="button" class="primary" (click)="showReview()" [disabled]="!hasChanges() || disabled || busy() || draftBlocking() || unconfirmedEnvironment()">Review impact</button></div> }
        @if (review()) {
          <section class="review settings-card" aria-labelledby="qa-impact-title"><h4 id="qa-impact-title" tabindex="-1">Review QA policy changes</h4><p><strong>{{changeSummary()}}</strong></p><p>Changes write validated YAML only. They do not fetch provider data, test credentials, start QA runs, or change approval gates.</p>
            <ul><li>QA providers and limits activate only after an intentional UMB restart.</li><li>Every provider, mapping, model, Xray reference, and execution environment remains project-scoped.</li><li>Credential references are environment-variable names; their values never enter Studio or YAML.</li></ul>
            @if (broadening()) { <label class="check"><input type="checkbox" [checked]="confirmImpact()" (change)="confirmImpact.set(checked($event))"><span>I reviewed the added/changed external provider, repository, model data destination, Xray, or execution environment scope.</span></label> }
            <div class="footer"><button type="button" class="minor" (click)="review.set(false)">Back to edit</button><button uiButton type="button" class="primary" (click)="apply()" [disabled]="disabled || busy() || draftBlocking() || unconfirmedEnvironment() || (broadening() && !confirmImpact())">{{busy() ? 'Saving…' : 'Save reviewed QA settings'}}</button></div>
          </section>
        }
          </div>
        </div>
      }
    </section>
  `,
  styleUrl: './qa-configuration.css',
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
  readonly sourcePanel = signal<'jira' | 'github'>('jira');
  readonly confirmImpact = signal(false);

  private loadedProject = '';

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
      if (!this.baseline() || result.project_id !== this.loadedProject) this.sourcePanel.set(value.github_projects && !value.sources?.allowed_providers.includes('jira') ? 'github' : 'jira');
      this.loadedProject=result.project_id;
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
  addEnvironment(): void { this.mutate(q => { q.execution.environments.push({ id: '', base_url: '', classification: 'test', safe_test_data: false }); }); }
  removeEnvironment(index: number): void { this.mutate(q => { q.execution.environments.splice(index, 1); }); }
  setEnvironment(index: number, key: 'id' | 'base_url' | 'classification', value: string): void { this.mutate(q => { const env = q.execution.environments[index]; if (!env) return; if (key === 'classification') { if (value === 'local' || value === 'test' || value === 'staging') env.classification = value; } else env[key] = value; }); }
  safeDataAck(index: number, accepted: boolean): void { this.mutate(q => { const environment = q.execution.environments[index]; if (environment) environment.safe_test_data = accepted; }); }
  unconfirmedEnvironment(): boolean { return this.qa()?.execution.environments.some(env => !env.safe_test_data) ?? false; }
  showReview(): void { this.review.set(true); this.error.set(''); requestAnimationFrame(() => document.getElementById('qa-impact-title')?.focus()); }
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
    const value = this.qa(); if (!value || !this.review() || !this.hasChanges() || this.unconfirmedEnvironment() || this.busy() || this.disabled || this.draftBlocking() || (this.broadening() && !this.confirmImpact())) return;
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
