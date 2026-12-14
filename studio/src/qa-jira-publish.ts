import { ChangeDetectionStrategy, Component, Input, OnDestroy, OnInit, signal } from '@angular/core';
import { Button } from '@ui-sdk/angular/button';
import type { JiraTestDestination, JiraTestPreview, JiraTestPublishResult } from '../../src/studio/qa-jira-publish-contract';

@Component({
  selector: 'umb-qa-jira-publish',
  imports: [Button],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrls: ['./qa-process.css', './qa-jira-publish.css'],
  template: `
    <div class="columns publish-columns">
      <section class="panel" aria-labelledby="publish-target">
        <h3 id="publish-target">Jira destination</h3>
        @if (error()) { <p class="notice failure" role="alert">{{error()}}</p> }
        @if (destination(); as target) {
          <dl class="destination">
            <div><dt>Site</dt><dd>{{target.site}}</dd></div>
            <div><dt>Project</dt><dd>{{target.project}}</dd></div>
            <div><dt>Source issue</dt><dd>{{target.source_issue}}</dd></div>
          </dl>
          @if (target.issue_types.length) {
            <form (submit)="previewFields($event, issueType.value)">
              <label>Jira issue type
                <select #issueType required [disabled]="busy()" (change)="reset()">
                  <option value="">Choose a Jira issue type</option>
                  @for (type of target.issue_types; track type.id) { <option [value]="type.id">{{type.name}}</option> }
                </select>
              </label>
              <button uiButton type="submit" [disabled]="busy()">Preview Jira fields</button>
            </form>
          } @else { <p class="notice warning">Jira reported no supported issue types. Check Create Issues permissions and this project’s issue type configuration.</p> }
          @if (preview(); as plan) {
            <h4>Tests to publish <span class="count">{{plan.issues.length}}</span></h4>
            <ul class="preview-list">
              @for (issue of plan.issues; track issue.scenario_id) {
                @let result = results()[issue.scenario_id];
                @let state = result?.state ?? issue.state;
                @let issueKey = result?.issue_key ?? issue.issue_key;
                <li>
                  <details>
                    <summary>{{issue.fields.summary}}</summary>
                    <dl class="field-detail">
                      <div><dt>Project</dt><dd>{{issue.fields.project.key}}</dd></div>
                      <div><dt>Issue type</dt><dd>{{plan.issue_type_name}} ({{issue.fields.issuetype.id}})</dd></div>
                      <div><dt>Summary</dt><dd>{{issue.fields.summary}}</dd></div>
                      <div><dt>Description</dt><dd>
                        @for (paragraph of issue.fields.description.content; track $index) {
                          <p>
                            @for (part of paragraph.content; track $index) {
                              @if (part.marks?.[0]?.attrs?.href; as href) {
                                <a [href]="href" target="_blank" rel="noopener noreferrer">{{part.text}}</a>
                              } @else { {{part.text}} }
                            }
                          </p>
                        }
                      </dd></div>
                      <div><dt>Label</dt><dd class="mono">{{issue.fields.labels[0]}}</dd></div>
                    </dl>
                  </details>
                  @if (issueKey) {
                    <a [href]="plan.site + '/browse/' + issueKey" target="_blank" rel="noopener noreferrer">{{issueKey}}</a>
                  } @else {
                    <span class="item-status" [attr.data-state]="state">{{state === 'check_jira' ? 'Check Jira' : state === 'rejected' ? 'Not created' : 'Ready to create'}}</span>
                  }
                  @if (result?.message) { <small class="publication-message">{{result?.message}}</small> }
                </li>
              }
            </ul>
          }
        } @else if (busy()) { <p role="status">Checking Jira issue types…</p> }
        @else { <button uiButton type="button" (click)="load()">Reload Jira issue types</button> }
      </section>
      <aside class="panel" aria-labelledby="publish-scope">
        <h3 id="publish-scope">Write scope</h3>
        @if (preview(); as plan) {
          <dl class="trace">
            <div><dt>Destination</dt><dd>{{plan.project}} · {{plan.issue_type_name}}</dd></div>
            <div><dt>Selected tests</dt><dd>{{plan.issues.length}}</dd></div>
            <div><dt>Scenario revision</dt><dd class="mono revision">{{plan.revision}}</dd></div>
          </dl>
          <p class="notice"><strong>Review this write</strong> Only the fields shown in the preview are sent. Jira may apply its configured defaults. Browser execution needs separate approval.</p>
          <form (submit)="publish($event, approved.checked)">
            <label class="confirm-scope"><input #approved type="checkbox" required [checked]="confirmed()" [disabled]="busy()"
              (change)="confirmed.set(approved.checked)"> I approve this exact preview for {{plan.project}} on {{plan.site}}.</label>
            <button uiButton class="primary" type="submit" [disabled]="busy() || !confirmed() || allCreated()">
              {{busy() ? 'Checking Jira…' : offset() ? 'Continue publishing' : attempted() ? 'Retry or check Jira' : 'Approve and publish to Jira'}}
            </button>
          </form>
          @if (offset()) { <p role="status">More tests are ready. Continue to process the next group.</p> }
          @if (allCreated()) { <p class="notice" role="status">All selected tests have Jira issue links.</p> }
        } @else { <p>No writes are authorized. Choose an issue type and preview every selected test first.</p> }
        <p class="xray-note">{{destination()?.xray_enabled ? 'Xray is enabled for this project. Its existing agent import remains a separate, approval-gated option. Choose one publishing path to avoid creating separate copies.' : 'Xray isn’t required for regular Jira issues.'}}</p>
      </aside>
    </div>
  `,
})
export class QaJiraPublishComponent implements OnInit, OnDestroy {
  @Input({ required: true }) projectId = '';
  @Input({ required: true }) runId = '';
  @Input({ required: true }) revision = '';
  readonly destination = signal<JiraTestDestination | null>(null);
  readonly preview = signal<JiraTestPreview | null>(null);
  readonly confirmed = signal(false);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly attempted = signal(false);
  readonly offset = signal(0);
  readonly results = signal<Record<string, JiraTestPublishResult['issues'][number]>>({});
  private readonly controller = new AbortController();

  ngOnInit(): void { void this.load(); }
  ngOnDestroy(): void { this.controller.abort(); }
  reset(): void { this.preview.set(null); this.attempted.set(false); this.confirmed.set(false); this.offset.set(0); this.results.set({}); this.error.set(''); }

  allCreated(): boolean {
    return this.preview()?.issues.every(item => (this.results()[item.scenario_id]?.state ?? item.state) === 'created') ?? false;
  }

  async load(): Promise<void> {
    const destination = await this.request<JiraTestDestination>({ action: 'destinations' });
    if (destination) this.destination.set(destination);
  }

  async previewFields(event: Event, issue_type_id: string): Promise<void> {
    event.preventDefault();
    this.reset();
    const preview = await this.request<JiraTestPreview>({ action: 'preview', issue_type_id });
    if (preview) this.preview.set(preview);
  }

  async publish(event: Event, confirmed: boolean): Promise<void> {
    event.preventDefault();
    const plan = this.preview();
    if (!confirmed || !this.confirmed() || !plan || this.busy() || this.allCreated()) return;
    this.confirmed.set(false);
    this.attempted.set(true);
    const result = await this.request<JiraTestPublishResult>({ action: 'publish', issue_type_id: plan.issue_type_id,
      approval_token: plan.approval_token, confirmed: true, offset: this.offset() });
    if (!result) return;
    this.results.update(prior => ({ ...prior, ...Object.fromEntries(result.issues.map(item => [item.scenario_id, item])) }));
    this.offset.set(result.next_offset ?? 0);
  }

  private async request<T>(body: Record<string, unknown>): Promise<T | undefined> {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      const response = await fetch('/studio/api/qa/process/jira-publication', { method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' }, signal: this.controller.signal,
        body: JSON.stringify({ project_id: this.projectId, run_id: this.runId, revision: this.revision, ...body }) });
      const result = await response.json().catch(() => null);
      if (!response.ok) throw new Error(result?.message ?? 'Studio could not read the Jira result. Sign in again if your session expired.');
      if (!this.controller.signal.aborted) return result as T;
    } catch (error) {
      if (!this.controller.signal.aborted) this.error.set(error instanceof Error ? error.message : 'Jira publication is unavailable.');
    } finally { if (!this.controller.signal.aborted) this.busy.set(false); }
  }
}
