import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, Input, OnChanges, OnDestroy, signal } from '@angular/core';
import type { PlaywrightFollowup } from '../../src/qa/playwright-followup';
import { Button } from '@ui-sdk/angular/button';
import { QaJiraPublishComponent } from './qa-jira-publish';

type Row = { run_id: string; execution_status: string; created_at: string; issue_keys: string[] };
type Link = { key: string; url?: string };
type Detail = {
  project_id: string;
  run_id: string;
  jira_status_available: boolean;
  jira_publication_revision?: string;
  github_board_url?: string;
  stories: Link[];
  work_item_id?: number;
  pull_requests: { url: string; label: string; status: string }[];
  xray: { status: string; updated_at: string; tests: (Link & { scenario_id: string })[] }[];
  clarifications?: { id: string; text: string; answer?: string }[];
  can_respond?: boolean;
  attempts: {
    attempt_id: string; attempt_number: number; status: string; started_at: string; session_ref?: string;
    scenarios: { scenario_id: string; title: string; outcome: string }[];
    playwright?: PlaywrightFollowup;
  }[];
};

@Component({
  selector: 'umb-qa-history',
  imports: [DatePipe, Button, QaJiraPublishComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrl: "./qa-history.css",
  template: `
    <section class="history" aria-label="QA history workspace">
    <form class="filters" (submit)="search($event, ticket.value, status.value)">
      <label>Issue key or run ID <input #ticket type="search" maxlength="128" placeholder="e.g. QA-123 or owner/repo#42" /></label>
      <label>Execution status
        <select #status>
          <option value="">All statuses</option><option value="completed">Completed</option><option value="partial">Partial</option>
          <option value="blocked">Blocked</option><option value="executing">Executing</option><option value="not_started">Not started</option>
          <option value="cancelled">Cancelled</option>
        </select>
      </label>
      <button uiButton type="submit" class="primary">Search</button>
      <button uiButton type="button" class="refresh" (click)="refresh()">Refresh</button>
    </form>
    <div class="history-notice"><svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="8"/><path d="M10 9v5m0-8v1"/></svg><p><strong>Project and environment scoped.</strong> Issue-linked results are stored locally. Jira statuses refresh only when you ask. Browser workflow evidence is returned separately through MCP.</p></div>
    @if (error()) { <p class="error" role="alert">{{error()}}</p> }
    @if (loading()) { <p role="status">Loading QA history…</p> }
    @if (!loading() && !error() && !rows().length) { <p class="empty">No matching QA runs. Try a different search or clear the status filter.</p> }
    @if (rows().length) {
      <div class="history-grid">
      <section class="run-list" aria-labelledby="qa-runs-title">
      <div class="list-heading"><h2 id="qa-runs-title">QA runs</h2><span>Project + environment</span></div>
      <ul class="runs" aria-label="QA runs">
        @for (row of rows(); track row.run_id) {
          <li>
            <button uiButton type="button" class="run" [attr.aria-expanded]="selected() === row.run_id" [attr.aria-controls]="selected() === row.run_id ? 'qa-history-details' : null" (click)="open(row.run_id)">
              <span><strong>{{row.issue_keys.join(', ')}}</strong><small>{{row.run_id}}</small></span>
              <time [attr.datetime]="row.created_at">{{row.created_at | date:'medium'}}</time>
              <span class="badge" [attr.data-status]="row.execution_status">{{label(row.execution_status)}}</span>
              <span class="open-label">{{selected() === row.run_id ? 'Hide' : 'Details'}}</span>
            </button>
          </li>
        }
      </ul>
      <nav class="pagination" aria-label="QA history pages">
        <button uiButton type="button" (click)="load(offset() - 25)" [disabled]="offset() === 0 || loading()">Previous</button>
        <span>Page {{offset() / 25 + 1}}</span>
        <button uiButton type="button" (click)="load(offset() + 25)" [disabled]="!hasMore() || loading()">Next</button>
      </nav>
      </section>
      @if (selectedRow(); as chosen) {
              <section class="details" id="qa-history-details" aria-labelledby="qa-run-details-heading">
                <header class="detail-heading"><div><h2 id="qa-run-details-heading">{{chosen.issue_keys.join(', ') || 'QA run'}}</h2><small>{{chosen.run_id}}</small></div><span class="badge" [attr.data-status]="chosen.execution_status">{{label(chosen.execution_status)}}</span></header>
                @if (detailError()) { <p class="error" role="alert">{{detailError()}}</p> }
                @else if (detail(); as run) {
                  @if (run.clarifications?.length) {
                    <section class="clarifications" aria-labelledby="qa-clarifications-heading">
                      <h2 id="qa-clarifications-heading">Questions from the QA agent</h2>
                      @if (run.can_respond) { <p class="hint">Answer each question before review. Responses are saved in this run and shown to the QA agent. Do not enter credentials.</p> }
                      @if (clarificationError()) { <p class="error" role="alert">{{clarificationError()}}</p> }
                      @for (question of run.clarifications; track question.id) {
                        <article class="clarification">
                          <p>{{question.text}}</p>
                          @if (question.answer) {
                            <p class="clarification-answer"><strong>Saved response:</strong> {{question.answer}}</p>
                          } @else if (run.can_respond) {
                            <form (submit)="respond($event, chosen.run_id, question.id, reply.value)">
                              <label [for]="'qa-reply-' + question.id">Your response</label>
                              <textarea #reply [id]="'qa-reply-' + question.id" rows="3" maxlength="500" required [disabled]="!!clarificationSaving()"></textarea>
                              <button uiButton type="submit" [disabled]="!!clarificationSaving()">{{clarificationSaving() === question.id ? 'Saving…' : 'Save response'}}</button>
                            </form>
                          } @else {
                            <p class="hint">No response saved.</p>
                          }
                        </article>
                      }
                    </section>
                  }
                  @if (run.jira_status_available) {
                    <div class="live">
                      <button uiButton type="button" [disabled]="jiraLoading()" (click)="checkJira(run)">
                        {{jiraLoading() ? 'Checking Jira…' : jiraMore() ? 'Check more Jira statuses' : 'Check Jira statuses'}}
                      </button>
                      @if (jiraCheckedAt()) { <span class="hint">Checked {{jiraCheckedAt() | date:'shortTime'}}</span> }
                      @if (jiraError()) { <span class="error" role="alert">{{jiraError()}}</span> }
                    </div>
                  }
                  @if (run.jira_publication_revision) {
                    @defer (when run.jira_publication_revision) {
                      <umb-qa-jira-publish [projectId]="projectId" [runId]="chosen.run_id" [revision]="run.jira_publication_revision"></umb-qa-jira-publish>
                    } @placeholder { <p role="status">Loading approved Jira publication…</p> }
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
                  <div class="attempts-label">Attempts</div>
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
                            <p class="hint"><strong>{{verificationLabel(automation.verification)}}</strong> · Reported by the agent. This does not change the QA verdict.</p>
                            <ul aria-label="Playwright test files">
                              @for (file of automation.files; track file.path) {
                                <li><code>{{file.path}}</code><small>{{label(file.change)}} · {{file.scenario_ids.length}} {{file.scenario_ids.length === 1 ? 'scenario' : 'scenarios'}}</small></li>
                              }
                            </ul>
                          } @else { <p class="hint">Skipped · {{skipLabel(automation.reason)}}</p> }
                        } @else { <p class="hint">No Playwright follow-up recorded.</p> }
                      </div>
                    </section>
                  } @empty { <p class="hint">No execution attempts recorded.</p> }
                } @else { <p role="status">Loading run details…</p> }
              </section>
      } @else {
        <section class="details detail-empty" aria-label="QA run details"><h2>Select a run</h2><p>Open Details to review linked tickets, attempts, and Playwright follow-up.</p></section>
      }
      </div>
    }
    </section>
  `,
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
  selectedRow(): Row | undefined { return this.rows().find(row => row.run_id === this.selected()); }
  readonly detail = signal<Detail | null>(null);
  readonly jiraLoading = signal(false);
  readonly jiraCheckedAt = signal('');
  readonly jiraMore = signal(false);
  readonly jiraError = signal('');
  readonly clarificationSaving = signal('');
  readonly clarificationError = signal('');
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
    this.clarificationError.set('');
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

  async respond(event: Event, runId: string, questionId: string, answer: string): Promise<void> {
    event.preventDefault();
    const project = this.projectId;
    if (!project || this.clarificationSaving()) return;
    this.clarificationSaving.set(questionId);
    this.clarificationError.set('');
    try {
      const response = await fetch('./api/qa/clarifications/respond', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ project_id: project, run_id: runId, question_id: questionId, answer }),
      });
      const data = await response.json().catch(() => null) as { project_id?: string; run_id?: string; clarifications?: Detail['clarifications']; can_respond?: boolean; message?: string } | null;
      if (!response.ok || !data || data.project_id !== project || data.run_id !== runId || !data.clarifications) {
        throw new Error(data?.message || 'The response could not be saved. Refresh this QA run and try again.');
      }
      if (project !== this.projectId || runId !== this.selected()) return;
      this.detail.update(current => current ? { ...current, clarifications: data.clarifications, can_respond: data.can_respond } : current);
    } catch (error) {
      if (project === this.projectId && runId === this.selected()) this.clarificationError.set(error instanceof Error ? error.message : 'The response could not be saved. Refresh this QA run and try again.');
    } finally {
      if (this.clarificationSaving() === questionId) this.clarificationSaving.set('');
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
