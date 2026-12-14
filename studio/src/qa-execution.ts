import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { Button } from '@ui-sdk/angular/button';
import type { StudioQaExecutionView } from '../../src/studio/qa-process-contract';

@Component({
  selector: 'umb-qa-execution',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Button],
  styleUrls: ['./qa-process.css', './qa-execution.css'],
  template: `
    @let state = view();
    <div class="columns">
      <section class="panel" aria-labelledby="execution-scope">
        <header class="process-title">
          <div><h3 id="execution-scope">{{state.attempt?.status === 'claimed' ? 'Execution progress' : 'Execution scope'}}</h3>
            <p>{{state.total}} approved {{state.total === 1 ? 'scenario' : 'scenarios'}} · revision <code>{{revision()}}</code></p></div>
          @if (state.attempt) { <span class="status">Attempt {{state.attempt.number}} · {{label(state.attempt.status)}}</span> }
        </header>
        @if (state.target; as target) {
          <dl class="execution-target">
            <div><dt>Environment</dt><dd>{{target.environment}}{{target.environment === target.classification ? '' : ' · ' + target.classification}}</dd></div>
            <div><dt>Browser</dt><dd>{{label(target.browser)}}</dd></div>
            <div><dt>Target origin</dt><dd>{{target.origin}}</dd></div>
          </dl>
        } @else { <p class="notice warning">Configure a permitted QA environment that matches the project’s browser origin.</p> }
        @if (state.attempt) {
          <div class="run-progress">
            <label for="scenario-progress">Recorded outcomes: {{state.total - state.summary.remaining}} of {{state.total}}</label>
            <progress id="scenario-progress" [value]="state.total - state.summary.remaining" [max]="state.total"></progress>
            <p>{{state.summary.passed}} passed · {{state.summary.failed}} failed · {{state.summary.blocked}} blocked · {{state.summary.not_run}} not run</p>
          </div>
        }
        <ul class="execution-scenarios" aria-label="Approved scenarios">
          @for (scenario of state.scenarios; track scenario.id) {
            <li>
              <div class="process-title">
                <div><strong>{{scenario.title}}</strong><small><code>{{scenario.id}}</code></small></div>
                <span class="status" [attr.data-state]="scenario.outcome === 'passed' ? 'ready' : scenario.outcome === 'failed' || scenario.outcome === 'blocked' ? 'failed' : 'queued'">{{label(scenario.outcome)}}</span>
              </div>
              @if (scenario.reason) { <p>{{scenario.reason}}</p> }
              @if (scenario.evidence.length) {
                <ul class="execution-evidence" aria-label="Validated evidence">
                  @for (ref of scenario.evidence; track ref.run_id + ref.validated_at) {
                    <li>Assertion run <code>{{ref.run_id}}</code></li>
                  }
                </ul>
              }
              @if (scenario.files.length) {
                <ul class="execution-evidence" aria-label="Playwright specs">
                  @for (file of scenario.files; track file.path) {
                    <li><code>{{file.path}}</code><span class="spec-verification">{{label(file.change)}} · {{label(file.verification)}}</span></li>
                  }
                </ul>
              }
            </li>
          }
        </ul>
        @if (state.total > 5) {
          <div class="actions">
            <button uiButton type="button" [disabled]="busy() || !state.offset" (click)="page.emit(Math.max(0, state.offset - 5))">Previous scenarios</button>
            <span>{{state.offset + 1}}–{{state.offset + state.scenarios.length}} of {{state.total}}</span>
            <button uiButton type="button" [disabled]="busy() || state.offset + 5 >= state.total" (click)="page.emit(state.offset + 5)">Next scenarios</button>
          </div>
        }
      </section>
      <aside class="panel" aria-labelledby="execution-gate">
        <h3 id="execution-gate">{{state.can_request ? 'Approval gate' : 'Run evidence'}}</h3>
        @if (state.can_request) {
          <p>Authorize one run of this exact revision and scenario selection in this environment.</p>
          <ul class="run-preflight">
            <li>Project environment selected</li>
            <li>Approved scenario revision locked</li>
            <li>Outcomes will be saved on this QA run</li>
          </ul>
          <form (submit)="approve($event, accept.checked)">
            <label class="execution-confirm"><input #accept type="checkbox" required
              [checked]="confirmed()" (change)="checkedScope.set(accept.checked ? state.scope ?? '' : '')" [disabled]="busy()"> I approve this execution scope.</label>
            <button uiButton type="submit" class="primary" [disabled]="busy() || !confirmed()">Approve browser execution</button>
          </form>
        }
        @if (state.permit) {
          <p class="notice" role="status"><strong>Approved. Waiting for the agent.</strong> Ask your UMB-connected agent to resume QA run
            <code>{{runId()}}</code>. This approval is valid for one attempt and expires after 15 minutes. Studio does not start an agent for you.</p>
        }
        @if (state.attempt; as attempt) {
          <dl class="trace">
            <div><dt>Execution ID</dt><dd><code>{{attempt.id}}</code></dd></div>
          </dl>
          @if (attempt.status === 'claimed') { <p>Waiting for outcomes from the active agent. Ask that agent to stop if needed; don’t start a second run.</p> }
          @if (attempt.status === 'interrupted') { <p class="notice warning">This attempt was interrupted. Reconcile it in QA history before authorizing another attempt.</p> }
          @if (state.automation_skip_reason) { <p>Playwright was skipped: {{label(state.automation_skip_reason)}}.</p> }
          <button uiButton type="button" (click)="history.emit()" [disabled]="busy()">Open QA history</button>
        }
        @if (!state.attempt && !state.permit) { <p class="notice">No browser work starts before execution approval. Jira publication is separate.</p> }
        <p>Playwright specs are added, updated, or reused only in a matching app checkout with Playwright already installed. This does not change the QA verdict.</p>
        <button uiButton type="button" (click)="page.emit(state.offset)" [disabled]="busy()">Refresh execution</button>
      </aside>
    </div>
  `,
})
export class QaExecutionComponent {
  readonly view = input.required<StudioQaExecutionView>();
  readonly runId = input.required<string>();
  readonly revision = input.required<string>();
  readonly busy = input(false);
  readonly approval = output<string>();
  readonly page = output<number>();
  readonly history = output<void>();
  readonly checkedScope = signal('');
  readonly confirmed = computed(() => Boolean(this.view().scope && this.checkedScope() === this.view().scope));
  readonly Math = Math;

  approve(event: Event, checked: boolean): void {
    event.preventDefault();
    const scope = this.view().scope;
    if (!scope || !checked || !this.confirmed() || this.busy() || !this.view().can_request) return;
    this.checkedScope.set('');
    this.approval.emit(scope);
  }

  label(value: string): string {
    if (value === 'claimed') return 'Running';
    if (value === 'not_run') return 'Not run';
    const words = value.replaceAll('_', ' ');
    return words.charAt(0).toUpperCase() + words.slice(1);
  }
}
