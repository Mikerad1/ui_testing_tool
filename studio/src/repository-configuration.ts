import { ChangeDetectionStrategy, Component, EventEmitter, Input, OnChanges, Output, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Button } from '@ui-sdk/angular/button';

type RepositoryRole = 'development' | 'test_qa' | 'security_qa';
type RepositoryValue = { path: string; remote_name: string; remote_url: string; base_branch?: string };
export type RepositoryValues = Partial<Record<RepositoryRole, RepositoryValue>>;
type Remote = { name: string; remote_url: string };
type Inspection = { remotes: Remote[]; branches: string[]; loading: boolean; error: string };
type ValidationIssue = { role: RepositoryRole; message: string };
type ManagedWorktree = {
  session_id: string;
  role: 'dev' | 'test_qa' | 'security_qa';
  repository_role: RepositoryRole;
  repository_path: string;
  repository_identity: string;
  base_commit: string;
  base_branch: string | null;
  branch: string | null;
  worktree_path: string;
  access_mode: 'read_only' | 'read_write';
  state: string;
  health: 'ready' | 'missing' | 'changed' | 'locked' | 'cleanup_pending' | 'removed' | 'failed';
  head_commit: string | null;
  dirty: boolean;
  dirty_count: number;
  dirty_fingerprint: string | null;
  notice: string | null;
};

const roleLabels: Record<RepositoryRole, string> = {
  development: 'Development',
  test_qa: 'Test QA',
  security_qa: 'Security QA',
};

const emptyInspection = (): Inspection => ({ remotes: [], branches: [], loading: false, error: '' });

@Component({
  selector: 'umb-repository-configuration',
  standalone: true,
  imports: [CommonModule, Button],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="repository-panel" aria-label="Project repositories">
      @if (standalone) {
        <header class="repository-head"><div><h2>Repositories</h2><p>Choose a local Git checkout and verify its remote before saving.</p></div>
          <button uiButton type="button" (click)="reload()" [disabled]="busy()">Refresh</button>
        </header>
      }
      @if (error()) { <p class="repository-alert" role="alert">{{error()}}</p> }
      @if (notice()) { <p class="repository-notice" role="status">{{notice()}}</p> }
      @if (draftBlocking()) { <p class="repository-alert">Save or discard the open Studio draft before applying repository settings.</p> }
      @for (role of roles; track role) {
        <section class="repository-role" [attr.aria-labelledby]="role + '-repository-title'">
          <header class="repository-role-head">
            <div><h3 [id]="role + '-repository-title'">{{roleLabels[role]}} repository
              @if (role === 'development') { <span class="repository-required">Required for Dev worktrees</span> }
              @else { <span class="repository-optional">Optional</span> }
            </h3>
              @if (role !== 'development' && !draft()[role]) { <p>Checks can run without this repository. Configure it only when this role needs a separate destination.</p> }
            </div>
              @if (!draft()[role] && role !== 'development') {
              <button uiButton type="button" (click)="addRole(role)" [disabled]="disabled || busy()">Configure repository</button>
            } @else {
              <button uiButton class="remove-repository" type="button" (click)="clearRole(role)" [disabled]="disabled || busy()">Clear</button>
            }
          </header>
          @if (role === 'development' || draft()[role]) {
            @let repository = repositoryValue(role);
            <div class="repository-fields">
              <label>Local checkout path
                <input type="text" autocomplete="off" spellcheck="false" [value]="repository.path" (input)="update(role, 'path', inputValue($event))" [disabled]="disabled || busy()" placeholder="/path/to/checkout">
                <small>Use the root folder of an existing local Git checkout.</small>
              </label>
              <div class="repository-remote-row">
                <label>Git remote
                  @if (inspection(role).remotes.length) {
                    <select [value]="repository.remote_name" (change)="selectRemote(role, inputValue($event))" [disabled]="disabled || busy()">
                      <option value="">Choose a remote</option>
                      @for (remote of inspection(role).remotes; track remote.name) { <option [value]="remote.name" [selected]="remote.name === repository.remote_name">{{remote.name}} · {{remote.remote_url}}</option> }
                    </select>
                  } @else {
                    <input type="text" autocomplete="off" [value]="repository.remote_name" (input)="update(role, 'remote_name', inputValue($event))" [disabled]="disabled || busy()" placeholder="origin">
                  }
                  <small>{{repository.remote_url ? 'Identity: ' + repository.remote_url : 'Inspect the checkout to choose a configured remote.'}}</small>
                </label>
                @if (role === 'development') {
                  <label>Development base branch
                    @if (inspection(role).branches.length) {
                      <select [value]="repository.base_branch ?? ''" (change)="update(role, 'base_branch', inputValue($event))" [disabled]="disabled || busy()">
                        <option value="">Choose an existing branch</option>
                        @if (repository.base_branch && !inspection(role).branches.includes(repository.base_branch)) { <option [value]="repository.base_branch">{{repository.base_branch}} · not found</option> }
                        @for (branch of inspection(role).branches; track branch) { <option [value]="branch" [selected]="branch === repository.base_branch">{{branch}}</option> }
                      </select>
                    } @else {
                      <input type="text" autocomplete="off" spellcheck="false" [value]="repository.base_branch ?? ''" (input)="update(role, 'base_branch', inputValue($event))" [disabled]="disabled || busy()" placeholder="Select after inspecting the remote">
                    }
                    <small>New sessions use this branch as their worktree base.</small>
                  </label>
                }
              </div>
              @if (inspection(role).error) { <p class="repository-alert" role="alert">{{inspection(role).error}}</p> }
              <div class="repository-actions">
                <button uiButton type="button" (click)="inspect(role)" [disabled]="disabled || inspection(role).loading || !repository.path.trim()">{{inspection(role).loading ? 'Checking…' : 'Inspect repository'}}</button>
                @if (inspection(role).remotes.length && repository.remote_name && inspection(role).branches.length >= 0) {
                  <span class="repository-ready">{{inspection(role).branches.length ? inspection(role).branches.length + ' remote branches found' : 'Remote access verified'}}</span>
                }
              </div>
            </div>
          }
        </section>
      }
      <section class="managed-worktrees" aria-labelledby="managed-worktrees-title">
        <header class="managed-worktrees-head">
          <div><h3 id="managed-worktrees-title">Managed session worktrees</h3><p>Each session keeps its recorded repository, revision, and workspace. Recovery never replaces a changed worktree.</p></div>
          <div class="worktree-actions">
            <button uiButton type="button" (click)="reconcileWorktrees()" [disabled]="worktreesBusy() || busy()">Reconcile records</button>
            <button uiButton type="button" (click)="refreshWorktrees()" [disabled]="worktreesBusy() || busy()">{{worktreesBusy() ? 'Checking…' : 'Refresh worktrees'}}</button>
          </div>
        </header>
        @if (worktreeError()) { <p class="repository-alert" role="alert">{{worktreeError()}}</p> }
        @if (worktreeNotice()) { <p class="repository-notice" role="status">{{worktreeNotice()}}</p> }
        @if (!worktreesBusy() && !worktreeError() && worktrees().length === 0) {
          <p class="worktree-empty">No session worktrees have been created for this project.</p>
        }
        @for (worktree of worktrees(); track worktree.session_id) {
          <article class="worktree-row" [attr.aria-labelledby]="'worktree-' + worktree.session_id">
            <div class="worktree-summary">
              <div><h4 [id]="'worktree-' + worktree.session_id">{{worktreeRoleLabel(worktree.role)}} session</h4><p>Session {{worktree.session_id}}</p></div>
              <span class="worktree-state" [attr.data-state]="worktree.health">{{worktreeStateLabel(worktree.health)}}</span>
            </div>
            <dl class="worktree-details">
              <div><dt>Repository</dt><dd>{{worktree.repository_role.replace('_', ' ')}} · {{worktree.repository_path}}</dd></div>
              <div><dt>Base revision</dt><dd><code>{{worktree.base_commit}}</code></dd></div>
              <div><dt>Branch</dt><dd><code>{{worktree.branch ?? worktree.base_branch ?? 'Detached'}}</code></dd></div>
              <div><dt>Workspace</dt><dd>{{worktree.worktree_path}}</dd></div>
              <div><dt>Access</dt><dd>{{worktree.access_mode === 'read_only' ? 'Read only' : 'Read and write'}}</dd></div>
            </dl>
            @if (worktree.dirty) { <p class="worktree-dirty" role="status">{{worktree.dirty_count}} uncommitted change{{worktree.dirty_count === 1 ? '' : 's'}} in this worktree.</p> }
            @if (worktree.notice) { <p class="repository-alert" role="alert">{{worktree.notice}}</p> }
            <div class="worktree-actions">
              @if (worktree.health === 'ready') {
                <button uiButton type="button" (click)="reopenWorktree(worktree)" [disabled]="worktreesBusy()">Recheck original worktree</button>
              }
              @if (worktree.health === 'ready' || worktree.health === 'cleanup_pending') {
                <button uiButton class="worktree-remove" type="button" (click)="beginCleanup(worktree)" [disabled]="worktreesBusy()">Review cleanup</button>
              }
            </div>
            @if (cleanupSessionId() === worktree.session_id) {
              <section class="worktree-confirm" role="group" [attr.aria-label]="'Confirm cleanup for session ' + worktree.session_id">
                <p><strong>Remove this worktree?</strong> Session history and its recorded revision will remain available.</p>
                @if (worktree.dirty) { <p class="worktree-dirty">This will permanently remove {{worktree.dirty_count}} uncommitted change{{worktree.dirty_count === 1 ? '' : 's'}} from <code>{{worktree.worktree_path}}</code>.</p> }
                <div class="worktree-actions">
                  <button uiButton type="button" (click)="cancelCleanup()" [disabled]="worktreesBusy()">Keep worktree</button>
                  <button uiButton class="worktree-remove-confirm" type="button" (click)="confirmCleanup(worktree)" [disabled]="worktreesBusy()">{{worktreesBusy() ? 'Removing…' : 'Remove worktree'}}</button>
                </div>
              </section>
            }
          </article>
        }
      </section>
      @if (standalone) {
        <footer class="repository-footer">
          <p>Credentials stay in Git’s credential helper. Studio stores the checkout path and credential-free remote identity.</p>
          <button uiButton class="repository-save" type="button" (click)="save()" [disabled]="disabled || busy() || !loadedRevision() || draftBlocking()">{{busy() ? 'Saving…' : 'Save repository configuration'}}</button>
        </footer>
      }
    </section>
  `,
  styleUrl: './repository-configuration.css',
})
export class RepositoryConfigurationComponent implements OnChanges {
  @Input() projectId = '';
  @Input() repositories: RepositoryValues | null = null;
  @Input() sourceRevision = '';
  @Input() disabled = false;
  @Input() standalone = false;
  @Output() repositoriesChange = new EventEmitter<RepositoryValues | null>();
  @Output() saved = new EventEmitter<void>();

  readonly roles: RepositoryRole[] = ['development', 'test_qa', 'security_qa'];
  readonly roleLabels = roleLabels;
  readonly draft = signal<RepositoryValues>({});
  readonly busy = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  readonly draftBlocking = signal(false);
  readonly loadedRevision = signal('');
  readonly inspections = signal<Partial<Record<RepositoryRole, Inspection>>>({});
  readonly worktrees = signal<ManagedWorktree[]>([]);
  readonly worktreesBusy = signal(false);
  readonly worktreeError = signal('');
  readonly worktreeNotice = signal('');
  readonly cleanupSessionId = signal('');
  private loadedProjectId = '';
  private loadedWorktreesProjectId = '';

  ngOnChanges(): void {
    if (this.projectId && this.loadedWorktreesProjectId !== this.projectId) void this.refreshWorktrees();
    if (this.standalone) {
      if (this.projectId && this.loadedProjectId !== this.projectId) void this.load();
      return;
    }
    this.draft.set(this.repositories ? structuredClone(this.repositories) : {});
  }

  inspection(role: RepositoryRole): Inspection { return this.inspections()[role] ?? emptyInspection(); }
  repositoryValue(role: RepositoryRole): RepositoryValue { return this.draft()[role] ?? { path: '', remote_name: '', remote_url: '', ...(role === 'development' ? { base_branch: '' } : {}) }; }
  inputValue(event: Event): string { return (event.target as HTMLInputElement | HTMLSelectElement).value; }

  addRole(role: RepositoryRole): void { this.setRole(role, { path: '', remote_name: '', remote_url: '', ...(role === 'development' ? { base_branch: '' } : {}) }); }
  clearRole(role: RepositoryRole): void {
    const next = { ...this.draft() };
    delete next[role];
    this.draft.set(next);
    this.inspections.update(current => { const updated = { ...current }; delete updated[role]; return updated; });
    this.error.set(''); this.notice.set('');
    this.repositoriesChange.emit(Object.keys(next).length ? next : null);
  }

  update(role: RepositoryRole, key: keyof RepositoryValue, value: string): void {
    const current = this.draft()[role] ?? { path: '', remote_name: '', remote_url: '', ...(role === 'development' ? { base_branch: '' } : {}) };
    this.setRole(role, { ...current, [key]: value });
    if (key === 'path' || key === 'remote_name') this.inspections.update(state => ({ ...state, [role]: emptyInspection() }));
  }

  selectRemote(role: RepositoryRole, name: string): void {
    const remote = this.inspection(role).remotes.find(item => item.name === name);
    this.update(role, 'remote_name', name);
    if (!remote) return;
    const current = this.draft()[role]!;
    this.setRole(role, { ...current, remote_name: name, remote_url: remote.remote_url });
    void this.inspect(role);
  }

  private setRole(role: RepositoryRole, value: RepositoryValue): void {
    const next = { ...this.draft(), [role]: value };
    this.draft.set(next);
    this.error.set(''); this.notice.set('');
    this.repositoriesChange.emit(next);
  }

  async inspect(role: RepositoryRole): Promise<void> {
    const repository = this.repositoryValue(role);
    if (!repository?.path.trim()) return;
    this.error.set('');
    this.inspections.update(state => ({ ...state, [role]: { ...this.inspection(role), loading: true, error: '' } }));
    try {
      const response = await fetch('/studio/api/repositories/inspect', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ project_id: this.projectId, path: repository.path, ...(repository.remote_name ? { remote_name: repository.remote_name } : {}) }),
      });
      const result = await response.json() as { remotes?: Remote[]; branches?: string[]; message?: string };
      if (!response.ok) throw new Error(result.message ?? 'Git could not inspect this repository.');
      const state: Inspection = { remotes: result.remotes ?? [], branches: result.branches ?? [], loading: false, error: '' };
      this.inspections.update(current => ({ ...current, [role]: state }));
      const selected = state.remotes.find(remote => remote.name === repository.remote_name) ?? state.remotes[0];
      if (selected) {
        const current = this.draft()[role] ?? repository;
        this.setRole(role, { ...current, remote_name: selected.name, remote_url: selected.remote_url });
        if (selected.name !== repository.remote_name) await this.inspect(role);
      } else if (!repository.remote_name) {
        this.inspections.update(current => ({ ...current, [role]: { ...state, error: 'This checkout has no supported Git remote. Add a remote and inspect it again.' } }));
      }
    } catch (error) {
      this.inspections.update(current => ({ ...current, [role]: { ...this.inspection(role), loading: false, error: error instanceof Error ? error.message : 'Git could not inspect this repository.' } }));
    }
  }

  async reload(): Promise<void> {
    this.loadedProjectId = '';
    await Promise.all([this.load(), this.refreshWorktrees()]);
  }

  worktreeStateLabel(state: ManagedWorktree['health']): string {
    return ({ ready: 'Ready', missing: 'Missing', changed: 'Needs review', locked: 'Locked', cleanup_pending: 'Cleanup pending', removed: 'Removed', failed: 'Failed' })[state];
  }

  worktreeRoleLabel(role: ManagedWorktree['role']): string {
    return role === 'dev' ? 'Development' : role === 'test_qa' ? 'Test QA' : 'Security QA';
  }

  async refreshWorktrees(): Promise<void> {
    if (!this.projectId || this.worktreesBusy()) return;
    this.worktreesBusy.set(true); this.worktreeError.set(''); this.worktreeNotice.set('');
    try {
      const response = await fetch(`/studio/api/worktrees?project_id=${encodeURIComponent(this.projectId)}`, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      const result = await response.json() as { project_id?: string; worktrees?: ManagedWorktree[]; message?: string };
      if (!response.ok || result.project_id !== this.projectId || !Array.isArray(result.worktrees)) throw new Error(result.message ?? 'Could not load managed worktrees for this project.');
      this.worktrees.set(result.worktrees);
      this.loadedWorktreesProjectId = this.projectId;
      this.cleanupSessionId.set('');
    } catch (error) { this.worktreeError.set(error instanceof Error ? error.message : 'Could not load managed worktrees.'); }
    finally { this.worktreesBusy.set(false); }
  }

  async reconcileWorktrees(): Promise<void> {
    if (this.worktreesBusy()) return;
    this.worktreesBusy.set(true); this.worktreeError.set(''); this.worktreeNotice.set('');
    try {
      const response = await fetch('/studio/api/worktrees/reconcile', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ project_id: this.projectId }),
      });
      const result = await response.json() as { project_id?: string; worktrees?: ManagedWorktree[]; message?: string };
      if (!response.ok || result.project_id !== this.projectId || !Array.isArray(result.worktrees)) throw new Error(result.message ?? 'Worktrees could not be reconciled.');
      this.cleanupSessionId.set('');
      this.worktrees.set(result.worktrees);
      this.worktreeNotice.set('Worktree records were checked. Changed paths were left untouched.');
    } catch (error) { this.worktreeError.set(error instanceof Error ? error.message : 'Worktrees could not be reconciled.'); }
    finally { this.worktreesBusy.set(false); }
  }

  async reopenWorktree(worktree: ManagedWorktree): Promise<void> {
    if (this.worktreesBusy()) return;
    this.worktreesBusy.set(true); this.worktreeError.set(''); this.worktreeNotice.set('');
    try {
      const response = await fetch('/studio/api/worktrees/reopen', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ project_id: this.projectId, session_id: worktree.session_id }),
      });
      const result = await response.json() as { worktree?: ManagedWorktree; message?: string };
      if (!response.ok || result.worktree?.worktree_path !== worktree.worktree_path) {
        if (result.worktree) this.worktrees.update(items => items.map(item => item.session_id === worktree.session_id ? result.worktree! : item));
        throw new Error(result.message ?? 'The original worktree could not be reopened.');
      }
      this.worktreesBusy.set(false);
      await this.refreshWorktrees();
      this.worktreeNotice.set('The original session worktree is ready at its recorded revision.');
    } catch (error) { this.worktreeError.set(error instanceof Error ? error.message : 'The original worktree could not be reopened.'); }
    finally { this.worktreesBusy.set(false); }
  }

  beginCleanup(worktree: ManagedWorktree): void { this.cleanupSessionId.set(worktree.session_id); this.worktreeError.set(''); this.worktreeNotice.set(''); }
  cancelCleanup(): void { this.cleanupSessionId.set(''); }

  async confirmCleanup(worktree: ManagedWorktree): Promise<void> {
    if (this.worktreesBusy()) return;
    this.worktreesBusy.set(true); this.worktreeError.set(''); this.worktreeNotice.set('');
    try {
      const response = await fetch('/studio/api/worktrees/cleanup', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ project_id: this.projectId, session_id: worktree.session_id, confirmed: true, ...(worktree.dirty_fingerprint ? { dirty_fingerprint: worktree.dirty_fingerprint } : {}) }),
      });
      const result = await response.json() as { worktree?: ManagedWorktree; message?: string };
      if (!response.ok || !result.worktree) {
        if (result.worktree) {
          this.worktrees.update(items => items.map(item => item.session_id === worktree.session_id ? result.worktree! : item));
          this.cleanupSessionId.set('');
        }
        throw new Error(result.message ?? 'The worktree was not removed. Review its latest state before trying again.');
      }
      this.cleanupSessionId.set('');
      this.worktreesBusy.set(false);
      await this.refreshWorktrees();
      this.worktreeNotice.set('The worktree was removed. Session metadata and revision history were kept.');
    } catch (error) { this.worktreeError.set(error instanceof Error ? error.message : 'The worktree was not removed.'); }
    finally { this.worktreesBusy.set(false); }
  }

  private async load(): Promise<void> {
    if (!this.projectId || this.busy()) return;
    this.busy.set(true); this.error.set(''); this.notice.set('');
    try {
      const response = await fetch(`/studio/api/runtime-config?project_id=${encodeURIComponent(this.projectId)}`, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      const result = await response.json() as { project_id?: string; source_revision?: string; repositories?: RepositoryValues | null; draft_blocking?: boolean; message?: string };
      if (!response.ok || result.project_id !== this.projectId || !result.source_revision) throw new Error(result.message ?? 'Could not load repository settings for this project.');
      this.loadedRevision.set(result.source_revision);
      this.draftBlocking.set(result.draft_blocking === true);
      const repositories = result.repositories ?? {};
      this.draft.set(structuredClone(repositories));
      this.loadedProjectId = this.projectId;
    } catch (error) { this.error.set(error instanceof Error ? error.message : 'Could not load repository settings.'); }
    finally { this.busy.set(false); }
  }

  async save(): Promise<void> {
    if (!this.loadedRevision() || this.busy() || this.draftBlocking()) return;
    this.busy.set(true); this.error.set(''); this.notice.set('');
    const repositories = Object.keys(this.draft()).length ? this.draft() : null;
    try {
      const response = await fetch('/studio/api/runtime-config/apply', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ project_id: this.projectId, source_revision: this.loadedRevision(), changes: repositories ? { repositories } : {}, clear_paths: repositories ? [] : ['repositories'], project_setup: true }),
      });
      const result = await response.json() as { message?: string; issues?: ValidationIssue[] };
      if (!response.ok) throw new Error([result.message, ...(result.issues ?? []).map(issue => `${roleLabels[issue.role]}: ${issue.message}`)].filter(Boolean).join(' '));
      this.notice.set('Repository settings were validated and saved for this project.');
      this.loadedRevision.set((result as { source_revision?: string }).source_revision ?? this.loadedRevision());
      this.saved.emit();
    } catch (error) { this.error.set(error instanceof Error ? error.message : 'Repository settings were not saved.'); }
    finally { this.busy.set(false); }
  }
}
