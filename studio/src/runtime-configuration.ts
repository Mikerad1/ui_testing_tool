import { ChangeDetectionStrategy, Component, EventEmitter, Input, OnChanges, Output, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Button } from '@ui-sdk/angular/button';
import { RepositoryConfigurationComponent, type RepositoryValues } from './repository-configuration';

type ApplyPoint = 'live' | 'next_run' | 'listener_restart' | 'process_restart';
type Setting = { path: string; apply_point: ApplyPoint; action: string; effective: unknown; configured: unknown; pending: boolean; editable: boolean };
type McpServer = { name: string; enabled: boolean; transport: 'stdio'; command: string; args: string[]; cwd?: string; env_vars: string[] } | { name: string; enabled: boolean; transport: 'streamable_http'; url: string; bearer_token_env_var?: string; env_http_headers: Array<{ header: string; env_var: string }> };
type McpEditor = { name: string; enabled: boolean; transport: 'stdio' | 'streamable_http'; command: string; args_text: string; cwd: string; env_vars_text: string; url: string; bearer_token_env_var: string; env_headers_text: string };
type McpStatus = { name: string; connection: 'notStarted' | 'starting' | 'connected' | 'authenticationRequired' | 'failed' | 'cancelled' | 'disabled' | 'unknown'; capabilities: string[]; server_version: string | null };
type McpActiveSession = { id: string; title: string; server_names: string[] };
type Snapshot = { project_id: string; source_revision: string; draft_blocking: boolean; instance_mode: boolean; listener_source: string; settings: Setting[]; mcp_active_sessions?: McpActiveSession[]; mcp_approved_server_names?: string[] };
type Field = { path: string; label: string; kind: 'text' | 'url' | 'number' | 'boolean' | 'select' | 'lines'; options?: string[]; min?: number; max?: number; hint?: string; optional?: boolean };
type ApprovalRule = { action: string; target: { by: 'test_id' | 'role'; value?: string; role?: string; name?: string }; origin?: string; description: string };

@Component({
  selector: 'umb-runtime-configuration',
  standalone: true,
  imports: [CommonModule, Button, RepositoryConfigurationComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="runtime-panel" aria-label="Runtime configuration">
      <header class="runtime-head">
        <div><h2>Runtime configuration</h2><p class="lede">Compare saved project settings with the effective values used by UMB.</p></div>
        <button uiButton type="button" class="runtime-reload" (click)="reload()" [disabled]="busy()">Refresh</button>
      </header>
      @if (error()) { <p class="runtime-alert" role="alert">{{error()}}</p> }
      @if (snapshot(); as state) {
        <div class="runtime-meta"><span class="badge">{{state.instance_mode ? 'Instance manifest' : 'Local project file'}}</span><span>Listener source: <b>{{state.listener_source}}</b></span><span>Revision <code>{{state.source_revision.slice(0, 12)}}</code></span><span>{{pendingCount()}} pending runtime changes</span></div>
        @if (notice()) { <p class="runtime-notice" role="status">{{notice()}}</p> }
        @if (state.draft_blocking) { <p class="runtime-alert">A Studio YAML draft is open. Save or discard it before applying settings so unrelated diagram or knowledge edits stay separate.</p> }
        @if (disabled) { <p class="runtime-alert">Save or discard the open diagram edit before changing runtime settings. Applying configuration refreshes the project revision.</p> }
        <div class="runtime-grid"><div class="settings-stack">
          <fieldset class="settings-group compact-fields" [disabled]="busy()"><legend>Project</legend>
            <div class="form-row"><span class="field-label">Project ID</span><strong class="readonly-value">{{state.project_id}}</strong></div>
            @for (field of projectFields; track field.path) { <div class="form-row"><label [for]="field.path">{{field.label}}</label><div class="control"><input [id]="field.path" [type]="field.kind" [value]="fieldValue(field.path)" (input)="setField(field, inputValue($event))" [attr.aria-describedby]="field.hint ? field.path + '-hint' : null"><small [id]="field.path + '-hint'">{{field.hint || applyLabel(field.path)}}</small></div></div> }
          </fieldset>
          @defer (on viewport) {
            <umb-repository-configuration [projectId]="projectId" [repositories]="repositoriesValue()" [disabled]="disabled || busy() || state.draft_blocking" (repositoriesChange)="setRepositories($event)"></umb-repository-configuration>
          } @placeholder {
            <p class="runtime-loading">Repository settings are ready to load.</p>
          }
          <fieldset class="settings-group compact-fields" [disabled]="busy()"><legend>Server &amp; access</legend>
            @if (state.instance_mode) { <p class="group-note manifest-note">Effective listener values come from the instance manifest. These read-only controls show this project file's stored values, which do not control the listener.</p> }
            @for (field of serverFields; track field.path) { <div class="form-row"><label [for]="field.path">{{field.label}}</label><div class="control">
              @if (field.kind === 'select') { <select [id]="field.path" [value]="fieldValue(field.path)" (change)="setField(field, inputValue($event))" [disabled]="state.instance_mode">@for (option of field.options ?? []; track option) { <option [value]="option" [selected]="fieldValue(field.path) === option">{{option}}</option> }</select> }
              @else if (field.kind === 'number') { <input [id]="field.path" type="number" [min]="field.min" [max]="field.max" [value]="fieldValue(field.path)" (input)="setField(field, inputValue($event))" [disabled]="state.instance_mode"> }
              @else { <input [id]="field.path" type="text" [value]="fieldValue(field.path)" (input)="setField(field, inputValue($event))" [attr.autocomplete]="field.path.endsWith('token_env') ? 'off' : null" [disabled]="state.instance_mode"> }
              <small>{{state.instance_mode ? 'Project file: ' + display(setting(field.path)?.configured) + ' · Manifest effective: ' + display(setting(field.path)?.effective) : field.hint || applyLabel(field.path)}}</small>
            </div></div> }
            <p class="group-note">Only the environment-variable name is shown. Its resolved value is never read or displayed. Listener changes are saved as pending and never trigger a rebind.</p>
          </fieldset>
          <fieldset class="settings-group compact-fields" [disabled]="busy()"><legend>Browser &amp; diagnostics</legend>
            @for (field of browserFields; track field.path) { <div class="form-row" [class.full-row]="field.kind === 'lines'"><label [for]="field.path">{{field.label}}</label><div class="control">
              @if (field.kind === 'boolean') { <label class="check-control"><input [id]="field.path" type="checkbox" [checked]="fieldValue(field.path) === true" (change)="setField(field, checked($event))"><span>{{fieldValue(field.path) ? 'On' : 'Off'}}</span></label> }
              @else if (field.kind === 'select') { <select [id]="field.path" [value]="fieldValue(field.path)" (change)="setField(field, inputValue($event))">@for (option of field.options ?? []; track option) { <option [value]="option" [selected]="fieldValue(field.path) === option">{{option}}</option> }</select> }
              @else if (field.kind === 'lines') { <textarea [id]="field.path" rows="3" [value]="fieldValue(field.path)" (input)="setField(field, inputValue($event))" spellcheck="false"></textarea> }
              @else { <input [id]="field.path" [type]="field.kind" [min]="field.min" [max]="field.max" [value]="fieldValue(field.path)" (input)="setField(field, inputValue($event))"> }
              <small>{{field.hint || applyLabel(field.path)}}</small>
            </div></div> }
          </fieldset>
          <fieldset class="settings-group" [disabled]="busy()"><legend>Application authentication</legend>
            <div class="form-row"><label for="application_auth.mode">Auth flow</label><div class="control"><select id="application_auth.mode" [value]="authMode()" (change)="setAuthMode(inputValue($event))"><option value="unset" [selected]="authMode() === 'unset'">Not configured</option><option value="interactive" [selected]="authMode() === 'interactive'">Interactive sign-in</option><option value="workflow" [selected]="authMode() === 'workflow'">Saved workflow</option></select><small>{{applyLabel('application_auth.mode')}}</small></div></div>
            @if (authMode() === 'workflow') { <div class="form-row"><label for="application_auth.workflow_id">Workflow ID</label><div class="control"><input id="application_auth.workflow_id" type="text" [value]="fieldValue('application_auth.workflow_id')" (input)="setField(workflowField, inputValue($event))"><small>Stable workflow identifier; validated before save. {{applyLabel('application_auth.workflow_id')}}</small></div></div> }
            <p class="group-note">Active runs keep their captured workflow. Interactive sign-in needs a headed browser; incompatible combinations are rejected without applying.</p>
          </fieldset>
          <section class="mcp-settings" aria-labelledby="mcp-settings-title">
            <div class="mcp-head"><div><h3 id="mcp-settings-title">MCP servers</h3><p>Project servers use isolated names in new Codex sessions. Lekola does not read, list, or change Codex user/global MCP registrations.</p></div><button type="button" (click)="newMcpServer()" [disabled]="busy() || state.draft_blocking || disabled">Add server</button></div>
            <div class="mcp-capabilities"><b>Codex</b><span>Supported: local stdio and Streamable HTTP. Environment values stay in your existing environment and are referenced by name.</span><span>Other providers: MCP activation is unavailable until their adapters support it.</span><span>Lekola does not inventory inherited Codex registrations. Status checks query only the selected project server in an active thread.</span><span>Project files cannot authorize execution by themselves. Device approval lets an enabled stdio command run in the allocated worktree; approve only commands you trust. Repository MCP entries in .codex/config.toml are blocked.</span></div>
            @if (!mcpServersValue().length) { <p class="mcp-empty">No project MCP servers are configured. Adding a server does not launch it; enable it and apply the reviewed settings first.</p> }
            @for (server of mcpServersValue(); track server.name) {
              <article class="mcp-server" [attr.aria-label]="'Project MCP server ' + server.name">
                <div class="mcp-server-info"><div class="mcp-server-title"><h4>{{server.name}}</h4><span class="badge">Project configured</span><span class="badge" [class.pending]="server.enabled && !mcpApproved(state, server.name)">{{server.enabled ? (mcpApproved(state, server.name) ? 'Approved on this device' : 'Not approved on this device') : 'Disabled'}}</span></div><p>{{server.transport === 'stdio' ? 'Local process · stdio' : 'Streamable HTTP'}} · {{applyLabel('mcp_servers')}}</p>
                  @if (mcpStatuses()[server.name]; as status) { <p class="mcp-live-status" role="status">Connection: {{mcpConnectionLabel(status.connection)}}<span>{{status.capabilities.length ? ' · Capabilities: ' + status.capabilities.join(', ') : ''}}{{status.server_version ? ' · Version ' + status.server_version : ''}}</span></p> }
                  @else { <p class="mcp-live-status">Connection: Not checked in an active session</p> }
                </div>
                <div class="mcp-server-actions">@if (server.enabled && !mcpApproved(state, server.name)) { <button type="button" (click)="approveMcpServer(server.name, state.source_revision)" [disabled]="busy() || mcpApproving() === server.name">{{mcpApproving() === server.name ? 'Approving…' : 'Approve on this device'}}</button> }<button type="button" (click)="toggleMcpServer(server.name)" [disabled]="busy() || state.draft_blocking || disabled">{{server.enabled ? 'Disable' : 'Enable'}}</button><button type="button" (click)="editMcpServer(server.name)" [disabled]="busy() || state.draft_blocking || disabled">Edit</button><button type="button" (click)="removeMcpServer(server.name)" [disabled]="busy() || state.draft_blocking || disabled">Remove</button></div>
                @if (server.enabled && state.mcp_active_sessions?.length) { <div class="mcp-checks"><span>Check in an existing session:</span>@for (activeSession of (state.mcp_active_sessions ?? []); track activeSession.id) { @if (activeSession.server_names.includes(server.name)) { <button type="button" (click)="checkMcpServer(server.name, activeSession.id)" [disabled]="mcpChecking() === server.name">{{mcpChecking() === server.name ? 'Checking…' : 'Check ' + activeSession.title}}</button> } }</div> }
              </article>
            }
            @if (mcpEditor(); as editor) {
              <fieldset class="mcp-editor" [disabled]="busy() || state.draft_blocking || disabled"><legend>{{mcpEditingName() ? 'Edit MCP server' : 'Add MCP server'}}</legend>
                <div class="mcp-form-grid"><label>Server name<input aria-label="Project MCP server name" [value]="editor.name" (input)="setMcpEditor('name', inputValue($event))" autocomplete="off"></label><label>Transport<select aria-label="MCP transport" [value]="editor.transport" (change)="changeMcpTransport(inputValue($event))"><option value="stdio">Local process (stdio)</option><option value="streamable_http">Streamable HTTP</option></select></label>
                <label class="mcp-enabled"><input type="checkbox" [checked]="editor.enabled" (change)="setMcpEditor('enabled', checked($event))"><span>Enable for new Codex sessions</span></label>
                @if (editor.transport === 'stdio') { <label>Executable<input aria-label="MCP executable" [value]="editor.command" (input)="setMcpEditor('command', inputValue($event))" placeholder="/usr/bin/example-mcp"></label><label>Working directory inside allocated worktree<input aria-label="MCP working directory" [value]="editor.cwd" (input)="setMcpEditor('cwd', inputValue($event))" placeholder="."></label><label class="mcp-wide">Arguments, one per line<textarea aria-label="MCP argument list" rows="3" [value]="editor.args_text" (input)="setMcpEditor('args_text', inputValue($event))" spellcheck="false"></textarea></label><label class="mcp-wide">Environment-variable references, one name per line<textarea aria-label="MCP environment references" rows="2" [value]="editor.env_vars_text" (input)="setMcpEditor('env_vars_text', inputValue($event))" spellcheck="false"></textarea></label> }
                @else { <label class="mcp-wide">Streamable HTTP URL<input aria-label="MCP URL" type="url" [value]="editor.url" (input)="setMcpEditor('url', inputValue($event))" placeholder="https://mcp.example.test/mcp"></label><label>Bearer-token environment reference<input aria-label="MCP bearer-token environment reference" [value]="editor.bearer_token_env_var" (input)="setMcpEditor('bearer_token_env_var', inputValue($event))" autocomplete="off"></label><label class="mcp-wide">HTTP header references, one Header-Name=ENV_VAR per line<textarea aria-label="MCP HTTP header references" rows="3" [value]="editor.env_headers_text" (input)="setMcpEditor('env_headers_text', inputValue($event))" spellcheck="false"></textarea></label> }
                </div><p class="group-note">Lekola stores environment-variable names only; it never reads or displays their values. HTTP accepts HTTPS, or localhost HTTP for inert local servers. Working directories stay inside the session worktree.</p>
                <p class="mcp-form-error" role="alert">{{mcpEditorError()}}</p><div class="mcp-server-actions"><button type="button" (click)="saveMcpServer()">Save definition</button><button type="button" (click)="cancelMcpEdit()">Cancel</button></div>
              </fieldset>
            }
          </section>
          <details class="advanced"><summary>Advanced settings</summary><div class="advanced-stack">
          <fieldset class="settings-group" [disabled]="busy()"><legend>Artifacts</legend>
            @for (field of artifactFields; track field.path) { <div class="form-row"><label [for]="field.path">{{field.label}}</label><div class="control"><input [id]="field.path" [type]="field.kind" [min]="field.min" [max]="field.max" [value]="fieldValue(field.path)" (input)="setField(field, inputValue($event))"><small>{{field.hint || applyLabel(field.path)}}</small></div></div> }
            <button type="button" class="text-action" (click)="useArtifactDefaults()">Use artifact defaults</button>
          </fieldset>
          <fieldset class="settings-group" [disabled]="busy()"><legend>Memory</legend>
            @for (field of memoryFields; track field.path) { <div class="form-row"><label [for]="field.path">{{field.label}}</label><div class="control"><div class="input-with-action"><input [id]="field.path" [type]="field.kind" [value]="fieldValue(field.path)" (input)="setField(field, inputValue($event))" [placeholder]="field.optional ? 'Not configured' : ''">@if (field.optional && fieldValue(field.path)) { <button type="button" class="unset-button" (click)="unsetField(field.path)">Unset</button> }</div><small>{{field.hint || applyLabel(field.path)}}</small></div></div> }
            <div class="form-row"><label for="memory.persistent_learning_writes">Persistent learning writes</label><label class="check-control"><input id="memory.persistent_learning_writes" type="checkbox" [checked]="fieldValue('memory.persistent_learning_writes') === true" (change)="setField(boolField, checked($event))"><span>{{fieldValue('memory.persistent_learning_writes') ? 'On' : 'Off'}}</span></label></div>
            <div class="form-row"><label for="memory.trust_yaml_seeds">Trust YAML seeds</label><label class="check-control"><input id="memory.trust_yaml_seeds" type="checkbox" [checked]="fieldValue('memory.trust_yaml_seeds') === true" (change)="setField(trustField, checked($event))"><span>{{fieldValue('memory.trust_yaml_seeds') ? 'On' : 'Off'}}</span></label></div>
          </fieldset>
          <fieldset class="settings-group" [disabled]="busy()"><legend>Knowledge paths</legend>
            @for (field of knowledgeFields; track field.path) { <div class="form-row"><label [for]="field.path">{{field.label}}</label><div class="control"><input [id]="field.path" type="text" [value]="fieldValue(field.path)" (input)="setField(field, inputValue($event))"><small>{{field.hint || applyLabel(field.path)}}</small></div></div> }
          </fieldset>
          <fieldset class="settings-group approval-group" [disabled]="busy()"><legend>Security approvals</legend>
            <p class="group-note">Matching actions require explicit approval. Added rules tighten policy; removing or changing any existing rule needs a separate confirmation.</p>
            @for (rule of approvalRules(); track $index; let index = $index) {
              <div class="approval-rule">
                <div class="approval-title"><b>Rule {{index + 1}}</b><button type="button" class="unset-button" (click)="removeApproval(index)">Remove</button></div>
                <label>Action<select [value]="rule.action" (change)="updateApproval(index, 'action', inputValue($event))"><option>click</option><option>fill</option><option>press</option><option>select</option><option>type</option><option>keyboard</option><option>upload</option><option>any</option></select></label>
                <label>Target type<select [value]="rule.target.by" (change)="setApprovalTargetType(index, inputValue($event))"><option value="test_id">Test ID</option><option value="role">Role and name</option></select></label>
                @if (rule.target.by === 'test_id') { <label>Test ID<input [value]="rule.target.value || ''" (input)="updateApprovalTarget(index, 'value', inputValue($event))"></label> }
                @else { <label>Role<input [value]="rule.target.role || ''" (input)="updateApprovalTarget(index, 'role', inputValue($event))"></label><label>Name<input [value]="rule.target.name || ''" (input)="updateApprovalTarget(index, 'name', inputValue($event))"></label> }
                <label>Origin (optional)<input type="url" [value]="rule.origin || ''" placeholder="https://app.example" (input)="updateApproval(index, 'origin', inputValue($event))"></label>
                <label>Description<input [value]="rule.description" (input)="updateApproval(index, 'description', inputValue($event))"></label>
              </div>
            }
            <button type="button" class="text-action" (click)="addApproval()">Add approval rule</button>
            <small class="approval-apply">{{applyLabel('security.high_risk')}}</small>
          </fieldset>
          </div></details>
        </div>
        <section class="runtime-status" aria-label="Effective and pending settings">
          <h3>Effective vs configured</h3>
          <p>Environment values remain private. Saved changes that need a restart are marked pending.</p>
          <table class="comparison">
            <thead><tr><th scope="col">Setting</th><th scope="col">Effective</th><th scope="col">Saved config</th><th scope="col">Applies</th></tr></thead>
            <tbody>@for (setting of visibleStatus(); track setting.path) {
              <tr>
                <th scope="row">{{setting.path}}</th>
                <td>{{comparisonValue(setting, 'effective')}}</td>
                <td [class.is-pending]="setting.pending">{{comparisonValue(setting, 'configured')}}</td>
                <td><span class="badge" [class.pending]="setting.pending">{{applyName(setting.apply_point)}}{{setting.pending ? ' · Pending' : ''}}</span></td>
              </tr>
            }</tbody>
          </table>
        @if (hasChanges() || hasCompatiblePending()) {
          @if (!preview()) { <div class="runtime-foot review-ready"><span>{{changeCount()}} staged field{{changeCount() === 1 ? '' : 's'}}. Nothing has been written.</span><button uiButton class="runtime-save" type="button" (click)="showReview()" [disabled]="busy() || state.draft_blocking || disabled">{{hasChanges() ? 'Review diff & impact' : 'Review pending changes'}}</button></div> }
          @else {
            <section class="review" aria-label="Configuration diff and apply impact"><div class="review-head"><div><h3 tabindex="-1" id="runtime-review-title">Review before apply</h3><p>Form changes and any compatible settings already pending at revision {{state.source_revision.slice(0, 12)}}.</p></div><button type="button" class="text-action" (click)="preview.set(false)" [disabled]="busy()">Back to edit</button></div>
              <div class="diff-list">@for (row of reviewRows(); track row.label) { <div class="diff-row"><b>{{row.label}}</b><span>{{row.before}}</span><span class="arrow">→</span><span>{{row.after}}</span><em>{{row.point}}</em></div> }</div>
              @for (impact of impacts(); track impact) { <p class="impact-note">{{impact}}</p> }
              @if (weakensSecurity()) { <label class="confirm-security"><input type="checkbox" [checked]="confirmSecurityChanges()" [disabled]="busy()" (change)="confirmSecurityChanges.set(checked($event))"><span>I reviewed the security changes and explicitly intend to weaken or broaden this policy.</span></label> }
              <div class="runtime-foot"><span>No listener rebind or browser restart happens automatically. Restart-only edits remain pending.</span><button uiButton class="runtime-save" type="button" (click)="apply()" [disabled]="busy() || state.draft_blocking || disabled || (weakensSecurity() && !confirmSecurityChanges())">{{busy() ? 'Applying…' : 'Apply reviewed changes'}}</button></div>
            </section>
          }
        } @else if (!state.draft_blocking && pendingCount() > 0) { <div class="runtime-foot"><span>Restart-only values remain pending. No runtime-compatible changes are ready to apply.</span><span class="pending-count">{{pendingCount()}} pending</span></div> }
        </section></div>
      } @else if (busy()) { <p class="runtime-loading">Loading effective and configured settings…</p> }
    </section>
  `,
  styleUrl: './runtime-configuration.css',
})
export class RuntimeConfigurationComponent implements OnChanges {
  @Input() projectId = '';
  @Input() disabled = false;
  @Output() updated = new EventEmitter<void>();
  readonly snapshot = signal<Snapshot | null>(null);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  readonly edits = signal<Record<string, unknown>>({});
  readonly clearPaths = signal<string[]>([]);
  readonly preview = signal(false);
  readonly confirmSecurityChanges = signal(false);
  readonly mcpEditor = signal<McpEditor | null>(null);
  readonly mcpEditingName = signal('');
  readonly mcpEditorError = signal('');
  readonly mcpStatuses = signal<Record<string, McpStatus>>({});
  readonly mcpChecking = signal('');
  readonly mcpApproving = signal('');

  readonly projectFields: Field[] = [
    { path: 'project.name', label: 'Display name', kind: 'text' },
    { path: 'project.base_url', label: 'Application base URL', kind: 'url', hint: 'HTTP(S) URL, without credentials. Restart-only.' },
  ];
  readonly serverFields: Field[] = [
    { path: 'server.host', label: 'Bind host', kind: 'text' }, { path: 'server.port', label: 'Port', kind: 'number', min: 1, max: 65535 },
    { path: 'server.auth.mode', label: 'MCP authentication', kind: 'select', options: ['token', 'none'], hint: 'Changing auth takes effect after an intentional UMB restart.' },
    { path: 'server.auth.token_env', label: 'Token environment name', kind: 'text', hint: 'Identifier only; token value is not shown.' },
  ];
  readonly browserFields: Field[] = [
    { path: 'browser.engine', label: 'Engine', kind: 'select', options: ['chromium', 'firefox', 'webkit'] },
    { path: 'browser.headless', label: 'Headless', kind: 'boolean' },
    { path: 'browser.ignore_https_errors', label: 'Ignore HTTPS errors', kind: 'boolean', hint: 'TLS policy; saved change requires restart.' },
    { path: 'browser.viewport.width', label: 'Viewport width', kind: 'number', min: 1 },
    { path: 'browser.viewport.height', label: 'Viewport height', kind: 'number', min: 1 },
    { path: 'browser.allowed_origins', label: 'Additional allowed origins', kind: 'lines', hint: 'One plain HTTP(S) origin per line; no paths, queries, credentials, or fragments.' },
    { path: 'browser.diagnostics.console_errors', label: 'Console errors', kind: 'boolean' },
    { path: 'browser.diagnostics.page_errors', label: 'Page errors', kind: 'boolean' },
    { path: 'browser.diagnostics.failed_requests', label: 'Failed requests', kind: 'boolean' },
    { path: 'browser.diagnostics.http_errors', label: 'HTTP errors', kind: 'boolean' },
    { path: 'browser.diagnostics.capacity', label: 'Event capacity', kind: 'number', min: 1, max: 1000 },
    { path: 'browser.snapshot.redact_selectors', label: 'Redact selectors', kind: 'lines', hint: 'One selector per line; snapshots reset after restart.' },
  ];
  readonly workflowField: Field = { path: 'application_auth.workflow_id', label: 'Workflow ID', kind: 'text' };
  readonly artifactFields: Field[] = [
    { path: 'artifacts.directory', label: 'Artifact directory', kind: 'text' },
    { path: 'artifacts.max_file_bytes', label: 'Max file size (bytes)', kind: 'number', min: 1024, max: 100000000 },
    { path: 'artifacts.max_total_bytes', label: 'Total size cap (bytes)', kind: 'number', min: 1024, max: 1000000000 },
    { path: 'artifacts.max_count', label: 'File count cap', kind: 'number', min: 1, max: 10000 },
    { path: 'artifacts.max_age_days', label: 'Retention (days)', kind: 'number', min: 1, max: 3650 },
  ];
  readonly memoryFields: Field[] = [
    { path: 'memory.database', label: 'Database path', kind: 'text' },
    { path: 'memory.environment', label: 'Environment ID', kind: 'text', optional: true },
    { path: 'memory.python_executable', label: 'Python executable', kind: 'text', optional: true },
    { path: 'memory.patterns_file', label: 'Patterns file', kind: 'text', optional: true },
  ];
  readonly knowledgeFields: Field[] = [{ path: 'knowledge.path', label: 'Knowledge directory', kind: 'text' }];
  readonly boolField: Field = { path: 'memory.persistent_learning_writes', label: 'Persistent learning writes', kind: 'boolean' };
  readonly trustField: Field = { path: 'memory.trust_yaml_seeds', label: 'Trust YAML seeds', kind: 'boolean' };

  private readonly defaults: Record<string, unknown> = {
    'server.host': '127.0.0.1', 'server.port': 7317, 'server.auth.mode': 'token', 'server.auth.token_env': 'UMB_MCP_TOKEN',
    'browser.engine': 'chromium', 'browser.headless': true, 'browser.ignore_https_errors': false,
    'browser.viewport.width': 1440, 'browser.viewport.height': 900, 'browser.allowed_origins': [],
    'browser.diagnostics.console_errors': true, 'browser.diagnostics.page_errors': true, 'browser.diagnostics.failed_requests': true, 'browser.diagnostics.http_errors': true, 'browser.diagnostics.capacity': 100,
    'browser.snapshot.redact_selectors': [], 'artifacts.directory': './.umb/artifacts', 'artifacts.max_file_bytes': 10000000,
    'artifacts.max_total_bytes': 100000000, 'artifacts.max_count': 100, 'artifacts.max_age_days': 30,
    'memory.database': './.umb/memory.sqlite', 'memory.persistent_learning_writes': false, 'memory.trust_yaml_seeds': false,
    'knowledge.path': './umb-knowledge', 'security.high_risk': [],
  };

  ngOnChanges(): void { void this.reload(); }
  async reload(): Promise<void> {
    if (!this.projectId) return;
    this.busy.set(true); this.error.set(''); this.notice.set(''); this.edits.set({}); this.clearPaths.set([]); this.preview.set(false); this.confirmSecurityChanges.set(false); this.mcpEditor.set(null); this.mcpEditingName.set(''); this.mcpEditorError.set(''); this.mcpStatuses.set({}); this.mcpChecking.set('');
    try {
      const response = await fetch('/studio/api/runtime-config', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      const result = await response.json() as Snapshot & { message?: string };
      if (!response.ok) throw new Error(result.message ?? 'Could not load runtime configuration.');
      if (result.project_id !== this.projectId) throw new Error('The selected project changed. Refresh Studio before editing.');
      this.snapshot.set(result);
    } catch (error) { this.snapshot.set(null); this.error.set(error instanceof Error ? error.message : 'Could not load runtime configuration.'); }
    finally { this.busy.set(false); }
  }
  setting(path: string): Setting | undefined { return this.snapshot()?.settings.find(item => item.path === path); }
  fieldValue(path: string): string | number | boolean {
    if (Object.hasOwn(this.edits(), path)) return this.formatValue(path, this.edits()[path]);
    if (this.clearPaths().includes(path)) return '';
    const value = this.setting(path)?.configured;
    return this.formatValue(path, value === null || value === undefined ? this.defaults[path] ?? '' : value);
  }
  private formatValue(path: string, value: unknown): string | number | boolean {
    if (path === 'application_auth.mode') return this.authMode();
    if (Array.isArray(value)) return value.join('\n');
    return value === null || value === undefined ? '' : value as string | number | boolean;
  }
  authMode(): 'unset' | 'interactive' | 'workflow' {
    if (this.clearPaths().includes('application_auth')) return 'unset';
    if (Object.hasOwn(this.edits(), 'application_auth.mode')) return this.edits()['application_auth.mode'] as 'interactive' | 'workflow';
    const mode = this.setting('application_auth.mode')?.configured;
    return mode === 'interactive' || mode === 'workflow' ? mode : 'unset';
  }
  inputValue(event: Event): string { return (event.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).value; }
  checked(event: Event): boolean { return (event.target as HTMLInputElement).checked; }
  setField(field: Field, value: string | number | boolean): void {
    if (field.optional && value === '') { this.unsetField(field.path); return; }
    let parsed: unknown = value;
    if (field.kind === 'number' && typeof value === 'string' && value.trim() !== '') parsed = Number(value);
    if (field.kind === 'lines' && typeof value === 'string') parsed = value.split('\n').map(item => item.trim()).filter(Boolean);
    this.setEdit(field.path, parsed);
  }
  private setEdit(path: string, value: unknown): void {
    this.clearPaths.update(paths => paths.filter(item => item !== path));
    this.edits.update(current => ({ ...current, [path]: value }));
    if (path === 'mcp_servers') this.mcpStatuses.set({});
    this.preview.set(false); this.confirmSecurityChanges.set(false); this.error.set('');
  }
  unsetField(path: string): void {
    this.edits.update(current => { const next = { ...current }; delete next[path]; return next; });
    this.clearPaths.update(paths => paths.includes(path) ? paths : [...paths, path]);
    this.preview.set(false); this.confirmSecurityChanges.set(false);
  }
  useArtifactDefaults(): void {
    for (const field of this.artifactFields) this.edits.update(current => { const next = { ...current }; delete next[field.path]; return next; });
    this.clearPaths.update(paths => [...new Set([...paths.filter(item => !item.startsWith('artifacts.')), 'artifacts'])]);
    this.preview.set(false); this.confirmSecurityChanges.set(false);
  }
  setAuthMode(mode: string): void {
    if (mode === 'unset') { this.edits.update(current => { const next = { ...current }; delete next['application_auth.mode']; delete next['application_auth.workflow_id']; return next; }); this.clearPaths.update(paths => [...new Set([...paths, 'application_auth'])]); }
    else {
      this.clearPaths.update(paths => paths.filter(item => item !== 'application_auth'));
      this.setEdit('application_auth.mode', mode);
      if (mode === 'interactive') { this.edits.update(current => { const next = { ...current }; delete next['application_auth.workflow_id']; return next; }); this.clearPaths.update(paths => paths.includes('application_auth.workflow_id') ? paths : [...paths, 'application_auth.workflow_id']); }
      else this.clearPaths.update(paths => paths.filter(item => item !== 'application_auth.workflow_id'));
    }
    this.preview.set(false); this.confirmSecurityChanges.set(false);
  }
  approvalRules(): ApprovalRule[] {
    const current = Object.hasOwn(this.edits(), 'security.high_risk') ? this.edits()['security.high_risk'] : this.setting('security.high_risk')?.configured;
    return Array.isArray(current) ? structuredClone(current) as ApprovalRule[] : [];
  }
  addApproval(): void { const rules = this.approvalRules(); rules.push({ action: 'click', target: { by: 'test_id', value: '' }, description: '' }); this.setEdit('security.high_risk', rules); }
  removeApproval(index: number): void { this.setEdit('security.high_risk', this.approvalRules().filter((_, i) => i !== index)); }
  updateApproval(index: number, key: 'action' | 'origin' | 'description', value: string): void {
    const rules = this.approvalRules(); const rule = rules[index]; if (!rule) return;
    if (key === 'origin' && value === '') delete rule.origin; else (rule as unknown as Record<string, unknown>)[key] = value;
    this.setEdit('security.high_risk', rules);
  }
  updateApprovalTarget(index: number, key: 'by' | 'value' | 'role' | 'name', value: string): void {
    const rules = this.approvalRules(); const rule = rules[index]; if (!rule) return;
    if (key === 'by') rule.target = value === 'role' ? { by: 'role', role: '', name: '' } : { by: 'test_id', value: '' };
    else (rule.target as unknown as Record<string, unknown>)[key] = value;
    this.setEdit('security.high_risk', rules);
  }
  setApprovalTargetType(index: number, value: string): void { this.updateApprovalTarget(index, 'by', value); }
  hasChanges(): boolean { return Object.keys(this.edits()).length > 0 || this.clearPaths().length > 0; }
  hasCompatiblePending(): boolean { return this.snapshot()?.settings.some(setting => setting.pending && (setting.apply_point === 'live' || setting.apply_point === 'next_run')) ?? false; }
  changeCount(): number { return Object.keys(this.edits()).length + this.clearPaths().length; }
  pendingCount(): number { return this.snapshot()?.settings.filter(setting => setting.pending).length ?? 0; }
  private payloadChanges(): Record<string, unknown> {
    const changes = { ...this.edits() };
    if (Object.hasOwn(changes, 'browser.allowed_origins') && typeof changes['browser.allowed_origins'] === 'string') changes['browser.allowed_origins'] = (changes['browser.allowed_origins'] as string).split('\n').map(item => item.trim()).filter(Boolean);
    if (Object.hasOwn(changes, 'browser.snapshot.redact_selectors') && typeof changes['browser.snapshot.redact_selectors'] === 'string') changes['browser.snapshot.redact_selectors'] = (changes['browser.snapshot.redact_selectors'] as string).split('\n').map(item => item.trim()).filter(Boolean);
    return changes;
  }
  private canonical(value: unknown): string { return JSON.stringify(value ?? null); }
  weakensSecurity(): boolean {
    const changes = this.payloadChanges();
    const effectiveRules = this.setting('security.high_risk')?.effective;
    const configuredRules = this.setting('security.high_risk')?.configured;
    const proposedRules = Object.hasOwn(changes, 'security.high_risk') ? changes['security.high_risk'] : configuredRules;
    const removedFromRuntime = Array.isArray(effectiveRules) && effectiveRules.some(rule => !new Set((Array.isArray(proposedRules) ? proposedRules : []).map(item => this.canonical(item))).has(this.canonical(rule)));
    const securityWasEdited = Object.hasOwn(changes, 'security.high_risk') || this.clearPaths().includes('security');
    const removedFromSaved = securityWasEdited && Array.isArray(configuredRules)
      && configuredRules.some(rule => !new Set((Array.isArray(changes['security.high_risk']) ? changes['security.high_risk'] : []).map(item => this.canonical(item))).has(this.canonical(rule)));
    const hiddenSecurityDetails = securityWasEdited && JSON.stringify([configuredRules, proposedRules]).match(/\[(?:hidden)\]|Configured URL hidden/);
    if (removedFromRuntime || removedFromSaved || hiddenSecurityDetails) return true;

    // Listener, TLS, origin and base-URL changes are restart-only. Require confirmation
    // when this operator stages one, but don't treat an unrelated edit as applying an
    // externally saved restart-only value.
    const configured = (path: string): unknown => this.setting(path)?.configured;
    if (!this.snapshot()?.instance_mode && Object.hasOwn(changes, 'server.auth.mode') && configured('server.auth.mode') !== 'none' && changes['server.auth.mode'] === 'none') return true;
    if (Object.hasOwn(changes, 'browser.ignore_https_errors') && configured('browser.ignore_https_errors') !== true && changes['browser.ignore_https_errors'] === true) return true;
    if (Object.hasOwn(changes, 'browser.allowed_origins')) {
      const prior = Array.isArray(configured('browser.allowed_origins')) ? configured('browser.allowed_origins') as unknown[] : [];
      if (Array.isArray(changes['browser.allowed_origins']) && changes['browser.allowed_origins'].some(origin => !prior.includes(origin))) return true;
    }
    if (Object.hasOwn(changes, 'project.base_url') && typeof configured('project.base_url') === 'string' && typeof changes['project.base_url'] === 'string') {
      try { if (new URL(configured('project.base_url') as string).protocol === 'https:' && new URL(changes['project.base_url'] as string).protocol === 'http:') return true; } catch { /* schema validation will report malformed URLs */ }
    }
    return false;
  }
  reviewRows(): Array<{ label: string; before: string; after: string; point: string }> {
    const changes = this.payloadChanges(), paths = [...Object.keys(changes), ...this.clearPaths()];
    const rows = paths.map(path => {
      const current = path === 'application_auth' ? { mode: this.setting('application_auth.mode')?.configured, workflow_id: this.setting('application_auth.workflow_id')?.configured } : path === 'artifacts' ? Object.fromEntries(this.snapshot()?.settings.filter(item => item.path.startsWith('artifacts.')).map(item => [item.path.slice(10), item.configured ?? this.defaults[item.path]]) ?? []) : this.setting(path)?.configured;
      const after = this.clearPaths().includes(path) ? path === 'application_auth' ? 'Not configured' : path === 'artifacts' ? 'Use schema defaults' : 'Unset' : changes[path];
      const setting = this.setting(path) ?? this.setting(path.startsWith('application_auth') ? 'application_auth.mode' : path.startsWith('artifacts') ? 'artifacts.directory' : path);
      return { label: path, before: this.display(current), after: this.display(after), point: setting ? this.applyName(setting.apply_point) : 'Restart required' };
    });
    for (const setting of this.snapshot()?.settings ?? []) {
      if (!setting.pending || !['live', 'next_run'].includes(setting.apply_point) || paths.some(path => setting.path !== path && setting.path.startsWith(`${path}.`))) continue;
      rows.push({ label: `${setting.path} · already pending`, before: this.display(setting.effective), after: this.display(setting.configured), point: this.applyName(setting.apply_point) });
    }
    return rows;
  }
  display(value: unknown): string { if (value === null || value === undefined) return 'Not set'; if (Array.isArray(value) || typeof value === 'object') return JSON.stringify(value); return String(value); }
  applyLabel(path: string): string { const setting = this.setting(path); return setting ? this.applyName(setting.apply_point) + (setting.pending ? ' · configured value is pending' : '') : 'Saved with project config'; }
  applyName(point: ApplyPoint): string { return ({ live: 'Live', next_run: 'Next run', listener_restart: 'Listener restart', process_restart: 'Process restart' })[point]; }
  visibleStatus(): Setting[] {
    const primary = new Set(['server.port', 'browser.headless', 'browser.diagnostics.console_errors', 'application_auth.mode', 'artifacts.directory']);
    return (this.snapshot()?.settings ?? []).filter(setting => setting.pending || primary.has(setting.path));
  }
  comparisonValue(setting: Setting, side: 'effective' | 'configured'): string {
    const value = setting[side];
    if (value === null || value === undefined) return 'Not set';
    if (typeof value === 'boolean') return value ? 'On' : 'Off';
    if (typeof value === 'object') return Array.isArray(value) ? `${value.length} configured` : 'Configured';
    return this.display(value);
  }
  repositoriesValue(): RepositoryValues | null {
    if (this.clearPaths().includes('repositories')) return null;
    const current = Object.hasOwn(this.edits(), 'repositories') ? this.edits()['repositories'] : this.setting('repositories')?.configured;
    return current && typeof current === 'object' && !Array.isArray(current) ? current as RepositoryValues : null;
  }
  setRepositories(value: RepositoryValues | null): void {
    if (value === null) this.unsetField('repositories');
    else this.setEdit('repositories', value);
  }
  impacts(): string[] {
    const changes = this.payloadChanges(), messages: string[] = [];
    const values = Object.fromEntries(Object.entries(changes).map(([path, value]) => [path, value]));
    if (Object.hasOwn(values, 'server.host') || Object.hasOwn(values, 'server.port') || Object.hasOwn(values, 'server.auth.mode') || Object.hasOwn(values, 'server.auth.token_env')) messages.push('Server bind or authentication changes are saved but pending. UMB will not rebind or restart automatically.');
    if (Object.hasOwn(values, 'browser.ignore_https_errors')) messages.push(values['browser.ignore_https_errors'] ? 'TLS certificate errors will be ignored after a deliberate restart. Use only for trusted test environments.' : 'TLS certificate verification remains enabled after restart.');
    if (Object.hasOwn(values, 'browser.allowed_origins')) messages.push('The additional origin allowlist replaces the configured list. Base-origin access and strict origin validation remain in force.');
    if (values['server.auth.mode'] === 'none') messages.push('Warning: disabling MCP authentication weakens access control after restart. Keep Studio on localhost and use this only intentionally.');
    if (Object.keys(changes).some(path => path.startsWith('application_auth.'))) messages.push('Application-auth settings apply to new sign-in/workflow runs; active runs keep their captured settings.');
    if (Object.hasOwn(changes, 'mcp_servers')) messages.push('Only explicitly enabled project MCP servers are passed to new Codex sessions. Existing sessions keep their captured settings; Codex global config is not changed.');
    if (this.weakensSecurity()) messages.push('A currently effective access, origin, TLS, or approval guard will be weakened or broadened. The effective-to-configured change needs explicit confirmation.');
    const hasRestart = [...Object.keys(changes), ...this.clearPaths()].some(path => this.setting(path)?.apply_point === 'process_restart' || this.setting(path)?.apply_point === 'listener_restart');
    if (hasRestart) messages.push('Restart-only values remain pending; applying these settings does not restart UMB or recreate browser contexts.');
    return messages;
  }
  mcpApproved(state: Snapshot, name: string): boolean { return state.mcp_approved_server_names?.includes(name) ?? false; }
  async approveMcpServer(name: string, sourceRevision: string): Promise<void> {
    this.mcpApproving.set(name); this.error.set(''); this.notice.set('');
    try {
      const response = await fetch('/studio/api/runtime-config/mcp-approve', { method:'POST', credentials:'same-origin', headers:{ 'Content-Type':'application/json', Accept:'application/json' }, body:JSON.stringify({ project_id:this.projectId, source_revision:sourceRevision, server_name:name }) });
      const result = await response.json() as { message?:string; approved_server_name?:string };
      if (!response.ok || result.approved_server_name !== name) throw new Error(result.message ?? 'The MCP server was not approved.');
      this.snapshot.update(current => current ? { ...current, mcp_approved_server_names:[...new Set([...(current.mcp_approved_server_names ?? []), name])] } : current);
      this.notice.set(`${name} is approved on this device for new Codex sessions.`);
    } catch (error) { this.error.set(error instanceof Error ? error.message : 'The MCP server was not approved.'); }
    finally { this.mcpApproving.set(''); }
  }
  mcpServersValue(): McpServer[] {
    const value = Object.hasOwn(this.edits(), 'mcp_servers') ? this.edits()['mcp_servers'] : this.setting('mcp_servers')?.configured;
    return Array.isArray(value) ? structuredClone(value) as McpServer[] : [];
  }
  private editorFor(server?: McpServer): McpEditor {
    if (!server) return { name: '', enabled: false, transport: 'stdio', command: '', args_text: '', cwd: '.', env_vars_text: '', url: '', bearer_token_env_var: '', env_headers_text: '' };
    return server.transport === 'stdio'
      ? { name: server.name, enabled: server.enabled, transport: 'stdio', command: server.command, args_text: server.args.join('\n'), cwd: server.cwd ?? '.', env_vars_text: server.env_vars.join('\n'), url: '', bearer_token_env_var: '', env_headers_text: '' }
      : { name: server.name, enabled: server.enabled, transport: 'streamable_http', command: '', args_text: '', cwd: '.', env_vars_text: '', url: server.url, bearer_token_env_var: server.bearer_token_env_var ?? '', env_headers_text: server.env_http_headers.map(item => `${item.header}=${item.env_var}`).join('\n') };
  }
  newMcpServer(): void { this.mcpEditingName.set(''); this.mcpEditorError.set(''); this.mcpEditor.set(this.editorFor()); }
  editMcpServer(name: string): void { const server = this.mcpServersValue().find(item => item.name === name); if (!server) return; this.mcpEditingName.set(name); this.mcpEditorError.set(''); this.mcpEditor.set(this.editorFor(server)); }
  setMcpEditor(key: keyof McpEditor, value: string | boolean): void { const current = this.mcpEditor(); if (!current) return; this.mcpEditor.set({ ...current, [key]: value } as McpEditor); this.mcpEditorError.set(''); }
  changeMcpTransport(value: string): void { const current = this.mcpEditor(); if (!current || (value !== 'stdio' && value !== 'streamable_http')) return; this.mcpEditor.set({ ...current, transport: value }); this.mcpEditorError.set(''); }
  cancelMcpEdit(): void { this.mcpEditor.set(null); this.mcpEditingName.set(''); this.mcpEditorError.set(''); }
  saveMcpServer(): void {
    const editor = this.mcpEditor(); if (!editor) return;
    const name = editor.name.trim();
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name)) { this.mcpEditorError.set('Use a server name beginning with a letter and containing only letters, numbers, hyphens, or underscores.'); return; }
    const servers = this.mcpServersValue();
    if (servers.some(item => item.name === name && item.name !== this.mcpEditingName())) { this.mcpEditorError.set('A project MCP server with that exact name already exists.'); return; }
    let server: McpServer;
    if (editor.transport === 'stdio') {
      server = { name, enabled: editor.enabled, transport: 'stdio', command: editor.command.trim(), args: editor.args_text.split(/\r?\n/).filter(value => value.trim() !== ''), cwd: editor.cwd.trim() || '.', env_vars: editor.env_vars_text.split(/\r?\n/).map(value => value.trim()).filter(Boolean) };
    } else {
      const env_http_headers = editor.env_headers_text.split(/\r?\n/).map(value => value.trim()).filter(Boolean).map(value => { const split = value.indexOf('='); return split > 0 ? { header: value.slice(0, split).trim(), env_var: value.slice(split + 1).trim() } : null; });
      if (env_http_headers.some(value => !value || !value.header || !value.env_var)) { this.mcpEditorError.set('Enter each HTTP header reference as Header-Name=ENV_VAR.'); return; }
      server = { name, enabled: editor.enabled, transport: 'streamable_http', url: editor.url.trim(), ...(editor.bearer_token_env_var.trim() ? { bearer_token_env_var: editor.bearer_token_env_var.trim() } : {}), env_http_headers: env_http_headers as Array<{ header: string; env_var: string }> };
    }
    const index = this.mcpEditingName() ? servers.findIndex(item => item.name === this.mcpEditingName()) : -1;
    if (index >= 0) servers[index] = server; else servers.push(server);
    this.setEdit('mcp_servers', servers); this.cancelMcpEdit();
  }
  toggleMcpServer(name: string): void {
    const servers = this.mcpServersValue(), index = servers.findIndex(item => item.name === name); if (index < 0) return;
    servers[index] = { ...servers[index]!, enabled: !servers[index]!.enabled } as McpServer;
    this.setEdit('mcp_servers', servers);
  }
  removeMcpServer(name: string): void { this.setEdit('mcp_servers', this.mcpServersValue().filter(item => item.name !== name)); if (this.mcpEditingName() === name) this.cancelMcpEdit(); }
  async checkMcpServer(name: string, sessionId: string): Promise<void> {
    this.mcpChecking.set(name); this.error.set('');
    try {
      const response = await fetch('/studio/api/runtime-config/mcp-status', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ project_id: this.projectId, session_id: sessionId, server_name: name }) });
      const result = await response.json() as { status?: McpStatus; message?: string };
      if (!response.ok || !result.status) throw new Error(result.message ?? 'Codex could not report MCP connection status.');
      this.mcpStatuses.update(current => ({ ...current, [name]: result.status! }));
    } catch (error) { this.error.set(error instanceof Error ? error.message : 'MCP status could not be checked.'); }
    finally { this.mcpChecking.set(''); }
  }
  mcpConnectionLabel(value: McpStatus['connection']): string {
    return ({ notStarted: 'Not started', starting: 'Starting', connected: 'Connected', authenticationRequired: 'Authentication required', failed: 'Failed', cancelled: 'Cancelled', disabled: 'Disabled', unknown: 'Unknown' })[value];
  }
  showReview(): void { this.preview.set(true); this.confirmSecurityChanges.set(false); this.error.set(''); requestAnimationFrame(() => document.getElementById('runtime-review-title')?.focus()); }
  async apply(): Promise<void> {
    const state = this.snapshot(); if (!state || (!this.hasChanges() && !this.hasCompatiblePending()) || !this.preview()) return;
    this.busy.set(true); this.error.set(''); this.notice.set('');
    try {
      const response = await fetch('/studio/api/runtime-config/apply', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ project_id: this.projectId, source_revision: state.source_revision, changes: this.payloadChanges(), clear_paths: this.clearPaths(), confirm_security_changes: this.confirmSecurityChanges() }) });
      const result = await response.json() as { message?: string; applied?: boolean; issues?: Array<{ role?: string; message: string }> };
      if (!response.ok) throw new Error([result.message, ...(result.issues ?? []).map(issue => `${issue.role ? issue.role.replace('_', ' ') + ': ' : ''}${issue.message}`)].filter(Boolean).join(' '));
      await this.reload();
      this.notice.set('Reviewed settings were saved. Live and next-run values are active; restart-only values remain pending.');
      this.updated.emit();
    } catch (error) { this.error.set(error instanceof Error ? error.message : 'Runtime settings were not applied.'); }
    finally { this.busy.set(false); }
  }
}
