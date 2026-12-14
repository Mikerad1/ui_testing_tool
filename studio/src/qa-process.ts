import { QaExecutionComponent } from './qa-execution';
import { ChangeDetectionStrategy, Component, Input, OnChanges, OnDestroy, computed, output, signal } from '@angular/core';
import { QaJiraPublishComponent } from './qa-jira-publish';
import { Button } from '@ui-sdk/angular/button';
import type { StudioQaProcessSetup as Setup, StudioQaProcessView as Run } from '../../src/studio/qa-process-contract';

@Component({
  selector: 'umb-qa-process',
  imports: [Button, QaJiraPublishComponent, QaExecutionComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrl: './qa-process.css',
  template: `
    <section class="process" aria-label="QA Process">
      <header class="process-title">
        <div>
          <h2>{{heading()}}</h2>
          <p>{{executing() ? 'Review the environment and exact scenario selection. Evidence stays attached to this QA run.' : publishing() ? 'Choose the exact Jira destination and review the write before creating tests.' : run() ? 'Scope, source evidence and review status for this QA run.' : 'Enter exact work records. Forge gathers live context directly into this run.'}}</p>
        </div>
        <span class="status" [attr.data-state]="executing() ? (run()?.execution?.attempt?.status === 'completed' ? 'ready' : 'queued') : run()?.collection || 'idle'" role="status">{{executing() ? executionStatusLabel() : publishing() ? 'Review before write' : statusLabel()}}</span>
      </header>

      <ol class="stages" aria-label="QA process stages">
        @for (label of stages; track label; let i = $index) {
          <li [class.done]="i < step() && i !== 3" [attr.aria-current]="i === step() ? 'step' : null">
            <span aria-hidden="true">{{i + 1}}</span> {{label}}
          </li>
        }
      </ol>
      @if (error()) { <div class="notice failure" role="alert">{{error()}}</div> }
      @if (executing() && run()?.execution && run(); as active) {
        <div class="actions"><button uiButton type="button" (click)="backToReview()">Back to scenario review</button></div>
        @defer (on immediate) {
          <umb-qa-execution [view]="active.execution!" [runId]="active.run_id" [revision]="active.review!.revision" [busy]="busy()"
            (approval)="approveExecution($event)" (page)="page($event)" (history)="historyRun.emit(active.run_id)" />
        } @placeholder { <p role="status">Loading execution scope…</p> }
      } @else if (publishing() && run()?.review?.approved && run(); as active) {
        <div class="actions">
          <button uiButton type="button" (click)="backToReview()">Back to scenario review</button>
          <button uiButton type="button" (click)="showExecution()" [disabled]="busy()">Review browser execution</button>
        </div>
        @defer (on immediate) {
          <umb-qa-jira-publish [projectId]="projectId" [runId]="active.run_id" [revision]="active.review!.revision" />
        } @placeholder { <p role="status">Loading Jira publication…</p> }
      } @else if (run(); as active) {
        @if (active.collection === 'failed') {
          <div class="notice failure" role="alert">
            <strong>Context collection stopped.</strong> No scenarios were approved, published, or executed by this action.
          </div>
        }
        @if (active.review; as review) {
          <section class="panel review-panel" aria-labelledby="qa-review-heading">
            <header class="process-title">
              <div><h3 id="qa-review-heading">Review scenarios</h3><p class="revision">Scenario-set revision: <code>{{review.revision}}</code></p></div>
              <span class="status" [attr.data-state]="review.approved ? 'ready' : 'queued'">{{review.approved ? 'Approved' : 'Validated draft'}}</span>
            </header>
            <div class="coverage" aria-label="Requirement coverage">
              <strong>{{review.coverage.percent}}%</strong><span>{{review.coverage.covered}} of {{review.coverage.total}} requirements covered</span>
              @if (review.coverage.missing.length) { <span>Uncovered: {{review.coverage.missing.join(', ')}}</span> }
            </div>
            @if (active.warnings.length) {
              <div class="notice warning"><strong>Evidence to review</strong><ul>
                @for (warning of active.warnings; track warning) { <li>{{warning}}</li> }
              </ul></div>
            }
            <div class="review-grid">
              <div>
                <ul class="scenario-list" aria-label="Validated scenarios">
                  @for (scenario of review.scenarios; track scenario.id) {
                    <li>
                      <div class="scenario-title">
                        @if (active.lifecycle.generation_status === 'awaiting_review') {
                          <label><input type="checkbox" [checked]="selected().includes(scenario.id)" (change)="toggle(scenario.id)" [disabled]="busy()"> Approve {{scenario.title}}</label>
                        } @else {
                          <strong>{{scenario.title}}</strong>
                          @if (review.approved && review.selected_ids.includes(scenario.id)) { <span class="source-kind">Approved</span> }
                        }
                        <small class="revision">{{scenario.id}}</small>
                      </div>
                      <details [open]="$first">
                        <summary>BDD steps, requirements and evidence</summary>
                        <p>{{scenario.description}}</p>
                        <ol class="gherkin">
                          @for (step of scenario.steps; track $index) { <li><strong>{{humanize(step.keyword)}}</strong> {{step.text}}</li> }
                        </ol>
                        <div class="criteria-links">
                          @for (requirement of scenario.requirements; track requirement.id) {
                            <div><strong>{{requirement.title}}</strong>
                              @if (requirement.url) { <a [href]="requirement.url" target="_blank" rel="noopener noreferrer">Jira source</a> }
                              @if (requirement.criteria.length) { <ul>@for (criterion of requirement.criteria; track $index) { <li>{{criterion}}</li> }</ul> }
                            </div>
                          }
                        </div>
                        @if (scenario.evidence_ids.length) { <p class="revision">Evidence: {{scenario.evidence_ids.join(', ')}}</p> }
                        @for (assumption of scenario.assumptions; track $index) { <p>Assumption: {{assumption}}</p> }
                      </details>
                    </li>
                  }
                </ul>
                @if (active.scenario_count > 5) {
                  <nav class="actions" aria-label="Scenario pages">
                    <button uiButton type="button" [disabled]="review.offset === 0 || busy()" (click)="page(review.offset - 5)">Previous</button>
                    <span>{{review.offset + 1}}–{{review.offset + review.scenarios.length}} of {{active.scenario_count}}</span>
                    <button uiButton type="button" [disabled]="review.offset + 5 >= active.scenario_count || busy()" (click)="page(review.offset + 5)">Next</button>
                  </nav>
                }
              </div>
              @if (active.lifecycle.generation_status === 'awaiting_review') {
                <aside class="review-actions" aria-label="Review decision">
                  <form (submit)="requestChanges($event, changeTarget.value, feedback.value)">
                    <h4>Request a targeted change</h4>
                    <label>Scenario
                      <select #changeTarget required>
                        @for (scenario of review.scenarios; track scenario.id) { <option [value]="scenario.id">{{scenario.title}}</option> }
                      </select>
                    </label>
                    <label>What should change? <textarea #feedback required maxlength="500" rows="3"></textarea></label>
                    <button uiButton type="submit" [disabled]="busy()">Request changes</button>
                  </form>
                  <form (submit)="approve($event, confirmed())">
                    <h4>Approve this revision</h4>
                    <p>{{selected().length}} selected. Approval makes an execution handoff available, but does not run the browser or publish tests.</p>
                    <label class="confirm-label"><input #confirmReview type="checkbox" required [checked]="confirmed()" (change)="confirmed.set(confirmReview.checked)" [disabled]="busy() || !selected().length"> I reviewed this exact revision and approve the selected scenarios.</label>
                    <button uiButton type="submit" class="primary" [disabled]="busy() || !selected().length">Approve selected scenarios</button>
                  </form>
                </aside>
              } @else {
                <aside class="notice">
                  <p>{{review.approved ? 'This selection is approved. Publication and execution use separate actions.' : 'The prior revision is shown for reference. Review the next validated revision before approving.'}}</p>
                  @if (review.approved) {
                    <div class="actions review-actions">
                      <button uiButton type="button" (click)="publishing.set(true)">Review Jira publication</button>
                      <button uiButton type="button" (click)="showExecution()" [disabled]="busy()">{{active.execution?.attempt ? 'View browser execution' : 'Review browser execution'}}</button>
                    </div>
                  }
                </aside>
              }
            </div>
          </section>
        }
        <div class="columns" [class.review]="active.collection === 'ready'">
          <section class="panel" aria-labelledby="qa-source-heading">
            <h3 id="qa-source-heading">{{active.collection === 'ready' ? 'Source provenance' : 'Collection progress'}}</h3>
            <p class="mono"><strong>{{active.issue_key}}</strong><span aria-hidden="true"> · </span> Work item {{active.work_item_id}}</p>
            @if (active.collection === 'queued' || active.collection === 'pending') {
              <p class="notice" role="status">Waiting for Forge to return the selected Jira and Azure DevOps records.</p>
            }
            @if (active.sources.length) {
              <ul class="sources">
                @for (source of active.sources; track source.url + source.revision) {
                  <li>
                    <span class="source-kind">{{source.kind}}</span>
                    <a [href]="source.url" target="_blank" rel="noopener noreferrer">{{source.label}}</a>
                    @if (source.detail) { <small>{{source.detail}}</small> }
                    <small class="mono revision">Revision: {{source.revision}}</small>
                  </li>
                }
              </ul>
            }
            @if (active.problems.length || active.truncated || (active.warnings.length && !active.review)) {
              <div class="notice warning">
                <strong>{{active.collection === 'ready' ? 'Some evidence is incomplete' : 'What stopped collection'}}</strong>
                <ul>
                  @for (problem of active.problems; track $index) { <li>{{problemText(problem.code, problem.source)}}</li> }
                  @if (!active.review) { @for (warning of active.warnings; track warning) { <li>{{warning}}</li> } }
                  @if (active.truncated) { <li>Forge applied collection limits. Check the linked sources for omitted evidence.</li> }
                </ul>
              </div>
            }
            <div class="actions">
              @if (active.retryable && active.collection !== 'ready') {
                <button uiButton type="button" class="primary" (click)="advance()" [disabled]="busy()">{{busy() ? 'Checking Forge…' : active.collection === 'failed' ? 'Retry collection' : 'Check context status'}}</button>
              }
              <button uiButton type="button" (click)="edit(active)" [disabled]="busy()">Edit work records</button>
              @if (active.collection === 'ready') {
                <button uiButton type="button" (click)="open(active.run_id)" [disabled]="busy()">Refresh run</button>
                @if (!active.context_revision && active.lifecycle.generation_status === 'generating') {
                  <button uiButton type="button" (click)="prepare()" [disabled]="busy()">Prepare context for agent</button>
                }
              }
            </div>
          </section>
          <aside class="panel" aria-labelledby="qa-agent-heading">
            <h3 id="qa-agent-heading">{{active.collection === 'ready' ? 'Agent workspace' : 'Run trace'}}</h3>
            <dl class="trace">
              <div><dt>QA run</dt><dd class="mono revision">{{active.run_id}}</dd></div>
              <div><dt>Context</dt><dd>{{statusLabel()}}</dd></div>
              <div><dt>Scenarios</dt><dd>{{agentState(active)}}</dd></div>
              <div><dt>Execution</dt><dd>{{humanize(active.lifecycle.execution_status)}}</dd></div>
            </dl>
            @if (active.lifecycle.generation_status === 'awaiting_generation') {
              <p class="notice">Ask your UMB-connected agent to resume QA run <code class="revision">{{active.run_id}}</code>. Use this ID rather than starting another run.</p>
            }
            @if (active.lifecycle.generation_status === 'blocked') {
              <p class="notice warning" role="status">{{active.summary}} Review any questions below or edit the work records.</p>
            }
            @if (active.questions.length) {
              <h4>Questions for you</h4>
              @for (question of active.questions; track question.id) {
                <form class="question" (submit)="respond($event, question.id, reply.value)">
                  <label [for]="'reply-' + question.id">{{question.text}}</label>
                  <textarea #reply [id]="'reply-' + question.id" rows="3" required maxlength="500" [value]="question.answer || ''" [disabled]="busy() || !active.can_respond"></textarea>
                  @if (question.answer) { <small>Response saved to this run.</small> }
                  @if (active.can_respond) { <button uiButton type="submit" [disabled]="busy()">{{question.answer ? 'Update response' : 'Save response'}}</button> }
                </form>
              }
            } @else {
              <p>{{active.collection === 'ready' ? 'No clarification is waiting for you.' : 'Agent work can begin after context is available.'}}</p>
            }
            <p class="notice">Publishing and browser execution require separate approval.</p>
          </aside>
        </div>
      } @else {
        <div class="columns">
          <section class="panel" aria-labelledby="qa-request-heading">
            <h3 id="qa-request-heading">Source request</h3>
            @if (loading()) { <p role="status">Loading scoped connectors…</p> }
            @else if (!setup()?.enabled) {
              <p class="notice">Enable QA in QA policy for this project before starting a run.</p>
            } @else if (!available().length) {
              <p class="notice warning">No Forge Jira connector is ready for this project. Configure the server-side connector, then refresh.</p>
              <button uiButton type="button" (click)="load()">Refresh connectors</button>
            } @else {
              <form (submit)="start($event, connector.value, issue.value, workItem.value)">
                <div class="fields">
                  <label>Jira connector
                    <select #connector required [value]="selection().connector" (change)="choose(connector.value)">
                      @for (item of available(); track item.id) { <option [value]="item.id">{{item.label}}</option> }
                    </select>
                  </label>
                  <label>Jira issue key <input #issue required maxlength="33" placeholder="e.g. QA-123" [value]="selection().issue" autocapitalize="characters" spellcheck="false"></label>
                  <label>Azure DevOps work item ID <input #workItem required inputmode="numeric" pattern="[0-9]{1,10}" maxlength="10" placeholder="e.g. 4021" [value]="selection().workItem"></label>
                </div>
                <div class="notice mapping">
                  <strong>Selected project mapping</strong>
                  <span>{{projectId}} · Jira {{selectedProjectsLabel()}}</span>
                </div>
                <div class="preview">
                  <strong>Source preview</strong>
                  <p>Forge reads one Jira issue, one Azure DevOps work item, and the PRs explicitly linked to that work item.</p>
                </div>
                <button uiButton type="submit" class="primary" [disabled]="busy()">{{busy() ? 'Starting run…' : 'Gather Forge context'}}</button>
              </form>
            }
          </section>
          <aside class="panel" aria-labelledby="qa-next-heading">
            <h3 id="qa-next-heading">What happens next</h3>
            <ol class="next">
              <li><strong>Gather context</strong><span>Forge reads the selected records and returns source links and any limits.</span></li>
              <li><strong>Review scenarios</strong><span>Check coverage and respond to questions before approving.</span></li>
              <li><strong>Approve any write or run</strong><span>Starting this request does not publish tests or open a browser.</span></li>
            </ol>
            @if (setup()?.recent?.length) {
              <h4>Recent QA runs</h4>
              <ul class="recent">
                @for (item of setup()?.recent; track item.run_id) {
                  <li><button uiButton type="button" (click)="open(item.run_id)" [disabled]="busy()">Open {{item.issue_key}} <small>{{item.created_at.slice(0, 10)}}</small></button></li>
                }
              </ul>
            }
          </aside>
        </div>
      }
    </section>
  `,
})
export class QaProcessComponent implements OnChanges, OnDestroy {
  @Input({ required: true }) projectId = '';
  readonly stages = ['Source', 'Context', 'Scenarios', 'Publish', 'Run'];
  readonly setup = signal<Setup | null>(null);
  readonly run = signal<Run | null>(null);
  readonly loading = signal(false);
  readonly busy = signal(false);
  readonly selected = signal<string[]>([]);
  readonly confirmed = signal(false);
  readonly publishing = signal(false);
  readonly executing = signal(false);
  readonly historyRun = output<string>();
  readonly error = signal('');
  readonly selection = signal({ connector: '', issue: '', workItem: '' });
  readonly available = computed(() => this.setup()?.connectors.filter(item => item.available) ?? []);
  readonly selectedConnector = computed<Setup["connectors"][number] | undefined>(() => this.available().find(item => item.id === this.selection().connector) ?? this.available()[0]);
  readonly selectedProjectsLabel = computed(() => this.selectedConnector()?.jira_projects.join(', ') ?? 'not selected');
  readonly step = computed(() => {
    const run = this.run();
    if (!run) return 0;
    if (this.executing() && run.execution) return 4;
    if (this.publishing() && run.review?.approved) return 3;
    if (run.collection !== 'ready') return 1;
    return run.lifecycle.execution_status === 'not_started' ? 2 : 4;
  });
  readonly heading = computed(() => {
    const run = this.run();
    return this.executing() ? run?.execution?.attempt ? 'Browser execution' : 'Approve browser execution' : this.publishing() ? 'Publish reviewed tests' : !run ? 'Start a QA run' : run.collection === 'failed' ? 'Context is incomplete'
      : run.collection === 'ready' ? 'Forge context ready' : 'Gathering Forge context';
  });
  readonly statusLabel = computed(() => {
    switch (this.run()?.collection) {
      case 'pending': return 'Collecting';
      case 'failed': return 'Needs attention';
      case 'ready': return 'Context ready';
      case 'queued': return 'Queued';
      default: return 'Ready to gather';
    }
  });
  private controller?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private startAttempt?: { key: string; request_id: string; requested_at: string };
  private polls = 0;
  private executionPolls = 0;

  ngOnChanges(): void {
    this.stop();
    this.controller = new AbortController();
    this.run.set(null);
    this.selected.set([]);
    this.setup.set(null);
    this.publishing.set(false);
    this.executing.set(false);
    this.selection.set({ connector: '', issue: '', workItem: '' });
    this.startAttempt = undefined;
    this.busy.set(false);
    this.polls = 0;
    void this.load();
  }
  ngOnDestroy(): void { this.stop(); }

  private stop(): void { this.controller?.abort(); this.clearTimer(); }
  private clearTimer(): void { if (this.timer !== undefined) clearTimeout(this.timer); this.timer = undefined; }
  choose(connector: string): void { this.selection.update(current => ({...current, connector})); }

  async load(): Promise<void> {
    const signal = this.controller?.signal;
    if (!signal || !this.projectId) return;
    this.loading.set(true);
    this.error.set('');
    try {
      const setup = await this.api<Setup>(signal);
      if (!signal.aborted) {
        this.setup.set(setup);
        if (!this.selectedConnector()) this.choose('');
        else this.choose(this.selectedConnector()!.id);
      }
    } catch (error) { if (!signal.aborted) this.showError(error); }
    finally { if (!signal.aborted) this.loading.set(false); }
  }

  async start(event: Event, connector: string, issue: string, workItem: string): Promise<void> {
    event.preventDefault();
    const workItemId = Number(workItem);
    if (!/^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]{0,11}$/i.test(issue.trim())
      || !Number.isInteger(workItemId) || workItemId < 1 || workItemId > 2_147_483_647) {
      this.error.set('Enter a valid Jira issue key and a positive Azure DevOps work item ID.'); return;
    }
    const key = JSON.stringify([connector, issue.trim().toUpperCase(), workItemId]);
    if (this.startAttempt?.key !== key) {
      this.startAttempt = { key, request_id: crypto.randomUUID(), requested_at: new Date().toISOString() };
    }
    this.polls = 0;
    await this.action({ action: 'start', connector_id: connector, issue_key: issue.trim(), work_item_id: workItemId,
      request_id: this.startAttempt.request_id, requested_at: this.startAttempt.requested_at });
    if (this.run()?.collection === 'queued') await this.advance();
  }

  async open(run_id: string): Promise<void> {
    this.polls = 0;
    await this.action(undefined, run_id, 0);
  }

  async advance(): Promise<void> {
    const run = this.run();
    if (run?.retryable && run.collection !== 'ready') await this.action({ action: 'advance', run_id: run.run_id });
  }

  async prepare(): Promise<void> {
    const run = this.run();
    if (run) await this.action({ action: 'advance', run_id: run.run_id });
  }

  async showExecution(): Promise<void> {
    const run = this.run();
    if (!run?.execution || this.busy()) return;
    this.publishing.set(false);
    this.executing.set(true);
    this.executionPolls = 0;
    await this.page(0);
  }

  backToReview(): void {
    this.publishing.set(false);
    this.executing.set(false);
    this.clearTimer();
    void this.page(0);
  }

  executionStatusLabel(): string {
    const execution = this.run()?.execution;
    if (execution?.permit) return 'Waiting for agent';
    if (execution?.attempt) return execution.attempt.status === 'claimed' ? 'Running' : this.humanize(execution.attempt.status);
    return 'Awaiting approval';
  }

  async approveExecution(scope: string): Promise<void> {
    const run = this.run();
    if (!run?.review || run.execution?.scope !== scope || !this.executing()) return;
    this.executionPolls = 0;
    await this.action({ action: 'approve_execution', run_id: run.run_id, revision: run.review.revision, scope, confirmed: true });
  }

  async page(offset: number): Promise<void> {
    const run = this.run();
    if (run) await this.action(undefined, run.run_id, offset);
  }

  toggle(id: string): void {
    this.confirmed.set(false);
    this.selected.update(items => items.includes(id) ? items.filter(item => item !== id) : [...items, id]);
  }

  async approve(event: Event, confirmed: boolean): Promise<void> {
    event.preventDefault();
    const run = this.run();
    if (!confirmed || !run?.review || !this.selected().length || run.lifecycle.generation_status !== 'awaiting_review') return;
    await this.action({ action: 'review', run_id: run.run_id, revision: run.review.revision, request_id: crypto.randomUUID(),
      decision: 'approve_and_execute', scenario_ids: this.selected(), confirmed: true });
  }

  async requestChanges(event: Event, scenarioId: string, comment: string): Promise<void> {
    event.preventDefault();
    const run = this.run();
    if (!run?.review || !comment.trim() || run.lifecycle.generation_status !== 'awaiting_review') return;
    await this.action({ action: 'review', run_id: run.run_id, revision: run.review.revision, request_id: crypto.randomUUID(),
      decision: 'request_changes', scenario_ids: [scenarioId], feedback: [{ scenario_id: scenarioId, comment: comment.trim() }], confirmed: true });
  }

  async respond(event: Event, question_id: string, answer: string): Promise<void> {
    event.preventDefault();
    const run = this.run();
    if (run?.can_respond && answer.trim()) await this.action({ action: 'respond', run_id: run.run_id, question_id, answer });
  }

  edit(run: Run): void {
    this.clearTimer();
    this.selection.set({ connector: run.connector_id, issue: run.issue_key, workItem: String(run.work_item_id) });
    this.run.set(null);
    this.publishing.set(false);
    this.executing.set(false);
    this.selected.set([]);
    this.startAttempt = undefined;
    void this.load();
  }

  agentState(run: Run): string {
    if (run.collection !== 'ready') return 'Waiting for context';
    const status = run.lifecycle.generation_status;
    if (status === 'generating' && run.scenario_count === 0) return 'Waiting for generation';
    if (status === 'awaiting_generation') return 'Ready for agent';
    if (status === 'awaiting_review') return `Awaiting review · ${run.scenario_count} scenarios`;
    return this.humanize(status);
  }
  humanize(value: string): string {
    const text = value.replaceAll('_', ' ');
    return text[0]?.toUpperCase() + text.slice(1);
  }
  problemText(code: string, source: string): string {
    const names: Record<string, string> = { jira: 'Jira', azure_devops: 'Azure DevOps', pull_requests: 'Linked pull requests', transport: 'Forge' };
    const messages: Record<string, string> = {
      not_found: 'The selected record could not be read. Check the ID and connector permissions.',
      permission_denied: 'The connector cannot read one or more records. Check its project access.',
      missing_links: 'No linked pull requests were found on the selected work item.',
      unverified_link: 'The association between the selected records could not be verified.',
      provider_unavailable: 'The provider is unavailable. Retry collection.',
      timeout: 'The provider did not finish in time. Retry collection.',
      capacity_exceeded: 'Some evidence exceeded a collection limit.',
      invalid_response: 'The provider returned unexpected evidence. Check the connector configuration.',
      idempotency_conflict: 'Forge could not resume this request. Check the original connector or edit the work records.',
    };
    return `${names[source] || 'Provider'}: ${messages[code] || 'Check the connector and work records.'}`;
  }

  private async action(body?: Record<string, unknown>, runId?: string, offset = 0): Promise<void> {
    const signal = this.controller?.signal;
    if (this.busy() || !signal || signal.aborted) return;
    this.clearTimer();
    this.busy.set(true);
    this.error.set('');
    let next: Run | undefined;
    try {
      next = await this.api<Run>(signal, body, runId, offset);
      if (!signal.aborted) {
        const current = this.run();
        if (current?.run_id !== next.run_id || current?.review?.revision !== next.review?.revision
            || current?.lifecycle.generation_status !== next.lifecycle.generation_status) { this.selected.set([]); this.confirmed.set(false); }
        this.run.set(next);
      }
    } catch (error) { if (!signal.aborted) this.showError(error); }
    finally { if (!signal.aborted) this.busy.set(false); }
    if (next && !signal.aborted && next.retryable && (next.collection === 'pending' || next.collection === 'queued') && this.polls++ < 20) {
      this.timer = setTimeout(() => void this.advance(), Math.max(500, next.retry_after_ms));
    } else if (next && !signal.aborted && this.executing() && (next.execution?.permit || next.execution?.attempt?.status === 'claimed') && this.executionPolls++ < 40) {
      const id = next.run_id, visibleOffset = next.execution.offset;
      this.timer = setTimeout(() => { if (this.executing()) void this.action(undefined, id, visibleOffset); }, 3_000);
    } else if (next && !signal.aborted && next.collection === 'ready'
        && ['generating', 'awaiting_generation', 'revising'].includes(next.lifecycle.generation_status) && this.polls++ < 30) {
      const id = next.run_id;
      this.timer = setTimeout(() => void this.action(undefined, id), 2_000);
    }
  }
  private showError(error: unknown): void { this.error.set(error instanceof Error ? error.message : 'QA Process could not be loaded.'); }
  private async api<T>(signal: AbortSignal, body?: Record<string, unknown>, runId?: string, offset = 0): Promise<T> {
    const query = new URLSearchParams({ project_id: this.projectId });
    if (runId) { query.set('run_id', runId); query.set('scenario_offset', String(offset)); }
    const response = await fetch('/studio/api/qa/process' + (body ? '' : '?' + query), {
      signal, credentials: 'same-origin', ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, project_id: this.projectId }) } : {}),
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => null) as { error?: string; message?: string } | null;
      throw new Error(failure?.message ?? (response.status === 401 ? 'Your Studio session ended. Sign in again.'
        : failure?.error === 'project_changed' ? 'The active project changed. Reopen QA runs.' : 'QA Process could not read that request. Refresh and try again.'));
    }
    return await response.json() as T;
  }
}
