import { ChangeDetectionStrategy, Component, EventEmitter, Input, OnChanges, Output, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Button } from '@ui-sdk/angular/button';

type ApplyPoint = 'live' | 'next_run' | 'listener_restart' | 'process_restart';
type Setting = { path: string; apply_point: ApplyPoint; action: string; effective: unknown; configured: unknown; pending: boolean; editable: boolean };
type Snapshot = { project_id: string; source_revision: string; draft_blocking: boolean; instance_mode: boolean; listener_source: string; settings: Setting[] };
type Field = { path: string; label: string; kind: 'text' | 'url' | 'number' | 'boolean' | 'select' | 'lines'; options?: string[]; min?: number; max?: number; hint?: string; optional?: boolean };
type ApprovalRule = { action: string; target: { by: 'test_id' | 'role'; value?: string; role?: string; name?: string }; origin?: string; description: string };

@Component({
  selector: 'umb-runtime-configuration',
  standalone: true,
  imports: [CommonModule, Button],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="runtime-panel" aria-label="Runtime configuration">
      <header class="runtime-head">
        <div><p class="eyebrow">Project settings</p><h2>Runtime configuration</h2><p class="lede">Edit validated project settings. Changes stay local until you review the diff and apply it.</p></div>
        <button uiButton type="button" class="runtime-reload" (click)="reload()" [disabled]="busy()">Refresh</button>
      </header>
      @if (error()) { <p class="runtime-alert" role="alert">{{error()}}</p> }
      @if (notice()) { <p class="runtime-notice" role="status">{{notice()}}</p> }
      @if (snapshot(); as state) {
        <div class="runtime-meta"><span>Project <b>{{state.project_id}}</b></span><span>Revision <code>{{state.source_revision.slice(0, 12)}}</code></span><span>Listener source <b>{{state.listener_source}}</b></span><span>{{pendingCount()}} pending runtime changes</span></div>
        @if (state.draft_blocking) { <p class="runtime-alert">A Studio YAML draft is open. Save or discard it before applying settings so unrelated diagram or knowledge edits stay separate.</p> }
        @if (disabled) { <p class="runtime-alert">Save or discard the open diagram edit before changing runtime settings. Applying configuration refreshes the project revision.</p> }
        <div class="settings-grid">
          <fieldset class="settings-group"><legend>Project</legend>
            @for (field of projectFields; track field.path) { <div class="form-row"><label [for]="field.path">{{field.label}}</label><div class="control"><input [id]="field.path" [type]="field.kind" [value]="fieldValue(field.path)" (input)="setField(field, inputValue($event))" [attr.aria-describedby]="field.hint ? field.path + '-hint' : null"><small [id]="field.path + '-hint'">{{field.hint || applyLabel(field.path)}}</small></div></div> }
          </fieldset>
          <fieldset class="settings-group"><legend>Server &amp; access</legend>
            @if (state.instance_mode) { <p class="group-note manifest-note">Effective listener values come from the instance manifest. These read-only controls show this project file's stored values, which do not control the listener.</p> }
            @for (field of serverFields; track field.path) { <div class="form-row"><label [for]="field.path">{{field.label}}</label><div class="control">
              @if (field.kind === 'select') { <select [id]="field.path" [value]="fieldValue(field.path)" (change)="setField(field, inputValue($event))" [disabled]="state.instance_mode">@for (option of field.options ?? []; track option) { <option [value]="option">{{option}}</option> }</select> }
              @else if (field.kind === 'number') { <input [id]="field.path" type="number" [min]="field.min" [max]="field.max" [value]="fieldValue(field.path)" (input)="setField(field, inputValue($event))" [disabled]="state.instance_mode"> }
              @else { <input [id]="field.path" type="text" [value]="fieldValue(field.path)" (input)="setField(field, inputValue($event))" [attr.autocomplete]="field.path.endsWith('token_env') ? 'off' : null" [disabled]="state.instance_mode"> }
              <small>{{state.instance_mode ? 'Project file: ' + display(setting(field.path)?.configured) + ' · Manifest effective: ' + display(setting(field.path)?.effective) : field.hint || applyLabel(field.path)}}</small>
            </div></div> }
            <p class="group-note">Only the environment-variable name is shown. Its resolved value is never read or displayed. Listener changes are saved as pending and never trigger a rebind.</p>
          </fieldset>
          <fieldset class="settings-group"><legend>Browser &amp; diagnostics</legend>
            @for (field of browserFields; track field.path) { <div class="form-row" [class.full-row]="field.kind === 'lines'"><label [for]="field.path">{{field.label}}</label><div class="control">
              @if (field.kind === 'boolean') { <label class="check-control"><input [id]="field.path" type="checkbox" [checked]="fieldValue(field.path) === true" (change)="setField(field, checked($event))"><span>{{fieldValue(field.path) ? 'On' : 'Off'}}</span></label> }
              @else if (field.kind === 'select') { <select [id]="field.path" [value]="fieldValue(field.path)" (change)="setField(field, inputValue($event))">@for (option of field.options ?? []; track option) { <option [value]="option">{{option}}</option> }</select> }
              @else if (field.kind === 'lines') { <textarea [id]="field.path" rows="3" [value]="fieldValue(field.path)" (input)="setField(field, inputValue($event))" spellcheck="false"></textarea> }
              @else { <input [id]="field.path" [type]="field.kind" [min]="field.min" [max]="field.max" [value]="fieldValue(field.path)" (input)="setField(field, inputValue($event))"> }
              <small>{{field.hint || applyLabel(field.path)}}</small>
            </div></div> }
          </fieldset>
          <fieldset class="settings-group"><legend>Application authentication</legend>
            <div class="form-row"><label for="application_auth.mode">Auth flow</label><div class="control"><select id="application_auth.mode" [value]="authMode()" (change)="setAuthMode(inputValue($event))"><option value="unset">Not configured</option><option value="interactive">Interactive sign-in</option><option value="workflow">Saved workflow</option></select><small>{{applyLabel('application_auth.mode')}}</small></div></div>
            @if (authMode() === 'workflow') { <div class="form-row"><label for="application_auth.workflow_id">Workflow ID</label><div class="control"><input id="application_auth.workflow_id" type="text" [value]="fieldValue('application_auth.workflow_id')" (input)="setField(workflowField, inputValue($event))"><small>Stable workflow identifier; validated before save. {{applyLabel('application_auth.workflow_id')}}</small></div></div> }
            <p class="group-note">Active runs keep their captured workflow. Interactive sign-in needs a headed browser; incompatible combinations are rejected without applying.</p>
          </fieldset>
          <fieldset class="settings-group"><legend>Artifacts</legend>
            @for (field of artifactFields; track field.path) { <div class="form-row"><label [for]="field.path">{{field.label}}</label><div class="control"><input [id]="field.path" [type]="field.kind" [min]="field.min" [max]="field.max" [value]="fieldValue(field.path)" (input)="setField(field, inputValue($event))"><small>{{field.hint || applyLabel(field.path)}}</small></div></div> }
            <button type="button" class="text-action" (click)="useArtifactDefaults()">Use artifact defaults</button>
          </fieldset>
          <fieldset class="settings-group"><legend>Memory</legend>
            @for (field of memoryFields; track field.path) { <div class="form-row"><label [for]="field.path">{{field.label}}</label><div class="control"><div class="input-with-action"><input [id]="field.path" [type]="field.kind" [value]="fieldValue(field.path)" (input)="setField(field, inputValue($event))" [placeholder]="field.optional ? 'Not configured' : ''">@if (field.optional && fieldValue(field.path)) { <button type="button" class="unset-button" (click)="unsetField(field.path)">Unset</button> }</div><small>{{field.hint || applyLabel(field.path)}}</small></div></div> }
            <div class="form-row"><label for="memory.persistent_learning_writes">Persistent learning writes</label><label class="check-control"><input id="memory.persistent_learning_writes" type="checkbox" [checked]="fieldValue('memory.persistent_learning_writes') === true" (change)="setField(boolField, checked($event))"><span>{{fieldValue('memory.persistent_learning_writes') ? 'On' : 'Off'}}</span></label></div>
            <div class="form-row"><label for="memory.trust_yaml_seeds">Trust YAML seeds</label><label class="check-control"><input id="memory.trust_yaml_seeds" type="checkbox" [checked]="fieldValue('memory.trust_yaml_seeds') === true" (change)="setField(trustField, checked($event))"><span>{{fieldValue('memory.trust_yaml_seeds') ? 'On' : 'Off'}}</span></label></div>
          </fieldset>
          <fieldset class="settings-group"><legend>Knowledge paths</legend>
            @for (field of knowledgeFields; track field.path) { <div class="form-row"><label [for]="field.path">{{field.label}}</label><div class="control"><input [id]="field.path" type="text" [value]="fieldValue(field.path)" (input)="setField(field, inputValue($event))"><small>{{field.hint || applyLabel(field.path)}}</small></div></div> }
          </fieldset>
          <fieldset class="settings-group approval-group"><legend>Security approvals</legend>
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
        </div>
        <section class="runtime-status" aria-label="Effective and pending settings">
          <div><h3>Current runtime</h3><p>Effective settings stay separate from saved restart-only values.</p></div>
          <div class="status-list">@for (setting of visibleStatus(); track setting.path) { <span [class.is-pending]="setting.pending"><b>{{setting.path}}</b> {{setting.pending ? 'Pending · ' + applyName(setting.apply_point) : 'Effective'}}</span> }</div>
        </section>
        @if (hasChanges() || hasCompatiblePending()) {
          @if (!preview()) { <div class="runtime-foot"><span>{{changeCount()}} staged field{{changeCount() === 1 ? '' : 's'}}. Nothing has been written.</span><button uiButton class="runtime-save" type="button" (click)="showReview()" [disabled]="state.draft_blocking || disabled">{{hasChanges() ? 'Review diff & impact' : 'Review pending changes'}}</button></div> }
          @else {
            <section class="review" aria-label="Configuration diff and apply impact"><div class="review-head"><div><h3>Review before apply</h3><p>Form changes and any compatible settings already pending at revision {{state.source_revision.slice(0, 12)}}.</p></div><button type="button" class="text-action" (click)="preview.set(false)">Back to edit</button></div>
              <div class="diff-list">@for (row of reviewRows(); track row.label) { <div class="diff-row"><b>{{row.label}}</b><span>{{row.before}}</span><span class="arrow">→</span><span>{{row.after}}</span><em>{{row.point}}</em></div> }</div>
              @for (impact of impacts(); track impact) { <p class="impact-note">{{impact}}</p> }
              @if (weakensSecurity()) { <label class="confirm-security"><input type="checkbox" [checked]="confirmSecurityChanges()" (change)="confirmSecurityChanges.set(checked($event))"><span>I reviewed the security changes and explicitly intend to weaken or broaden this policy.</span></label> }
              <div class="runtime-foot"><span>No listener rebind or browser restart happens automatically. Restart-only edits remain pending.</span><button uiButton class="runtime-save" type="button" (click)="apply()" [disabled]="busy() || state.draft_blocking || disabled || (weakensSecurity() && !confirmSecurityChanges())">{{busy() ? 'Applying…' : 'Apply reviewed changes'}}</button></div>
            </section>
          }
        } @else if (!state.draft_blocking && pendingCount() > 0) { <div class="runtime-foot"><span>Restart-only values remain pending. No runtime-compatible changes are ready to apply.</span><span class="pending-count">{{pendingCount()}} pending</span></div> }
      } @else if (busy()) { <p class="runtime-loading">Loading effective and configured settings…</p> }
    </section>
  `,
  styles: [`
    :host{display:block;color:#eaf0ec}.runtime-panel{padding:16px 0 20px;border-bottom:1px solid #40535c}.runtime-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px}.eyebrow{margin:0 0 4px;color:#e8a77e;font-size:9px;font-weight:700;letter-spacing:.12em;text-transform:uppercase}.runtime-head h2{margin:0;color:#f3f1e8;font-size:16px;font-weight:650;letter-spacing:-.02em}.lede{max-width:650px;margin:5px 0 0;color:#b9c7c8;font-size:11px;line-height:1.5}.runtime-reload,.runtime-save{height:31px;padding:0 12px;border:1px solid #53686e;border-radius:4px;background:#20353e;color:#e8b08a;font-size:10px;font-weight:650;cursor:pointer}.runtime-save{background:#f0a172;border-color:#f0a172;color:#18252c}.runtime-reload:disabled,.runtime-save:disabled{opacity:.55;cursor:wait}.runtime-meta{display:flex;flex-wrap:wrap;gap:8px 18px;margin:13px 0;color:#aebec0;font-size:10px}.runtime-meta b{color:#e4ece7}.runtime-meta code{color:#e8b58f;font:inherit}.settings-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:12px}.settings-group{min-width:0;margin:0;padding:10px 11px 12px;border:1px solid #334751;border-radius:5px;background:#13232c}.settings-group legend{padding:0 6px;color:#f1b58d;font-size:10px;font-weight:700;letter-spacing:.05em}.form-row{display:grid;grid-template-columns:minmax(115px,.8fr) minmax(0,1.3fr);align-items:start;gap:10px;padding:5px 0;border-bottom:1px solid #263a44}.form-row:last-child{border-bottom:0}.form-row>label:first-child{padding-top:6px;color:#ccd7d3;font-size:10px;line-height:1.35}.control{display:grid;gap:4px;min-width:0}.control input,.control select,.control textarea,.approval-rule input,.approval-rule select{width:100%;min-width:0;min-height:27px;border:1px solid #41565f;border-radius:4px;background:#192c36;color:#edf3f1;padding:5px 7px;font:10px "IBM Plex Sans",sans-serif}.control textarea{resize:vertical}.control select,.approval-rule select{color-scheme:dark}.control small,.approval-apply{color:#91a7aa;font-size:9px;line-height:1.35}.full-row{grid-template-columns:minmax(115px,.8fr) minmax(0,1.3fr)}.check-control{display:inline-flex;align-items:center;gap:6px;padding:6px 0;color:#dfe8e4;font-size:10px;cursor:pointer}.check-control input,.confirm-security input{accent-color:#f0a172}.group-note{margin:8px 0 0;color:#91a7aa;font-size:9px;line-height:1.45}.manifest-note{padding:7px;border-left:2px solid #f0a172;background:#2b2c28;color:#f0c293}.input-with-action{display:flex;gap:5px;align-items:center}.input-with-action input{flex:1}.text-action,.unset-button{border:0;background:transparent;color:#e8b08a;font:600 9px "IBM Plex Sans",sans-serif;cursor:pointer}.text-action{margin-top:8px;padding:4px 0}.unset-button{padding:4px 5px;white-space:nowrap}.approval-group{grid-column:1/-1}.approval-rule{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin-top:8px;padding:9px;border:1px solid #30444d;border-radius:4px;background:#172933}.approval-rule label{display:grid;gap:4px;color:#bfcac6;font-size:9px}.approval-title{grid-column:1/-1;display:flex;justify-content:space-between;align-items:center;color:#e8e2d6;font-size:10px}.approval-apply{display:block;margin-top:6px}.runtime-status{display:grid;grid-template-columns:minmax(170px,.8fr) minmax(0,2fr);gap:10px;margin-top:12px;padding:9px 11px;border-left:2px solid #60786d;background:#14242d}.runtime-status h3,.review h3{margin:0;color:#e4ece5;font-size:10px;font-weight:700}.runtime-status p,.review-head p{margin:4px 0 0;color:#91a7aa;font-size:9px;line-height:1.4}.status-list{display:flex;flex-wrap:wrap;gap:5px}.status-list span{padding:4px 6px;border:1px solid #385249;border-radius:3px;color:#b3d8be;font-size:8px}.status-list b{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-weight:500}.status-list .is-pending{border-color:#725844;color:#f0c293}.runtime-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:11px;color:#92a5a8;font-size:9px;line-height:1.45}.review{margin-top:12px;padding:11px;border:1px solid #765b4d;border-radius:5px;background:#242b2c}.review-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px}.diff-list{display:grid;gap:5px;margin-top:10px}.diff-row{display:grid;grid-template-columns:minmax(125px,1fr) minmax(80px,1fr) 14px minmax(80px,1fr) max-content;align-items:start;gap:7px;padding:6px;border-bottom:1px solid #3b4544;font-size:9px}.diff-row b{color:#e8b58f;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:8px;overflow-wrap:anywhere}.diff-row span{color:#bbc7c3;overflow-wrap:anywhere}.diff-row .arrow{color:#e8a77e;text-align:center}.diff-row em{color:#aacbb4;font-style:normal;font-size:8px}.impact-note{margin:7px 0 0;color:#f0c293;font-size:9px;line-height:1.4}.confirm-security{display:flex;align-items:flex-start;gap:7px;margin-top:10px;color:#ffd0bd;font-size:9px;line-height:1.4}.runtime-alert,.runtime-notice{margin:10px 0;padding:8px 10px;border:1px solid #8d5550;border-radius:4px;background:#392a2b;color:#ffc0b4;font-size:10px;line-height:1.45}.runtime-notice{border-color:#426b58;background:#1b3029;color:#b5ddc4}.runtime-loading{color:#b7c5c7;font-size:10px}.pending-count{color:#f0c293}@media(max-width:900px){.settings-grid{grid-template-columns:1fr}.approval-group{grid-column:auto}.runtime-status{grid-template-columns:1fr}.diff-row{grid-template-columns:minmax(110px,.8fr) minmax(65px,1fr) 12px minmax(65px,1fr)}.diff-row em{grid-column:2/-1}}@media(max-width:560px){.runtime-head{align-items:flex-start}.settings-group{padding:9px}.form-row{grid-template-columns:1fr;gap:3px}.form-row>label:first-child{padding-top:0}.approval-rule{grid-template-columns:repeat(2,minmax(0,1fr))}.diff-row{grid-template-columns:1fr 14px 1fr}.diff-row b,.diff-row em{grid-column:1/-1}.diff-row .arrow{grid-column:2;grid-row:2}.runtime-foot{align-items:flex-start;flex-direction:column}}
  `]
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
    this.busy.set(true); this.error.set(''); this.notice.set(''); this.edits.set({}); this.clearPaths.set([]); this.preview.set(false); this.confirmSecurityChanges.set(false);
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
  visibleStatus(): Setting[] { return (this.snapshot()?.settings ?? []).filter(setting => setting.pending || setting.apply_point === 'listener_restart').slice(0, 12); }
  impacts(): string[] {
    const changes = this.payloadChanges(), messages: string[] = [];
    const values = Object.fromEntries(Object.entries(changes).map(([path, value]) => [path, value]));
    if (Object.hasOwn(values, 'server.host') || Object.hasOwn(values, 'server.port') || Object.hasOwn(values, 'server.auth.mode') || Object.hasOwn(values, 'server.auth.token_env')) messages.push('Server bind or authentication changes are saved but pending. UMB will not rebind or restart automatically.');
    if (Object.hasOwn(values, 'browser.ignore_https_errors')) messages.push(values['browser.ignore_https_errors'] ? 'TLS certificate errors will be ignored after a deliberate restart. Use only for trusted test environments.' : 'TLS certificate verification remains enabled after restart.');
    if (Object.hasOwn(values, 'browser.allowed_origins')) messages.push('The additional origin allowlist replaces the configured list. Base-origin access and strict origin validation remain in force.');
    if (values['server.auth.mode'] === 'none') messages.push('Warning: disabling MCP authentication weakens access control after restart. Keep Studio on localhost and use this only intentionally.');
    if (Object.keys(changes).some(path => path.startsWith('application_auth.'))) messages.push('Application-auth settings apply to new sign-in/workflow runs; active runs keep their captured settings.');
    if (this.weakensSecurity()) messages.push('A currently effective access, origin, TLS, or approval guard will be weakened or broadened. The effective-to-configured change needs explicit confirmation.');
    const hasRestart = [...Object.keys(changes), ...this.clearPaths()].some(path => this.setting(path)?.apply_point === 'process_restart' || this.setting(path)?.apply_point === 'listener_restart');
    if (hasRestart) messages.push('Restart-only values remain pending; applying these settings does not restart UMB or recreate browser contexts.');
    return messages;
  }
  showReview(): void { this.preview.set(true); this.confirmSecurityChanges.set(false); this.error.set(''); }
  async apply(): Promise<void> {
    const state = this.snapshot(); if (!state || (!this.hasChanges() && !this.hasCompatiblePending()) || !this.preview()) return;
    this.busy.set(true); this.error.set(''); this.notice.set('');
    try {
      const response = await fetch('/studio/api/runtime-config/apply', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ project_id: this.projectId, source_revision: state.source_revision, changes: this.payloadChanges(), clear_paths: this.clearPaths(), confirm_security_changes: this.confirmSecurityChanges() }) });
      const result = await response.json() as { message?: string; applied?: boolean };
      if (!response.ok) throw new Error(result.message ?? 'Runtime settings were not applied.');
      await this.reload();
      this.notice.set('Reviewed settings were saved. Live and next-run values are active; restart-only values remain pending.');
      this.updated.emit();
    } catch (error) { this.error.set(error instanceof Error ? error.message : 'Runtime settings were not applied.'); }
    finally { this.busy.set(false); }
  }
}
