import { DEFAULT_WORKFLOW_ACTION_TIMEOUT_MS, MAX_WORKFLOW_ACTION_TIMEOUT_MS } from '../../src/workflow/timeouts.js';
import { HelperStatusComponent } from './helper-status';
import { DesktopToolsComponent, desktopAvailable } from './desktop-tools';
import { LearningsComponent } from './learnings';
import { DevHistoryComponent } from './dev-history';
import { QaHistoryComponent } from './qa-history';
import { SessionWorkbenchComponent } from './session-workbench';
import { ChangeDetectionStrategy, Component, ElementRef, EventEmitter, HostListener, Input, OnChanges, OnDestroy, Output, computed, signal, viewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Button } from '@ui-sdk/angular/button';
import { FlowSharingComponent } from './flow-sharing';
import { FlowGroupsRailComponent, dumpFlowGroups, readFlowGroups } from './flow-groups-rail';
import { FLOW_GROUPS_PATH, emptyFlowGroups, type FlowGroups } from '../../src/knowledge/flow-groups.js';
import { KnowledgeStudioComponent } from './knowledge-studio';
import { readKnowledgeRecords } from './knowledge-model';
import { RuntimeConfigurationComponent } from './runtime-configuration';
import { QaConfigurationComponent } from './qa-configuration';
import { CoordinationConfigurationComponent } from './coordination-configuration';
import { CoordinationLeasesComponent } from './coordination-leases';
import { InstanceConfigurationComponent } from './instance-configuration';
import { ScreenDiscoveryComponent, type CurrentChoiceInventory } from './screen-discovery';
import { FlowRecordingComponent, type BranchSuffixRequest, type WorkflowLocatorCandidate } from './flow-recording';
import { FlowTestComponent } from './flow-test';
import { DraftValidationSummaryComponent, StudioDraftApi, StudioDraftApiError, diagnosticField, type StudioDiagnostic, type StudioDraftSnapshot, type StudioValidation, type StudioWorkflowRun } from './draft-validation';
import { changeWorkflowAction, connectGraph, createWorkflow, dumpWorkflow, flowEdges, nodeKind, nodeTitle, readLayout, readWorkflowFiles, replaceFixedSelectWithChoice, writeLayout, type DiagramPoint, type WorkflowDoc, type WorkflowFile } from './flow-model';

type NodeCategory = 'action' | 'decision' | 'choice' | 'run_flow' | 'verify';
type CanvasNode = { id: string; action: string; label?: string; kind: string; title: string; x: number; y: number; selected: boolean };

const pages = [
  { id: 'sessions', label: 'Sessions', description: 'Run and recover sessions' },
  { id: 'flows', label: 'Flows', description: 'Design, validate and publish workflows' },
  { id: 'recording', label: 'Recording', description: 'Turn a browser demonstration into an editable draft' },
  { id: 'test-flow', label: 'Test flow', description: 'Preview and run a saved draft in the dedicated test browser' },
  { id: 'sharing', label: 'Import / export', description: 'Share reviewed flow bundles with teammates' },
  { id: 'discovery', label: 'Screen discovery', description: 'Observe screens, controls and available choices' },
  { id: 'learnings', label: 'Learnings', description: 'Browse and correct notes saved by agents' },
  { id: 'knowledge', label: 'Project knowledge', description: 'Maintain applications, screens and navigation rules' },
  { id: 'helper-status', label: 'Helper status', description: 'Check project helpers and restart the knowledge helper' },
  { id: 'runtime', label: 'Runtime config', description: 'Compare saved settings with the effective runtime' },
  { id: 'dev-history', label: 'Dev History', description: 'Review development runs and acceptance-criteria coverage' },
  { id: 'qa-history', label: 'QA history', description: 'Review tested issues, pull requests and available Xray links' },
  { id: 'qa', label: 'QA policy', description: 'Configure providers, test environments and data policy' },
  { id: 'coordination', label: 'Coordination', description: 'Manage resource sharing and lease rules' },
  { id: 'instance', label: 'Shared instance', description: 'Manage the shared listener and project access' },
  { id: 'tools', label: 'Desktop tools', description: 'Manage CLI operations and local connections' },
] as const;
type StudioPage = (typeof pages)[number]['id'];
const pageGroups = [
  { label: 'Build', pages: ['sessions', 'flows', 'recording', 'test-flow', 'sharing'] },
  { label: 'Knowledge', pages: ['discovery', 'knowledge', 'learnings'] },
  { label: 'Operate', pages: ['runtime', 'helper-status', 'qa', 'qa-history', 'dev-history', 'coordination', 'instance', 'tools'] },
] as const;


@Component({
  selector: 'umb-workflow-studio',
  standalone: true,
  imports: [CommonModule, Button, DesktopToolsComponent, HelperStatusComponent, LearningsComponent, QaHistoryComponent, SessionWorkbenchComponent, DevHistoryComponent, DraftValidationSummaryComponent, FlowSharingComponent, FlowGroupsRailComponent, KnowledgeStudioComponent, RuntimeConfigurationComponent, QaConfigurationComponent, CoordinationConfigurationComponent, CoordinationLeasesComponent, InstanceConfigurationComponent, ScreenDiscoveryComponent, FlowRecordingComponent, FlowTestComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrl: './workflow-orienteering.css',
  template: `
    <section class="studio" aria-label="Workflow studio">
      <header class="workbench-head">
        <div class="heading">
          <div class="workspace-crumb"><span>Workspace</span><span aria-hidden="true">/</span><b>{{pageDetails().label}}</b></div>
          <div class="heading-line"><h1 #pageHeading id="studio-page-title" tabindex="-1">{{pageDetails().label}}</h1><span class="local-badge"><i></i> LOCAL</span></div>
          <p>{{projectName}} <span>·</span> {{pageDetails().description}}</p>
        </div>
        <div class="head-actions">
          <button uiButton class="quiet-button" type="button" (click)="showHelperStatus()">Helper status</button>
          <button uiButton class="quiet-button" type="button" (click)="openProjectBrowser()" [disabled]="browserOpening()">{{browserOpening() ? 'Opening browser…' : 'Open project browser'}}</button>
          @if (page() === 'flows') {
          <span class="save-state" [class.dirty]="dirty()">{{busy() ? 'Working…' : dirty() ? 'Unsaved changes' : snapshot()?.draft_revision ? 'Draft saved' : 'All changes saved'}}</span>
          <button uiButton class="quiet-button" type="button" (click)="reload()" [disabled]="busy()">Reload</button>
          <button uiButton class="primary-button" type="button" (click)="saveDraft()" [disabled]="busy() || !doc()">Save draft</button>
          <button uiButton class="publish-button" [class.publish-deletions]="!!snapshot()?.workflow_deletions?.length" type="button" (click)="publish()" [disabled]="busy() || !snapshot()?.draft_revision || !validation()?.valid || dirty() || snapshot()?.stale">{{snapshot()?.workflow_deletions?.length ? 'Publish with deletions' : 'Publish'}}</button>
          } @else if (dirty()) {
            <a class="draft-link" href="#flows" (click)="navigate('flows', $event)">Flow has unsaved changes</a>
          }
          <button uiButton class="quiet-button project-picker compact-project-picker" type="button" (click)="chooseProject()" [disabled]="busy()">Choose another project</button>
        </div>
      </header>
      <nav class="page-nav desktop-nav" aria-label="Studio pages">
        <a class="workspace-brand" href="#flows" (click)="navigate('flows', $event)" aria-label="UMB Studio home"><span aria-hidden="true">U</span><b>UMB <small>STUDIO</small></b></a>
        <ng-container *ngTemplateOutlet="pageLinks"></ng-container>
        <button uiButton class="quiet-button rail-project" type="button" (click)="chooseProject()" [disabled]="busy()" aria-label="Choose another project"><small>Active project</small><strong>{{projectName}}</strong><span>Local · project-scoped</span></button>
      </nav>
      <details #pageMenu class="page-menu" (keydown.escape)="closePageMenu($event, pageMenu, menuSummary)">
        <summary #menuSummary><span>Navigate</span><b>{{pageDetails().label}}</b><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 7 5 5 5-5"/></svg></summary>
        <nav class="page-nav mobile-nav" aria-label="Studio pages">
          <ng-container *ngTemplateOutlet="pageLinks"></ng-container>
        </nav>
      </details>
      <ng-template #pageLinks>
        @for (group of navigationGroups(); track group.label) {
          <div class="page-group">
            <div class="page-group-label">{{group.label}}</div>
            @for (item of group.items; track item.id) {
              <a class="page-link" [href]="'#' + item.id" (click)="navigate(item.id, $event)" [attr.aria-current]="page() === item.id ? 'page' : null">
                <svg aria-hidden="true" viewBox="0 0 20 20" class="nav-symbol"><path [attr.d]="navIcon(item.id)" /></svg><span>{{item.label}}</span>
              </a>
            }
          </div>
        }
      </ng-template>
      <div class="workbench-messages" [hidden]="!error() && !notice() && !browserError() && !browserNotice()">
        @if (browserError()) { <div class="banner error-banner" role="alert">{{browserError()}}</div> }
        @if (browserNotice()) { <div class="banner notice-banner" role="status">{{browserNotice()}}</div> }
        @if (error()) { <div class="banner error-banner" role="alert">{{error()}}</div> }
        @if (notice()) { <div class="banner notice-banner" role="status">{{notice()}}</div> }
      </div>

      <section class="studio-page feature-page sessions-page" [hidden]="page() !== 'sessions'" aria-labelledby="studio-page-title">
        @defer (when page() === 'sessions') {
          <umb-session-workbench [projectId]="projectId"></umb-session-workbench>
        }
      </section>
      <section class="studio-page flows-page" [hidden]="page() !== 'flows'" aria-label="Flows">
      @if (validation()?.diagnostics; as issues) {
        @if (issues.length) {
          <section class="flow-issue-panel" aria-labelledby="publish-issues" aria-live="polite">
            <header><h2 id="publish-issues">Cannot publish yet</h2><span>{{issues.length}} {{issues.length===1?'issue':'issues'}}</span></header>
            <p>{{dirty()?'These issues are from the saved draft. Save again to check your edits.':'Fix the issues below, then save the draft again.'}}</p>
            <ul>
              @for (issue of issues; track $index) {
                <li><div><strong>{{issueLocation(issue)}}</strong><p>{{issue.message}}</p>
                  <code>{{issue.path}}@if (issue.line) { · line {{issue.line}}@if (issue.column) {, column {{issue.column}}}}</code>
                  @if (fieldLabel(issue); as field) { <span class="issue-field">{{field}}</span> }
                </div>
                @if (issueFlow(issue)) {
                  <button uiButton type="button" class="quiet-button" [disabled]="busy()" (click)="openIssue(issue)">{{canOpenIssueStep(issue) ? 'Go to step' : 'Open flow'}}</button>
                } @else if (issue.path.startsWith('knowledge/')) {
                  <small>{{issue.path.startsWith('knowledge/workflows/') ? 'Open this file in your project editor.' : 'Review this file in Project knowledge or your project editor.'}}</small>
                }
                </li>
              }
            </ul>
          </section>
        }
      }
      @if (snapshot()?.workflow_deletions?.length) {
        <section class="pending-deletions" aria-labelledby="pending-delete-title">
          <h2 id="pending-delete-title">Pending workflow deletions</h2>
          <p>These workflows are still live. They will be removed when you publish.</p>
          <ul>
            @for (workflow of snapshot()?.workflow_deletions ?? []; track workflow.path) {
              <li><span><strong>{{workflow.name}}</strong> <small>{{workflow.id}}</small></span><button uiButton class="quiet-button" type="button" (click)="restoreWorkflow(workflow)" [disabled]="busy() || dirty() || snapshot()?.stale">Undo deletion</button></li>
            }
          </ul>
        </section>
      }
      <dialog #deleteDialog class="workflow-delete-dialog" aria-labelledby="delete-workflow-title" aria-describedby="delete-workflow-detail" (close)="deleteTarget.set(null)" (cancel)="busy() && $event.preventDefault()">
        @if (deleteTarget(); as target) {
          <h2 id="delete-workflow-title">Delete {{target.name}}?</h2>
          <p id="delete-workflow-detail">
            @if (target.published) {
              The published workflow stays live until you publish the deletion. Undo restores the published copy.
              @if (target.hasEdits) { Saved or unsaved edits to this workflow will be discarded. }
            } @else { This removes the draft from Studio. It has never been published. }
          </p>
          @if (target.callers.length) {
            <p class="deletion-blocker">Remove the Run flow step in {{target.callers.join(', ')}} before deleting this workflow.</p>
          }
          <footer><button uiButton class="quiet-button" type="button" autofocus [disabled]="busy()" (click)="deleteDialog.close()">Keep workflow</button><button uiButton class="workflow-delete-button" type="button" [disabled]="busy() || !!target.callers.length" (click)="deleteWorkflow(deleteDialog)">{{target.published ? 'Stage deletion' : 'Delete draft'}}</button></footer>
        }
      </dialog>
      <div class="workbench">
        <aside class="flow-rail" aria-label="Project flows">
          <umb-flow-groups-rail [groups]="flowGroupState().data" [flows]="flows()" [selectedPath]="selectedPath()"
            [busy]="busy()" [editingDisabled]="busy() || dirty() || !snapshot() || !!snapshot()?.stale || !!flowGroupState().error"
            (selectFlow)="selectFlow($event)" (newFlow)="newFlow()" (groupsChanged)="saveFlowGroups($event)" (exportGroup)="shareFlowGroup($event)" />
          @if (flowGroupState().error) { <p role="alert">{{flowGroupState().error}}</p> }
          <section class="run-attention" aria-labelledby="run-attention-title">
            <div class="run-attention-heading"><h2 id="run-attention-title">Needs attention</h2><span>{{blockedRuns().length}}</span></div>
            <div class="run-attention-list">
              @for (run of blockedRuns(); track run.run_id) {
                <button type="button" class="run-attention-item" (click)="openBlockedRun(run)" [disabled]="!run.workflow_id" [attr.aria-label]="'Open ' + (run.workflow_id ?? 'unknown flow') + (run.step_id ? ', step ' + run.step_id : '') + ', run ' + run.status">
                  <span class="run-attention-flow">{{run.workflow_id ?? 'Unknown flow'}}</span>
                  <span class="run-attention-meta">{{run.step_id ?? run.status}} <i>·</i> {{run.error_code ?? run.status}}</span>
                </button>
              } @empty { <p class="run-attention-empty">No active or blocked workflow runs.</p> }
            </div>
          </section>
          <details class="node-list-details" open>
            <summary>Accessible step list <span>{{doc()?.steps?.length ?? 0}}</span></summary>
            <nav class="node-list" aria-label="Accessible step list">
              <ol>
                @for (step of doc()?.steps ?? []; track step.id; let index = $index) {
                  <li><button type="button" [class.active]="step.id === selectedStepId()" [attr.aria-pressed]="step.id === selectedStepId()" (click)="selectStep(step.id)"><span class="step-number" aria-hidden="true">{{stepNumber(index)}}</span><span>{{step.label || nodeKindLabel(step)}} <small>· {{step.id}}</small></span></button></li>
                }
              </ol>
            </nav>
          </details>
        </aside>

        <section class="diagram-workspace" aria-label="Workflow diagram workspace">
          @if (doc(); as current) {
            <div class="diagram-toolbar">
              <div class="flow-title"><strong>{{current.name}}</strong><span>{{current.id}}</span><button uiButton type="button" class="quiet-button" [disabled]="busy() || !snapshot() || snapshot()?.stale || dirty()" (click)="openFlowTest()">Test flow</button><button uiButton type="button" class="workflow-delete-button" [disabled]="busy() || !snapshot() || snapshot()?.stale" (click)="reviewWorkflowDeletion(deleteDialog)">Delete workflow</button></div>
              <div class="add-actions" aria-label="Add workflow node">
                <button uiButton class="add-step" type="button" (click)="addNode('action')">+ Action</button>
                <button uiButton class="add-step" type="button" (click)="addNode('verify')">+ Verify</button>
                <details #extraSteps class="more-steps" (keydown.escape)="extraSteps.open = false; extraSummary.focus()">
                  <summary #extraSummary>More types</summary>
                  <div class="more-step-options">
                    <button uiButton class="add-step" type="button" (click)="addNode('decision'); extraSteps.open = false; extraSummary.focus()">+ Decision</button>
                    <button uiButton class="add-step" type="button" (click)="addNode('choice'); extraSteps.open = false; extraSummary.focus()">+ Choice</button>
                    <button uiButton class="add-step" type="button" (click)="addNode('run_flow'); extraSteps.open = false; extraSummary.focus()">+ Run flow</button>
                  </div>
                </details>
              </div>
            </div>
            <button uiButton type="button" class="quiet-button diagram-toggle" [attr.aria-expanded]="showSmallDiagram()" aria-controls="workflow-canvas" (click)="showSmallDiagram.set(!showSmallDiagram())">{{showSmallDiagram() ? 'Hide diagram' : 'Show diagram'}}</button>
            <div id="workflow-canvas" class="canvas-scroll" [class.show-small-diagram]="showSmallDiagram()" aria-label="Flow canvas. Use the step list and details panel to edit connections with a keyboard.">
              <div class="canvas" [style.width.px]="canvasWidth()" [style.height.px]="canvasHeight()">
                <svg class="wires" [attr.width]="canvasWidth()" [attr.height]="canvasHeight()" [attr.viewBox]="'0 0 ' + canvasWidth() + ' ' + canvasHeight()" aria-hidden="true">
                  <defs><marker id="flow-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 z" /></marker></defs>
                  @for (edge of edges(); track edge.from + ':' + edge.to + ':' + (edge.label ?? '')) {
                    <path class="wire" [attr.d]="edgePath(edge.from, edge.to)" marker-end="url(#flow-arrow)" />
                    @if (edge.label) { <text class="wire-label" [attr.x]="edgeLabelX(edge.from, edge.to)" [attr.y]="edgeLabelY(edge.from, edge.to)">{{edge.label}}</text> }
                  }
                </svg>
                @for (node of canvasNodes(); track node.id; let index = $index) {
                  <button type="button" class="node-card" [class]="'node-card ' + node.kind" [class.selected]="node.selected" [style.left.px]="node.x" [style.top.px]="node.y" [attr.aria-pressed]="node.selected" [attr.aria-label]="node.title + ': ' + node.id" (pointerdown)="beginDrag($event, node.id)" (click)="selectStep(node.id)">
                    <span class="node-top"><span class="node-type">Step {{stepNumber(index)}} · {{nodeKindLabel(node)}}</span><span class="drag-hint" aria-hidden="true"><svg viewBox="0 0 16 16"><circle cx="5" cy="4" r="1"/><circle cx="11" cy="4" r="1"/><circle cx="5" cy="8" r="1"/><circle cx="11" cy="8" r="1"/><circle cx="5" cy="12" r="1"/><circle cx="11" cy="12" r="1"/></svg></span></span>
                    <strong>{{node.title}}</strong>
                    <span class="node-summary">{{nodeSummary(node.id)}}</span>
                    @if (node.action === 'decision') { <span class="decision-mark" aria-hidden="true">?</span> }
                  </button>
                }
                @if (!current.steps.length) { <div class="canvas-empty"><b>This flow is empty.</b><span>Add a node to start building its path.</span></div> }
              </div>
            </div>
            <div class="canvas-foot"><span><i class="course-key" aria-hidden="true"></i> Workflow path <span class="canvas-hint">· every step also appears in the list</span></span><b>{{current.steps.length}} {{current.steps.length === 1 ? 'step' : 'steps'}} · {{edges().length}} {{edges().length === 1 ? 'connection' : 'connections'}}</b></div>
          } @else {
            <div class="no-flow"><span class="no-flow-mark" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M6 18 18 6M8 6h10v10" /></svg></span><h2>Choose a flow to begin.</h2><p>Project workflows appear in the left rail. New diagrams save as individual JSON drafts.</p><button uiButton class="primary-button" type="button" (click)="newFlow()">Create a flow</button></div>
          }
        </section>

        <aside #issueInspector class="inspector" tabindex="-1" aria-label="Workflow details">
          @if (doc(); as current) {
            <div class="inspector-head"><span>DETAILS</span><span class="inspect-id">{{selectedStepId() || 'FLOW'}}</span></div>
            <div class="inspector-scroll">
              @for(issue of selectedStepIssues();track $index){
                <p class="inspector-issue"><strong>{{fieldLabel(issue) || 'Step'}}</strong> {{issue.message}}</p>
              }
              <section class="flow-settings">
                <h2>Workflow</h2>
                <label>Flow name<input type="text" [value]="current.name" (input)="setWorkflowField('name', inputValue($event))"></label>
                <details class="settings-details"><summary>Inputs and outputs <span>String values</span></summary>
                  <div class="settings-block"><h3>Run context</h3>
                    <label>Start screen<select (change)="setOptionalWorkflowField('start_screen', inputValue($event))"><option value="" [selected]="!current.start_screen">None</option>@if(current.start_screen && !knownScreen(current.start_screen)){<option [value]="current.start_screen" selected>{{current.start_screen}} · unavailable</option>}@for(screen of knowledgeScreens();track screen.id){<option [value]="screen.id" [selected]="screen.id===screenKey(current.start_screen)">{{screen.label}}</option>}</select></label>
                    <label>End screen<select (change)="setOptionalWorkflowField('end_screen', inputValue($event))"><option value="" [selected]="!current.end_screen">None</option>@if(current.end_screen && !knownScreen(current.end_screen)){<option [value]="current.end_screen" selected>{{current.end_screen}} · unavailable</option>}@for(screen of knowledgeScreens();track screen.id){<option [value]="screen.id" [selected]="screen.id===screenKey(current.end_screen)">{{screen.label}}</option>}</select></label>
                    @if (current.control_flow) { <label>First step<select [value]="current.control_flow.start" (change)="setControlFlowStart(inputValue($event))">@for(step of current.steps; track step.id){<option [value]="step.id">{{step.label || step.id}}</option>}</select><small>Explicit graph start. Every branch must remain reachable.</small></label> }
                    @else { <p class="quiet-help">Sequential flows start at the first listed step. Add a decision/explicit branch to enable a graph start selector.</p> }
                    <label>Required role ID<input type="text" [value]="current.requires?.role ?? ''" (input)="setRequirement('role', inputValue($event))" placeholder="Optional role ID"></label>
                    <label>Allowed environments<input type="text" [value]="(current.requires?.environment ?? []).join(', ')" (input)="setEnvironments(inputValue($event))" placeholder="local, staging"><small>Comma-separated. Leave blank to allow any environment.</small></label>
                    <h3>Environment variable names</h3>
                    @for (item of environmentVariables(); track item.name) { <div class="mapping-row"><label>{{item.name}}<small>From process environment · {{item.value.from_env}}</small></label><button class="remove-small" type="button" (click)="removeEnvironmentVariable(item.name)" [attr.aria-label]="'Remove environment variable ' + item.name"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="m2 2 8 8M10 2 2 10"/></svg></button></div> }
                    <div class="inline-add env-add"><input aria-label="Workflow variable name" placeholder="USERNAME" [value]="envVariableNameDraft()" (input)="envVariableNameDraft.set(inputValue($event))"><input aria-label="Process environment variable" placeholder="APP_USER" [value]="envNameDraft()" (input)="envNameDraft.set(inputValue($event))"><button type="button" (click)="addEnvironmentVariable()">Add env variable</button></div>
                  </div>
                  <div class="settings-block"><h3>Inputs</h3>
                    @for (item of flowInputs(); track item.name) { <div class="mapping-row"><label>{{item.name}}<small>{{item.value.required ? 'Required' : 'Optional'} · string</small></label><button class="remove-small" type="button" (click)="removeFlowInput(item.name)" [attr.aria-label]="'Remove input ' + item.name"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="m2 2 8 8M10 2 2 10"/></svg></button></div> }
                    @if (!flowInputs().length) { <p class="quiet-help">No inputs. Add one when a flow should accept a value from the agent or another flow.</p> }
                    <div class="inline-add"><input aria-label="New input name" placeholder="e.g. invoiceId" [value]="inputNameDraft()" (input)="inputNameDraft.set(inputValue($event))"><select aria-label="Input requirement" [value]="inputRequiredDraft()" (change)="inputRequiredDraft.set(inputValue($event))"><option value="required">Required</option><option value="optional">Optional</option></select><button type="button" (click)="addFlowInput()" aria-label="Add input">Add</button></div>
                  </div>
                  <div class="settings-block"><h3>Outputs</h3>
                    @for (item of flowOutputs(); track item.name) { <div class="output-row"><label>{{item.name}}<small>String</small></label><select (change)="setFlowOutput(item.name, inputValue($event))" [attr.aria-label]="'Source variable for ' + item.name">@for (name of flowVariables(); track name) { <option [value]="name" [selected]="name === item.value.from_variable">{{name}}</option> }</select><button class="remove-small" type="button" (click)="removeFlowOutput(item.name)" [attr.aria-label]="'Remove output ' + item.name"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="m2 2 8 8M10 2 2 10"/></svg></button></div> }
                    @if (!flowOutputs().length) { <p class="quiet-help">No outputs.</p> }
                    <div class="inline-add"><input aria-label="New output name" placeholder="e.g. invoiceId" [value]="outputNameDraft()" (input)="outputNameDraft.set(inputValue($event))"><select aria-label="Output source variable" (change)="flowOutputVariableDraft.set(inputValue($event))"><option value="" [selected]="!flowOutputVariableDraft()">Choose variable</option>@for (name of flowVariables(); track name) { <option [value]="name" [selected]="name === flowOutputVariableDraft()">{{name}}</option> }</select><button type="button" (click)="addFlowOutput()" aria-label="Add output">Add</button></div>
                  </div>
                  <div class="settings-block"><h3>Flow variables</h3><p class="quiet-help">Flow variables hold inputs and captured values. Their values are not added to the diagram layout.</p><div class="inline-add"><input aria-label="New variable name" placeholder="e.g. invoiceId" [value]="variableNameDraft()" (input)="variableNameDraft.set(inputValue($event))"><button type="button" (click)="addFlowVariable()">Add variable</button></div><div class="variable-chips">@for (name of flowVariables(); track name) { <span>{{name}} <i>string</i></span> }</div></div>
                  <div class="settings-block"><h3>Preconditions</h3><p class="quiet-help">Checks run before the first action. A failed check stops the workflow.</p>
                    @for (check of preconditions(); track $index) { <div class="precondition-card"><div class="precondition-head"><b>Check {{ $index + 1 }}</b><button class="remove-small" type="button" (click)="removePrecondition($index)" [attr.aria-label]="'Remove precondition ' + ($index + 1)"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="m2 2 8 8M10 2 2 10"/></svg></button></div>
                      <label>Condition<select [value]="check.condition" (change)="changePreconditionCondition($index, inputValue($event))"><option value="visible">Visible</option><option value="hidden">Hidden</option><option value="enabled">Enabled</option><option value="present">Present</option><option value="text">Text contains / matches</option><option value="value">Value contains / matches</option><option value="url_matches">URL contains</option><option value="count">Element count</option></select></label>
                      @if (check.condition !== 'url_matches') { <label>Target kind<select [value]="check.target?.by ? 'locator' : 'screen'" (change)="changePreconditionTargetMode($index, inputValue($event))"><option value="locator">Accessible locator</option><option value="screen">Screen element</option></select></label>
                        @if (check.target && !check.target.by) { <label>Knowledge screen<select (change)="setPreconditionTarget($index, 'screen', inputValue($event))"><option value="" [selected]="!check.target?.screen">Choose a screen</option>@if(check.target?.screen && !knownScreen(check.target.screen)){<option [value]="check.target.screen" selected>{{check.target.screen}} · unavailable</option>}@for(screen of knowledgeScreens();track screen.id){<option [value]="screen.id" [selected]="screen.id===screenKey(check.target?.screen)">{{screen.label}}</option>}</select></label><label>Screen control<select (change)="setPreconditionTarget($index, 'element', inputValue($event))" [disabled]="!knownScreen(check.target?.screen)"><option value="" [selected]="!check.target?.element">Choose a control</option>@if(check.target?.element && !knownElement(check.target?.screen, check.target.element)){<option [value]="check.target.element" selected>{{check.target.element}} · unavailable</option>}@for(item of knownScreen(check.target?.screen)?.elements ?? [];track item.id){<option [value]="item.id" [selected]="item.id===check.target?.element">{{item.label}} · {{item.id}}</option>}</select></label> }
                        @else { <label>Find by<select [value]="check.target?.by ?? 'test_id'" (change)="changePreconditionLocator($index, inputValue($event))"><option value="role">Role</option><option value="label">Label</option><option value="placeholder">Placeholder</option><option value="test_id">Test ID</option><option value="text">Text</option><option value="css">CSS selector</option></select></label>@if (check.target?.by === 'role') { <label>Role<input [value]="check.target.role" (input)="setPreconditionTarget($index, 'role', inputValue($event))"></label><label>Name<input [value]="check.target.name ?? ''" (input)="setPreconditionTarget($index, 'name', inputValue($event))"></label> } @else { <label>Target value<input [value]="check.target?.value ?? ''" (input)="setPreconditionTarget($index, 'value', inputValue($event))"></label> } }
                      }
                      @if (['text', 'value', 'url_matches', 'count'].includes(check.condition)) { <label>Expected {{check.condition === 'count' ? 'count' : 'value'}}<input [type]="check.condition === 'count' ? 'number' : 'text'" [value]="check.expected" (input)="setPreconditionField($index, 'expected', check.condition === 'count' ? numberValue($event) : inputValue($event))"></label> }
                      @if (check.condition === 'text' || check.condition === 'value') { <label>Match<select [value]="check.match ?? 'contains'" (change)="setPreconditionField($index, 'match', inputValue($event))"><option value="contains">Contains</option><option value="exact">Exactly</option></select></label> }
                    </div> }
                    <button class="add-precondition" type="button" (click)="addPrecondition()">+ Add precondition</button>
                  </div>
                  <div class="settings-block"><h3>On failure</h3><p class="quiet-help">Failure stops the flow. Capture evidence to help diagnose the failed step; no automatic recovery is performed.</p>
                    <label class="capture-option"><input type="checkbox" [checked]="failureCaptureEnabled('snapshot')" (change)="toggleFailureCapture('snapshot', checked($event))">Compact page snapshot</label>
                    <label class="capture-option"><input type="checkbox" [checked]="failureCaptureEnabled('screenshot')" (change)="toggleFailureCapture('screenshot', checked($event))">Screenshot</label>
                    <label class="capture-option"><input type="checkbox" [checked]="failureCaptureEnabled('console_errors')" (change)="toggleFailureCapture('console_errors', checked($event))">Console errors</label>
                    <label class="stop-option"><input type="checkbox" checked disabled>Stop after failure <small>Required</small></label>
                  </div>
                </details>
              </section>

              @if (selectedStep(); as step) {
                <section class="step-settings">
                  <div class="step-heading"><span class="type-pill" [class]="'type-pill ' + nodeKind(step)">{{nodeKindLabel(step)}}</span><button class="delete-step" type="button" (click)="removeStep(step.id)" aria-label="Remove this step">Remove</button></div>
                  <label>Step label<input type="text" maxlength="120" [value]="step.label ?? ''" (input)="setStepField(step.id, 'label', inputValue($event))" placeholder="Optional label"></label>
                <label>Stable step ID<input type="text" [value]="step.id" readonly><small>References use this ID. It stays fixed.</small></label>
                <label>Timeout (ms)<input type="number" min="1" [max]="maxActionTimeoutMs" [value]="step.timeout_ms ?? ''" (input)="setOptionalNumberField(step.id, 'timeout_ms', inputValue($event))" [placeholder]="defaultActionTimeoutMs.toString()"><small>Use milliseconds (120,000 = 2 minutes). Leave blank for the 30-second default. A flow run has a 5-minute budget.</small></label>

                  @if (nodeKind(step) === 'action') {
                    <label>Action<select [value]="step.action" (change)="changeAction(step.id, inputValue($event))"><option value="navigate">Navigate</option><option value="click">Click</option><option value="fill">Fill</option><option value="type">Type</option><option value="press">Press</option><option value="select">Select</option><option value="scroll">Scroll</option><option value="wait">Wait</option></select></label>
                    @if (step.action === 'navigate') { <label>Path<input type="text" [value]="step.path" (input)="setStepField(step.id, 'path', inputValue($event))" placeholder="/invoices"></label> }
                    @if (step.action === 'click' || step.action === 'fill' || step.action === 'type' || step.action === 'press' || step.action === 'select' || step.action === 'wait') { <ng-container *ngTemplateOutlet="targetEditor; context: {$implicit: step}"></ng-container> }
                    @if (step.action === 'fill' || step.action === 'type' || step.action === 'select') { <label>{{step.action === 'select' ? 'Option' : 'Value'}}<textarea rows="3" [value]="step.value" (input)="setStepField(step.id, 'value', inputValue($event))"></textarea></label> }
                    @if (step.action === 'press') { <label>Key<input type="text" [value]="step.key" (input)="setStepField(step.id, 'key', inputValue($event))" placeholder="Enter"></label> }
                    @if (step.action === 'scroll') { <label>Direction<select [value]="step.direction" (change)="setStepField(step.id, 'direction', inputValue($event))"><option value="down">Down</option><option value="up">Up</option></select></label><label>Amount<input type="number" min="1" max="3000" [value]="step.amount ?? 500" (input)="setStepField(step.id, 'amount', numberValue($event))"></label> }
                    @if (step.action === 'wait') { <label>Wait condition<select [value]="step.condition" (change)="setStepField(step.id, 'condition', inputValue($event))"><option value="visible">Visible</option><option value="hidden">Hidden</option><option value="attached">Attached</option><option value="detached">Detached</option><option value="enabled">Enabled</option><option value="url">URL contains</option></select></label><label>Maximum attempts<input type="number" min="2" max="3" [value]="step.max_attempts ?? 2" (input)="setStepField(step.id, 'max_attempts', numberValue($event))"></label> }
                    <ng-container *ngTemplateOutlet="connectionEditor; context: {$implicit: step}"></ng-container>
                  }

                  @if (nodeKind(step) === 'verify') {
                    <label>Condition<select [value]="step.condition" (change)="changeVerifyCondition(step.id, inputValue($event))"><option value="visible">Visible</option><option value="hidden">Hidden</option><option value="enabled">Enabled</option><option value="present">Present</option><option value="text">Text contains / matches</option><option value="value">Value contains / matches</option><option value="url_matches">URL contains</option><option value="count">Element count</option></select></label>
                    @if (step.condition !== 'url_matches') { <ng-container *ngTemplateOutlet="targetEditor; context: {$implicit: step}"></ng-container> }
                    @if (step.condition === 'text' || step.condition === 'value' || step.condition === 'url_matches' || step.condition === 'count') { <label>Expected {{step.condition === 'count' ? 'count' : 'value'}}<input [type]="step.condition === 'count' ? 'number' : 'text'" [value]="step.expected" (input)="setStepField(step.id, 'expected', step.condition === 'count' ? numberValue($event) : inputValue($event))"></label> }
                    @if (step.condition === 'text' || step.condition === 'value') { <label>Match<select [value]="step.match ?? 'contains'" (change)="setStepField(step.id, 'match', inputValue($event))"><option value="contains">Contains</option><option value="exact">Exactly</option></select></label><label>Capture result as<input type="text" [value]="step.capture_as ?? ''" (input)="setCaptureVariable(step.id, inputValue($event))" placeholder="Optional flow variable"><small>Capturing stores the observed text without showing it in the step report.</small></label> }
                    <ng-container *ngTemplateOutlet="connectionEditor; context: {$implicit: step}"></ng-container>
                  }

                  @if (nodeKind(step) === 'decision') {
                    <label>Variable<select (change)="setStepField(step.id, 'variable', inputValue($event))"><option value="" [selected]="!step.variable">Choose a workflow variable</option>@for (name of allVariables(); track name) { <option [value]="name" [selected]="name === step.variable">{{name}}</option> }</select></label>
                    <label>Check<select [value]="step.operator" (change)="changeDecisionOperator(step.id, inputValue($event))"><option value="present">Has a value</option><option value="equals">Equals</option></select></label>
                    @if (step.operator === 'equals') { <label>Value<input type="text" [value]="step.value ?? ''" (input)="setStepField(step.id, 'value', inputValue($event))"></label> }
                    <label>Yes, go to<select (change)="setStepField(step.id, 'on_true', inputValue($event))">@for (candidate of doc()?.steps ?? []; track candidate.id) { <option [value]="candidate.id" [selected]="candidate.id === step.on_true">{{candidate.label || candidate.id}}</option> }</select></label>
                    <label>No, go to<select (change)="setStepField(step.id, 'on_false', inputValue($event))">@for (candidate of doc()?.steps ?? []; track candidate.id) { <option [value]="candidate.id" [selected]="candidate.id === step.on_false">{{candidate.label || candidate.id}}</option> }</select></label>
                  }

                  @if (nodeKind(step) === 'action' && step.action === 'select') {
                    <div class="choice-prompt"><b>Recorded fixed selection</b><span>Convert this node in place to a read-only branch check. The selected option becomes a matcher, not a replayed action.</span><button type="button" (click)="convertSelectToChoice(step.id)">Replace with choice branches</button></div>
                  }

                  @if (nodeKind(step) === 'choice') {
                    <p class="choice-safety">Read-only: this checks the current selection and never changes it. For another path, save this draft, restore the validated checkpoint manually in the approved test tab, and record that suffix as a separate reusable flow. Connect it below; the shared prefix stays once.</p>
                    <ng-container *ngTemplateOutlet="targetEditor; context: {$implicit: step}"></ng-container>
                    <section class="choice-inventory" aria-label="Current choice inventory">
                      @if(choiceInventory(); as inventory){
                        <div class="inventory-heading"><b>Live options · {{inventory.screen.route}}</b><span>Tab {{inventory.tabId}} · revision {{inventory.revision}}</span></div>
                        @if(!choiceControlFor(step)){<label>Use observed control<select [value]="''" (change)="applyObservedChoiceControl(step.id, inputValue($event))"><option value="">Choose a finite control from this exact tab</option>@for(control of observedChoiceControls();track control.id){<option [value]="control.id">{{control.label}} · {{control.type}}</option>}</select></label>}
                        @if(choiceControlFor(step); as control){
                          <div class="inventory-heading"><span>{{control.label}} · {{control.type}}</span><span>{{control.options_complete?'complete':'partial'}}{{control.locator_review_required?' · locator needs review':''}}</span></div>
                          @if(!control.enabled||control.locator_review_required||!control.options_complete){<p class="coverage-warning">This inventory is disabled, ambiguous, or incomplete. You can inspect it, but don't publish until you have a complete, uniquely mapped control.</p>}
                          @for(option of control.options ?? [];track option.id){<div class="observed-option" [class.disabled-option]="option.disabled||option.locator_review_required"><span class="observed-name"><b>{{option.label}}</b><small>{{choiceOptionStatus(step,control,option)}} · {{option.selected?'currently selected':'not selected'}}{{option.disabled?' · disabled':''}}</small></span><code>{{option.value ?? option.match_target?.value ?? 'no stable matcher'}}</code><button type="button" (click)="addObservedChoiceBranch(step.id,control,option)" [disabled]="!canAddObservedChoiceBranch(step,control,option)">{{choiceBranchForOption(step,control,option)?'Covered':'Add branch'}}</button></div>}
                          <p class="coverage-summary">Coverage: {{choiceCoverage(step,control)}}</p>
                        }
                      } @else { <p class="quiet-help">No current inventory. Open <a class="text-link" href="#discovery" (click)="navigate('discovery', $event)">Screen discovery</a> and scan the current screen on the same authorized test tab. Inventory clears when the tab, origin, or page revision changes.</p> }
                    </section>
                    <div class="choice-branches"><div class="branch-heading"><h3>Choice branches</h3><span>{{choiceBranches(step).length}}</span></div>
                      @for (branch of choiceBranches(step); track branch.id) {
                        <div class="branch-card">
                          <label>Branch annotation<input type="text" maxlength="120" [value]="branch.label" (input)="setBranchField(step.id, branch.id, 'label', inputValue($event))"><small>Human-readable context only; it is never used to match the page.</small></label>
                          <label>Stable branch ID<input type="text" [value]="branch.id" readonly></label>
                          <label>Match with<select [value]="branch.match?.value !== undefined ? 'value' : 'target'" (change)="changeBranchMatchMode(step.id, branch.id, inputValue($event))"><option value="value">Stable option value</option><option value="target">Option test ID / CSS</option></select></label>
                          @if (branch.match?.value !== undefined) { <label>Option value<input type="text" maxlength="80" [value]="branch.match.value" (input)="setBranchMatcherValue(step.id, branch.id, inputValue($event))"><small>Use the observed stable value, never the visible option label.</small></label> }
                          @else { <label>Option locator type<select [value]="branch.match?.target?.by ?? 'test_id'" (change)="setBranchTargetMode(step.id, branch.id, inputValue($event))"><option value="test_id">Test ID</option><option value="css">CSS selector</option></select></label><label>Stable option locator<input type="text" [value]="branch.match?.target?.value ?? ''" (input)="setBranchTargetValue(step.id, branch.id, inputValue($event))"><small>Must uniquely identify an enabled option inside this choice control.</small></label> }
                          <label>Continue to<select [value]="branch.next" (change)="setBranchNext(step.id, branch.id, inputValue($event))">@for (candidate of doc()?.steps ?? []; track candidate.id) { @if(candidate.id !== step.id) { <option [value]="candidate.id">{{candidate.label || candidate.id}}</option> } }</select></label>
                          <label class="checkpoint-confirm"><input type="checkbox" [checked]="checkpointConfirmed(step.id,branch.id)" (change)="setCheckpointConfirmed(step.id,branch.id,checked($event))" [disabled]="!branchSelectedInObservedControl(step,branch)">I manually restored this validated checkpoint in the shown test tab.</label>
                          <button class="add-branch" type="button" (click)="requestBranchSuffix(step,branch,choiceInventory())" [disabled]="dirty()||!checkpointConfirmed(step.id,branch.id)||!branchSelectedInObservedControl(step,branch)">Record this branch suffix on the same tab</button>
                          <small class="suffix-help">Only your future gestures are recorded. The shared prefix is not replayed; the shared continuation remains one step.</small>
                          <button class="remove-branch" type="button" (click)="removeChoiceBranch(step.id, branch.id)" [disabled]="choiceBranches(step).length <= 2">Remove branch</button>
                        </div>
                      }
                      <button class="add-branch" type="button" (click)="addChoiceBranch(step.id)">+ Add another option</button>
                    </div>
                    <div class="branch-card fallback-card"><label class="fallback-toggle"><input type="checkbox" [checked]="!!step.fallback" (change)="toggleChoiceFallback(step.id, checked($event))">Allow a reviewed fallback for an otherwise unrecorded option</label>
                      @if (step.fallback) { <label>Fallback annotation<input type="text" maxlength="120" [value]="step.fallback.label" (input)="setChoiceFallbackField(step.id, 'label', inputValue($event))"><small>Explicitly reviewed; does not make stale or disabled configured branches valid.</small></label><label>Continue to<select [value]="step.fallback.next" (change)="setChoiceFallbackField(step.id, 'next', inputValue($event))">@for (candidate of doc()?.steps ?? []; track candidate.id) { @if(candidate.id !== step.id) { <option [value]="candidate.id">{{candidate.label || candidate.id}}</option> } }</select></label> }
                    </div>
                  }

                  @if (nodeKind(step) === 'run_flow') {
                    <label>Reusable workflow<select (change)="changeSubflow(step.id, inputValue($event))"><option value="" [selected]="!childFlow(step.workflow_id)">Choose a flow</option>@for (flow of flows(); track flow.path) { @if (flow.path !== selectedPath()) { <option [value]="flow.doc.id" [selected]="flow.doc.id === step.workflow_id">{{flow.doc.name}}</option> } }</select></label>
                    @if (childFlow(step.workflow_id); as child) {
                      <div class="mapping-group"><h3>Input mapping <span>string</span></h3>
                        @for (item of childInputMappings(step, child); track item.name) { <div class="field-mapping"><label>{{item.name}}<small>{{item.required ? 'Required' : 'Optional'}} · string</small></label><select [value]="item.mapping.variable ? 'variable' : 'value'" (change)="setInputMappingMode(step.id, item.name, inputValue($event))"><option value="variable">From variable</option><option value="value">Fixed value</option></select>@if (item.mapping.variable) { <select (change)="setInputMapping(step.id, item.name, 'variable', inputValue($event))"><option value="" [selected]="!item.mapping.variable">Choose variable</option>@for (name of flowVariables(); track name) { <option [value]="name" [selected]="name === item.mapping.variable">{{name}}</option> }</select> } @else { <input type="text" [value]="item.mapping.value ?? ''" (input)="setInputMapping(step.id, item.name, 'value', inputValue($event))" placeholder="Value"> }</div> }
                        @if (!childInputMappings(step, child).length) { <p class="quiet-help">This flow has no declared inputs.</p> }
                      </div>
                      <div class="mapping-group"><h3>Output mapping <span>string</span></h3>
                        @for (item of childOutputMappings(step, child); track item.name) { <div class="field-mapping"><label>{{item.name}}<small>Returned value</small></label><select (change)="setOutputMapping(step.id, item.name, inputValue($event))"><option value="" [selected]="!item.variable">Choose flow variable</option>@for (name of flowVariables(); track name) { <option [value]="name" [selected]="name === item.variable">{{name}}</option> }</select></div> }
                        @if (!childOutputMappings(step, child).length) { <p class="quiet-help">This flow has no declared outputs.</p> }
                      </div>
                    }
                    <ng-container *ngTemplateOutlet="connectionEditor; context: {$implicit: step}"></ng-container>
                  }

                  @if (nodeKind(step) === 'unsupported') { <p class="unsupported-note">This step uses a type the diagram editor does not edit. It will be preserved in YAML. Use a newer editor to change it.</p> }
                </section>
              } @else { <p class="quiet-help select-help">Select a step to edit it. Connections can be changed here without dragging a wire.</p> }

              <ng-template #targetEditor let-step>
                <label>Target kind<select [value]="targetMode(step)" (change)="changeTargetMode(step.id, inputValue($event))"><option value="locator">Accessible locator</option><option value="screen">Screen element</option></select></label>
                @if (targetMode(step) === 'screen') { <label>Knowledge screen<select (change)="setScreenTarget(step.id, 'screen', inputValue($event))"><option value="" [selected]="!step.target?.screen">Choose a screen</option>@if(step.target?.screen && !knownScreen(step.target.screen)){<option [value]="step.target.screen" selected>{{step.target.screen}} · unavailable</option>}@for(screen of knowledgeScreens();track screen.id){<option [value]="screen.id" [selected]="screen.id===screenKey(step.target?.screen)">{{screen.label}}</option>}</select></label><label>Screen control<select (change)="setScreenTarget(step.id, 'element', inputValue($event))" [disabled]="!knownScreen(step.target?.screen)"><option value="" [selected]="!step.target?.element">Choose a control</option>@if(step.target?.element && !knownElement(step.target?.screen, step.target.element)){<option [value]="step.target.element" selected>{{step.target.element}} · unavailable</option>}@for(item of knownScreen(step.target?.screen)?.elements ?? [];track item.id){<option [value]="item.id" [selected]="item.id===step.target?.element">{{item.label}} · {{item.id}}</option>}</select></label> <small>Save reviewed discoveries to Project Knowledge to use them here.</small> }
                @else { <label>Find by<select [value]="step.target?.by ?? 'label'" (change)="changeLocator(step.id, inputValue($event))"><option value="role">Role</option><option value="label">Label</option><option value="placeholder">Placeholder</option><option value="test_id">Test ID</option><option value="text">Text</option><option value="css">CSS selector</option></select></label>
                  @if (step.target?.by === 'role') { <label>Role<input type="text" [value]="step.target?.role ?? ''" (input)="setLocatorField(step.id, 'role', inputValue($event))" placeholder="button"></label><label>Name<input type="text" [value]="step.target?.name ?? ''" (input)="setLocatorField(step.id, 'name', inputValue($event))" placeholder="Save invoice"></label> }
                  @else { <label>Target value<input type="text" [value]="step.target?.value ?? ''" (input)="setLocatorField(step.id, 'value', inputValue($event))" placeholder="Save invoice"></label> }
                  @if(step.locator_candidates?.length){<section class="locator-candidates" aria-label="Verified locator alternatives"><b>Verified locator alternatives</b><p>These options were ranked and checked against the exact control used during recording.</p>@for(candidate of step.locator_candidates;track $index;let ci=$index){<article><div><strong>{{ci===0?'Recommended':'Alternative '+(ci+1)}}</strong><span>{{candidate.description}}</span></div><div class="locator-candidate-actions"><button type="button" (click)="previewWorkflowLocator(candidate)" [disabled]="busy()">Preview highlight</button><button type="button" (click)="useWorkflowLocator(step.id,candidate)" [disabled]="busy()">Use this locator</button></div></article>}</section>}
                }
              </ng-template>
              <!-- Bind selectedness on dynamic options after their value is rendered. A select.value write can run before @for adds its options. -->
              <ng-template #connectionEditor let-step>
                @if (step.action !== 'decision' && step.action !== 'choice') { <label>Continue to<select (change)="setNext(step.id, inputValue($event))"><option value="" [selected]="!step.next">End flow</option>@for (candidate of doc()?.steps ?? []; track candidate.id) { @if (candidate.id !== step.id) { <option [value]="candidate.id" [selected]="candidate.id === step.next">{{candidate.label || candidate.id}}</option> } }</select></label> }
              </ng-template>
            </div>
          } @else { <div class="inspector-empty">Details appear here when a flow is selected.</div> }
        </aside>
      </div>

      @if (snapshot(); as state) { <details class="project-checks"><summary>Project validation <span>{{state.validation.valid ? 'Valid' : 'Needs attention'}}</span></summary><umb-draft-validation-summary [loading]="busy()" [error]="''" [validation]="state.validation" [sourceRevision]="state.source_revision" [draftRevision]="state.draft_revision" [configApply]="state.config_apply" [knowledgeApply]="state.knowledge_apply" [stale]="state.stale"></umb-draft-validation-summary></details> }
      </section>
      <section class="studio-page feature-page orienteering-feature" [hidden]="page() !== 'recording'" aria-labelledby="studio-page-title">
        <umb-flow-recording [projectId]="projectId" [workflowId]="doc()?.id ?? ''" [snapshot]="snapshot()" [disabled]="dirty()" [branchRequest]="branchCaptureRequest()" (updated)="onRecordedFlowSaved($event)" (testFlowRequested)="openRecordingFlowTest($event)"></umb-flow-recording>
      </section>
      @defer (when page() === 'test-flow') {
        <section class="studio-page feature-page orienteering-feature" [hidden]="page() !== 'test-flow'" aria-labelledby="studio-page-title">
          <umb-flow-test [projectId]="projectId" [active]="page() === 'test-flow'" [workflowId]="flowTestWorkflowId() || (doc()?.id ?? '')" [flows]="flows()" [sourceRevision]="snapshot()?.source_revision ?? ''" [draftRevision]="snapshot()?.draft_revision ?? null" [stale]="snapshot()?.stale ?? false" [dirty]="dirty()" [validationValid]="!!validation()?.valid"></umb-flow-test>
        </section>
      }
      @defer (when page() === 'sharing') {
        <section class="studio-page feature-page orienteering-feature" [hidden]="page() !== 'sharing'" aria-labelledby="studio-page-title">
          <umb-flow-sharing [projectId]="projectId" [workflowId]="doc()?.id ?? ''" [snapshot]="snapshot()" [layout]="points()" [dirty]="dirty()"
            [groupId]="exportGroupId()" [groups]="flowGroupState().data.groups" (imported)="onBundleImported($event)"></umb-flow-sharing>
        </section>
      }
      <section class="studio-page feature-page orienteering-feature" [hidden]="page() !== 'discovery'" aria-labelledby="studio-page-title">
        <umb-screen-discovery [projectId]="projectId" [snapshot]="snapshot()" [disabled]="dirty()" (updated)="onKnowledgeUpdated($event)" (currentChoices)="onCurrentChoices($event)"></umb-screen-discovery>
      </section>
      <section class="studio-page feature-page orienteering-feature" [hidden]="page() !== 'knowledge'" aria-labelledby="studio-page-title">
        <umb-knowledge-studio [projectId]="projectId" [snapshot]="snapshot()" [disabled]="dirty()" (updated)="onKnowledgeUpdated($event)"></umb-knowledge-studio>
      </section>
      @if (page() === 'helper-status') {
        <section class="studio-page feature-page orienteering-feature" aria-labelledby="studio-page-title">
          <umb-helper-status [projectId]="projectId"></umb-helper-status>
        </section>
      }
      <section class="studio-page feature-page orienteering-feature" [hidden]="page() !== 'runtime'" aria-labelledby="studio-page-title">
        <umb-runtime-configuration [projectId]="projectId" [disabled]="dirty()" (updated)="load()"></umb-runtime-configuration>
      </section>
      <section class="studio-page feature-page orienteering-feature" [hidden]="page() !== 'qa'" aria-labelledby="studio-page-title">
        <umb-qa-configuration [projectId]="projectId" [disabled]="dirty()" (updated)="load()"></umb-qa-configuration>
      </section>
      @if (page() === 'learnings') {
        <section class="studio-page feature-page orienteering-feature" aria-labelledby="studio-page-title">
          <umb-learnings [projectId]="projectId"></umb-learnings>
        </section>
      }
      @defer (when page() === 'dev-history') {
        <section class="studio-page feature-page orienteering-feature" [hidden]="page() !== 'dev-history'" aria-labelledby="studio-page-title">
          <umb-dev-history [projectId]="projectId"></umb-dev-history>
        </section>
      }
      @defer (when page() === 'qa-history') {
        <section class="studio-page feature-page orienteering-feature" [hidden]="page() !== 'qa-history'" aria-labelledby="studio-page-title">
          <umb-qa-history [projectId]="projectId"></umb-qa-history>
        </section>
      }
      <section class="studio-page feature-page orienteering-feature coordination-page" [hidden]="page() !== 'coordination'" aria-labelledby="studio-page-title">
        <div class="coordination-strip"><strong>Project local</strong><span>{{projectId}}</span><span>Rule changes require restart. Current leases are not reset.</span></div>
        <div class="coordination-grid">
          <umb-coordination-configuration [projectId]="projectId" [disabled]="dirty()" (updated)="load()"></umb-coordination-configuration>
          <umb-coordination-leases [projectId]="projectId" [active]="page() === 'coordination'"></umb-coordination-leases>
        </div>
      </section>
      @if (instanceMode) {
      <section class="studio-page feature-page orienteering-feature" [hidden]="page() !== 'instance'" aria-labelledby="studio-page-title">
        <umb-instance-configuration [active]="page() === 'instance'" [disabled]="dirty()"></umb-instance-configuration>
      </section>
      }
      @if (page() === 'tools' && desktopAvailable()) {
        <section class="studio-page feature-page orienteering-feature" aria-labelledby="studio-page-title">
          <umb-desktop-tools [projectId]="projectId"></umb-desktop-tools>
        </section>
      }
    </section>
  `,
  styles: [`
    .flow-issue-panel{margin-bottom:12px;padding:12px 14px;border:1px solid var(--studio-line);border-radius:var(--studio-radius);background:var(--studio-surface);color:var(--studio-ink)}
    .flow-issue-panel header,.flow-issue-panel li{display:flex;justify-content:space-between;align-items:baseline;gap:8px 16px;flex-wrap:wrap}
    .flow-issue-panel h2{margin:0;color:var(--studio-danger);font-size:15px}
    .flow-issue-panel header span,.flow-issue-panel small,.issue-field{color:var(--studio-muted);font-size:12px}
    .flow-issue-panel p{margin:4px 0;color:var(--studio-muted);font-size:12px;line-height:1.5}
    .flow-issue-panel ul{margin:8px 0 0;padding:0;list-style:none}
    .flow-issue-panel li{padding:8px 0;border-top:1px solid var(--studio-line);font-size:13px;overflow-wrap:anywhere}
    .flow-issue-panel li>div{min-width:0;flex:1 1 220px}
    .flow-issue-panel code{font-size:11px;color:var(--studio-muted);margin-inline-end:10px}
    .inspector-issue{margin:0 0 8px;padding:8px;border-radius:5px;background:var(--studio-subtle);color:var(--studio-danger);font-size:12px;overflow-wrap:anywhere}
    .inspector-issue strong{display:block;text-transform:capitalize}
    .inspector:focus-visible{outline:2px solid var(--studio-course);outline-offset:2px}

    :host{display:block;width:100%;color:var(--studio-ink);font-family:var(--studio-font)}*{box-sizing:border-box}button,input,select,textarea{font:inherit}button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible,summary:focus-visible{outline:3px solid #f2b185;outline-offset:2px}
    .studio{display:flex;flex-direction:column;gap:12px;padding:0 0 20px}.workbench-head{min-height:83px;display:flex;align-items:center;justify-content:space-between;gap:18px;border-bottom:1px solid #2a3c48;padding:4px 0 14px}.heading-line{display:flex;align-items:center;gap:11px}.heading h1{margin:0;color:#f2f1e9;font-size:27px;font-weight:560;letter-spacing:-.03em}.heading p{margin:5px 0 0;color:#9fb1b5;font-size:11px}.heading p span{color:#f1a576;margin:0 4px}.local-badge{display:inline-flex;align-items:center;gap:6px;color:#a7e5c5;font-size:9px;font-weight:700;letter-spacing:.13em}.local-badge i{width:6px;height:6px;border-radius:50%;background:#74d0a8}.head-actions{display:flex;align-items:center;gap:8px}.save-state{color:#aebdc0;font-size:10px;min-width:95px}.save-state.dirty{color:#f5bd93}.quiet-button,.primary-button,.publish-button,.add-step{border-radius:5px;min-height:34px;padding:0 12px;font-size:11px;font-weight:650;cursor:pointer}.quiet-button{border:1px solid #425660;background:#142430;color:#d7e0df}.quiet-button:hover{background:#1b303b}.primary-button{border:1px solid #f0a172;background:#f0a172;color:#17252c}.primary-button:hover:not(:disabled){background:#ffc092}.publish-button{border:1px solid #3a6554;background:#26483d;color:#d6f2e3}.publish-button:disabled,.quiet-button:disabled,.primary-button:disabled{opacity:.5;cursor:not-allowed}.banner{padding:9px 12px;border-radius:5px;font-size:11px}.error-banner{border:1px solid #7b4f4b;background:#33292c;color:#ffc0b4}.notice-banner{border:1px solid #435e56;background:#20362f;color:#c4ead5}
    .workbench{display:grid;grid-template-columns:190px minmax(360px,1fr) 304px;min-height:660px;height:min(76vh,840px);border:1px solid #2d414b;border-radius:7px;background:#12212b;overflow:hidden}.flow-rail{display:flex;flex-direction:column;min-height:0;border-right:1px solid #2c3e48;background:#111f29}.rail-heading{height:45px;display:flex;align-items:center;justify-content:space-between;padding:0 12px 0 15px;color:#91a4aa;font-size:9px;font-weight:750;letter-spacing:.14em}.new-flow{width:25px;height:25px;border:1px solid #465c65;border-radius:4px;background:#192b35;color:#e9a376;font-size:17px;line-height:1;cursor:pointer}.new-flow:hover{border-color:#e9a376;background:#223741}.flow-list{display:grid;align-content:start;gap:2px;padding:0 6px;max-height:38%;overflow:auto}.flow-link{display:flex;align-items:center;gap:9px;width:100%;min-height:51px;padding:7px 8px;border:1px solid transparent;border-radius:5px;text-align:left;color:#c8d3d3;background:transparent;cursor:pointer}.flow-link:hover{background:#192c36}.flow-link.active{border-color:#435960;background:#1b303a;color:#f1f1e9}.flow-icon{width:25px;height:25px;display:grid;place-items:center;flex:none;border-radius:5px;background:#273c44;color:#f0a172;font-size:10px;font-weight:750}.flow-copy{min-width:0;display:grid;gap:3px}.flow-copy b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10px;font-weight:650}.flow-copy small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#91a5a9;font-size:9px}.draft-dot{width:6px;height:6px;flex:none;border-radius:50%;background:#f0a172}.rail-empty{padding:10px;color:#a4b4b7;font-size:10px;line-height:1.6}.node-list-details{margin-top:10px;border-top:1px solid #293d47;padding:10px 0 0}.node-list-details summary{display:flex;justify-content:space-between;padding:0 14px;color:#c7d2d2;font-size:10px;font-weight:650;list-style:none;cursor:pointer}.node-list-details summary::-webkit-details-marker{display:none}.node-list-details summary span{color:#91a5a9;font-variant-numeric:tabular-nums}.node-list{display:grid;gap:1px;padding:8px 6px 0;max-height:190px;overflow:auto}.node-list button{display:flex;align-items:center;gap:7px;width:100%;min-height:28px;padding:4px 7px;border:0;border-radius:4px;background:transparent;color:#abbabd;text-align:left;font-size:9px;cursor:pointer}.node-list button:hover,.node-list button.active{background:#20343e;color:#f5f1e8}.node-list button span:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.node-list-kind{flex:none;color:#e7a77d;font-size:8px;font-weight:700;letter-spacing:.04em;text-transform:uppercase}
    .diagram-workspace{display:flex;flex-direction:column;min-width:0;min-height:0;background:#14242e}.diagram-toolbar{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:53px;padding:8px 13px;border-bottom:1px solid #2e414a;background:#152630}.flow-title{display:grid;gap:3px;min-width:100px}.flow-title strong{font-size:12px;font-weight:650;color:#f2f1e9}.flow-title span{font-size:9px;color:#94a7ab}.add-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:5px}.add-step{min-height:28px;padding:0 8px;border:1px solid #3b5059;background:#1a2e38;color:#ccd7d6;font-size:9px}.add-step:hover{border-color:#e9a376;color:#ffd0aa}.canvas-scroll{flex:1;min-height:0;overflow:auto;background-color:#162731;background-image:radial-gradient(#3d4e55 .65px,transparent .65px);background-size:19px 19px;scrollbar-color:#40535c #14242e}.canvas{position:relative;min-width:100%;min-height:100%;}.wires{position:absolute;inset:0;overflow:visible;pointer-events:none}.wire{fill:none;stroke:#789096;stroke-width:1.6;opacity:.84}.wires marker path{fill:#91a7ac}.wire-label{fill:#f0b28b;font-family:inherit;font-size:10px;font-weight:650}.node-card{position:absolute;z-index:1;width:232px;min-height:106px;padding:11px 12px 12px;border:1px solid #455b64;border-radius:6px;background:#20343e;color:#edf2ec;text-align:left;box-shadow:0 7px 20px rgba(3,10,16,.22);cursor:grab;touch-action:none;transition:border-color .16s,box-shadow .16s,background .16s}.node-card:hover{border-color:#d0916c;background:#263d47}.node-card.selected{border-color:#f0a172;box-shadow:0 0 0 2px rgba(240,161,114,.14),0 8px 22px rgba(3,10,16,.3)}.node-card:active{cursor:grabbing}.node-card.decision{border-color:#a47a4c;background:#302f2b}.node-card.run_flow{border-color:#537e74;background:#203b38}.node-card.verify{border-color:#5d7890;background:#233645}.node-top{display:flex;align-items:center;justify-content:space-between;margin-bottom:9px}.node-type{font-size:8px;font-weight:750;letter-spacing:.12em;color:#e6a77d;text-transform:uppercase}.decision .node-type{color:#f1c887}.run_flow .node-type{color:#a9dfc8}.verify .node-type{color:#b6d4e7}.drag-hint{color:#81969b;font-size:13px}.node-card strong{display:block;padding-right:14px;color:#f0f1e9;font-size:11px;font-weight:650}.node-summary{display:block;overflow:hidden;margin-top:6px;color:#aebdc0;font-size:9px;line-height:1.4;text-overflow:ellipsis;white-space:nowrap}.decision-mark{position:absolute;right:11px;bottom:10px;display:grid;place-items:center;width:20px;height:20px;border:1px solid #b68c55;border-radius:3px;transform:rotate(45deg);color:#f0cc8d;font-size:10px}.canvas-empty{position:absolute;left:50%;top:45%;display:grid;gap:8px;transform:translate(-50%,-50%);color:#d4deda;text-align:center;font-size:12px}.canvas-empty span{color:#9fb0b3;font-size:10px}.canvas-foot{height:28px;display:flex;align-items:center;justify-content:space-between;padding:0 12px;border-top:1px solid #2b404a;color:#91a5a9;font-size:9px}.canvas-foot i{padding:0 4px;color:#e9a376}.no-flow{display:grid;align-content:center;justify-items:center;gap:10px;height:100%;padding:30px;text-align:center}.no-flow-mark{display:grid;place-items:center;width:38px;height:38px;border:1px solid #715d4d;border-radius:9px;color:#efa576;font-size:20px}.no-flow h2{margin:7px 0 0;color:#f2f1e9;font-size:20px;font-weight:550;letter-spacing:-.02em}.no-flow p{max-width:320px;margin:0;color:#aebdc0;font-size:11px;line-height:1.6}
    .inspector{display:flex;flex-direction:column;min-width:0;min-height:0;border-left:1px solid #2c3e48;background:#14232d}.inspector-head{height:45px;display:flex;align-items:center;justify-content:space-between;padding:0 14px;border-bottom:1px solid #2d414b;color:#9baeb1;font-size:9px;font-weight:750;letter-spacing:.14em}.inspect-id{max-width:155px;overflow:hidden;color:#e2a57c;font-size:9px;letter-spacing:.02em;text-overflow:ellipsis;white-space:nowrap}.inspector-scroll{min-height:0;overflow:auto;padding:13px 14px 18px;scrollbar-color:#435660 #14232d}.flow-settings h2,.step-settings h2{margin:0 0 11px;color:#f0f1e9;font-size:13px;font-weight:650}.flow-settings>label,.step-settings>label,.step-settings label{display:grid;gap:5px;margin:0 0 10px;color:#bfcccd;font-size:9px;font-weight:600}.flow-settings input,.step-settings input,.step-settings select,.step-settings textarea,.flow-settings select{width:100%;min-width:0;min-height:31px;padding:6px 8px;border:1px solid #41565f;border-radius:4px;background:#192c36;color:#edf3f1;font-size:10px}.flow-settings input:focus,.step-settings input:focus,.step-settings select:focus,.step-settings textarea:focus{border-color:#e7a278}.step-settings textarea{resize:vertical;line-height:1.5}.step-settings label small,.flow-settings label small,.mapping-row small,.output-row small{color:#90a4a9;font-size:8px;font-weight:400}.settings-details{margin:10px 0;border-top:1px solid #30434d;border-bottom:1px solid #30434d}.settings-details summary{display:flex;justify-content:space-between;padding:10px 0;color:#c8d2d1;font-size:9px;font-weight:650;cursor:pointer;list-style:none}.settings-details summary::-webkit-details-marker{display:none}.settings-details summary span{color:#8ea2a6;font-size:8px;font-weight:400}.settings-block{padding:9px 0 11px;border-top:1px solid #273c46}.settings-block h3,.mapping-group h3{margin:0 0 8px;color:#d9e0dc;font-size:9px;font-weight:700}.settings-block h3{display:flex;justify-content:space-between}.mapping-row,.output-row{display:flex;align-items:center;gap:6px;padding:6px 0;border-bottom:1px solid #293d47}.mapping-row label,.output-row label{display:grid;gap:3px;flex:1;min-width:0;color:#e0e5e0;font-size:9px}.output-row select{flex:1;max-width:120px}.remove-small{width:23px;height:23px;border:1px solid #43565f;border-radius:4px;background:#192b35;color:#d5b7a5;font-size:15px;cursor:pointer}.remove-small:hover{border-color:#c37b6e;color:#ffc0b4}.inline-add{display:grid;grid-template-columns:minmax(75px,1fr) auto;gap:5px;margin-top:8px}.inline-add input,.inline-add select{min-width:0;height:28px;padding:4px 6px;border:1px solid #3c515a;border-radius:4px;background:#172a34;color:#e4eae5;font-size:9px}.inline-add button{grid-column:2;grid-row:1;border:1px solid #53686e;border-radius:4px;background:#20353e;color:#e8b08a;font-size:9px;padding:0 8px;cursor:pointer}.inline-add select{grid-column:1/-1;grid-row:2}.inline-add:has(select[aria-label="Input requirement"]){grid-template-columns:1fr auto}.variable-chips{display:flex;flex-wrap:wrap;gap:5px;margin-top:7px}.variable-chips span{padding:4px 6px;border:1px solid #3c555a;border-radius:4px;color:#c8d9d2;font-size:8px}.variable-chips i{margin-left:4px;color:#8ea7a4;font-style:normal}.quiet-help{margin:7px 0;color:#91a4a8;font-size:9px;line-height:1.55}.step-settings{margin-top:13px;padding-top:12px;border-top:1px solid #30434d}.step-heading{display:flex;align-items:center;justify-content:space-between;margin-bottom:11px}.type-pill{padding:4px 6px;border:1px solid #4d6167;border-radius:3px;color:#e8a679;font-size:8px;font-weight:750;letter-spacing:.1em;text-transform:uppercase}.type-pill.decision{border-color:#786644;color:#f0ca8e}.type-pill.run_flow{border-color:#456e60;color:#a7dfc4}.type-pill.verify{border-color:#58748a;color:#b6d4e7}.delete-step{border:0;background:none;color:#bd9283;font-size:9px;cursor:pointer}.delete-step:hover{color:#ffc0b4}.mapping-group{margin:10px 0;padding:9px;border:1px solid #334a52;border-radius:5px;background:#172a33}.mapping-group h3{display:flex;justify-content:space-between}.mapping-group h3 span{color:#87aaa0;font-size:8px;font-weight:450}.field-mapping{display:grid;gap:5px;margin-top:9px;padding-top:8px;border-top:1px solid #293e46}.field-mapping>label{display:grid;gap:3px;margin:0;color:#e0e5e0;font-size:9px}.field-mapping>label small{color:#90a4a9;font-size:8px}.field-mapping select,.field-mapping input{width:100%;height:28px;padding:4px 6px;border:1px solid #41565f;border-radius:4px;background:#192c36;color:#edf3f1;font-size:9px}.unsupported-note{padding:9px;border:1px solid #725f4e;border-radius:4px;background:#292b2a;color:#e9c291;font-size:9px;line-height:1.5}.select-help{padding:10px 0}.inspector-empty{padding:17px;color:#95a7ab;font-size:10px;line-height:1.6}.validation-panel,.project-checks{border:1px solid #584744;border-radius:5px;background:#1a292f}.validation-panel{padding:12px 14px}.validation-panel h2{display:flex;justify-content:space-between;margin:0 0 8px;color:#f1b7a2;font-size:11px}.validation-panel h2 span{font-size:10px}.validation-panel ul{display:grid;gap:6px;margin:0;padding:0;list-style:none}.validation-panel li{display:flex;gap:12px;color:#c6d1cf;font-size:9px;line-height:1.4}.validation-panel code{flex:0 0 210px;color:#e4a37a;font-size:8px}.project-checks{padding:0 13px;border-color:#30434d;background:#15252e}.project-checks summary{padding:10px 0;color:#b8c7c7;font-size:10px;font-weight:650;cursor:pointer}.project-checks summary span{float:right;color:#a5ddbe;font-weight:500}.project-checks umb-draft-validation-summary{display:block;padding-bottom:12px}.project-checks :host{display:block}
    .node-card.choice{border-color:#6d748a;background:#282f3d}.choice .node-type,.type-pill.choice{color:#c5bbf5}.type-pill.choice{border-color:#655f83}.choice-prompt,.choice-safety{display:grid;gap:5px;margin:8px 0;padding:9px;border:1px solid #64573f;border-radius:4px;background:#282a27;color:#e8d8b6;font-size:9px;line-height:1.5}.choice-prompt span{color:#c3c9c3}.choice-prompt button,.add-branch,.remove-branch{justify-self:start;padding:5px 8px;border:1px solid #53686e;border-radius:4px;background:#20353e;color:#e8b08a;font-size:9px;cursor:pointer}.choice-branches{display:grid;gap:7px;margin:9px 0}.branch-heading{display:flex;align-items:center;justify-content:space-between}.branch-heading h3{margin:0;color:#d9e0dc;font-size:9px}.branch-heading span{color:#bcb2ed;font-size:9px}.branch-card{display:grid;gap:6px;padding:8px;border:1px solid #3c475a;border-radius:5px;background:#182631}.branch-card label{display:grid;gap:4px;margin:0;color:#bfcccd;font-size:9px}.branch-card label small{color:#90a4a9;font-size:8px;font-weight:400}.fallback-card{border-color:#716045}.fallback-toggle{display:flex!important;align-items:center;gap:7px}.fallback-toggle input{width:13px!important;height:13px!important;min-height:0!important;accent-color:#e8b08a}.remove-branch{color:#ddb0a4}.remove-branch:disabled{opacity:.5;cursor:not-allowed}
    .studio-page{min-width:0}.studio-page[hidden],.workbench-messages[hidden]{display:none}.flows-page:not([hidden]){display:flex;flex-direction:column;gap:12px}

    .pending-deletions{margin:0 0 10px;padding:12px;border:1px solid #76534b;border-radius:8px;background:#2b262c;color:#f4ddd2}.pending-deletions h2,.workflow-delete-dialog h2{margin:0 0 5px;font-size:16px;overflow-wrap:anywhere}.pending-deletions p,.workflow-delete-dialog p{color:#d8c5c1;font-size:13px;margin:4px 0 10px;line-height:1.5}.pending-deletions ul{list-style:none;margin:0;padding:0}.pending-deletions li{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 0 0;border-top:1px solid #654645;font-size:13px}.pending-deletions li+li{margin-top:8px}.pending-deletions li span{min-width:0;overflow-wrap:anywhere}.pending-deletions small{display:inline-block;margin-inline-start:6px;color:#e1bcae}.head-actions .publish-deletions{color:#ffd3c4;background:#40292b;border-color:#86554f}.workflow-delete-button{cursor:pointer;color:#ffd3c4;background:#40292b;border:1px solid #86554f;border-radius:5px;font:inherit;font-size:11px;min-height:30px;padding:0 8px;white-space:nowrap}.workflow-delete-button:disabled{opacity:.55;cursor:default}.workflow-delete-button:hover:not(:disabled){background:#5f3534}.workflow-delete-dialog{width:min(440px,calc(100% - 32px));box-sizing:border-box;padding:20px;border:1px solid #4b6068;border-radius:12px;background:#192d37;color:#f2f1e9}.workflow-delete-dialog::backdrop{background:#080d13b8}.workflow-delete-dialog footer{display:flex;justify-content:flex-end;gap:9px;margin-top:15px;flex-wrap:wrap}.workflow-delete-dialog .deletion-blocker{color:#ffc0af}.flow-title .workflow-delete-button{align-self:start;margin-top:3px}.workflow-delete-button:focus-visible,.workflow-delete-dialog button:focus-visible{outline:2px solid #f2b185;outline-offset:3px}
    .workbench-messages{display:grid;gap:6px}.feature-page{padding:6px 0 0}.head-actions{flex-wrap:wrap}.heading h1{scroll-margin-top:16px}.local-badge{flex:none}
    .page-nav{min-width:0}.desktop-nav{display:none}.page-link{display:flex;align-items:center;min-height:37px;padding:0 10px;border:1px solid transparent;border-radius:5px;color:#bbcacc;text-decoration:none;font-size:12px;font-weight:600;transition:background-color .15s,border-color .15s,color .15s}.page-link:hover{background:#1c3038;color:#eef2e9}.page-link[aria-current="page"]{border-color:#51656a;background:#20363d;color:#ffb989}.page-link:focus-visible,.page-menu summary:focus-visible,.draft-link:focus-visible,.text-link:focus-visible,.heading h1:focus-visible{outline:2px solid #f2b185;outline-offset:2px}.text-link,.draft-link{color:#f2b185;text-underline-offset:.2em}.draft-link{font-size:11px}.project-picker{white-space:nowrap}
    .page-menu summary{display:flex;align-items:center;gap:10px;min-height:44px;padding:0 12px;border:1px solid #40545d;border-radius:5px;background:#152832;color:#bbcacc;list-style:none;cursor:pointer;font-size:12px}.page-menu summary::-webkit-details-marker{display:none}.page-menu summary b{color:#ffb989;font-weight:650}.page-menu summary svg{width:16px;height:16px;margin-left:auto;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round;transition:transform .15s}.page-menu[open] summary svg{transform:rotate(180deg)}.mobile-nav{display:grid;grid-template-columns:repeat(auto-fit,minmax(138px,1fr));gap:3px;margin-top:5px;padding:7px;border:1px solid #40545d;border-radius:5px;background:#152832}.mobile-nav .page-link{min-height:44px}
    @media(min-width:1160px){.studio{display:grid;grid-template-columns:156px minmax(0,1fr);grid-template-rows:auto auto minmax(0,1fr);grid-template-areas:"nav header" "nav messages" "nav page";column-gap:18px}.workbench-head{grid-area:header}.workbench-messages{grid-area:messages}.studio-page{grid-area:page}.desktop-nav{display:grid;align-content:start;gap:3px;grid-area:nav;align-self:start;position:sticky;top:16px;max-height:calc(100vh - 32px);overflow:auto;scrollbar-width:thin;padding:7px;border:1px solid #2b404a;border-radius:7px;background:#111f29}.page-menu{display:none}}
    @media(max-width:1180px){.workbench{grid-template-columns:170px minmax(320px,1fr) 280px}.node-card{width:214px}.add-actions{max-width:60%}}
    @media(max-width:900px){.workbench{grid-template-columns:160px minmax(340px,1fr);height:auto;min-height:700px}.inspector{grid-column:1/-1;border-left:0;border-top:1px solid #2c3e48;max-height:560px}.flow-rail{grid-row:1/3}.diagram-workspace{min-height:540px}.workbench-head{align-items:flex-start;flex-direction:column}.head-actions{width:100%;justify-content:flex-end}.save-state{margin-right:auto}}
    @media(max-width:600px){.studio{gap:8px}.workbench{grid-template-columns:1fr;min-height:0;height:auto}.flow-rail{grid-row:auto;border-right:0;border-bottom:1px solid #2c3e48}.flow-list{display:flex;max-height:106px;overflow:auto}.flow-link{min-width:150px;width:auto}.node-list-details{display:none}.diagram-workspace{min-height:560px}.diagram-toolbar{align-items:flex-start;flex-direction:column}.add-actions{max-width:none;justify-content:flex-start}.canvas-foot span:last-child{display:none}.inspector{grid-column:auto;max-height:none}.head-actions{flex-wrap:wrap;gap:5px}.save-state{min-width:80px;font-size:9px}.heading p{font-size:10px}}
    .env-add{grid-template-columns:1fr 1fr auto}.env-add button{grid-column:1/-1;grid-row:2}.precondition-card{margin:9px 0;padding:8px;border:1px solid #344a54;border-radius:5px;background:#172932}.precondition-card label{display:grid;gap:5px;margin:8px 0;color:#becbcb;font-size:9px}.precondition-head{display:flex;align-items:center;justify-content:space-between;color:#e5a87d;font-size:9px}.add-precondition{margin-top:7px;padding:6px 8px;border:1px solid #465b63;border-radius:4px;background:#1b3039;color:#e8ad82;font-size:9px;cursor:pointer}.capture-option,.stop-option{display:flex;align-items:center;gap:7px;margin:7px 0;color:#c1cecc;font-size:9px}.capture-option input,.stop-option input{width:13px;height:13px;min-height:0;padding:0;accent-color:#e9a376}.stop-option small{color:#8da2a5;font-size:8px}.drag-hint svg{width:14px;height:14px;fill:currentColor}.no-flow-mark svg{width:22px;height:22px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}.remove-small svg{width:11px;height:11px;fill:none;stroke:currentColor;stroke-width:1.4;stroke-linecap:round}
    .run-attention{margin:4px 0 0;border-top:1px solid #293d47;padding:10px 9px 0}.run-attention-heading{display:flex;align-items:center;justify-content:space-between;margin:0 4px 6px;color:#c7d2d2}.run-attention-heading h2{margin:0;font-size:9px;font-weight:700;letter-spacing:.06em}.run-attention-heading span{color:#e9ae87;font-size:9px;font-variant-numeric:tabular-nums}.run-attention-list{display:grid;gap:1px;max-height:145px;overflow:auto}.run-attention-item{display:grid;gap:3px;min-width:0;padding:6px 5px;border:0;border-radius:3px;background:transparent;text-align:left;cursor:pointer}.run-attention-item:hover:not(:disabled){background:#1b3038}.run-attention-item:disabled{opacity:.58;cursor:not-allowed}.run-attention-flow{overflow:hidden;color:#e9c5a9;font-size:9px;font-weight:650;text-overflow:ellipsis;white-space:nowrap}.run-attention-meta{overflow:hidden;color:#b9c7c8;font-size:8px;text-overflow:ellipsis;white-space:nowrap}.run-attention-meta i{padding:0 3px;color:#7f999e;font-style:normal}.run-attention-empty{margin:2px 4px 5px;color:#9aadb0;font-size:9px;line-height:1.45}
    @media(max-width:600px){.run-attention-list{display:flex;max-height:96px;overflow-x:auto}.run-attention-item{min-width:150px;max-width:210px;align-content:center}}
    @media(prefers-reduced-motion:reduce){*{scroll-behavior:auto!important;transition:none!important}}
  `,`.choice-inventory{display:grid;gap:7px;margin:10px 0;padding:8px;border:1px solid #3c5258;border-radius:5px;background:#14262e}.inventory-heading{display:flex;justify-content:space-between;gap:8px;color:#d6e0dc;font-size:9px}.inventory-heading span{color:#9aafb0}.choice-inventory>label{display:grid;gap:4px;color:#bfcccd;font-size:9px}.choice-inventory select{width:100%;min-height:28px;padding:5px 7px;border:1px solid #41565f;border-radius:4px;background:#192c36;color:#edf3f1;font-size:9px}.observed-option{display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:center;gap:6px;padding:6px;border:1px solid #30454e;border-radius:4px;background:#10212a}.observed-option.disabled-option{opacity:.65}.observed-name{display:grid;gap:2px;min-width:0}.observed-name b{overflow:hidden;color:#e0e8e4;font-size:9px;text-overflow:ellipsis}.observed-name small{color:#9bafb0;font-size:8px}.observed-option code{max-width:110px;overflow:hidden;color:#b7cfca;font:8px ui-monospace,monospace;text-overflow:ellipsis}.observed-option button{padding:4px 6px;border:1px solid #53686e;border-radius:4px;background:#20353e;color:#e8b08a;font-size:8px;cursor:pointer}.observed-option button:disabled{opacity:.45;cursor:not-allowed}.coverage-summary{margin:2px 0 0;color:#a9c6b6;font-size:8px}.coverage-warning{margin:0;padding:6px;border:1px solid #716045;border-radius:4px;color:#e6c995;font-size:8px;line-height:1.45}.checkpoint-confirm{display:flex!important;align-items:center;gap:6px;padding:5px 0;color:#c9d3ca!important;font-size:8px!important}.checkpoint-confirm input{width:13px!important;height:13px!important;min-height:0!important;padding:0;accent-color:#e8b08a}.checkpoint-confirm:has(input:disabled){opacity:.5}.suffix-help{color:#90a4a9;font-size:8px;line-height:1.45}`]
})
export class WorkflowStudioComponent implements OnChanges, OnDestroy {
  readonly defaultActionTimeoutMs = DEFAULT_WORKFLOW_ACTION_TIMEOUT_MS;
  readonly maxActionTimeoutMs = MAX_WORKFLOW_ACTION_TIMEOUT_MS;
  @Input() projectId = '';
  @Input() projectName = 'Workspace';
  @Input() instanceMode = false;
  @Output() switchProject = new EventEmitter<void>();
  readonly snapshot = signal<StudioDraftSnapshot | null>(null);
  readonly validation = signal<StudioValidation | null>(null);
  readonly doc = signal<WorkflowDoc | null>(null);
  readonly selectedPath = signal('');
  readonly exportGroupId = signal('');
  readonly flowGroupState = computed(() => {
    try { return { data: readFlowGroups(this.snapshot()?.files ?? []), error: '' }; }
    catch (error) { return { data: emptyFlowGroups(), error: error instanceof Error ? error.message : 'Could not read flow groups.' }; }
  });
  readonly selectedStepId = signal('');
  readonly deleteTarget = signal<{ path: string; id: string; name: string; saved: boolean; published: boolean; hasEdits: boolean; callers: string[] } | null>(null);
  readonly dirty = signal(false);
  readonly busy = signal(false);
  readonly browserOpening = signal(false);
  readonly browserError = signal('');
  readonly browserNotice = signal('');
  private readonly discoverPanel = viewChild(ScreenDiscoveryComponent);
  private readonly recordPanel = viewChild(FlowRecordingComponent);
  readonly error = signal('');
  readonly notice = signal('');
  readonly inputNameDraft = signal('');
  readonly inputRequiredDraft = signal('required');
  readonly outputNameDraft = signal('');
  readonly flowOutputVariableDraft = signal('');
  readonly blockedRuns = signal<StudioWorkflowRun[]>([]);
  readonly variableNameDraft = signal('');
  readonly envVariableNameDraft = signal('');
  readonly envNameDraft = signal('');
  readonly points = signal<Record<string, DiagramPoint>>({});
  readonly choiceInventory = signal<CurrentChoiceInventory | null>(null);
  readonly branchCaptureRequest = signal<BranchSuffixRequest | null>(null);
  readonly restoredCheckpoints = signal<Record<string, boolean>>({});
  readonly page = signal<StudioPage>('flows');
  readonly flowTestWorkflowId = signal('');
  readonly showSmallDiagram = signal(false);
  private readonly pageHeading = viewChild<ElementRef<HTMLElement>>('pageHeading');
  private readonly pageMenu = viewChild<ElementRef<HTMLDetailsElement>>('pageMenu');
  private drag: { id: string; offsetX: number; offsetY: number; canvas: HTMLElement } | null = null;
  private flowFiles = signal<WorkflowFile[]>([]);
  constructor(private readonly api: StudioDraftApi) {}

  stepNumber(index: number): string { return String(index + 1).padStart(2, '0'); }
  navigationGroups() {
    const visible = this.visiblePages();
    return pageGroups.map(group => ({
      label: group.label,
      items: group.pages.flatMap(id => visible.filter(page => page.id === id)),
    }));
  }
  navIcon(page: StudioPage): string {
    return {
      sessions: 'M3 5h14v10H3z M6 8h8m-8 4h5 M13 13l2 2 2-2',
      tools: 'M4 5h12v10H4z M7 8l2 2-2 2m4 0h3',
      flows: 'M4 6h4v4H4z M12 12h4v4h-4z M8 8h6v4',
      recording: 'M7 3h6l4 4v6l-4 4H7l-4-4V7z M8 8h4v4H8z',
      'test-flow': 'M4 4h12v12H4z M7 10l2 2 4-5',
      sharing: 'M3 7h13m-3-3 3 3-3 3M17 13H4m3-3-3 3 3 3',
      discovery: 'M4 10a6 6 0 1 0 12 0 6 6 0 1 0-12 0 M8 10h4m-2-2v4',
      learnings: 'M5 4h8l2 2v10H5z M8 8h4m-4 3h4',
      knowledge: 'M4 4h12v12H4z M7 7h6m-6 3h6m-6 3h4',
      runtime: 'M3 5h14M3 10h14M3 15h14M7 3v4m6 1v4m-5 1v4',
      qa: 'M10 3l6 2v5c0 3-2 5-6 7-4-2-6-4-6-7V5z M7 10l2 2 4-4',
      'helper-status': 'M2 10h4l2-5 4 10 2-5h4',
      'dev-history': 'M4 4h12v12H4z M7 10l2 2 4-5',
      'qa-history': 'M4 10a6 6 0 1 0 12 0 6 6 0 1 0-12 0 M10 6v4l3 2',
      coordination: 'M3 4h5v5H3z M12 11h5v5h-5z M8 6h6v5',
      instance: 'M4 4h12v5H4z M4 11h12v5H4z M7 6.5h1m-1 7h1',
    }[page];
  }
  readonly desktopAvailable = desktopAvailable;
  visiblePages() { return pages.filter(item => (item.id !== 'instance' || this.instanceMode) && (item.id !== 'tools' || desktopAvailable())); }
  pageDetails() { return pages.find(item => item.id === this.page()) ?? pages[0]; }
  async openProjectBrowser(): Promise<void> {
    if (!this.projectId || this.browserOpening()) return;
    const projectId = this.projectId;
    this.browserOpening.set(true); this.browserError.set(''); this.browserNotice.set('');
    try {
      const response = await fetch('/studio/api/browser-session/start', {
        method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},
        body:JSON.stringify({project_id:projectId}),
      });
      const result = await response.json() as {project_id?:string;open?:boolean;message?:string};
      if (!response.ok || result.project_id !== projectId || !result.open) throw new Error(result.message ?? 'Could not open the project browser.');
      if (this.projectId !== projectId) return;
      this.browserNotice.set('Project browser is open for your Studio work. Agent MCP sessions stay separate.');
      await Promise.all([this.discoverPanel()?.refresh(false,true),this.recordPanel()?.refresh(false,true)]);
    } catch (error) {
      if (this.projectId === projectId) this.browserError.set(error instanceof Error ? error.message : 'Could not open the project browser.');
    } finally { this.browserOpening.set(false); }
  }
  showHelperStatus(): void { this.openPage('helper-status'); }
  openFlowTest(): void { this.openPage('test-flow',this.doc()?.id ?? ''); }
  openRecordingFlowTest(workflowId:string): void { this.openPage('test-flow',workflowId); }
  private syncSessionCanvas(): void {
    const active = this.page() === 'sessions';
    const canvas = active ? '#f2f0e8' : '';
    document.documentElement.classList.toggle('session-workbench-active', active);
    document.body.classList.toggle('session-workbench-active', active);
    document.documentElement.style.backgroundColor = canvas;
    document.body.style.backgroundColor = canvas;
  }
  private openPage(page: StudioPage,workflowId?:string): void {
    if(page==='test-flow')this.flowTestWorkflowId.set(workflowId??this.doc()?.id??'');
    this.pageMenu()?.nativeElement.removeAttribute('open');
    if (page !== this.page()) {
      this.page.set(page);
      if (page === 'discovery') void this.discoverPanel()?.refresh();
      window.history.pushState(null, '', `#${page}`);
    }
    this.syncSessionCanvas();
    this.focusPageHeading();
  }
  navigate(page: StudioPage, event: MouseEvent): void {
    if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    this.openPage(page);
  }
  private focusPageHeading(): void { requestAnimationFrame(() => this.pageHeading()?.nativeElement.focus()); }
  closePageMenu(event: Event, menu: HTMLDetailsElement, summary: HTMLElement): void {
    if (!menu.open) return;
    event.preventDefault();
    menu.open = false;
    summary.focus();
  }
  private readPageFromLocation(): StudioPage {
    const requested = window.location.hash.slice(1);
    if (!requested) return 'flows';
    const next = this.visiblePages().find(item => item.id === requested);
    if (next) return next.id;
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    return 'flows';
  }
  @HostListener('window:popstate')
  @HostListener('window:hashchange')
  onPageHistoryChanged(): void {
    const next = this.readPageFromLocation();
    if (next === this.page()) return;
    this.page.set(next);
    this.syncSessionCanvas();
    this.pageMenu()?.nativeElement.removeAttribute('open');
    this.focusPageHeading();
  }
  ngOnChanges(): void {
    this.exportGroupId.set('');
    this.page.set(this.readPageFromLocation());
    this.syncSessionCanvas();
    if (this.projectId) void this.load();
  }
  ngOnDestroy(): void {
    document.documentElement.classList.remove('session-workbench-active');
    document.body.classList.remove('session-workbench-active');
    document.documentElement.style.backgroundColor = '';
    document.body.style.backgroundColor = '';
  }
  chooseProject(): void {
    if (this.dirty() && !confirm('Leave this project and discard unsaved flow changes?')) return;
    if (desktopAvailable() && !this.instanceMode) { void window.umbDesktop?.home(); return; }
    this.switchProject.emit();
  }
  async load(): Promise<void> {
    this.error.set(''); this.notice.set('');
    try { const [data, runs] = await Promise.all([this.api.get(), this.api.getWorkflowRuns().catch(() => [])]); this.blockedRuns.set(runs); this.snapshot.set(data); this.validation.set(data.validation); this.flowFiles.set(readWorkflowFiles(data.files));
      const selected = this.flowFiles().find(flow => flow.path === this.selectedPath()) ?? this.flowFiles().find(flow => flow.doc.id === this.doc()?.id) ?? this.flowFiles()[0];
      if (selected) this.openFlow(selected); else { this.selectedPath.set(''); this.doc.set(null); this.selectedStepId.set(''); }
      this.dirty.set(false);
    } catch (error) { this.error.set(error instanceof Error ? error.message : 'Could not load workflow drafts.'); }
  }
  flows(): WorkflowFile[] { return this.flowFiles(); }
  selectedStep(): any | null { return this.doc()?.steps.find(step => step.id === this.selectedStepId()) ?? null; }
  flowInputs(): Array<{ name: string; value: any }> { return Object.entries(this.doc()?.inputs ?? {}).map(([name, value]) => ({ name, value })); }
  flowOutputs(): Array<{ name: string; value: any }> { return Object.entries(this.doc()?.outputs ?? {}).map(([name, value]) => ({ name, value })); }
  flowVariables(): string[] { return Object.entries(this.doc()?.variables ?? {}).filter(([, value]: [string, any]) => value?.source === 'flow').map(([name]) => name).sort(); }
  choiceBranches(step: any): any[] { return Array.isArray(step?.branches) ? step.branches : []; }
  observedChoiceControls(): any[] { return (this.choiceInventory()?.screen.controls ?? []).filter((control:any)=>Array.isArray(control.options)&&control.options.length>0); }
  private sameTarget(left:any,right:any):boolean{if(!left||!right)return false;if(left.by!==right.by)return false;if(left.by==='role')return left.role===right.role&&(left.name??'')===(right.name??'');return left.value===right.value;}
  choiceControlFor(step:any):any|null{return this.observedChoiceControls().find(control=>this.sameTarget(step.target?.screen?this.knownElement(step.target.screen,step.target.element)?.locator:step.target,control.locator))??null;}
  applyObservedChoiceControl(stepId:string,controlId:string):void{const control=this.observedChoiceControls().find(item=>item.id===controlId);if(!control)return;this.mutate(doc=>{const step=doc.steps.find(item=>item.id===stepId) as any;if(step?.action==='choice')step.target=structuredClone(control.locator);});}
  private optionMatcher(option:any):any|null{if(option?.value)return{value:option.value};if(option?.match_target?.by==='test_id'&&option.match_target.value)return{target:structuredClone(option.match_target)};return null;}
  choiceBranchForOption(step:any,_control:any,option:any):any|null{const match=this.optionMatcher(option);if(!match)return null;return step.branches.find((branch:any)=>JSON.stringify(branch.match)===JSON.stringify(match))??null;}
  private optionHasDuplicateMatcher(control:any,option:any):boolean{const match=this.optionMatcher(option);return Boolean(match&&(control.options??[]).filter((item:any)=>JSON.stringify(this.optionMatcher(item))===JSON.stringify(match)).length>1);}
  choiceOptionStatus(step:any,control:any,option:any):string{if(option.locator_review_required)return'ambiguous option label';if(option.disabled)return'disabled option';if(!this.optionMatcher(option))return'no stable matcher';if(this.optionHasDuplicateMatcher(control,option))return'duplicate stable matcher';return this.choiceBranchForOption(step,control,option)?'covered':'not covered';}
  canAddObservedChoiceBranch(step:any,control:any,option:any):boolean{return control.enabled===true&&control.locator_review_required!==true&&control.options_complete===true&&!option.disabled&&option.locator_review_required!==true&&Boolean(this.optionMatcher(option))&&!this.optionHasDuplicateMatcher(control,option)&&!this.choiceBranchForOption(step,control,option)&&step.branches.length<50;}
  addObservedChoiceBranch(stepId:string,control:any,option:any):void{const match=this.optionMatcher(option);if(!match||option.disabled||option.locator_review_required||control.enabled!==true||control.options_complete!==true||this.optionHasDuplicateMatcher(control,option))return;this.mutate(doc=>{const step=doc.steps.find(item=>item.id===stepId) as any;if(step?.action!=='choice'||step.branches.length>=50||step.branches.some((branch:any)=>JSON.stringify(branch.match)===JSON.stringify(match)))return;step.branches.push({id:this.newBranchId(doc),label:String(option.label).slice(0,120)||'Observed option',match,next:step.branches[0]?.next??doc.steps.find(item=>item.id!==stepId)?.id??stepId});});}
  choiceCoverage(step:any,control:any):string{const options=control.options??[],stable=options.filter((option:any)=>!option.disabled&&!option.locator_review_required&&this.optionMatcher(option)&&!this.optionHasDuplicateMatcher(control,option)),covered=stable.filter((option:any)=>this.choiceBranchForOption(step,control,option)),stale=step.branches.filter((branch:any)=>!stable.some((option:any)=>JSON.stringify(this.optionMatcher(option))===JSON.stringify(branch.match)));return`${covered.length}/${stable.length} supported enabled options covered${stale.length?` · ${stale.length} branch matcher${stale.length===1?'':'s'} not in this live inventory`:''}${control.options_complete?'':' · inventory incomplete'}`;}
  branchSelectedInObservedControl(step:any,branch:any):boolean{const control=this.choiceControlFor(step);if(!control||control.enabled!==true||control.locator_review_required===true||control.options_complete!==true)return false;return(control.options??[]).some((option:any)=>option.selected&&!option.disabled&&!option.locator_review_required&&JSON.stringify(this.optionMatcher(option))===JSON.stringify(branch.match));}
  private checkpointKey(choiceId:string,branchId:string):string{return`${choiceId}:${branchId}`;}
  checkpointConfirmed(choiceId:string,branchId:string):boolean{return this.restoredCheckpoints()[this.checkpointKey(choiceId,branchId)]===true;}
  setCheckpointConfirmed(choiceId:string,branchId:string,value:boolean):void{const key=this.checkpointKey(choiceId,branchId);this.restoredCheckpoints.set({...this.restoredCheckpoints(),[key]:value});}
  onCurrentChoices(value:CurrentChoiceInventory|null):void{const prior=this.choiceInventory();if(!value||!prior||value.browserSessionId!==prior.browserSessionId||value.tabId!==prior.tabId||value.revision!==prior.revision||value.screen.id!==prior.screen.id)this.restoredCheckpoints.set({});this.choiceInventory.set(value);}
  requestBranchSuffix(step:any,branch:any,inventory:CurrentChoiceInventory|null):void{if(!inventory||this.dirty()||!this.checkpointConfirmed(step.id,branch.id)||!this.branchSelectedInObservedControl(step,branch)||!inventory.browserSessionId)return;this.branchCaptureRequest.set({requestId:crypto.randomUUID(),parentWorkflowId:this.doc()?.id??'',choiceStepId:step.id,branchId:branch.id,branchLabel:String(branch.label).slice(0,120),browserSessionId:inventory.browserSessionId});this.openPage('recording');this.notice.set('Branch checkpoint confirmed in the live tab. Start recording when ready; only suffix gestures will be captured.');}
  allVariables(): string[] { const doc = this.doc(); return [...new Set([...Object.keys(doc?.variables ?? {}), ...Object.keys(doc?.inputs ?? {})])].sort(); }
  environmentVariables(): Array<{ name: string; value: any }> { return Object.entries(this.doc()?.variables ?? {}).filter(([, value]: [string, any]) => typeof value?.from_env === 'string').map(([name, value]) => ({ name, value })); }
  preconditions(): any[] { return this.doc()?.preconditions ?? []; }
  nodeKind(step: any): string { return nodeKind(step); }
  nodeKindLabel(step: any): string { return ({ action: 'Action', decision: 'Decision', choice: 'Choice', run_flow: 'Run flow', verify: 'Verify', unsupported: 'Unsupported' } as Record<string, string>)[nodeKind(step)] ?? 'Step'; }
  canvasNodes(): CanvasNode[] { const doc = this.doc(); if (!doc) return []; const points = this.points(); return doc.steps.map(step => ({ id: step.id, action: step.action, label: step.label, kind: nodeKind(step), title: nodeTitle(step), x: points[step.id]?.x ?? 64, y: points[step.id]?.y ?? 64, selected: step.id === this.selectedStepId() })); }
  edges(): ReturnType<typeof flowEdges> { return this.doc() ? flowEdges(this.doc()!) : []; }
  canvasWidth(): number { return Math.max(780, ...Object.values(this.points()).map(point => point.x + 330)); }
  canvasHeight(): number { return Math.max(560, ...Object.values(this.points()).map(point => point.y + 180)); }
  edgePath(from: string, to: string): string { const points = this.points(), a = points[from], b = points[to]; if (!a || !b) return ''; const x1 = a.x + 232, y1 = a.y + 54, x2 = b.x, y2 = b.y + 54, bend = Math.max(45, Math.abs(x2 - x1) * .46); return `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2 - 8} ${y2}`; }
  edgeLabelX(from: string, to: string): number { const a = this.points()[from], b = this.points()[to]; return a && b ? (a.x + b.x + 232) / 2 - 12 : 0; }
  edgeLabelY(from: string, to: string): number { const a = this.points()[from], b = this.points()[to]; return a && b ? (a.y + b.y) / 2 + 44 : 0; }
  nodeSummary(id: string): string { const step = this.doc()?.steps.find(item => item.id === id); if (!step) return ''; if (step.action === 'decision') return `${step.variable || 'Choose a variable'} · ${step.operator === 'equals' ? 'equals' : 'has value'}`; if (step.action === 'choice') return `Read-only · ${step.branches?.length ?? 0} options${step.fallback ? ' · reviewed fallback' : ''}`; if (step.action === 'run_flow') return this.flows().find(flow => flow.doc.id === step.workflow_id)?.doc.name ?? step.workflow_id; if (step.action === 'assert') return `${step.condition}${step.capture_as ? ` · captures ${step.capture_as}` : ''}`; if (step.action === 'navigate') return step.path; if (step.target?.by) return `${step.target.by}: ${step.target.value ?? step.target.role ?? ''}`; if (step.target?.screen) return `${step.target.screen} / ${step.target.element}`; return step.direction ?? step.condition ?? ''; }
  inputValue(event: Event): string { return (event.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).value; }
  checked(event: Event): boolean { return (event.target as HTMLInputElement).checked; }
  numberValue(event: Event): number { return Number((event.target as HTMLInputElement).value); }
  private openFlow(file: WorkflowFile): void { this.selectedPath.set(file.path); this.doc.set(structuredClone(file.doc)); this.selectedStepId.set(file.doc.steps[0]?.id ?? ''); this.points.set(readLayout(this.projectId, file.doc.id, file.doc)); this.dirty.set(false); this.validation.set(this.snapshot()?.validation ?? null); }
  selectFlow(path: string): void { if (path === this.selectedPath()) return; if (this.dirty() && !confirm('Discard your unsaved diagram changes?')) return; const file = this.flows().find(item => item.path === path); if (file) this.openFlow(file); }
  private readonly issueInspector = viewChild<ElementRef<HTMLElement>>('issueInspector');
  issueFlow(issue: StudioDiagnostic): WorkflowFile | undefined { return this.flowFiles().find(item=>item.path===issue.path); }
  issueStep(issue: StudioDiagnostic): { id:string; label:string; index:number } | undefined {
    const steps=this.issueFlow(issue)?.doc.steps;
    const [section,index]=issue.field_path??[];
    if(section!=='steps'||typeof index!=='number')return;
    const step=steps?.[index];
    return typeof step?.id==='string'&&step.id?{id:step.id,label:nodeTitle(step),index}:undefined;
  }
  canOpenIssueStep(issue: StudioDiagnostic): boolean {
    const step=this.issueStep(issue);
    return Boolean(step&&this.issueFlow(issue)?.doc.steps.filter(item=>item.id===step.id).length===1);
  }
  fieldLabel(issue: StudioDiagnostic): string {
    const parts=issue.field_path??[];
    return diagnosticField(this.issueStep(issue)?parts.slice(2):parts);
  }
  issueLocation(issue: StudioDiagnostic): string {
    const flow=this.issueFlow(issue),step=this.issueStep(issue);
    if(step&&flow)return `${flow.doc.name} · Step ${step.index+1}: ${step.label}`;
    return flow?.doc.name??(issue.path.startsWith('config')?'Project configuration':'Project knowledge');
  }
  selectedStepIssues(): StudioDiagnostic[] {
    return (this.validation()?.diagnostics??[]).filter(issue=>issue.path===this.selectedPath()&&this.issueStep(issue)?.id===this.selectedStepId());
  }
  openIssue(issue: StudioDiagnostic): void {
    const flow=this.issueFlow(issue);
    if(!flow)return;
    this.selectFlow(flow.path);
    if(this.selectedPath()!==flow.path)return;
    const step=this.issueStep(issue);
    if(step&&this.canOpenIssueStep(issue)&&this.doc()?.steps.some(item=>item.id===step.id))this.selectStep(step.id);
    else this.selectStep('');
    requestAnimationFrame(()=>{const inspector=this.issueInspector()?.nativeElement;if(inspector){const scroll=inspector.querySelector('.inspector-scroll');if(scroll)scroll.scrollTop=0;inspector.focus();inspector.scrollIntoView({block:'nearest'});}});
  }
  selectStep(id: string): void { this.selectedStepId.set(id); }
  openBlockedRun(run: StudioWorkflowRun): void {
    if (!run.workflow_id) return;
    const file = this.flows().find(item => item.doc.id === run.workflow_id);
    if (!file) { this.notice.set(`The published flow ${run.workflow_id} is not present in the current project files.`); return; }
    if (this.dirty() && !confirm('Discard your unsaved diagram changes and open the blocked workflow?')) return;
    this.openFlow(file);
    if (run.step_id && file.doc.steps.some(step => step.id === run.step_id)) this.selectStep(run.step_id);
    this.notice.set(`Opened ${run.workflow_id}${run.step_id ? ` at step ${run.step_id}` : ''}. Runtime evidence and operator notes are not shown here.`);
  }
  async onBundleImported(event: { workflowId: string; layout?: Record<string, DiagramPoint> }): Promise<void> {
    if(event.layout)writeLayout(this.projectId,event.workflowId,event.layout);
    await this.load();
    const imported=this.flows().find(item=>item.doc.id===event.workflowId);
    if(imported){this.openFlow(imported);if(event.layout)this.points.set(event.layout);}
  }
  async reload(): Promise<void> { if (this.dirty() && !confirm('Discard your unsaved diagram changes and reload the project?')) return; await this.load(); }
  private mutate(update: (doc: WorkflowDoc) => void): void { const old = this.doc(); if (!old) return; const next = structuredClone(old); update(next); this.doc.set(next); this.dirty.set(true); this.reflowMissingPoints(next); }
  private reflowMissingPoints(doc: WorkflowDoc): void { const layout = { ...this.points() }; const automatic = readLayout('__no_saved_layout__', `__${Date.now()}__`, doc); for (const step of doc.steps) if (!layout[step.id]) layout[step.id] = automatic[step.id] ?? { x: 64 + Object.keys(layout).length * 270, y: 64 }; this.points.set(layout); }
  onRecordedFlowSaved(event: { snapshot: StudioDraftSnapshot; workflowId: string; branchSuffix?: BranchSuffixRequest }): void {
    this.snapshot.set(event.snapshot); this.validation.set(event.snapshot.validation); this.flowFiles.set(readWorkflowFiles(event.snapshot.files));
    const recorded=this.flowFiles().find(item=>item.doc.id===event.workflowId),suffix=event.branchSuffix;
    if(suffix){
      this.branchCaptureRequest.set(null);
      const parent=this.flowFiles().find(item=>item.doc.id===suffix.parentWorkflowId);
      if(parent&&recorded){
        if(this.doc()?.id!==parent.doc.id)this.openFlow(parent);
        const source=this.doc();
        if(source?.id===parent.doc.id){
          const next=structuredClone(source),choice=next.steps.find(item=>item.id===suffix.choiceStepId) as any,branch=choice?.action==='choice'?choice.branches.find((item:any)=>item.id===suffix.branchId):undefined;
          if(branch){
            const continuation=branch.next,id=this.newId(next),outputs:Record<string,string>={};
            for(const name of Object.keys(recorded.doc.outputs??{})){if(!next.variables)next.variables={};if(!next.variables[name])next.variables[name]={source:'flow',type:'string'};outputs[name]=name;}
            branch.next=id;
            next.steps.push({id,label:`${branch.label} suffix`,action:'run_flow',workflow_id:event.workflowId,inputs:Object.fromEntries(Object.keys(recorded.doc.inputs??{}).map(name=>[name,{value:''}])),outputs,...(continuation?{next:continuation}:{})});
            this.doc.set(next);this.selectedStepId.set(id);this.dirty.set(true);this.reflowMissingPoints(next);
            this.openPage('flows');
            this.notice.set('The recorded suffix was saved as a separate unpublished flow and connected only to this branch. Configure any required inputs, save the parent draft, then review validation. Shared steps were not copied or replayed.');
            return;
          }
        }
      }
      if(recorded)this.openFlow(recorded);this.openPage('flows');this.error.set('The suffix was recorded as a draft but could not be attached to its original branch. Connect it manually after checking the parent flow.');return;
    }
    if(recorded){this.openFlow(recorded);this.notice.set('Recorded draft is selected under Flows. It remains unpublished and has not been run.');}
  }
  onKnowledgeUpdated(snapshot: StudioDraftSnapshot): void {
    const previous = this.selectedPath(); this.snapshot.set(snapshot); this.validation.set(snapshot.validation); this.flowFiles.set(readWorkflowFiles(snapshot.files));
    if (!this.dirty()) { const selected = this.flowFiles().find(item => item.path === previous) ?? this.flowFiles()[0]; if (selected) this.openFlow(selected); else { this.selectedPath.set(''); this.doc.set(null); } }
  }
  private mergedDraftChanges(path: string, content: string): Array<{ path: string; content: string | null }> {
    const state = this.snapshot(); if (!state) throw new Error('Load the project before saving.');
    const changes = new Map<string, string | null>();
    for (const file of state.files) if (file.is_draft) changes.set(file.path, file.content);
    for (const deleted of state.deletions) changes.set(deleted, null);
    changes.set(path, content);
    return [...changes].map(([filePath, fileContent]) => ({ path: filePath, content: fileContent }));
  }
  shareFlowGroup(id: string): void {
    if (this.dirty() || this.busy()) return;
    this.exportGroupId.set(id); this.openPage('sharing');
  }
  async saveFlowGroups(groups: FlowGroups): Promise<void> {
    const state=this.snapshot();
    if (!state || state.stale || this.dirty() || this.busy()) return;
    this.busy.set(true); this.error.set(''); this.notice.set('');
    try {
      const result=await this.api.save({base_revision:state.source_revision,draft_revision:state.draft_revision,changes:this.mergedDraftChanges(FLOW_GROUPS_PATH,dumpFlowGroups(groups))},this.projectId);
      const refreshed=await this.api.get();
      this.onKnowledgeUpdated(refreshed);
      this.notice.set(result.validation.valid?'Group changes saved as a draft. Publish to share them with the project.':'Group changes saved. Resolve the draft validation issues before publishing.');
    } catch(error) { this.error.set(error instanceof Error?error.message:'Could not save flow groups.'); }
    finally { this.busy.set(false); }
  }
  setWorkflowField(key: string, value: string): void { this.mutate(doc => { (doc as any)[key] = value; }); }
  setOptionalWorkflowField(key: string, value: string): void { this.mutate(doc => { if (value.trim()) doc[key] = value.trim(); else delete doc[key]; }); }
  setControlFlowStart(value: string): void { this.mutate(doc => { if (!value.trim()) return; doc.control_flow ??= { start: value.trim() }; doc.control_flow.start = value.trim(); }); }
  setOptionalNumberField(id: string, key: string, value: string): void { this.mutate(doc => { const step = doc.steps.find(item => item.id === id); if (!step) return; if (value === '') delete step[key]; else step[key] = Number(value); }); }
  setRequirement(key: 'role', value: string): void { this.mutate(doc => { doc.requires ??= {}; if (value.trim()) doc.requires[key] = value.trim(); else delete doc.requires[key]; if (!doc.requires.role && !doc.requires.environment?.length) delete doc.requires; }); }
  setEnvironments(value: string): void { this.mutate(doc => { const environment = value.split(',').map(item => item.trim()).filter(Boolean); doc.requires ??= {}; if (environment.length) doc.requires.environment = environment; else delete doc.requires.environment; if (!doc.requires.role && !doc.requires.environment?.length) delete doc.requires; }); }
  addEnvironmentVariable(): void { const name = this.envVariableNameDraft().trim(), envName = this.envNameDraft().trim(); if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/.test(name) || !/^[A-Z_][A-Z0-9_]{0,127}$/.test(envName)) { this.error.set('Use a simple variable name and an uppercase process variable name, such as USERNAME and APP_USER.'); return; } this.mutate(doc => { doc.variables ??= {}; doc.variables[name] = { from_env: envName }; }); this.envVariableNameDraft.set(''); this.envNameDraft.set(''); this.error.set(''); }
  removeEnvironmentVariable(name: string): void { this.mutate(doc => { if (typeof doc.variables?.[name]?.from_env === 'string') delete doc.variables[name]; }); }
  addPrecondition(): void { this.mutate(doc => { doc.preconditions ??= []; if (doc.preconditions.length >= 20) return; doc.preconditions.push({ condition: 'visible', target: { by: 'test_id', value: 'ready' } }); }); }
  removePrecondition(index: number): void { this.mutate(doc => { doc.preconditions?.splice(index, 1); if (!doc.preconditions?.length) delete doc.preconditions; }); }
  setPreconditionField(index: number, key: string, value: unknown): void { this.mutate(doc => { const check = doc.preconditions?.[index]; if (!check) return; if (value === '' && ['match', 'expected'].includes(key)) delete check[key]; else check[key] = value; }); }
  changePreconditionCondition(index: number, condition: string): void { this.mutate(doc => { const check = doc.preconditions?.[index]; if (!check) return; check.condition = condition; delete check.expected; delete check.match; if (condition === 'url_matches') delete check.target; else check.target ??= { by: 'test_id', value: 'ready' }; if (['text', 'value', 'url_matches'].includes(condition)) check.expected = ''; if (condition === 'count') check.expected = 1; }); }
  changePreconditionTargetMode(index: number, mode: string): void { this.mutate(doc => { const check = doc.preconditions?.[index]; if (check) check.target = mode === 'screen' ? { screen: '', element: '' } : { by: 'test_id', value: '' }; }); }
  changePreconditionLocator(index: number, by: string): void { this.mutate(doc => { const check = doc.preconditions?.[index]; if (check) check.target = by === 'role' ? { by, role: 'button' } : { by, value: '' }; }); }
  setPreconditionTarget(index: number, key: string, value: string): void { this.mutate(doc => { const target = doc.preconditions?.[index]?.target; if (!target) return; if(key==='screen'&&this.screenKey(target.screen)!==this.screenKey(value))target.element=''; if (!value && key === 'name') delete target[key]; else target[key] = value; }); }
  failureCaptureEnabled(mode: 'snapshot' | 'screenshot' | 'console_errors'): boolean { return this.doc()?.on_failure?.capture?.includes(mode) ?? false; }
  toggleFailureCapture(mode: 'snapshot' | 'screenshot' | 'console_errors', enabled: boolean): void { this.mutate(doc => { doc.on_failure ??= { stop: true }; const selected = new Set(doc.on_failure.capture ?? []); if (enabled) selected.add(mode); else selected.delete(mode); if (selected.size) doc.on_failure.capture = [...selected]; else delete doc.on_failure.capture; doc.on_failure.stop = true; }); }
  setStepField(id: string, key: string, value: unknown): void { this.mutate(doc => { const step = doc.steps.find(item => item.id === id); if (!step) return; if (value === '' && ['label', 'next', 'capture_as', 'value'].includes(key)) delete step[key]; else step[key] = value; }); }
  private newBranchId(doc: WorkflowDoc): string { let n=1,id='';const ids=new Set(doc.steps.flatMap(step=>step.action==='choice'?step.branches.map((branch:any)=>branch.id):[]));do{id=`branch_${n++}`;}while(ids.has(id));return id; }
  convertSelectToChoice(id: string): void {
    this.mutate(doc=>{replaceFixedSelectWithChoice(doc,id);});
    this.error.set('');this.notice.set('The fixed select was replaced in place and its recorded value discarded. Add stable matchers, then connect each approved alternate suffix before saving.');
  }
  changeBranchMatchMode(stepId:string,branchId:string,mode:string):void{this.mutate(doc=>{const step=doc.steps.find(item=>item.id===stepId) as any,branch=step?.action==='choice'?step.branches.find((item:any)=>item.id===branchId):undefined;if(branch)branch.match=mode==='target'?{target:{by:'test_id',value:''}}:{value:'REPLACE_WITH_STABLE_VALUE'};});}
  setBranchField(stepId:string,branchId:string,_key:'label',value:string):void{this.mutate(doc=>{const step=doc.steps.find(item=>item.id===stepId) as any,branch=step?.action==='choice'?step.branches.find((item:any)=>item.id===branchId):undefined;if(branch)branch.label=value;});}
  setBranchMatcherValue(stepId:string,branchId:string,value:string):void{this.mutate(doc=>{const step=doc.steps.find(item=>item.id===stepId) as any,branch=step?.action==='choice'?step.branches.find((item:any)=>item.id===branchId):undefined;if(branch?.match&&Object.hasOwn(branch.match,'value'))branch.match.value=value;});}
  setBranchTargetMode(stepId:string,branchId:string,by:string):void{this.mutate(doc=>{const step=doc.steps.find(item=>item.id===stepId) as any,branch=step?.action==='choice'?step.branches.find((item:any)=>item.id===branchId):undefined;if(branch?.match?.target)branch.match.target={by:by==='css'?'css':'test_id',value:''};});}
  setBranchTargetValue(stepId:string,branchId:string,value:string):void{this.mutate(doc=>{const step=doc.steps.find(item=>item.id===stepId) as any,branch=step?.action==='choice'?step.branches.find((item:any)=>item.id===branchId):undefined;if(branch?.match?.target)branch.match.target.value=value;});}
  setBranchNext(stepId:string,branchId:string,next:string):void{this.mutate(doc=>{const step=doc.steps.find(item=>item.id===stepId) as any,branch=step?.action==='choice'?step.branches.find((item:any)=>item.id===branchId):undefined;if(branch&&next)branch.next=next;});}
  addChoiceBranchFlow(stepId:string,branchId:string):void{this.mutate(doc=>{const choice=doc.steps.find(item=>item.id===stepId) as any,branch=choice?.action==='choice'?choice.branches.find((item:any)=>item.id===branchId):undefined;if(!branch)return;const oldNext=branch.next,id=this.newId(doc);branch.next=id;doc.steps.push({id,label:`${branch.label} · reusable suffix`,action:'run_flow',workflow_id:'choose-flow',inputs:{},outputs:{},...(oldNext?{next:oldNext}:{})} as any);});}
  addChoiceBranch(stepId:string):void{this.mutate(doc=>{const step=doc.steps.find(item=>item.id===stepId) as any;if(step?.action!=='choice'||step.branches.length>=50)return;step.branches.push({id:this.newBranchId(doc),label:'Option annotation',match:{value:'REPLACE_WITH_STABLE_VALUE'},next:step.branches[0]?.next??doc.steps.find(item=>item.id!==stepId)?.id??stepId});});}
  removeChoiceBranch(stepId:string,branchId:string):void{this.mutate(doc=>{const step=doc.steps.find(item=>item.id===stepId) as any;if(step?.action!=='choice'||step.branches.length<=2)return;step.branches=step.branches.filter((item:any)=>item.id!==branchId);});}
  toggleChoiceFallback(stepId:string,enabled:boolean):void{this.mutate(doc=>{const step=doc.steps.find(item=>item.id===stepId) as any;if(step?.action!=='choice')return;if(enabled)step.fallback={label:'Reviewed fallback',next:step.branches[0]?.next??doc.steps.find(item=>item.id!==stepId)?.id,reviewed:true};else delete step.fallback;});}
  setChoiceFallbackField(stepId:string,key:'label'|'next',value:string):void{this.mutate(doc=>{const step=doc.steps.find(item=>item.id===stepId) as any;if(step?.action==='choice'&&step.fallback&&value)step.fallback[key]=value;});}
  private graphDocument(): WorkflowDoc | null { const current = this.doc(); if (!current) return null; const next = structuredClone(current); connectGraph(next); this.doc.set(next); this.dirty.set(true); return next; }
  private newId(doc: WorkflowDoc): string { let n = 1, candidate = ''; const ids = new Set(doc.steps.map(step => step.id)); do { candidate = `step_${n++}`; } while (ids.has(candidate)); return candidate; }
  private appendConnected(step: any, doc: WorkflowDoc): void {
    connectGraph(doc); const selected = doc.steps.find(item => item.id === this.selectedStepId());
    if (selected && selected.action === 'decision') { const previousTrue = selected.on_true; selected.on_true = step.id; if (step.action === 'decision') step.on_true = previousTrue; else step.next = previousTrue; }
    else if (selected && selected.action === 'choice') { const targets=[...new Set([...selected.branches.map((branch:any)=>branch.next),...(selected.fallback?[selected.fallback.next]:[])])];if(targets.length!==1)throw new Error('Choose a branch destination before inserting a shared continuation.');for(const branch of selected.branches)branch.next=step.id;if(selected.fallback)selected.fallback.next=step.id;step.next=targets[0]; }
    else if (selected) { if (selected.next) step.next = selected.next; else delete step.next; selected.next = step.id; }
    else { const terminal = [...doc.steps].reverse().find(item => item.action === 'decision'||item.action==='choice' ? false : !item.next); if (terminal) terminal.next = step.id; }
    doc.steps.push(step);
  }
  addNode(kind: NodeCategory): void {
    const current = this.doc(); if (!current) return;
    const doc = structuredClone(current); connectGraph(doc); const id = this.newId(doc);
    if(kind==='choice'&&doc.steps.find(item=>item.id===this.selectedStepId())?.action==='select'){this.error.set('Replace the recorded select in place, so its fixed choice cannot run before the branch check.');return;}
    if (kind === 'decision') {
      const variable = this.flowVariables()[0] ?? 'flowValue';
      if (!doc.variables) doc.variables = {};
      if (!doc.variables[variable]) doc.variables[variable] = { source: 'flow', type: 'string' };
      if (!doc.inputs) doc.inputs = {}; if (!doc.inputs[variable]) doc.inputs[variable] = { type: 'string', required: false };
      const verifyId = this.newId({ ...doc, steps: [...doc.steps, { id }] });
      const decision = { id, label: 'Choose a path', action: 'decision', variable, operator: 'present', on_true: verifyId, on_false: verifyId };
      this.appendConnected(decision, doc);
      doc.steps.push({ id: verifyId, label: 'Continue', action: 'assert', condition: 'visible', target: { by: 'label', value: 'Element' }, next: undefined });
      delete doc.steps.at(-1)!.next;
      this.doc.set(doc); this.selectedStepId.set(id); this.dirty.set(true); this.reflowMissingPoints(doc); return;
    }
    if (kind === 'run_flow') {
      const child = this.flows().find(flow => flow.path !== this.selectedPath());
      const step = { id, label: 'Run reusable flow', action: 'run_flow', workflow_id: child?.doc.id ?? 'choose-flow', inputs: {}, outputs: {} };
      this.appendConnected(step, doc); this.doc.set(doc); this.selectedStepId.set(id); this.dirty.set(true); this.reflowMissingPoints(doc); return;
    }
    if(kind==='choice'){
      const target={by:'role',role:'combobox',name:'Choice control'},next=this.newId({...doc,steps:[...doc.steps,{id}]}),first=this.newBranchId(doc),second=this.newBranchId(doc);
      const step={id,label:'Read selected choice',action:'choice',target,branches:[{id:first,label:'First option',match:{value:'REPLACE_WITH_STABLE_VALUE'},next},{id:second,label:'Second option',match:{value:'REPLACE_WITH_STABLE_VALUE'},next}]};
      try{this.appendConnected(step,doc);}catch(error){this.error.set(error instanceof Error?error.message:'Could not add choice branch.');return;}
      doc.steps.push(step);doc.steps.push({id:next,label:'Continue after choice',action:'assert',condition:'visible',target:{by:'label',value:'Element'}} as any);this.doc.set(doc);this.selectedStepId.set(id);this.dirty.set(true);this.reflowMissingPoints(doc);return;
    }
    const step = kind === 'verify'
      ? { id, label: 'Verify result', action: 'assert', condition: 'visible', target: { by: 'label', value: 'Element' } }
      : { id, label: 'Click a control', action: 'click', target: { by: 'role', role: 'button', name: 'Continue' } };
    this.appendConnected(step, doc); this.doc.set(doc); this.selectedStepId.set(id); this.dirty.set(true); this.reflowMissingPoints(doc);
  }
  removeStep(id: string): void {
    const current=this.doc()?.steps.find(step=>step.id===id);if(current?.action==='choice'&&new Set([...current.branches.map((branch:any)=>branch.next),...(current.fallback?[current.fallback.next]:[])]).size!==1){this.error.set('Reconnect the branches to a shared continuation before removing this choice, so no path is silently dropped.');return;}
    this.mutate(doc => {
      const index = doc.steps.findIndex(step => step.id === id); if (index < 0) return;
      const removed = doc.steps[index]!; const choiceTargets=removed.action==='choice'?[...removed.branches.map((branch:any)=>branch.next),...(removed.fallback?[removed.fallback.next]:[])]:[];const fallback = removed.action === 'decision' ? removed.on_false : removed.action==='choice'?choiceTargets[0]:removed.next;
      for (const step of doc.steps) {
        if (step.action === 'decision') { if (step.on_true === id) step.on_true = fallback || step.on_false; if (step.on_false === id) step.on_false = fallback || step.on_true; }
        else if(step.action==='choice'){for(const branch of step.branches)if(branch.next===id&&fallback)branch.next=fallback;if(step.fallback?.next===id&&fallback)step.fallback.next=fallback;}
        else if (step.next === id) { if (fallback && fallback !== step.id) step.next = fallback; else delete step.next; }
      }
      doc.steps.splice(index, 1); if (!doc.steps.length) delete doc.control_flow; else if (doc.control_flow?.start === id) doc.control_flow.start = doc.steps[0]!.id;
      const layout = { ...this.points() }; delete layout[id]; this.points.set(layout); this.selectedStepId.set(doc.steps[Math.max(0, index - 1)]?.id ?? doc.steps[0]?.id ?? '');
    });
  }
  changeAction(id: string, action: string): void { this.mutate(doc => { const step = doc.steps.find(item => item.id === id); if (step) changeWorkflowAction(step, action); }); }
  changeVerifyCondition(id: string, condition: string): void { this.mutate(doc => { const step = doc.steps.find(item => item.id === id); if (!step) return; step.condition = condition; for (const key of ['expected', 'match', 'capture_as']) delete step[key]; if (['text', 'value', 'url_matches'].includes(condition)) step.expected = ''; if (condition === 'count') step.expected = 1; if (condition === 'url_matches') delete step.target; else if (!step.target) step.target = { by: 'label', value: 'Element' }; }); }
  changeDecisionOperator(id: string, operator: string): void { this.mutate(doc => { const step = doc.steps.find(item => item.id === id); if (!step) return; step.operator = operator; if (operator === 'present') delete step.value; else step.value = ''; }); }
  changeSubflow(id: string, workflowId: string): void { this.mutate(doc => { const step = doc.steps.find(item => item.id === id); if (!step) return; step.workflow_id = workflowId; const child = this.flows().find(flow => flow.doc.id === workflowId); step.inputs = {}; step.outputs = {}; if (!child) return; for (const [name] of Object.entries(child.doc.inputs ?? {})) step.inputs[name] = { value: '' }; for (const [name] of Object.entries(child.doc.outputs ?? {})) { let variable = name; if (!doc.variables) doc.variables = {}; if (!doc.variables[variable]) doc.variables[variable] = { source: 'flow', type: 'string' }; step.outputs[name] = variable; } }); }
  childFlow(id: string): WorkflowDoc | null { return this.flows().find(flow => flow.doc.id === id)?.doc ?? null; }
  childInputMappings(step: any, child: WorkflowDoc): Array<{ name: string; required: boolean; mapping: any }> { return Object.entries(child.inputs ?? {}).map(([name, value]: [string, any]) => ({ name, required: value.required !== false, mapping: step.inputs?.[name] ?? { value: '' } })); }
  childOutputMappings(step: any, child: WorkflowDoc): Array<{ name: string; variable: string }> { return Object.keys(child.outputs ?? {}).map(name => ({ name, variable: step.outputs?.[name] ?? '' })); }
  setInputMappingMode(stepId: string, name: string, mode: string): void { this.mutate(doc => { const step = doc.steps.find(item => item.id === stepId); if (!step) return; if (mode === 'variable') step.inputs[name] = { variable: '' }; else step.inputs[name] = { value: '' }; }); }
  setInputMapping(stepId: string, name: string, mode: 'variable' | 'value', value: string): void { this.mutate(doc => { const step = doc.steps.find(item => item.id === stepId); if (step) step.inputs[name] = mode === 'variable' ? { variable: value } : { value }; }); }
  setOutputMapping(stepId: string, name: string, value: string): void { this.mutate(doc => { const step = doc.steps.find(item => item.id === stepId); if (!step) return; if (!value) delete step.outputs[name]; else { if (!doc.variables) doc.variables = {}; if (!doc.variables[value]) doc.variables[value] = { source: 'flow', type: 'string' }; step.outputs[name] = value; } }); }
  setNext(id: string, target: string): void { this.mutate(doc => { connectGraph(doc); const step = doc.steps.find(item => item.id === id); if (!step) return; if (target) step.next = target; else delete step.next; }); }
  readonly knowledgeScreens=computed(()=>readKnowledgeRecords(this.snapshot()?.files??[]).filter(row=>row.doc.kind==='screen').map(row=>({
    id:String(row.doc.id),
    label:[row.doc.name??row.doc.id,row.doc.route,row.isDraft?'draft':undefined].filter(Boolean).join(' · '),
    elements:(Array.isArray(row.doc.elements)?row.doc.elements:[]).map((element:any)=>({id:String(element.id),label:String(element.description??element.id),locator:element.locator})),
  })));
  screenKey(id?:string):string{return id?.replace(/^screen:/,'')??'';}
  knownScreen(id?:string){return this.knowledgeScreens().find(screen=>screen.id===this.screenKey(id));}
  knownElement(id:string|undefined,element:string){return this.knownScreen(id)?.elements.find((item:{id:string})=>item.id===element);}
  targetMode(step: any): string { return step.target && 'screen' in step.target ? 'screen' : 'locator'; }
  useWorkflowLocator(id:string,candidate:WorkflowLocatorCandidate):void{if(candidate.verified!==true)return;this.mutate(doc=>{const step=doc.steps.find(item=>item.id===id) as any;if(step)step.target=structuredClone(candidate.target);});this.notice.set('Verified locator selected for this step.');}
  async previewWorkflowLocator(candidate:WorkflowLocatorCandidate):Promise<void>{if(!this.projectId||this.busy())return;this.error.set('');this.notice.set('');try{const refreshed=await fetch('/studio/api/flow-recording',{credentials:'same-origin',headers:{Accept:'application/json'}}),view=await refreshed.json() as{project_id?:string;browser_sessions?:Array<{browser_session_id:string;operator_owned?:boolean}>;message?:string};if(!refreshed.ok)throw new Error(view.message??'Could not refresh the active browser tabs.');if(view.project_id!==this.projectId)throw new Error('The selected project changed. Refresh Studio before previewing.');const session=(view.browser_sessions??[]).find(item=>item.operator_owned)??view.browser_sessions?.[0];if(!session)throw new Error('Open the project browser and select an eligible tab before previewing a locator.');const response=await fetch('/studio/api/flow-recording/preview',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({project_id:this.projectId,browser_session_id:session.browser_session_id,target:candidate.target})}),result=await response.json() as{message?:string};if(!response.ok)throw new Error(result.message??'Could not preview this locator on the active tab.');this.notice.set(result.message??'One matching control is highlighted briefly on the active tab.');}catch(error){this.error.set(error instanceof Error?error.message:'Could not preview this locator on the active tab.');}}
  changeTargetMode(id: string, mode: string): void { this.mutate(doc => { const step = doc.steps.find(item => item.id === id); if (!step) return; step.target = mode === 'screen' ? { screen: '', element: '' } : { by: 'label', value: '' }; }); }
  setScreenTarget(id: string, key: 'screen' | 'element', value: string): void { this.mutate(doc => { const step = doc.steps.find(item => item.id === id); if (step) { if (!step.target || !('screen' in step.target)) step.target = { screen: '', element: '' }; if(key==='screen'&&this.screenKey(step.target.screen)!==this.screenKey(value))step.target.element=''; step.target[key] = value; } }); }
  changeLocator(id: string, by: string): void { this.mutate(doc => { const step = doc.steps.find(item => item.id === id); if (!step) return; step.target = by === 'role' ? { by, role: 'button', name: '' } : { by, value: '' }; }); }
  setLocatorField(id: string, key: string, value: string): void { this.mutate(doc => { const step = doc.steps.find(item => item.id === id); if (step?.target?.by) { if (value === '' && key === 'name') delete step.target[key]; else step.target[key] = value; } }); }
  setCaptureVariable(id: string, name: string): void { this.mutate(doc => { const step = doc.steps.find(item => item.id === id); if (!step) return; if (!doc.variables) doc.variables = {}; if (name) { doc.variables[name] ??= { source: 'flow', type: 'string' }; step.capture_as = name; } else delete step.capture_as; }); }
  addFlowInput(): void { const name = this.inputNameDraft().trim(); if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/.test(name)) { this.error.set('Use a simple input name, such as invoiceId.'); return; } this.mutate(doc => { doc.inputs ??= {}; doc.variables ??= {}; doc.inputs[name] = { type: 'string', required: this.inputRequiredDraft() === 'required' }; doc.variables[name] = { source: 'flow', type: 'string' }; }); this.inputNameDraft.set(''); this.error.set(''); }
  removeFlowInput(name: string): void { this.mutate(doc => { delete doc.inputs?.[name]; if (doc.variables?.[name]?.source === 'flow') delete doc.variables[name]; }); }
  addFlowVariable(): void { const name = this.variableNameDraft().trim(); if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/.test(name)) { this.error.set('Use a simple variable name, such as invoiceId.'); return; } this.mutate(doc => { doc.variables ??= {}; doc.variables[name] = { source: 'flow', type: 'string' }; }); this.variableNameDraft.set(''); this.error.set(''); }
  addFlowOutput(): void { const name = this.outputNameDraft().trim(), variable = this.flowOutputVariableDraft(); if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/.test(name) || !variable) { this.error.set('Give the output a name and choose its source variable.'); return; } this.mutate(doc => { doc.outputs ??= {}; doc.outputs[name] = { type: 'string', from_variable: variable }; }); this.outputNameDraft.set(''); this.error.set(''); }
  setFlowOutput(name: string, variable: string): void { this.mutate(doc => { if (doc.outputs?.[name] && variable) doc.outputs[name].from_variable = variable; }); }
  removeFlowOutput(name: string): void { this.mutate(doc => { delete doc.outputs?.[name]; }); }

  reviewWorkflowDeletion(dialog: HTMLDialogElement): void {
    const state = this.snapshot(), workflow = this.doc(), path = this.selectedPath();
    if (!state || !workflow || !path || state.stale || this.busy()) return;
    const persisted = this.flows().find(file => file.path === path);
    const id = persisted?.doc.id ?? workflow.id;
    const callers = this.flows().filter(file => file.path !== path && file.doc.steps.some(step => step.action === 'run_flow' && step.workflow_id === id)).map(file => file.doc.name);
    this.deleteTarget.set({ path, id, name: persisted?.doc.name ?? workflow.name, saved: state.files.some(file => file.path === path),
      published: state.source_paths.includes(path), hasEdits: Boolean(persisted?.isDraft || this.dirty()), callers });
    setTimeout(() => { if (dialog.isConnected && this.deleteTarget()?.path === path && !dialog.open) dialog.showModal(); });
  }
  async deleteWorkflow(dialog: HTMLDialogElement): Promise<void> {
    const target = this.deleteTarget(), state = this.snapshot();
    if (!target || !state || state.stale || target.callers.length || this.busy() || target.path !== this.selectedPath()) return;
    if (!target.saved) {
      this.flowFiles.update(files => files.filter(file => file.path !== target.path));
      const next = this.flows()[0];
      if (next) this.openFlow(next);
      else { this.selectedPath.set(''); this.doc.set(null); this.selectedStepId.set(''); this.dirty.set(false); }
      this.notice.set('Unpublished workflow draft removed.');
      dialog.close(); return;
    }
    this.busy.set(true); this.error.set(''); this.notice.set('');
    try {
      const result = await this.api.changeWorkflowDeletion({ action: 'delete', path: target.path, workflow_id: target.id, project_id: this.projectId, base_revision: state.source_revision, draft_revision: state.draft_revision });
      dialog.close();
      await this.load();
      this.notice.set(result.staged ? 'Workflow deletion staged. The published workflow is still live.' : 'Unpublished workflow draft removed.');
    } catch (error) {
      dialog.close();
      this.error.set(error instanceof Error ? error.message : 'Could not delete the workflow.');
    } finally { this.busy.set(false); }
  }
  async restoreWorkflow(target: { path: string; id: string }): Promise<void> {
    const state = this.snapshot();
    if (!state || state.stale || this.busy() || this.dirty()) return;
    this.busy.set(true); this.error.set(''); this.notice.set('');
    try {
      await this.api.changeWorkflowDeletion({ action: 'restore', path: target.path, workflow_id: target.id, project_id: this.projectId, base_revision: state.source_revision, draft_revision: state.draft_revision });
      this.selectedPath.set(target.path);
      await this.load();
      this.notice.set('Deletion undone. The published workflow is still live.');
    } catch (error) { this.error.set(error instanceof Error ? error.message : 'Could not undo workflow deletion.'); }
    finally { this.busy.set(false); }
  }

  newFlow(): void {
    const snapshot = this.snapshot(); if (!snapshot) { this.error.set('Load the project before creating a flow.'); return; }
    if (this.dirty() && !confirm('Discard your unsaved diagram changes and create a new flow?')) return;
    let id = `workflow_${new Date().toISOString().slice(0, 10).replaceAll('-', '')}`, suffix = 1;
    const existing = new Set([...this.flows().map(flow => flow.doc.id), ...(snapshot.workflow_deletions ?? []).map(flow => flow.id)]); while (existing.has(id)) id = `workflow_${new Date().toISOString().slice(0, 10).replaceAll('-', '')}_${suffix++}`;
    const doc = createWorkflow(id); const filePath = `knowledge/workflows/${id}.json`;
    this.flowFiles.set([...this.flowFiles(), { path: filePath, doc, isDraft: true }]); this.selectedPath.set(filePath); this.doc.set(doc); this.selectedStepId.set(doc.steps[0]!.id); this.points.set(readLayout(this.projectId, doc.id, doc)); this.dirty.set(true); this.notice.set('New flow created in the editor. Save draft to validate it.');
  }
  async saveDraft(): Promise<void> {
    const current = this.doc(), state = this.snapshot(); if (!current || !state) return;
    if (state.stale) { this.error.set('Project files changed outside Studio. Reload the project before saving.'); return; }
    this.busy.set(true); this.error.set(''); this.notice.set('');
    try {
      const result = await this.api.save({ base_revision: state.source_revision, draft_revision: state.draft_revision, changes: this.mergedDraftChanges(this.selectedPath(), dumpWorkflow(current, this.selectedPath())) }, this.projectId);
      if (result.stale) throw new Error('Project files changed outside Studio. Reload before saving.');
      if (!result.draft_revision) throw new Error('Studio saved the file without creating a draft revision. Reload the project and try again.');
      const valid = await this.api.validate(result.draft_revision);
      const refreshed = await this.api.get(); this.snapshot.set(refreshed); this.validation.set(valid); this.flowFiles.set(readWorkflowFiles(refreshed.files));
      const active = this.flowFiles().find(flow => flow.path === this.selectedPath()); if (active) this.doc.set(structuredClone(active.doc));
      this.dirty.set(false); writeLayout(this.projectId, current.id, this.points());
      this.notice.set(valid.valid ? 'Draft saved and validated. It is not active until you publish it.' : 'Draft saved. Resolve the validation issues below before publishing.');
    } catch (error) { this.error.set(error instanceof Error ? error.message : 'Could not save the workflow draft.'); }
    finally { this.busy.set(false); }
  }
  async publish(): Promise<void> {
    const state = this.snapshot(); if (!state?.draft_revision || !this.validation()?.valid || state.stale || this.dirty()) { this.error.set('Save and validate a clean draft before publishing.'); return; }
    const deletions = state.workflow_deletions ?? [];
    if (deletions.length && !confirm(`Publish this project draft and permanently remove ${deletions.length === 1 ? deletions[0]!.name : deletions.length + ' workflows'}?`)) return;
    this.busy.set(true); this.error.set(''); this.notice.set('');
    try { const result = await this.api.publish(state.source_revision, state.draft_revision, this.projectId); await this.load(); this.notice.set(result.published ? 'Validated workflows published to the current project.' : 'The workflow draft was not published.'); }
    catch (error) {
      if(error instanceof StudioDraftApiError&&error.diagnostics.length)this.validation.set({...state.validation,valid:false,diagnostics:error.diagnostics});
      this.error.set(error instanceof Error ? error.message : 'Could not publish the workflow draft.');
    }
    finally { this.busy.set(false); }
  }
  @HostListener('window:pointermove', ['$event']) moveDrag(event: PointerEvent): void { if (!this.drag) return; const rect = this.drag.canvas.getBoundingClientRect(); const x = Math.max(20, Math.round(event.clientX - rect.left - this.drag.offsetX)), y = Math.max(20, Math.round(event.clientY - rect.top - this.drag.offsetY)); this.points.set({ ...this.points(), [this.drag.id]: { x, y } }); this.dirty.set(true); }
  @HostListener('window:pointerup') endDrag(): void { this.drag = null; }
  beginDrag(event: PointerEvent, id: string): void { if ((event.target as HTMLElement).closest('input,select,textarea')) return; const canvas = (event.currentTarget as HTMLElement).parentElement; if (!canvas) return; const rect = (event.currentTarget as HTMLElement).getBoundingClientRect(); this.drag = { id, offsetX: event.clientX - rect.left, offsetY: event.clientY - rect.top, canvas }; }
}
