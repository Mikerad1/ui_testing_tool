import { ChangeDetectionStrategy, Component, Input, OnChanges, OnDestroy, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { Button } from '@ui-sdk/angular/button';

type Coverage = 'covered' | 'partial' | 'not_covered' | 'unverified';
type Criterion = { id: string; text: string; status: Coverage; evidence?: string };
type DevRun = { run_id: string; work_item: string; title: string; changes_ref?: string; criteria: Criterion[]; recorded_at: string };
type HistoryPage = { project_id: string; runs: DevRun[]; next_offset: number | null };

@Component({
  selector: 'umb-dev-history',
  standalone: true,
  imports: [Button, DatePipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrl: './dev-history.css',
  template: `
    <section aria-label="Development runs">
      <header class="toolbar">
        <p>Agent-reported acceptance criteria and evidence. This is not a QA result.</p>
        <button uiButton type="button" [disabled]="loading()" (click)="load(0)">Refresh</button>
      </header>
      @if (error()) {
        <p role="alert">Dev History couldn’t load. Try Refresh.</p>
      } @else if (loading() && !runs().length) {
        <p role="status">Loading dev runs…</p>
      } @else if (!runs().length) {
        <p>No development runs yet. Ask the agent to save a Dev History report after working on a ticket.</p>
      }
      @for (run of runs(); track run.run_id) {
        <details>
          <summary>
            <span class="run"><strong>{{run.title}}</strong><span>{{run.work_item}} · {{run.recorded_at | date:'medium'}}</span></span>
            <span class="coverage">{{coverage(run)}}</span>
          </summary>
          <div class="body">
            @if (run.changes_ref) { <p class="change-ref"><strong>PR / commit:</strong> {{run.changes_ref}}</p> }
            @if (run.criteria.length > 0) {
              <ul aria-label="Acceptance criteria">
                @for (ac of run.criteria; track ac.id) {
                  <li>
                    <div class="criterion"><strong>{{ac.id}}</strong><span class="badge" [attr.data-status]="ac.status">{{labels[ac.status]}}</span></div>
                    <p>{{ac.text}}</p>
                    @if (ac.evidence) { <p class="evidence"><strong>Evidence:</strong> {{ac.evidence}}</p> }
                  </li>
                }
              </ul>
            } @else { <p>No acceptance criteria were supplied.</p> }
          </div>
        </details>
      }
      @if (nextOffset() !== null) {
        <button class="more" uiButton type="button" [disabled]="loading()" (click)="loadMore()">Load more runs</button>
      }
    </section>
  `,
})
export class DevHistoryComponent implements OnChanges, OnDestroy {
  @Input({ required: true }) projectId = '';
  readonly runs = signal<DevRun[]>([]);
  readonly nextOffset = signal<number | null>(null);
  readonly loading = signal(false);
  readonly error = signal(false);
  readonly labels: Record<Coverage, string> = { covered: 'Covered', partial: 'Partial', not_covered: 'Not covered', unverified: 'Unverified' };
  private controller?: AbortController;

  ngOnChanges(): void {
    this.runs.set([]);
    this.nextOffset.set(null);
    void this.load(0);
  }

  ngOnDestroy(): void { this.controller?.abort(); }

  coverage(run: DevRun): string {
    return run.criteria.length ? (run.criteria.filter(ac => ac.status === 'covered').length + ' / ' + run.criteria.length + ' covered') : 'No criteria supplied';
  }

  loadMore(): void {
    const next = this.nextOffset();
    if (next !== null) void this.load(next);
  }

  async load(offset: number): Promise<void> {
    this.controller?.abort();
    if (!this.projectId) return;
    const controller = new AbortController();
    this.controller = controller;
    this.error.set(false);
    this.loading.set(true);
    try {
      const args = new URLSearchParams({ project_id: this.projectId, offset: String(offset) });
      const response = await fetch('./api/dev/history?' + args, { signal: controller.signal, cache: 'no-store' });
      if (!response.ok) throw new Error('Could not load history');
      const result = await response.json() as HistoryPage;
      if (controller.signal.aborted || result.project_id !== this.projectId) return;
      const known = new Set(offset ? this.runs().map(run => run.run_id) : []);
      this.runs.set([...(offset ? this.runs() : []), ...result.runs.filter(run => !known.has(run.run_id))]);
      this.nextOffset.set(result.next_offset);
    } catch {
      if (!controller.signal.aborted) this.error.set(true);
    } finally {
      if (!controller.signal.aborted) this.loading.set(false);
    }
  }
}
