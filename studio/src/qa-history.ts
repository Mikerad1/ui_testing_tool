import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, Input, OnChanges, OnDestroy, signal } from '@angular/core';
import type { PlaywrightFollowup } from '../../src/qa/playwright-followup';
import { Button } from '@ui-sdk/angular/button';

type Row = { run_id: string; execution_status: string; created_at: string; issue_keys: string[] };
type Link = { key: string; url?: string };
type Detail = {
  project_id: string;
  run_id: string;
  jira_status_available: boolean;
  github_board_url?: string;
  stories: Link[];
  work_item_id?: number;
  pull_requests: { url: string; label: string; status: string }[];
  xray: { status: string; updated_at: string; tests: (Link & { scenario_id: string })[] }[];
  attempts: {
    attempt_id: string; attempt_number: number; status: string; started_at: string; session_ref?: string;
    scenarios: { scenario_id: string; title: string; outcome: string }[];
    playwright?: PlaywrightFollowup;
  }[];
};

@Component({
  selector: 'umb-qa-history',
  imports: [DatePipe, Button],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <form class="filters" (submit)="search($event, ticket.value, status.value)">
      <label>Issue key or run ID <input #ticket type="search" maxlength="128" placeholder="e.g. QA-123 or owner/repo#42" /></label>
      <label>Execution status
        <select #status>
          <option value="">All statuses</option><option value="completed">Completed</option><option value="partial">Partial</option>
          <option value="blocked">Blocked</option><option value="executing">Executing</option><option value="not_started">Not started</option>
          <option value="cancelled">Cancelled</option>
        </select>
      </label>
      <button uiButton type="submit">Search</button>
      <button uiButton type="button" class="refresh" (click)="refresh()">Refresh</button>
    </form>
    <p class="hint">Runs in this project and environment. Run results are saved locally. Jira statuses refresh only when you ask.</p>
    @if (error()) { <p class="error" role="alert">{{error()}}</p> }
    @if (loading()) { <p role="status">Loading QA history…</p> }
    @if (!loading() && !error() && !rows().length) { <p class="empty">No matching QA runs. Try a different search or clear the status filter.</p> }
    @if (rows().length) {
      <ul class="runs" aria-label="QA runs">
        @for (row of rows(); track row.run_id) {
          <li>
            <button uiButton type="button" class="run" [attr.aria-expanded]="selected() === row.run_id" (click)="open(row.run_id)">
              <span><strong>{{row.issue_keys.join(', ')}}</strong><small>{{row.run_id}}</small></span>
              <time>{{row.created_at | date:'medium'}}</time>
              <span class="badge" [attr.data-status]="row.execution_status">{{label(row.execution_status)}}</span>
              <span class="open-label">{{selected() === row.run_id ? 'Hide' : 'Details'}}</span>
            </button>
            @if (selected() === row.run_id) {
              <div class="details">
                @if (detailError()) { <p class="error" role="alert">{{detailError()}}</p> }
                @else if (detail(); as run) {
                  @if (run.jira_status_available) {
                    <div class="live">
                      <button uiButton type="button" [disabled]="jiraLoading()" (click)="checkJira(run)">
                        {{jiraLoading() ? 'Checking Jira…' : jiraMore() ? 'Check more Jira statuses' : 'Check Jira statuses'}}
                      </button>
                      @if (jiraCheckedAt()) { <span class="hint">Checked {{jiraCheckedAt() | date:'shortTime'}}</span> }
                      @if (jiraError()) { <span class="error" role="alert">{{jiraError()}}</span> }
                    </div>
                  }
                  <div class="links">
                    <section><h2>{{run.github_board_url ? 'GitHub issue' : 'Jira stories'}}</h2>
                      @if (run.github_board_url) { <p><a [href]="run.github_board_url" target="_blank" rel="noopener noreferrer">Open project board</a></p> }
                      @for (story of run.stories; track story.key) {
                        <div>
                          @if (story.url) { <a [href]="story.url" target="_blank" rel="noopener noreferrer">{{story.key}}</a> }
                          @else { <span>{{story.key}}</span> }
                          @if (!run.github_board_url) { <small>{{jiraLabel(story.key)}}</small> }
                        </div>
                      }
                      @if (run.work_item_id) { <p>Azure DevOps work item {{run.work_item_id}}</p> }

                    </section>
                    <section><h2>Pull requests</h2>
                      @for (pr of run.pull_requests; track pr.url) {
                        <div><a [href]="pr.url" target="_blank" rel="noopener noreferrer">{{pr.label}}</a> <small>Merged at collection</small></div>
                      } @empty { <p class="hint">No pull request link recorded</p> }
                    </section>
                    @if (run.github_board_url) {
                      <section><h2>Xray</h2><p class="hint">Not used for GitHub Projects runs.</p></section>
                    } @else {
                    <section><h2>Xray Tests</h2>
                      @for (batch of run.xray; track $index) {
                        <p><strong>{{label(batch.status)}}</strong> <small>{{batch.updated_at | date:'short'}}</small></p>
                        @for (test of batch.tests; track $index) {
                          <div>
                            @if (test.url) { <a [href]="test.url" target="_blank" rel="noopener noreferrer">{{test.key}}</a> }
                            @else { <span>{{test.key}}</span> }
                            <small>{{jiraLabel(test.key)}} · {{test.scenario_id}}</small>
                          </div>
                        }
                      } @empty { <p class="hint">No Xray Test creation recorded</p> }
                      <p class="hint">Xray Test Execution status not recorded by UMB</p>
                    </section>
                    }
                  </div>
                  @for (attempt of run.attempts; track attempt.attempt_id) {
                    <section class="attempt">
                      <h2>Attempt {{attempt.attempt_number}} <span class="badge" [attr.data-status]="attempt.status">{{label(attempt.status)}}</span></h2>
                      <p class="hint">{{attempt.started_at | date:'medium'}} @if (attempt.session_ref) { · Session {{attempt.session_ref}} }</p>
                      <dl>
                        @for (scenario of attempt.scenarios; track scenario.scenario_id) {
                          <div><dt>{{scenario.title}}</dt><dd class="badge" [attr.data-status]="scenario.outcome">{{label(scenario.outcome)}}</dd></div>
                        }
                      </dl>
                      <div class="automation">
                        <h3>Playwright automation</h3>
                        @if (attempt.playwright; as automation) {
                          @if (automation.status === 'generated') {
                            <p class="hint">{{verificationLabel(automation.verification)}} · Reported by the agent</p>
                            <ul aria-label="Playwright test files">
                              @for (file of automation.files; track file.path) {
                                <li><code>{{file.path}}</code><small>{{label(file.change)}} · {{file.scenario_ids.length}} {{file.scenario_ids.length === 1 ? 'scenario' : 'scenarios'}}</small></li>
                              }
                            </ul>
                          } @else { <p class="hint">Skipped · {{skipLabel(automation.reason)}}</p> }
                        } @else { <p class="hint">No Playwright follow-up recorded.</p> }
                      </div>
                    </section>
                  }
                } @else { <p role="status">Loading run details…</p> }
              </div>
            }
          </li>
        }
      </ul>
      <nav class="pagination" aria-label="QA history pages">
        <button uiButton type="button" (click)="load(offset() - 25)" [disabled]="offset() === 0 || loading()">Previous</button>
        <span>Page {{offset() / 25 + 1}}</span>
        <button uiButton type="button" (click)="load(offset() + 25)" [disabled]="!hasMore() || loading()">Next</button>
      </nav>
    }
  `,
  styles: [`
    :host{display:block;color:#e8eeeb;font-size:13px}
    .filters,.pagination{display:flex;align-items:end;flex-wrap:wrap;gap:10px}
    label{display:grid;gap:5px;font-weight:600}
    input,select,button{font:inherit;color:#ecdfd0;min-height:36px;border:1px solid #47616a;border-radius:5px;background:#233a45;padding:0 10px}
    input{min-width:13rem}input::placeholder{color:#b2c4c7}
    button{cursor:pointer}button:hover:not(:disabled){background:#2f4853}
    button:disabled{opacity:.55;cursor:default}
    :is(button,a,input,select):focus-visible{outline:2px solid #f2b185;outline-offset:2px}
    a{color:#ffc89f;text-underline-offset:3px;margin-right:6px}
    .hint,time,small{color:#b2c4c7;font-size:12px}.hint{margin:9px 0;line-height:1.5}
    .error{color:#ffbaaa}.empty{padding:18px 0;border-top:1px solid #354b52}
    .runs{padding:0;list-style:none;margin:15px 0}.runs>li+li{margin-top:5px}
    .run{width:100%;height:auto;display:grid;grid-template-columns:minmax(0,1fr) 155px 105px 54px;gap:10px;align-items:center;text-align:left;background:#1b303b;padding:9px 12px}
    .run span{overflow-wrap:anywhere}.run small{display:block;margin-top:4px}.open-label{color:#ffc89f;text-align:right}
    .badge{width:max-content;font-size:12px;color:#d2dfe0;line-height:1.4;border:1px solid #47616a;border-radius:4px;padding:3px 6px}
    .badge[data-status=passed]{color:#b5e2c8}.badge[data-status=failed]{color:#ffbaaa}
    .badge:is([data-status=partial],[data-status=blocked]){color:#ffd399}
    .details{background:#182c36;border:1px solid #354b52;border-top:0;padding:12px;overflow-wrap:anywhere}
    .live{display:flex;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:12px}
    .links small{margin-inline-start:6px}.links a{margin-inline-end:0}.links section>div{line-height:1.55}
    .links{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px}
    h2{font-size:14px;margin:0 0 6px;color:#f2f1e9}.attempt{border-top:1px solid #354b52;margin-top:12px;padding-top:12px}
    .attempt h2{display:flex;gap:8px;align-items:center}
    dl{margin:0}dl>div{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:5px 0}dd{margin:0;text-align:right;flex-shrink:0}
    .automation{margin-top:12px}.automation h3{font-size:13px;margin:0 0 4px;color:#f2f1e9}
    .automation p{margin:0}.automation ul{margin:6px 0 0;padding-left:18px}
    .automation li{padding:3px 0}.automation code{font-size:12px;overflow-wrap:anywhere}.automation small{margin-inline-start:8px}
    .pagination{align-items:center}
    @media(max-width:700px){input,select,button{min-height:42px}.links{grid-template-columns:1fr}.run{grid-template-columns:minmax(0,1fr) auto}.run time{grid-column:1;grid-row:2}.run .badge{grid-column:2;grid-row:1}.open-label{grid-column:2;grid-row:2}}
  `],
})
export class QaHistoryComponent implements OnChanges, OnDestroy {
  @Input({ required: true }) projectId = '';
  readonly rows = signal<Row[]>([]);
  readonly offset = signal(0);
  readonly hasMore = signal(false);
  readonly loading = signal(false);
  readonly error = signal('');
  readonly detailError = signal('');
  readonly selected = signal('');
  readonly detail = signal<Detail | null>(null);
  readonly jiraLoading = signal(false);
  readonly jiraCheckedAt = signal('');
  readonly jiraMore = signal(false);
  readonly jiraError = signal('');
  private readonly jiraStatuses = signal(new Map<string, string | null>());
  private jiraOffset = 0;
  private jiraRequest?: AbortController;
  private listRequest?: AbortController;
  private detailRequest?: AbortController;
  private key = '';
  private status = '';

  ngOnChanges(): void {
    this.rows.set([]);
    void this.load(0);
  }

  ngOnDestroy(): void {
    this.listRequest?.abort();
    this.detailRequest?.abort();
    this.resetJira();
  }

  label(status: string): string {
    const words = status.replaceAll('_', ' ');
    return words.charAt(0).toUpperCase() + words.slice(1);
  }

  verificationLabel(status: Extract<PlaywrightFollowup, { status: 'generated' }>['verification']): string {
    return { not_run: 'Written, not run', discovered: 'Discovery checked, not run', passed: 'Playwright passed', failed: 'Playwright failed' }[status];
  }

  skipLabel(reason: Extract<PlaywrightFollowup, { status: 'skipped' }>['reason']): string {
    return {
      no_passing_scenarios: 'No scenarios passed in this attempt.',
      workspace_unavailable: 'The app checkout could not be verified or edited.',
      playwright_not_installed: 'Playwright was not installed in the app package.',
      unsafe_fixture: 'No safe test fixture was available.',
      read_only_requested: 'This QA run was requested without code changes.',
    }[reason];
  }

  search(event: Event, key: string, status: string): void {
    event.preventDefault();
    this.key = key.trim();
    this.status = status;
    void this.load(0);
  }

  refresh(): void { void this.load(this.offset()); }

  async load(offset: number): Promise<void> {
    this.listRequest?.abort();
    this.detailRequest?.abort();
    this.resetJira();
    this.selected.set('');
    this.detail.set(null);
    const request = this.listRequest = new AbortController();
    const project = this.projectId;
    this.loading.set(true);
    this.error.set('');
    const args = new URLSearchParams({ project_id: project, q: this.key, status: this.status, offset: String(Math.max(0, offset)) });
    try {
      const response = await fetch('./api/qa/history?' + args, { signal: request.signal, cache: 'no-store' });
      if (!response.ok) throw new Error('History unavailable');
      const data = await response.json() as { project_id: string; runs: Row[]; has_more: boolean };
      if (request.signal.aborted || project !== this.projectId) return;
      if (data.project_id !== project) throw new Error('Project changed');
      this.rows.set(data.runs);
      this.hasMore.set(data.has_more);
      this.offset.set(Math.max(0, offset));
    } catch {
      if (!request.signal.aborted) this.error.set('Could not load QA history. Refresh after checking the selected project.');
    } finally {
      if (!request.signal.aborted) this.loading.set(false);
    }
  }

  jiraLabel(key: string): string {
    const statuses = this.jiraStatuses();
    return statuses.has(key) ? statuses.get(key) ?? 'Status unavailable' : 'Status not checked';
  }

  private resetJira(): void {
    this.jiraRequest?.abort();
    this.jiraLoading.set(false);
    this.jiraCheckedAt.set('');
    this.jiraMore.set(false);
    this.jiraError.set('');
    this.jiraStatuses.set(new Map());
    this.jiraOffset = 0;
  }

  async checkJira(run: Detail): Promise<void> {
    if (this.jiraLoading()) return;
    if (!this.jiraMore()) this.resetJira();
    const request = this.jiraRequest = new AbortController();
    this.jiraLoading.set(true);
    this.jiraError.set('');
    try {
      const response = await fetch('./api/qa/history/jira-status', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: request.signal,
        body: JSON.stringify({ project_id: run.project_id, run_id: run.run_id, offset: this.jiraOffset }),
      });
      if (!response.ok) throw new Error('Jira status unavailable');
      const data = await response.json() as {
        project_id: string; run_id: string; statuses: { key: string; status: string | null }[]; has_more: boolean;
      };
      if (request.signal.aborted || this.detail() !== run) return;
      if (data.project_id !== run.project_id || data.run_id !== run.run_id) throw new Error('Run changed');
      this.jiraStatuses.set(new Map([...this.jiraStatuses(), ...data.statuses.map(item => [item.key, item.status] as const)]));
      this.jiraOffset += data.statuses.length;
      this.jiraMore.set(data.has_more);
      this.jiraCheckedAt.set(new Date().toISOString());
    } catch {
      if (!request.signal.aborted) this.jiraError.set('Could not check Jira statuses. Try again after checking the Jira connection.');
    } finally {
      if (!request.signal.aborted) this.jiraLoading.set(false);
    }
  }

  async open(run: string): Promise<void> {
    this.detailRequest?.abort();
    this.resetJira();
    this.detail.set(null);
    this.detailError.set('');
    if (this.selected() === run) { this.selected.set(''); return; }
    this.selected.set(run);
    const request = this.detailRequest = new AbortController();
    const project = this.projectId;
    const args = new URLSearchParams({ project_id: project, run_id: run });
    try {
      const response = await fetch('./api/qa/history/run?' + args, { signal: request.signal, cache: 'no-store' });
      if (!response.ok) throw new Error('Details unavailable');
      const data = await response.json() as Detail;
      if (request.signal.aborted || project !== this.projectId || this.selected() !== run) return;
      if (data.project_id !== project || data.run_id !== run) throw new Error('Unexpected QA run');
      this.detail.set(data);
    } catch {
      if (!request.signal.aborted) this.detailError.set('Could not load run details. Close and reopen this run to try again.');
    }
  }
}
