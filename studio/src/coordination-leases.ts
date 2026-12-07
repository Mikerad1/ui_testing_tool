import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, Input, OnChanges, OnDestroy, signal } from '@angular/core';
import { Button } from '@ui-sdk/angular/button';

type Lease = {
  lease_id: string;
  kind: 'project' | 'scope' | 'workflow';
  selector: string;
  resources: Array<{ resource: string; mode: 'shared' | 'exclusive' }>;
  project_wide: boolean;
  holder_label: string;
  holder_ref: string;
  acquired_at: string;
  idle_deadline: string | null;
  busy: boolean;
};

@Component({
  selector: 'umb-coordination-leases',
  imports: [Button, DatePipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section aria-labelledby="leases-heading">
      <header>
        <div><h2 id="leases-heading">Active leases</h2><p>See what agents are using in this project. The list refreshes every five seconds.</p></div>
        <button uiButton class="refresh" #refreshButton type="button" (click)="refresh()" [disabled]="loading() || ending()">Refresh leases</button>
      </header>
      @if (error()) { <p class="error" role="alert">{{error()}}</p> }
      @if (actionError()) { <p class="error" role="alert">{{actionError()}}</p> }
      @if (notice()) { <p class="notice" role="status">{{notice()}}</p> }
      @if (!leases() && !error()) { <p class="empty" role="status">Loading active leases…</p> }
      @if (leases(); as rows) {
        @if (!rows.length && !error()) { <p class="empty">No active leases. Agents can acquire one when they need a resource.</p> }
        @else if (rows.length) {
          <ul class="leases" aria-label="Active coordination leases">
            @for (lease of rows; track lease.lease_id) {
              <li>
                <div class="resource">
                  <strong>{{scope(lease)}}</strong>
                  @if (lease.project_wide) { <small>Project-wide · exclusive</small> }
                  @else {
                    <ul class="claims" aria-label="Resource claims">
                      @for (claim of lease.resources; track claim.resource) { <li>{{claim.resource}} · {{claim.mode}}</li> }
                    </ul>
                  }
                </div>
                <div class="holder">
                  <strong>{{lease.holder_label}}</strong>
                  <small>Session {{lease.holder_ref}} · {{lease.busy ? 'Working' : 'Idle'}}</small>
                </div>
                <div class="times">
                  <small>Acquired {{lease.acquired_at | date:'short'}}</small>
                  @if (lease.idle_deadline) { <small>Idle timeout {{lease.idle_deadline | date:'shortTime'}}</small> }
                </div>
                <button uiButton class="end" type="button" [disabled]="lease.busy || ending() || !!error()" (click)="showConfirm(lease, endDialog)">End lease</button>
              </li>
            }
          </ul>
        }
      }
      <dialog #endDialog aria-labelledby="end-title" aria-describedby="end-details" (close)="pending.set(null)" (cancel)="onCancel($event)">
        @if (pending(); as lease) {
          <h3 id="end-title">End this lease?</h3>
          <p id="end-details"><strong>{{lease.holder_label}} ({{lease.holder_ref}})</strong> will lose its claim on <strong>{{scope(lease)}}</strong>. This won’t stop the agent. It must explicitly acquire a new lease before using the browser again.</p>
          <footer>
            <button uiButton class="refresh" type="button" autofocus [disabled]="ending()" (click)="endDialog.close()">Keep lease</button>
            <button uiButton class="end" type="button" [disabled]="ending()" (click)="endLease(lease, endDialog, refreshButton)">{{ending() ? 'Ending…' : 'End this lease'}}</button>
          </footer>
        }
      </dialog>
    </section>
  `,
  styles: [`
    :host{display:block;color:#e8eeeb}
    section{padding:12px 0 18px;border-bottom:1px solid #354b52}
    header,footer{display:flex;align-items:center;justify-content:space-between;gap:12px}
    h2,h3{font-size:16px;line-height:1.2;margin:0;color:#f2f1e9}
    p{font-size:13px;line-height:1.55;margin:5px 0;color:#b2c4c7;max-width:70ch}
    .leases,.claims{list-style:none;padding:0}
    .leases{margin:12px 0 0;border-top:1px solid #354b52}
    .leases>li{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,.85fr) minmax(0,.85fr) auto;align-items:center;gap:12px;padding:11px 0;border-bottom:1px solid #354b52}
    .leases>li:last-child{border-bottom:0;padding-bottom:0}
    strong{font-size:13px;overflow-wrap:anywhere}
    small,.claims>li{display:block;color:#b2c4c7;font-size:12px;line-height:1.55;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
    .claims{margin:3px 0 0}
    button{font:inherit;font-size:12px;min-height:32px;white-space:nowrap;padding:0 10px;border:1px solid #47616a;border-radius:5px;cursor:pointer}
    .refresh{color:#ecdfd0;background:#233a45}.refresh:hover:not(:disabled){background:#2f4853}
    .end{color:#ffd1bd;background:#40292b;border-color:#86554f}.end:hover:not(:disabled){background:#5f3534}
    button:focus-visible{outline:2px solid #f2b185;outline-offset:3px}button:disabled{opacity:.58;cursor:default}
    .empty,.error,.notice{margin:12px 0 0}.error{color:#ffbaaa}.notice{color:#b5e2c8}
    dialog{color:#e8eeeb;background:#182c36;border:1px solid #47616a;border-radius:12px;padding:20px;width:min(420px,calc(100% - 32px));box-sizing:border-box}
    dialog::backdrop{background:#080d13b8}dialog footer{justify-content:flex-end;margin-top:16px}
    @media(max-width:700px){button{min-height:40px}.leases>li{grid-template-columns:minmax(0,1fr) auto;gap:6px 12px}.resource,.holder{grid-column:1}.times{grid-column:1}.leases>li>button{grid-column:2;grid-row:1 / span 3}}
    @media(max-width:420px){header{align-items:flex-start;flex-direction:column}}
  `],
})
export class CoordinationLeasesComponent implements OnChanges, OnDestroy {
  @Input({ required: true }) projectId = '';
  @Input() active = false;
  readonly leases = signal<Lease[] | null>(null);
  readonly pending = signal<Lease | null>(null);
  readonly error = signal('');
  readonly notice = signal('');
  readonly actionError = signal('');
  readonly loading = signal(false);
  readonly ending = signal(false);
  private timer?: ReturnType<typeof setInterval>;
  private revision = 0;
  private lastProject = '';
  ngOnChanges(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.lastProject !== this.projectId) {
      this.lastProject = this.projectId;
      this.revision++;
      this.leases.set(null); this.loading.set(false); this.ending.set(false);
      this.pending.set(null); this.error.set(''); this.notice.set(''); this.actionError.set('');
    }
    if (!this.active || !this.projectId) return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), 5_000);
  }
  ngOnDestroy(): void {
    this.revision++;
    if (this.timer) clearInterval(this.timer);
  }
  scope(lease: Lease): string {
    return lease.kind === 'project' ? 'Whole project' : `${lease.kind === 'scope' ? 'Scope' : 'Workflow'} · ${lease.selector}`;
  }
  showConfirm(lease: Lease, dialog: HTMLDialogElement): void {
    this.pending.set(lease); this.actionError.set('');
    // Render the inline confirmation before the browser chooses an initial focus target.
    setTimeout(() => { if (dialog.isConnected && this.pending()?.lease_id === lease.lease_id && !dialog.open) dialog.showModal(); });
  }
  onCancel(event: Event): void { if (this.ending()) event.preventDefault(); }
  async refresh(): Promise<void> {
    if (!this.active || this.loading() || this.ending()) return;
    const revision = this.revision, project = this.projectId;
    this.loading.set(true);
    try {
      const response = await fetch('/studio/api/coordination/leases', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error(response.status === 401 ? 'Your Studio session ended. Sign in again.' : 'Could not read leases. Refresh to try again.');
      const data = await response.json() as { project_id: string; leases: Lease[] };
      if (this.revision !== revision) return;
      if (data.project_id !== project) throw new Error('The selected project changed. Reopen Coordination.');
      this.leases.set(data.leases);
      this.error.set('');
    } catch (error) {
      if (this.revision === revision) this.error.set(error instanceof Error ? error.message : 'Could not read leases.');
    } finally { if (this.revision === revision) this.loading.set(false); }
  }
  async endLease(lease: Lease, dialog: HTMLDialogElement, refreshButton: HTMLButtonElement): Promise<void> {
    if (this.ending() || this.pending()?.lease_id !== lease.lease_id) return;
    const revision = ++this.revision, project = this.projectId;
    this.loading.set(false); this.ending.set(true); this.error.set(''); this.notice.set(''); this.actionError.set('');
    let endError = '';
    try {
      const response = await fetch('/studio/api/coordination/leases/end', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ project_id: project, lease_id: lease.lease_id, confirmed: true }),
      });
      const data = await response.json() as { ended?: boolean; message?: string; project_id?: string; lease_id?: string };
      if (!response.ok || !data.ended || data.project_id !== project || data.lease_id !== lease.lease_id) throw new Error(data.message ?? 'The lease could not be ended.');
      if (this.revision !== revision) return;
      this.leases.update(rows => rows?.filter(row => row.lease_id !== lease.lease_id) ?? null);
      this.notice.set(`Ended the lease held by ${lease.holder_label} (${lease.holder_ref}).`);
    } catch (error) {
      endError = error instanceof Error ? error.message : 'The lease could not be ended.';
    } finally {
      if (this.revision === revision) {
        this.ending.set(false);
        dialog.close();
        await this.refresh();
        if (endError && this.revision === revision) this.actionError.set(endError);
        else setTimeout(() => { if (this.active && this.revision === revision) refreshButton.focus(); });
      }
    }
  }
}
