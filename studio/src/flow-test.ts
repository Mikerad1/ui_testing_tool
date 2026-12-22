import { ChangeDetectionStrategy, Component, Input, OnChanges, OnDestroy, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Button } from '@ui-sdk/angular/button';
import type { WorkflowFile } from './flow-model';

type TestEnvironment = { id: string; classification: 'local' | 'test'; origin: string; browser_ready: boolean };
type EditableTestEnvironment = { id: string; base_url: string; classification: 'local' | 'test'; safe_test_data: boolean };
type TestMode = 'whole' | 'step';
type TestPreview = {
  preview_id: string; project_id: string; workflow_id: string; workflow_name: string;
  source_revision: string; draft_revision: string; environment: { id: string; classification: string; origin: string };
  steps: Array<{ flowId: string; flowName: string; stepId: string; label: string; action: string; target: string; detail?: string; requiresConfirmation: boolean; usesInput: boolean }>;
  inputs: Array<{ name: string; label: string; required: boolean; sensitive: boolean }>;
  has_mutations: boolean; run_performs_actions: boolean; whole_run_available: boolean; whole_run_reason?: string;
};
type TestStepAttempt = { stepId: string; attempt: number; action: string; status: string; errorCode?: string; durationMs?: number };
type TestSuggestion = { id: string; step_id: string; description: string };
type TestRunStatus = {
  run_id: string; status: 'running' | 'stopping' | 'passed' | 'failed' | 'interrupted';
  workflow_id: string; draft_revision: string; step_attempts: TestStepAttempt[];
  failed_step_id?: string; error_code?: string; error_message?: string;
  pending_confirmation?: { confirmation_id: string; flow_id: string; step_id: string; action: string; target: string };
  locator_suggestions: TestSuggestion[]; stop_reason?: string;
};

@Component({
  selector: 'umb-flow-test',
  standalone: true,
  imports: [CommonModule, Button],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [`
    :host{display:block;min-width:0;color:var(--studio-ink)}
    .flow-test{max-width:1040px;margin:0 auto;padding:20px;border:1px solid var(--studio-line);border-radius:var(--studio-radius);background:var(--studio-surface)}
    header{display:flex;align-items:flex-start;justify-content:space-between;gap:20px;padding-bottom:16px;border-bottom:1px solid var(--studio-line)}
    h2{margin:0;color:var(--studio-ink);font-size:18px;font-weight:700;letter-spacing:-.02em}
    .intro{max-width:68ch;margin:6px 0 0;color:var(--studio-muted);font-size:13px;line-height:1.55}
    .revision-state{flex:none;padding:5px 9px;border:1px solid var(--studio-line);border-radius:999px;color:var(--studio-muted);font-size:11px;font-weight:650}
    .environment-config{margin:16px 0;padding:12px;border:1px solid var(--studio-line);border-radius:7px}.environment-config header{padding:0;border:0}.environment-config h3{font-size:14px;margin:0}.environment-record{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,2fr) minmax(0,1fr) auto;align-items:end;gap:10px;margin:12px 0;padding-top:12px;border-top:1px solid var(--studio-line)}.environment-record .run-confirm{grid-column:1/-1;margin:0}.environment-config button{margin:4px 4px 4px 0}@media(max-width:720px){.environment-record{grid-template-columns:1fr}}
    .setup{display:grid;grid-template-columns:minmax(190px,1fr) minmax(220px,1fr) auto;align-items:end;gap:12px;margin:18px 0}
    label{display:grid;gap:6px;color:var(--studio-ink);font-size:12px;font-weight:650}
    select,input:not([type=checkbox]){width:100%;min-height:38px;padding:8px 10px;border:1px solid var(--studio-control-line);border-radius:6px;background:var(--studio-canvas);color:var(--studio-ink);font:inherit}
    button{min-height:36px;padding:0 12px;border:1px solid var(--studio-line);border-radius:6px;background:var(--studio-surface);color:var(--studio-ink);font:inherit;font-size:12px;font-weight:600;cursor:pointer}
    button.primary{border-color:var(--studio-course);background:var(--studio-course);color:#fff}
    button:hover:not(:disabled){background:var(--studio-subtle)}button.primary:hover:not(:disabled){background:var(--studio-course-hover)}
    button:disabled{opacity:.55;cursor:not-allowed}
    :is(button,select,input):focus-visible{outline:2px solid var(--studio-course);outline-offset:2px}
    .notice{margin:12px 0;padding:10px 12px;border:1px solid var(--studio-line);border-radius:7px;background:var(--studio-subtle);color:var(--studio-ink);font-size:12px;line-height:1.5}
    .notice.warning{border-color:color-mix(in srgb,var(--studio-warning) 42%,var(--studio-line));background:var(--studio-warning-pale);color:var(--studio-ink)}
    .notice.error{border-color:var(--studio-danger);background:var(--studio-danger-pale);color:var(--studio-danger)}
    .preview{margin-top:18px;padding-top:18px;border-top:1px solid var(--studio-line)}
    .preview-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px}
    .preview h3{margin:0;font-size:15px;font-weight:700;letter-spacing:-.01em}
    .preview-subtitle{margin:4px 0 0;color:var(--studio-muted);font-size:12px}
    .binding{display:grid;grid-template-columns:auto minmax(0,1fr);gap:6px 12px;margin:14px 0;color:var(--studio-muted);font-size:11px}
    .binding dt{font-weight:700;color:var(--studio-ink)}.binding dd{margin:0;overflow-wrap:anywhere}
    code{font:11px ui-monospace,Consolas,monospace;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
    .action-notice{margin:12px 0;padding:11px 12px;border:1px solid var(--studio-warning);border-radius:7px;background:var(--studio-warning-pale);color:var(--studio-ink);font-size:12px;line-height:1.5}
    .plan{margin:14px 0 0;padding:0;list-style:none;border-top:1px solid var(--studio-line)}
    .plan li{display:grid;grid-template-columns:28px minmax(0,1fr) auto;align-items:start;gap:10px;padding:10px 0;border-bottom:1px solid var(--studio-line)}
    .step-index{color:var(--studio-muted);font-size:11px;font-variant-numeric:tabular-nums}
    .step-copy{display:grid;gap:3px;min-width:0}.step-copy strong{font-size:12px}.step-copy span{color:var(--studio-muted);font-size:11px;overflow-wrap:anywhere}
    .step-kind{padding:3px 7px;border-radius:999px;background:var(--studio-subtle);color:var(--studio-muted);font-size:10px;font-weight:650;white-space:nowrap}
    .step-kind.confirm{background:var(--studio-warning-pale);color:var(--studio-warning)}
    .step-copy small.detail{color:var(--studio-muted);font-size:11px;line-height:1.4;overflow-wrap:anywhere}
    .run-modes{display:grid;gap:9px;margin:16px 0 0;padding:12px;border:1px solid var(--studio-line);border-radius:var(--studio-radius);background:var(--studio-canvas)}
    .run-modes legend{padding:0 4px;color:var(--studio-ink);font-size:12px;font-weight:700}
    .run-mode{display:grid;grid-template-columns:16px minmax(0,1fr);align-items:start;gap:9px;color:var(--studio-ink);font-size:12px;line-height:1.45}
    .run-mode input{width:16px;height:16px;margin:1px 0 0;accent-color:var(--studio-course)}
    .run-mode span{display:grid;gap:2px}.run-mode small{color:var(--studio-muted);font-size:11px;font-weight:450}
    .inputs{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px;margin-top:18px}
    .inputs small{color:var(--studio-muted);font-size:10px;font-weight:500}
    .run-confirm{display:flex;align-items:flex-start;gap:9px;margin:18px 0 0;color:var(--studio-ink);font-size:12px;line-height:1.5}
    .run-confirm input{flex:none;width:16px;height:16px;margin:1px 0 0;accent-color:var(--studio-course)}
    .actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-top:16px}
    .run-state{margin-top:18px;padding-top:16px;border-top:1px solid var(--studio-line)}
    .run-state h3{margin:0 0 9px;font-size:14px}.run-summary{color:var(--studio-muted);font-size:12px;line-height:1.5}
    .attempts{display:grid;gap:5px;margin:12px 0;padding:0;list-style:none}
    .attempts li{display:flex;align-items:center;gap:9px;padding:7px 9px;border:1px solid var(--studio-line);border-radius:6px;background:var(--studio-canvas);font-size:11px}
    .attempts b{font-weight:650}.attempts small{margin-left:auto;color:var(--studio-muted);font-size:10px}
    .status-mark{width:8px;height:8px;flex:none;border-radius:50%;background:var(--studio-control-line)}.status-mark.passed{background:var(--studio-positive)}.status-mark.failed,.status-mark.interrupted{background:var(--studio-danger)}.status-mark.running{background:var(--studio-course)}
    .approval{margin-top:12px;padding:14px;border:1px solid var(--studio-warning);border-radius:8px;background:var(--studio-warning-pale)}
    .approval h4{margin:0 0 6px;font-size:13px}.approval p{margin:4px 0;color:var(--studio-ink);font-size:12px;line-height:1.5}
    .suggestions{margin-top:14px}.suggestions h4{margin:0 0 7px;font-size:12px}.suggestion{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 0;border-top:1px solid var(--studio-line);font-size:12px}.suggestion span{overflow-wrap:anywhere}.suggestion-rank{margin-right:7px;color:var(--studio-muted);font-variant-numeric:tabular-nums}
    @media(max-width:720px){.flow-test{padding:15px}.setup{grid-template-columns:1fr}.setup button{justify-self:start}.binding{grid-template-columns:1fr;gap:3px}.binding dd{margin-bottom:6px}header{flex-direction:column}.revision-state{align-self:flex-start}}
  `],
  template: `
    <section class="flow-test" aria-labelledby="flow-test-title">
      <header>
        <div><h2 id="flow-test-title">Test a saved draft</h2><p class="intro">Review the exact draft, project and approved test origin, then run it in the dedicated Studio browser. Testing does not publish the draft.</p></div>
        <span class="revision-state">{{draftRevision ? 'Saved revision' : 'No saved draft'}}</span>
      </header>

      @if (!draftRevision || stale) { <p class="notice warning" role="status">Save and validate this draft before previewing it. Testing never publishes changes.</p> }
      @if (dirty) { <p class="notice warning" role="status">Save your editor changes before previewing. The test uses the saved revision only.</p> }
      @if (envError()) { <p class="notice error" role="alert">{{envError()}}</p> }
      @if (!browserOpen() && !loadingEnvironments()) { <p class="notice warning" role="status">Open the project browser before testing. Agent MCP browser sessions cannot be used for Studio tests.</p> }
      @if (recordingActive()) { <p class="notice warning" role="status">Stop the active recording before previewing a flow.</p> }

<section class="environment-config" aria-labelledby="test-environment-config-heading">
  <header>
    <div>
      <h3 id="test-environment-config-heading">Test environments</h3>
      <p class="intro">Add a project-scoped Local/Test target. Its origin must match this project’s base URL or active browser allowed origins.</p>
    </div>
    <button uiButton type="button" (click)="addEnvironment()" [disabled]="!configurationRevision() || configuredEnvironments().length>=20 || isRunning() || loadingPreview() || environmentConfigBusy() || loadingEnvironments()">Add environment</button>
  </header>

  @for (environment of configuredEnvironments(); track $index; let i = $index) {
    <div class="environment-record">
      <label [for]="'flow-test-config-id-' + i">Environment ID
        <input [id]="'flow-test-config-id-' + i" [value]="environment.id"
          (input)="editEnvironment(i, 'id', environmentInput($event))" [disabled]="isRunning() || loadingPreview() || environmentConfigBusy() || loadingEnvironments()">
      </label>
      <label [for]="'flow-test-config-url-' + i">Base URL
        <input [id]="'flow-test-config-url-' + i" type="url" [value]="environment.base_url"
          (input)="editEnvironment(i, 'base_url', environmentInput($event))" [disabled]="isRunning() || loadingPreview() || environmentConfigBusy() || loadingEnvironments()">
      </label>
      <label [for]="'flow-test-config-classification-' + i">Classification
        <select [id]="'flow-test-config-classification-' + i" [value]="environment.classification"
          (change)="editEnvironment(i, 'classification', environmentInput($event))" [disabled]="isRunning() || loadingPreview() || environmentConfigBusy() || loadingEnvironments()">
          <option value="local">Local</option><option value="test">Test</option>
        </select>
      </label>
      <label class="run-confirm">
        <input type="checkbox" [checked]="environment.safe_test_data"
          (change)="editEnvironment(i, 'safe_test_data', environmentChecked($event))" [disabled]="isRunning() || loadingPreview() || environmentConfigBusy() || loadingEnvironments()">
        <span>I confirm this environment uses safe test data.</span>
      </label>
      <button uiButton type="button" (click)="removeEnvironment(i)" [disabled]="isRunning() || loadingPreview() || environmentConfigBusy() || loadingEnvironments()">Remove</button>
    </div>
  }

  @if (environmentEditing()) {
    <button uiButton type="button" (click)="discardEnvironmentEdits()" [disabled]="environmentConfigBusy()">Discard changes</button>
    <button uiButton class="primary" type="button" (click)="saveEnvironmentConfig()"
      [disabled]="isRunning() || loadingPreview() || environmentConfigBusy() || loadingEnvironments()">
      {{environmentConfigBusy() ? 'Saving…' : 'Save environments'}}
    </button>
  }
</section>
      <div class="setup">
        <label for="test-flow-choice">Flow
          <select id="test-flow-choice" [value]="selectedFlowId()" (change)="chooseFlow($event)" [disabled]="isRunning()">
            <option value="">Choose a flow</option>
            @for (flow of flows; track flow.path) { <option [value]="flow.doc.id" [selected]="flow.doc.id === selectedFlowId()">{{flow.doc.name}} · {{flow.doc.id}}</option> }
          </select>
        </label>
        <label for="test-env-choice">Approved test environment
          <select id="test-env-choice" [value]="selectedEnvironment()" (change)="chooseEnvironment($event)" [disabled]="isRunning() || loadingEnvironments()">
            <option value="">Choose an environment</option>
            @for (environment of environments(); track environment.id) {
              <option [value]="environment.id">{{environment.id}} · {{environment.classification}}@if (!environment.browser_ready) { · open browser on origin }</option>
            }
          </select>
        </label>
        <button uiButton type="button" (click)="loadEnvironments()" [disabled]="loadingEnvironments() || isRunning()">{{loadingEnvironments() ? 'Checking…' : 'Refresh status'}}</button>
        <button uiButton class="primary" type="button" (click)="createPreview()" [disabled]="!canPreview()">{{loadingPreview() ? 'Preparing preview…' : 'Preview flow'}}</button>
      </div>
      @if (!loadingEnvironments() && !envError() && environments().length===0) { <p class="notice warning" role="status">Add a Local/Test environment above, confirm safe test data, and save. Use the project base origin or an active browser allowed origin; no Jira or GitHub QA setup is required.</p> }
      @if (selectedEnvironmentDetails(); as environment) {
        @if (!environment.browser_ready) { <p class="notice warning" role="status">The dedicated Studio browser must be on <code>{{environment.origin}}</code>. Navigate there in that browser, then preview again.</p> }
      }
      @if (error()) { <p class="notice error" role="alert">{{error()}}</p> }
      @if (notice()) { <p class="notice" role="status">{{notice()}}</p> }

      @if (preview(); as plan) {
        <section class="preview" aria-labelledby="test-preview-heading">
          <div class="preview-head"><div><h3 id="test-preview-heading">{{plan.workflow_name}}</h3><p class="preview-subtitle">Review the exact steps and settings before running this test.</p></div></div>
          <dl class="binding">
            <dt>Project</dt><dd>{{projectId}}</dd>
            <dt>Flow</dt><dd>{{plan.workflow_id}}</dd>
            <dt>Source revision</dt><dd><code>{{plan.source_revision}}</code></dd>
            <dt>Draft revision</dt><dd><code>{{plan.draft_revision}}</code></dd>
            <dt>Test environment</dt><dd>{{plan.environment.id}} · {{plan.environment.classification}}</dd>
            <dt>Test origin</dt><dd><code>{{plan.environment.origin}}</code></dd>
          </dl>
          <p class="action-notice"><strong>Run performs real actions</strong> on this approved test application. @if (plan.whole_run_available && runMode() === 'whole') { The reviewed fixed plan runs from start to finish and stops at the first failure. } @else { Each mutation-capable step pauses here for your confirmation. } The flow draft and published knowledge stay unchanged.</p>
          <ol class="plan" aria-label="Proposed flow steps">
            @for (step of plan.steps; track step.flowId + '/' + step.stepId; let index=$index) {
              <li><span class="step-index">{{(index + 1).toString().padStart(2, '0')}}</span><span class="step-copy"><strong>{{step.label}} <small>· {{step.flowId}} / {{step.stepId}}</small></strong><span>{{step.action}} · {{step.target}}</span>@if (step.detail) { <small class="detail">{{step.detail}}</small> }</span><span class="step-kind" [class.confirm]="step.requiresConfirmation && (!plan.whole_run_available || runMode() === 'step')">{{plan.whole_run_available && runMode() === 'whole' ? 'In reviewed run' : step.requiresConfirmation ? 'Confirm before step' : 'Read only'}}</span></li>
            }
          </ol>
          @if (plan.whole_run_available) {
            <fieldset class="run-modes" aria-label="Run mode">
              <legend>How to run this test</legend>
              <label class="run-mode"><input type="radio" name="studio-test-mode" [checked]="runMode() === 'whole'" (change)="setRunMode('whole')" [disabled]="isRunning()" /><span><strong>Run the reviewed flow</strong><small>Continue through the fixed plan after one explicit confirmation.</small></span></label>
              <label class="run-mode"><input type="radio" name="studio-test-mode" [checked]="runMode() === 'step'" (change)="setRunMode('step')" [disabled]="isRunning()" /><span><strong>Pause before each action</strong><small>Review and allow each mutation-capable step separately.</small></span></label>
            </fieldset>
          } @else if (plan.whole_run_reason) { <p class="notice warning" role="status">{{plan.whole_run_reason}}</p> }
          @if (plan.inputs.length) {
            <div class="inputs" aria-label="Manual fixture inputs">
              @for (input of plan.inputs; track input.name) {
                <label [for]="'flow-input-' + input.name">{{input.label}}@if (input.required) { <span aria-hidden="true"> · required</span> }
                  <input [id]="'flow-input-' + input.name" [type]="input.sensitive ? 'password' : 'text'" autocomplete="off" spellcheck="false" [required]="input.required" [value]="inputValue(input.name)" (input)="setInput(input.name, $event)" [disabled]="isRunning()" />
                  <small>Entered for this test only. It is not saved to the draft or returned in run results.</small>
                </label>
              }
            </div>
          }
          @if (plan.has_mutations) {
            <label class="run-confirm"><input type="checkbox" [checked]="runConfirmed()" (change)="confirmRun($event)" [disabled]="isRunning()" /><span>I reviewed this plan and confirm it may perform the listed actions on the selected test application@if (plan.whole_run_available && runMode() === 'whole') { from start to finish}.</span></label>
          }
          <div class="actions">
            <button uiButton class="primary" type="button" (click)="run()" [disabled]="!canRun()">{{plan.whole_run_available && runMode() === 'whole' ? 'Run whole flow' : plan.whole_run_available ? 'Run with step confirmations' : 'Run test'}}</button>
            @if (isRunning()) { <button uiButton type="button" (click)="stop()" [disabled]="stopRequested()">{{stopRequested() ? 'Stopping…' : 'Stop test'}}</button> }
            @if (!isRunning()) { <button uiButton type="button" (click)="createPreview()" [disabled]="!canPreview()">Preview again</button> }
          </div>
        </section>
      }

      @if (runStatus(); as run) {
        <section class="run-state" aria-labelledby="test-run-heading" aria-live="polite">
          <h3 id="test-run-heading">{{run.status==='passed' ? 'Test passed' : run.status==='failed' ? 'Test stopped at its first failure' : run.status==='interrupted' ? 'Test stopped' : run.status==='stopping' ? 'Stopping test' : 'Test in progress'}}</h3>
          <p class="run-summary">Draft <code>{{run.draft_revision}}</code>@if (run.failed_step_id) { · stopped at step <code>{{run.failed_step_id}}</code> }</p>
          @if (run.error_message) { <p class="notice" [class.error]="run.status==='failed'" role="status">{{run.error_message}}</p> }
          @if (run.stop_reason && run.stop_reason !== run.error_message) { <p class="notice" role="status">{{run.stop_reason}}</p> }
          @if (run.step_attempts.length) {
            <ol class="attempts" aria-label="Test progress">
              @for (attempt of run.step_attempts; track attempt.stepId + ':' + attempt.attempt) {
                <li><i class="status-mark" [class]="'status-mark ' + attempt.status" aria-hidden="true"></i><b>{{attempt.stepId}}</b><span>{{attempt.action}}</span><small>{{attempt.status}}</small></li>
              }
            </ol>
          }
          @if (run.pending_confirmation; as pending) {
            <section class="approval" aria-labelledby="step-approval-heading">
              <h4 id="step-approval-heading">Confirm this action</h4>
              <p><strong>{{pending.action}}</strong> in {{pending.flow_id}}, step <code>{{pending.step_id}}</code></p>
              <p>Target: {{pending.target}}. This action will run once on the dedicated Studio browser.</p>
              <div class="actions"><button uiButton class="primary" type="button" (click)="confirmStep(pending, true)">Allow this step</button><button uiButton type="button" (click)="confirmStep(pending, false)">Decline and stop</button></div>
            </section>
          }
          @if (run.locator_suggestions.length) {
            <section class="suggestions" aria-labelledby="locator-suggestions-heading"><h4 id="locator-suggestions-heading">Verified locator suggestions for step {{run.failed_step_id}}</h4>
              @for (suggestion of run.locator_suggestions; track suggestion.id; let index = $index) { <div class="suggestion"><span><b class="suggestion-rank">{{index + 1}}.</b><strong>{{suggestion.step_id}}</strong> · {{suggestion.description}}</span><button uiButton type="button" (click)="previewSuggestion(suggestion)" [disabled]="previewingSuggestion()">{{previewingSuggestion() ? 'Highlighting…' : 'Preview highlight'}}</button></div> }
            </section>
          }
          @if (run.status==='failed' || run.status==='interrupted' || run.status==='passed') { <p class="run-summary">No automatic retry or resume is available. Preview the current saved draft before starting a new run.</p> }
        </section>
      }
    </section>
  `,
})
export class FlowTestComponent implements OnChanges, OnDestroy {
  @Input() projectId = '';
  @Input() active = false;
  @Input() workflowId = '';
  @Input() flows: WorkflowFile[] = [];
  @Input() sourceRevision = '';
  @Input() draftRevision: string | null = null;
  @Input() stale = false;
  @Input() dirty = false;
  @Input() validationValid = false;

  readonly configuredEnvironments = signal<EditableTestEnvironment[]>([]);
  readonly configurationRevision = signal('');
  readonly environmentConfigBusy = signal(false);
  readonly environmentEditing = signal(false);
  readonly projectBaseUrl = signal('');
  private savedEnvironments: EditableTestEnvironment[] = [];
  readonly selectedFlowId = signal('');
  readonly selectedEnvironment = signal('');
  readonly environments = signal<TestEnvironment[]>([]);
  readonly loadingEnvironments = signal(false);
  readonly loadingPreview = signal(false);
  readonly preview = signal<TestPreview | null>(null);
  readonly runStatus = signal<TestRunStatus | null>(null);
  readonly error = signal('');
  readonly notice = signal('');
  readonly envError = signal('');
  readonly browserOpen = signal(false);
  readonly recordingActive = signal(false);
  readonly runConfirmed = signal(false);
  readonly runMode = signal<TestMode>('step');
  readonly stopRequested = signal(false);
  readonly previewingSuggestion = signal(false);
  private readonly inputs = signal<Record<string, string>>({});
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private pollGeneration = 0;
  private lastProjectId = '';

  ngOnChanges(): void {
    if (this.projectId !== this.lastProjectId) { this.resetPlan();this.environments.set([]);this.selectedEnvironment.set('');this.configuredEnvironments.set([]);this.savedEnvironments=[];this.configurationRevision.set('');this.environmentEditing.set(false);this.lastProjectId=this.projectId; }
    if (this.workflowId && this.workflowId !== this.selectedFlowId()) this.selectedFlowId.set(this.workflowId);
    if (this.active && this.projectId) void this.loadEnvironments();
  }
  ngOnDestroy(): void { this.stopPolling(); }

  chooseFlow(event: Event): void {
    const value = (event.target as HTMLSelectElement).value;
    this.selectedFlowId.set(value);this.resetPlan();
  }
  chooseEnvironment(event: Event): void {
    this.selectedEnvironment.set((event.target as HTMLSelectElement).value);this.resetPlan();
  }
  selectedEnvironmentDetails(): TestEnvironment | undefined { return this.environments().find(item => item.id === this.selectedEnvironment()); }
  isRunning(): boolean { return ['running', 'stopping'].includes(this.runStatus()?.status ?? ''); }
  canPreview(): boolean {
    const environment=this.selectedEnvironmentDetails();
    return Boolean(this.active&&this.projectId&&this.sourceRevision&&this.draftRevision&&!this.stale&&!this.dirty&&this.validationValid&&this.selectedFlowId()&&environment?.browser_ready&&!this.recordingActive()&&!this.loadingPreview()&&!this.isRunning()&&!this.environmentEditing()&&!this.environmentConfigBusy());
  }
  private inputsReady(): boolean {
    const plan=this.preview();if(!plan)return false;
    return plan.inputs.every(item=>!item.required||Boolean(this.inputs()[item.name]?.trim()));
  }
  canRun(): boolean {
    const plan=this.preview();return Boolean(plan&&!this.environmentEditing()&&!this.environmentConfigBusy()&&!this.runStatus()&&this.inputsReady()&&(this.runMode()!=='whole'||plan.whole_run_available)&&(!plan.has_mutations||this.runConfirmed()));
  }
  inputValue(name: string): string { return this.inputs()[name] ?? ''; }
  setInput(name: string,event: Event): void { this.inputs.update(previous=>({...previous,[name]:(event.target as HTMLInputElement).value})); }
  confirmRun(event: Event): void { this.runConfirmed.set((event.target as HTMLInputElement).checked); }
  setRunMode(mode: TestMode): void { this.runMode.set(mode);this.runConfirmed.set(false); }

  async loadEnvironments(): Promise<void> {
    const projectId=this.projectId;if(!projectId)return;
    this.loadingEnvironments.set(true);this.envError.set('');
    try{
      const url=new URL('/studio/api/flow-test/environments',window.location.origin);url.searchParams.set('project_id',projectId);
      const response=await fetch(url,{credentials:'same-origin',headers:{Accept:'application/json'}}),result=await response.json() as {project_id?:string;browser_open?:boolean;recording_active?:boolean;environments?:TestEnvironment[];configuration_revision?:string;configured_environments?:EditableTestEnvironment[];project_base_url?:string;message?:string};
      if(!response.ok||result.project_id!==projectId||projectId!==this.projectId)throw new Error(result.message??'Could not load approved test environments.');
      if (!this.environmentEditing()) { const revision=result.configuration_revision??'';if(this.configurationRevision()&&revision!==this.configurationRevision()&&!this.isRunning())this.resetPlan();this.configurationRevision.set(revision);this.savedEnvironments=result.configured_environments??[];this.configuredEnvironments.set(this.savedEnvironments);this.projectBaseUrl.set(result.project_base_url??''); }
      const next=result.environments??[];this.environments.set(next);this.browserOpen.set(result.browser_open===true);this.recordingActive.set(result.recording_active===true);
      if(!next.some(environment=>environment.id===this.selectedEnvironment()))this.selectedEnvironment.set(next[0]?.id??'');
    }catch(error){this.envError.set(error instanceof Error?error.message:'Could not load approved test environments.');}
    finally{this.loadingEnvironments.set(false);}
  }

  environmentInput(event: Event): string { return (event.target as HTMLInputElement).value; }
  environmentChecked(event: Event): boolean { return (event.target as HTMLInputElement).checked; }
  addEnvironment(): void {
    this.environmentEditing.set(true);
    this.configuredEnvironments.update(items => [...items, { id: '', base_url: this.projectBaseUrl(), classification: 'local', safe_test_data: false }]);
    this.resetPlan();
  }
  editEnvironment(index: number, field: keyof EditableTestEnvironment, value: string | boolean): void {
    this.environmentEditing.set(true);
    this.configuredEnvironments.update(items => items.map((item, at) => at === index
      ? { ...item, [field]: value, ...(field === 'safe_test_data' ? {} : { safe_test_data: false }) } as EditableTestEnvironment : item));
    this.resetPlan();
  }
  removeEnvironment(index: number): void {
    this.environmentEditing.set(true);
    this.configuredEnvironments.update(items => items.filter((_, at) => at !== index));
    this.resetPlan();
  }
  discardEnvironmentEdits(): void {
    this.environmentEditing.set(false);this.configuredEnvironments.set(this.savedEnvironments);
    this.resetPlan();void this.loadEnvironments();
  }
  async saveEnvironmentConfig(): Promise<void> {
    const projectId=this.projectId;
    if (!this.configurationRevision() || this.environmentConfigBusy() || !this.environmentEditing()) return;
    this.environmentConfigBusy.set(true);this.error.set('');this.notice.set('');
    try {
      const response = await fetch('/studio/api/flow-test/environments', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({project_id: projectId, configuration_revision: this.configurationRevision(), environments: this.configuredEnvironments()}),
      });
      const result = await response.json() as { message?: string; configuration_revision?: string; project_id?: string };
      if(projectId!==this.projectId)return;
      if (!response.ok || result.project_id !== projectId) throw new Error(result.message ?? 'Test environments were not saved.');
      this.resetPlan();this.environmentEditing.set(false);
      this.notice.set(result.message ?? 'Test environments saved. Preview the flow again before running.');
      await this.loadEnvironments();
    } catch (error) { if(projectId===this.projectId)this.error.set(error instanceof Error ? error.message : 'Test environments were not saved.'); }
    finally {this.environmentConfigBusy.set(false);}
  }

  async createPreview(): Promise<void> {
    if(!this.canPreview())return;
    const projectId=this.projectId;this.loadingPreview.set(true);this.error.set('');this.notice.set('');this.preview.set(null);this.runStatus.set(null);this.runConfirmed.set(false);this.inputs.set({});
    try{
      const response=await fetch('/studio/api/flow-test/preview',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({project_id:projectId,workflow_id:this.selectedFlowId(),source_revision:this.sourceRevision,draft_revision:this.draftRevision,environment_id:this.selectedEnvironment()})});
      const result=await response.json() as TestPreview & {message?:string};if(!response.ok||result.project_id!==projectId||projectId!==this.projectId)throw new Error(result.message??'Could not preview this saved flow.');
      this.preview.set(result);this.runMode.set(result.whole_run_available?'whole':'step');this.notice.set('Review the exact saved revision and steps below. Nothing has run yet.');
    }catch(error){this.error.set(error instanceof Error?error.message:'Could not preview this saved flow.');void this.loadEnvironments();}
    finally{this.loadingPreview.set(false);}
  }

  async run(): Promise<void> {
    const plan=this.preview();if(!plan||!this.canRun())return;
    this.error.set('');this.notice.set('');this.stopRequested.set(false);
    try{
      const response=await fetch('/studio/api/flow-test/run',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({project_id:this.projectId,preview_id:plan.preview_id,confirmed:true,mode:this.runMode(),...(plan.has_mutations?{confirm_mutations:this.runConfirmed()}:{}),inputs:this.inputs()})});
      const result=await response.json() as {run_id?:string;status?:'running';message?:string};if(!response.ok||!result.run_id)throw new Error(result.message??'Could not start this flow test.');
      this.runStatus.set({run_id:result.run_id,status:'running',workflow_id:plan.workflow_id,draft_revision:plan.draft_revision,step_attempts:[],locator_suggestions:[]});
      void this.poll(result.run_id);
    }catch(error){this.error.set(error instanceof Error?error.message:'Could not start this flow test.');}
  }

  async stop(): Promise<void> {
    const run=this.runStatus();if(!run||!this.isRunning()||this.stopRequested())return;
    this.stopRequested.set(true);this.runStatus.update(value=>value?{...value,status:'stopping'}:value);
    try{await fetch('/studio/api/flow-test/stop',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({project_id:this.projectId,run_id:run.run_id})});}
    catch{this.error.set('Stop could not reach Studio. The bounded current step will finish before the run is checked again.');}
  }

  async confirmStep(pending:NonNullable<TestRunStatus['pending_confirmation']>,approved:boolean):Promise<void>{
    const run=this.runStatus();if(!run)return;
    try{const response=await fetch('/studio/api/flow-test/confirm',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({project_id:this.projectId,run_id:run.run_id,confirmation_id:pending.confirmation_id,approved})});const result=await response.json() as{message?:string};if(!response.ok)throw new Error(result.message??'That step confirmation expired.');if(!approved)this.notice.set('You declined the action. The flow will stop at this step.');}
    catch(error){this.error.set(error instanceof Error?error.message:'That step confirmation expired.');}
  }

  private async poll(runId:string):Promise<void>{
    const generation=++this.pollGeneration;
    const read=async()=>{
      if(generation!==this.pollGeneration||!this.active)return;
      try{
        const url=new URL('/studio/api/flow-test/status',window.location.origin);url.searchParams.set('project_id',this.projectId);url.searchParams.set('run_id',runId);
        const response=await fetch(url,{credentials:'same-origin',headers:{Accept:'application/json'}}),result=await response.json() as TestRunStatus&{message?:string};
        if(!response.ok)throw new Error(result.message??'Could not refresh the test status.');
        this.runStatus.set(result);
        if(result.status==='running'||result.status==='stopping')this.pollTimer=setTimeout(()=>void read(),400);
        else{this.stopRequested.set(false);this.inputs.set({});this.runConfirmed.set(false);}
      }catch(error){if(generation===this.pollGeneration){this.error.set(error instanceof Error?error.message:'Could not refresh the test status.');this.pollTimer=setTimeout(()=>void read(),1000);}}
    };
    await read();
  }
  private stopPolling():void{this.pollGeneration++;if(this.pollTimer)clearTimeout(this.pollTimer);this.pollTimer=undefined;}

  async previewSuggestion(suggestion:TestSuggestion):Promise<void>{
    const run=this.runStatus();if(!run||this.previewingSuggestion())return;
    this.previewingSuggestion.set(true);this.error.set('');
    try{const response=await fetch('/studio/api/flow-test/locator-preview',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({project_id:this.projectId,run_id:run.run_id,suggestion_id:suggestion.id})});const result=await response.json() as{message?:string};if(!response.ok)throw new Error(result.message??'Could not preview this locator.');this.notice.set(result.message??'The suggested control was highlighted briefly.');}
    catch(error){this.error.set(error instanceof Error?error.message:'Could not preview this locator.');}
    finally{this.previewingSuggestion.set(false);}
  }

  private resetPlan():void{this.stopPolling();this.preview.set(null);this.runStatus.set(null);this.error.set('');this.notice.set('');this.inputs.set({});this.runConfirmed.set(false);this.runMode.set('step');this.stopRequested.set(false);}
}
