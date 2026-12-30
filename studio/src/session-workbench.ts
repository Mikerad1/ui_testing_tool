import { ChangeDetectionStrategy, Component, Input, OnChanges, OnDestroy, OnInit, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Button } from '@ui-sdk/angular/button';
type AgentRole = 'dev' | 'test_qa' | 'security_qa';
type AgentInteractionResponse =
  | { kind: 'approval'; requestId: string; approved: boolean; reason?: string }
  | { kind: 'question'; requestId: string; answer?: string; answers?: Array<{ questionId: string; answers: string[] }> };
type ProviderQuestion = { id: string; header?: string; question: string; options?: Array<{ label: string; description?: string }>; allowOther?: boolean; secret?: boolean };
type StudioSessionEvent =
  | { type: 'user_message'; messageId: string; text: string }
  | { type: 'message_delta'; messageId: string; text: string }
  | { type: 'assistant_message'; messageId: string; text: string; truncated: boolean }
  | { type: 'approval_requested'; requestId: string; action: string; rationale?: string }
  | { type: 'question_requested'; requestId: string; question: string; questions?: ProviderQuestion[] }
  | { type: 'turn_completed'; messageId: string }
  | { type: 'state_changed'; state: 'interrupted' | 'cancelled' | 'completed' | 'failed'; resumable: boolean }
  | { type: 'error'; error: { code: string; message: string } };
type SessionCapabilities = { streaming: boolean; resume: boolean; concurrentConversations: boolean; approvals: boolean; questions: boolean; stop: boolean; cancellation: boolean; workspaceAccessModes: Array<'read_only' | 'read_write'> };
type StudioSessionGroup = { id: string; name: string; parent_id: string | null; sort_order: number };
type StudioSession = {
  id: string; project_id: string; title: string; description: string; provider_id: string; role: AgentRole;
  group_id: string | null; sort_order: number;
  worktree: { path: string; base_commit: string; head_commit: string | null; access_mode: 'read_only' | 'read_write'; environment_id: string | null } | null;
  provider_reference: unknown | null; capabilities: SessionCapabilities | null;
  status: 'preparing' | 'running' | 'paused' | 'completed' | 'cancelled' | 'failed';
  error: { code: string; message: string } | null; events: StudioSessionEvent[]; resolved_requests: string[];
  created_at: string; updated_at: string; started_at: string | null; finished_at: string | null;
};
type StudioProviderStatus = {
  provider: { id: string; name: string };
  health: { status: 'available' } | { status: 'unavailable' | 'auth_required'; reason: string };
  capabilities: SessionCapabilities;
  available: boolean;
};
type SessionView = StudioSession;
type GroupRow = { group: StudioSessionGroup; depth: number };
type StudioSnapshot = { project_id: string; groups: StudioSessionGroup[]; sessions: SessionView[] };
type ProviderResponse = { project_id: string; providers: StudioProviderStatus[] };
type ApiResponse<T> = T & { error?: string; message?: string };

@Component({
  selector: 'umb-session-workbench',
  standalone: true,
  imports: [CommonModule, Button],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrl: './session-workbench.css',
  template: `
    <section class="sessions-workbench" aria-label="Sessions workbench">
      <header class="sessions-intro">
        <div>
          <p class="eyebrow">Build · isolated workspaces</p>
          <h2>Sessions</h2>
          <p>Start and resume project sessions in their allocated worktrees. Dev and QA runs keep separate roles and history.</p>
        </div>
        <button uiButton type="button" class="quiet-action" (click)="reload()" [disabled]="loading() || saving()">Refresh</button>
      </header>

      <div class="session-toolbar">
        <label class="search-field">
          <span>Search sessions</span>
          <input type="search" [value]="search()" (input)="search.set($any($event.target).value); scheduleLoad()" placeholder="Title, notes, provider or status">
        </label>
        <label>
          <span>Role history</span>
          <select [value]="roleFilter()" (change)="roleFilter.set($any($event.target).value); loadSessions()">
            <option value="">All roles</option>
            <option value="dev">Dev</option>
            <option value="test_qa">Test QA</option>
            <option value="security_qa">Security QA</option>
          </select>
        </label>
        <label>
          <span>Provider</span>
          <select [value]="providerFilter()" (change)="providerFilter.set($any($event.target).value); loadSessions()">
            <option value="">All providers</option>
            @for (provider of providers(); track provider.provider.id) { <option [value]="provider.provider.id">{{provider.provider.name}}</option> }
          </select>
        </label>
        <label>
          <span>Status</span>
          <select [value]="statusFilter()" (change)="statusFilter.set($any($event.target).value); loadSessions()">
            <option value="">All statuses</option>
            <option value="preparing">Preparing</option>
            <option value="running">Running</option>
            <option value="paused">Paused</option>
            <option value="completed">Completed</option>
            <option value="cancelled">Cancelled</option>
            <option value="failed">Failed</option>
          </select>
        </label>
      </div>

      @if (error()) { <p class="session-error" role="alert">{{error()}}</p> }
      @if (notice()) { <p class="session-notice" role="status">{{notice()}}</p> }

      <form class="start-session" (submit)="createSession($event)">
        <div class="create-copy">
          <span class="eyebrow">New session</span>
          <h3>Start a project run</h3>
          <p>Each run gets its own worktree and a saved provider reference for recovery.</p>
        </div>
        <label>
          <span>Session title</span>
          <input required maxlength="80" [value]="newTitle()" (input)="newTitle.set($any($event.target).value)" placeholder="e.g. Verify account settings">
        </label>
        <label class="description-field">
          <span>Task and notes</span>
          <textarea rows="2" maxlength="12000" [value]="newDescription()" (input)="newDescription.set($any($event.target).value)" placeholder="What should the agent work on?"></textarea>
        </label>
        <label>
          <span>Role</span>
          <select [value]="newRole()" (change)="newRole.set($any($event.target).value)">
            <option value="dev">Dev · read and write</option>
            <option value="test_qa">Test QA · read only</option>
            <option value="security_qa">Security QA · read only</option>
          </select>
        </label>
        <label>
          <span>Provider</span>
          <select [value]="newProvider()" (change)="newProvider.set($any($event.target).value)">
            @for (provider of providers(); track provider.provider.id) {
              <option [value]="provider.provider.id" [disabled]="!provider.available">{{provider.provider.name}} · {{provider.available ? 'available' : provider.health.status === 'auth_required' ? 'sign-in required' : 'unavailable'}}</option>
            }
          </select>
        </label>
        <label>
          <span>Group</span>
          <select [value]="newGroupId()" (change)="newGroupId.set($any($event.target).value)">
            <option value="">Ungrouped</option>
            @for (row of groupRows(); track row.group.id) {
              <option [value]="row.group.id">{{groupIndent(row.depth)}}{{row.group.name}}</option>
            }
          </select>
        </label>
        <button uiButton class="start-action" type="submit" [disabled]="saving() || !canStart()">{{saving() ? 'Starting…' : 'Start session'}}</button>
        @if (!canStart()) { <p class="provider-blocked" role="status">{{providerMessage()}}</p> }
      </form>

      <div class="workbench-grid">
        <aside class="groups-panel" aria-label="Session groups">
          <header class="panel-heading"><div><span class="eyebrow">Workspace</span><h3>Groups</h3></div><span class="count">{{groupRows().length}}</span></header>
          <form class="group-create" (submit)="createGroup($event)">
            <label class="sr-only" for="new-session-group">New group name</label>
            <input id="new-session-group" maxlength="80" [value]="newGroupName()" (input)="newGroupName.set($any($event.target).value)" placeholder="Add a group">
            <label class="sr-only" for="new-session-parent">Parent group</label>
            <select id="new-session-parent" [value]="newGroupParent()" (change)="newGroupParent.set($any($event.target).value)">
              <option value="">Top level</option>
              @for (row of groupRows(); track row.group.id) {
                <option [value]="row.group.id">{{groupIndent(row.depth)}}{{row.group.name}}</option>
              }
            </select>
            <button uiButton type="submit" class="quiet-action" [disabled]="saving() || !newGroupName().trim()">Add</button>
          </form>
          <nav class="group-list" aria-label="Nested session groups">
            <button uiButton type="button" class="group-filter" [class.selected]="groupFilter() === ''" (click)="setGroupFilter('')">All sessions <span>{{allCount()}}</span></button>
            <button uiButton type="button" class="group-filter" [class.selected]="groupFilter() === 'ungrouped'" (click)="setGroupFilter('ungrouped')">Ungrouped <span>{{ungroupedCount()}}</span></button>
            @for (row of groupRows(); track row.group.id) {
              <div class="group-row" [class.selected]="groupFilter() === row.group.id" [style.padding-left.px]="12 + row.depth * 14">
                @if (editingGroupId() === row.group.id) {
                  <div class="group-editor">
                    <input [attr.aria-label]="'Rename ' + row.group.name" maxlength="80" [value]="editGroupName()" (input)="editGroupName.set($any($event.target).value)">
                    <select [attr.aria-label]="'Parent for ' + row.group.name" [value]="editGroupParent()" (change)="editGroupParent.set($any($event.target).value)" >
                      <option value="">Top level</option>
                      @for (candidate of groupRows(); track candidate.group.id) {
                        @if (candidate.group.id !== row.group.id && !isDescendant(row.group.id, candidate.group.id)) {
                          <option [value]="candidate.group.id">{{groupIndent(candidate.depth)}}{{candidate.group.name}}</option>
                        }
                      }
                    </select>
                    <div class="row-actions">
                      <button uiButton type="button" class="mini-action" (click)="saveGroup(row.group.id)">Save</button>
                      <button uiButton type="button" class="mini-action" (click)="editingGroupId.set('')">Cancel</button>
                    </div>
                  </div>
                } @else {
                  <button uiButton type="button" class="group-name" [class.selected]="groupFilter() === row.group.id" (click)="setGroupFilter(row.group.id)">
                    <span class="group-marker" aria-hidden="true"></span><span>{{row.group.name}}</span><span class="count">{{countForGroup(row.group.id)}}</span>
                  </button>
                  <div class="row-actions">
                    <button uiButton type="button" class="icon-action" [attr.aria-label]="'Move ' + row.group.name + ' earlier'" (click)="reorderGroup(row.group, -1)" [disabled]="row.group.sort_order === 0">↑</button>
                    <button uiButton type="button" class="icon-action" [attr.aria-label]="'Move ' + row.group.name + ' later'" (click)="reorderGroup(row.group, 1)">↓</button>
                    <button uiButton type="button" class="icon-action" [attr.aria-label]="'Add subgroup inside ' + row.group.name" (click)="newGroupParent.set(row.group.id); focusNewGroup()">+</button>
                    <button uiButton type="button" class="icon-action" [attr.aria-label]="'Edit ' + row.group.name" (click)="editGroup(row.group)">Edit</button>
                    <button uiButton type="button" class="icon-action danger-action" [attr.aria-label]="'Delete ' + row.group.name" (click)="deleteGroup(row.group)">Delete</button>
                  </div>
                }
              </div>
            }
          </nav>
        </aside>

        <section class="session-list-panel" aria-label="Sessions">
          <header class="panel-heading"><div><span class="eyebrow">Project history</span><h3>Runs <small>{{roleFilter() ? roleLabel(roleFilter()) : 'All roles'}}</small></h3></div><span class="count">{{sessions().length}}</span></header>
          @if (loading()) { <p class="empty-state">Loading project sessions…</p> }
          @else if (!filteredSessions().length) {
            <div class="empty-state"><strong>No sessions match these filters.</strong><p>Change the role or search, or start a new session above.</p></div>
          } @else {
            <ol class="session-list">
              @for (session of filteredSessions(); track session.id) {
                <li>
                  <button uiButton type="button" class="session-row" [class.active]="selectedId() === session.id" (click)="openSession(session.id)">
                    <span class="row-primary"><strong>{{session.title}}</strong><span class="status-chip" [attr.data-status]="session.status">{{statusLabel(session.status)}}</span></span>
                    <span class="session-meta"><span>{{roleLabel(session.role)}}</span><span>{{providerName(session.provider_id)}}</span><time [attr.datetime]="session.updated_at">{{relativeTime(session.updated_at)}}</time></span>
                    @if (session.description) { <span class="session-description">{{session.description}}</span> }
                    <span class="session-meta"><span>{{groupName(session.group_id)}}</span><span>{{session.worktree?.access_mode === 'read_write' ? 'Read and write workspace' : session.worktree ? 'Read only workspace' : 'Worktree not allocated'}}</span></span>
                  </button>
                  <div class="list-controls">
                    <label class="sr-only" [attr.for]="'move-session-' + session.id">Move {{session.title}} to group</label>
                    <select [id]="'move-session-' + session.id" [value]="session.group_id ?? ''" (change)="moveSession(session.id, $any($event.target).value)" [disabled]="saving()">
                      <option value="">Ungrouped</option>
                      @for (row of groupRows(); track row.group.id) { <option [value]="row.group.id">{{groupIndent(row.depth)}}{{row.group.name}}</option> }
                    </select>
                    <button uiButton type="button" class="icon-action" [attr.aria-label]="'Move ' + session.title + ' earlier'" (click)="reorderSession(session, -1)" [disabled]="session.sort_order === 0">↑</button>
                    <button uiButton type="button" class="icon-action" [attr.aria-label]="'Move ' + session.title + ' later'" (click)="reorderSession(session, 1)">↓</button>
                  </div>
                </li>
              }
            </ol>
          }
        </section>

        <section class="session-detail-panel" aria-label="Selected session details">
          @if (!selected()) {
            <div class="detail-empty"><span class="route-mark" aria-hidden="true"></span><p class="eyebrow">Session details</p><h3>Choose a run</h3><p>Open a project session to inspect its workspace, resume it or continue its provider conversation.</p></div>
          } @else {
            <header class="detail-heading">
              <div><span class="eyebrow">{{roleLabel(selected()!.role)}} · {{providerName(selected()!.provider_id)}}</span><h3>{{selected()!.title}}</h3><p class="status-line"><span class="status-chip" [attr.data-status]="selected()!.status">{{statusLabel(selected()!.status)}}</span> <span>Updated {{relativeTime(selected()!.updated_at)}}</span></p></div>
              <div class="detail-actions">
                @if (canResume()) { <button uiButton type="button" class="start-action" (click)="act('resume')" [disabled]="saving()">Resume</button> }
                @if (canPause()) { <button uiButton type="button" class="quiet-action" (click)="act('pause')" [disabled]="saving()">Pause</button> }
                @if (canCancel()) { <button uiButton type="button" class="danger-action" (click)="act('cancel')" [disabled]="saving()">Cancel</button> }
              </div>
            </header>
            @if (selected()!.error) { <div class="session-error" role="alert"><strong>{{selected()!.error?.code}}</strong><p>{{selected()!.error?.message}}</p><button uiButton type="button" class="quiet-action" (click)="act('resume')" [disabled]="saving() || !canResume()">Try recovery</button></div> }
            <form class="metadata-form" (submit)="saveMetadata($event)">
              <label><span>Title</span><input required maxlength="80" [value]="selectedTitle()" (input)="selectedTitle.set($any($event.target).value)"></label>
              <label><span>Notes</span><textarea rows="2" maxlength="12000" [value]="selectedDescription()" (input)="selectedDescription.set($any($event.target).value)"></textarea></label>
              <button uiButton type="submit" class="quiet-action" [disabled]="saving() || !metadataDirty()">Save details</button>
            </form>
            @if (selected()!.worktree; as worktree) {
              <details class="worktree-details">
                <summary>Allocated workspace <span>{{worktree.access_mode === 'read_write' ? 'Dev read and write' : 'Read only'}}</span></summary>
                <dl><dt>Path</dt><dd><code>{{worktree.path}}</code></dd><dt>Base commit</dt><dd><code>{{worktree.base_commit}}</code></dd><dt>Current commit</dt><dd><code>{{worktree.head_commit ?? 'Not captured'}}</code></dd></dl>
              </details>
            } @else {
              <p class="worktree-missing">No worktree reference was saved. This session cannot be reopened without recovery data.</p>
            }
            <section class="conversation" aria-label="Provider conversation in this session">
              <header><div><span class="eyebrow">Session record</span><h4>Provider conversation</h4></div><span class="conversation-note">This conversation stays with this run.</span></header>
              <div class="event-list" role="log" aria-label="Session activity" aria-live="polite" aria-relevant="additions text">
                @if (!selected()!.events.length) { <p class="empty-state">No provider events yet. The session record is saved under this project.</p> }
                @for (event of selected()!.events; track $index) {
                  <article class="event-row" [attr.data-event-type]="event.type" [class.agent-event]="event.type === 'assistant_message' || event.type === 'message_delta'" [class.request-event]="event.type === 'approval_requested' || event.type === 'question_requested'">
                    @if (event.type === 'user_message') { <span class="event-kind user-kind">You</span><p>{{event.text}}</p> }
                    @if (event.type === 'assistant_message' || event.type === 'message_delta') { <span class="event-kind">Agent</span><p>{{event.text}}</p> }
                    @if (event.type === 'assistant_message' && event.truncated) { <p class="message-truncated" role="note">More of this message was not saved.</p> }
                    @if (event.type === 'turn_completed') { <span class="event-kind">Turn finished</span> }
                    @if (event.type === 'state_changed') { <span class="event-kind">Session {{event.state}}</span> }
                    @if (event.type === 'error') { <div class="event-error"><strong>Provider error</strong><p>{{event.error.message}}</p></div> }
                    @if (event.type === 'approval_requested') {
                      <div class="interaction-copy"><span class="event-kind">Approval requested</span><p>{{event.action}}</p>@if (event.rationale) { <small>{{event.rationale}}</small> }</div>
                      <div class="interaction-actions"><button uiButton type="button" class="quiet-action" (click)="respond({kind: 'approval', requestId: event.requestId, approved: false})" [disabled]="saving() || !selected()!.capabilities?.approvals || selected()!.resolved_requests.includes(event.requestId)">{{selected()!.resolved_requests.includes(event.requestId) ? 'Resolved' : 'Decline'}}</button><button uiButton type="button" class="start-action" (click)="respond({kind: 'approval', requestId: event.requestId, approved: true})" [disabled]="saving() || !selected()!.capabilities?.approvals || selected()!.resolved_requests.includes(event.requestId)">{{selected()!.resolved_requests.includes(event.requestId) ? 'Resolved' : 'Approve once'}}</button></div>
                    }
                    @if (event.type === 'question_requested') {
                      <div class="interaction-copy"><span class="event-kind">Question from provider</span><p>{{event.question}}</p></div>
                      @if (event.questions?.length) {
                        <div class="question-fields">
                          @for (question of event.questions ?? []; track question.id) {
                            <label><span>{{question.header ?? question.question}}</span><small>{{question.question}}@if (question.options?.length) { Options: {{optionLabels(question.options)}} }</small><input [type]="question.secret ? 'password' : 'text'" [value]="questionAnswer(event.requestId, question.id)" (input)="setQuestionAnswer(event.requestId, question.id, $any($event.target).value)"></label>
                          }
                        </div>
                      } @else {
                        <label class="answer-field"><span>Your answer</span><input [value]="questionAnswer(event.requestId, 'answer')" (input)="setQuestionAnswer(event.requestId, 'answer', $any($event.target).value)"></label>
                      }
                      <button uiButton type="button" class="start-action" (click)="submitQuestion(event)" [disabled]="saving() || !selected()!.capabilities?.questions || selected()!.resolved_requests.includes(event.requestId)">{{selected()!.resolved_requests.includes(event.requestId) ? 'Answer sent' : 'Send answer'}}</button>
                    }
                  </article>
                }
              </div>
              <form class="send-form" (submit)="sendMessage($event)">
                <label class="sr-only" for="session-message">Continue this provider conversation</label>
                <textarea id="session-message" rows="2" maxlength="20000" [value]="messageDraft()" (input)="messageDraft.set($any($event.target).value)" [disabled]="saving() || !canSend()" [placeholder]="canSend() ? 'Continue this session' : 'Resume this session to continue'"></textarea>
                <button uiButton class="start-action" type="submit" [disabled]="saving() || !canSend() || !messageDraft().trim()">Send</button>
              </form>
              @if (!canSend()) { <p class="conversation-note">Resume the run to continue its provider conversation. This workbench does not create a separate side chat.</p> }
            </section>
            <section class="capability-strip" aria-label="Provider capabilities">
              <h4>Provider support</h4>
              <ul>
                <li [class.supported]="selected()!.capabilities?.streaming">Streaming {{selected()!.capabilities?.streaming ? 'available' : 'unavailable'}}</li>
                <li [class.supported]="selected()!.capabilities?.resume">Resume {{selected()!.capabilities?.resume ? 'available' : 'unavailable'}}</li>
                <li [class.supported]="selected()!.capabilities?.stop">Pause {{selected()!.capabilities?.stop ? 'available' : 'unavailable'}}</li>
                <li [class.supported]="selected()!.capabilities?.cancellation">Cancel {{selected()!.capabilities?.cancellation ? 'available' : 'unavailable'}}</li>
                <li [class.supported]="selected()!.capabilities?.approvals">Approvals {{selected()!.capabilities?.approvals ? 'available' : 'unavailable'}}</li>
                <li [class.supported]="selected()!.capabilities?.questions">Questions {{selected()!.capabilities?.questions ? 'available' : 'unavailable'}}</li>
              </ul>
            </section>
          }
        </section>
      </div>
    </section>
  `,
})
export class SessionWorkbenchComponent implements OnChanges, OnDestroy, OnInit {
  @Input() projectId = '';
  readonly loading = signal(false);
  readonly saving = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  readonly groups = signal<StudioSessionGroup[]>([]);
  readonly sessions = signal<SessionView[]>([]);
  readonly providers = signal<StudioProviderStatus[]>([]);
  readonly selectedId = signal('');
  readonly selected = signal<SessionView | null>(null);
  readonly search = signal('');
  readonly roleFilter = signal('');
  readonly statusFilter = signal('');
  readonly providerFilter = signal('');
  readonly groupFilter = signal('');
  readonly newTitle = signal('');
  readonly newDescription = signal('');
  readonly newRole = signal<AgentRole>('dev');
  readonly newProvider = signal('codex');
  readonly newGroupId = signal('');
  readonly newGroupName = signal('');
  readonly newGroupParent = signal('');
  readonly editingGroupId = signal('');
  readonly editGroupName = signal('');
  readonly editGroupParent = signal('');
  readonly selectedTitle = signal('');
  readonly selectedDescription = signal('');
  readonly messageDraft = signal('');
  readonly answerDrafts = signal<Record<string, string>>({});
  private projectGeneration = 0;
  private sessionsRequest = 0;
  private pollTimer?: ReturnType<typeof setInterval>;
  private searchTimer?: ReturnType<typeof setTimeout>;

  ngOnInit(): void {
    document.documentElement.classList.add('session-workbench-active');
    document.body.classList.add('session-workbench-active');
    document.documentElement.style.backgroundColor = '#f2f0e8';
    document.body.style.backgroundColor = '#f2f0e8';
  }
  ngOnChanges(): void {
    const generation = ++this.projectGeneration;
    this.groups.set([]); this.sessions.set([]); this.providers.set([]);
    this.loading.set(false); this.saving.set(false);
    this.selectedId.set(''); this.selected.set(null); this.selectedTitle.set(''); this.selectedDescription.set('');
    this.newTitle.set(''); this.newDescription.set(''); this.newGroupName.set(''); this.newGroupParent.set(''); this.newGroupId.set('');
    this.messageDraft.set(''); this.answerDrafts.set({}); this.groupFilter.set(''); this.error.set(''); this.notice.set('');
    void this.loadAll(generation, this.projectId);
  }
  private isCurrentProject(projectId: string, generation: number): boolean {
    return this.projectId === projectId && this.projectGeneration === generation;
  }
  ngOnDestroy(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.searchTimer) clearTimeout(this.searchTimer);
  }

  groupRows(): GroupRow[] {
    const groups = this.groups();
    const rows: GroupRow[] = [];
    const add = (parentId: string | null, depth: number): void => {
      for (const group of groups.filter(item => item.parent_id === parentId).sort((a,b) => a.sort_order-b.sort_order || a.name.localeCompare(b.name))) {
        rows.push({ group, depth });
        add(group.id, depth + 1);
      }
    };
    add(null, 0);
    return rows;
  }
  filteredSessions(): SessionView[] {
    const visible = this.sessions();
    if (this.groupFilter() === 'ungrouped') return visible.filter(item => item.group_id === null);
    if (!this.groupFilter()) return visible;
    const ids = new Set([this.groupFilter()]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const group of this.groups()) if (group.parent_id && ids.has(group.parent_id) && !ids.has(group.id)) { ids.add(group.id); changed = true; }
    }
    return visible.filter(item => item.group_id !== null && ids.has(item.group_id));
  }
  groupIndent(depth: number): string { return depth ? '— '.repeat(Math.min(depth, 8)) : ''; }
  roleLabel(role: string): string { return ({ dev: 'Dev', test_qa: 'Test QA', security_qa: 'Security QA' } as Record<string, string>)[role] ?? role; }
  statusLabel(status: string): string { return ({ preparing: 'Preparing', running: 'Running', paused: 'Paused', completed: 'Completed', cancelled: 'Cancelled', failed: 'Failed' } as Record<string, string>)[status] ?? status; }
  providerName(id: string): string { return this.providers().find(item => item.provider.id === id)?.provider.name ?? id; }
  providerMessage(): string {
    const provider = this.providers().find(item => item.provider.id === this.newProvider());
    if (!provider) return 'Provider discovery has not completed.';
    if (provider.health.status === 'auth_required') return 'Sign in to the Codex CLI before starting this provider.';
    if (!provider.available) return provider.health.status === 'unavailable' ? provider.health.reason : 'This provider is not available.';
    return '';
  }
  canStart(): boolean { return this.providers().some(item => item.provider.id === this.newProvider() && item.available); }
  groupName(id: string | null): string { return id ? this.groups().find(item => item.id === id)?.name ?? 'Missing group' : 'Ungrouped'; }
  countForGroup(id: string): number {
    const ids = new Set([id]); let changed = true;
    while (changed) { changed = false; for (const group of this.groups()) if (group.parent_id && ids.has(group.parent_id) && !ids.has(group.id)) { ids.add(group.id); changed = true; } }
    return this.sessions().filter(item => item.group_id !== null && ids.has(item.group_id)).length;
  }
  allCount(): number { return this.sessions().length; }
  ungroupedCount(): number { return this.sessions().filter(item => !item.group_id).length; }
  isDescendant(parentId: string, candidateId: string): boolean {
    if (!candidateId) return false;
    let current = this.groups().find(item => item.id === candidateId);
    while (current) { if (current.parent_id === parentId) return true; current = this.groups().find(item => item.id === current!.parent_id); }
    return false;
  }
  relativeTime(value: string): string {
    const seconds = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
    if (seconds < 60) return 'just now';
    if (seconds < 3600) return Math.floor(seconds / 60) + ' min ago';
    if (seconds < 86400) return Math.floor(seconds / 3600) + ' hr ago';
    return Math.floor(seconds / 86400) + ' days ago';
  }
  metadataDirty(): boolean { return !!this.selected() && (this.selectedTitle() !== this.selected()!.title || this.selectedDescription() !== this.selected()!.description); }
  canPause(): boolean { return !!this.selected()?.capabilities?.stop && this.selected()?.status === 'running'; }
  canCancel(): boolean { return !!this.selected()?.capabilities?.cancellation && ['running','preparing'].includes(this.selected()?.status ?? ''); }
  canResume(): boolean {
    const session = this.selected();
    return !!session?.capabilities?.resume && !!session.provider_reference && !!session.worktree && (session.status === 'paused' || session.status === 'failed');
  }
  canSend(): boolean { return !!this.selected()?.capabilities?.streaming && this.selected()?.status === 'running'; }
  optionLabels(options: Array<{label: string; description?: string}> | undefined): string { return (options ?? []).map(item => item.label).join(', '); }
  questionAnswer(requestId: string, questionId: string): string { return this.answerDrafts()[requestId + ':' + questionId] ?? ''; }
  setQuestionAnswer(requestId: string, questionId: string, value: string): void { this.answerDrafts.set({ ...this.answerDrafts(), [requestId + ':' + questionId]: value }); }

  async loadAll(generation = this.projectGeneration, projectId = this.projectId): Promise<void> {
    if (!projectId) { this.groups.set([]); this.sessions.set([]); this.providers.set([]); this.selected.set(null); return; }
    this.loading.set(true); this.error.set('');
    try {
      const providerResponse = await this.api<ProviderResponse>('/studio/api/agent-providers?project_id=' + encodeURIComponent(projectId));
      if (!this.isCurrentProject(projectId, generation)) return;
      this.providers.set(providerResponse.providers);
      if (!this.providers().some(item => item.provider.id === this.newProvider() && item.available)) {
        const firstAvailable = this.providers().find(item => item.available);
        if (firstAvailable) this.newProvider.set(firstAvailable.provider.id);
      }
      await this.loadSessions(generation, projectId);
    } catch (error) {
      if (this.isCurrentProject(projectId, generation)) this.error.set(this.message(error));
    } finally {
      if (this.isCurrentProject(projectId, generation)) { this.loading.set(false); this.schedulePoll(); }
    }
  }
  async loadSessions(generation = this.projectGeneration, projectId = this.projectId): Promise<void> {
    if (!projectId || !this.isCurrentProject(projectId, generation)) return;
    const request = ++this.sessionsRequest;
    const query = new URLSearchParams({ project_id: projectId });
    if (this.search().trim()) query.set('search', this.search().trim());
    if (this.roleFilter()) query.set('role', this.roleFilter());
    if (this.statusFilter()) query.set('status', this.statusFilter());
    if (this.providerFilter()) query.set('provider', this.providerFilter());
    try {
      const snapshot = await this.api<StudioSnapshot>('/studio/api/sessions?' + query.toString());
      if (!this.isCurrentProject(projectId, generation) || request !== this.sessionsRequest) return;
      this.groups.set(snapshot.groups);
      this.sessions.set(snapshot.sessions);
      if (this.selectedId() && !snapshot.sessions.some(item => item.id === this.selectedId())) this.selectedId.set('');
      if (this.selectedId()) await this.loadDetail(this.selectedId(), generation, projectId);
      else this.selected.set(null);
    } catch (error) {
      if (this.isCurrentProject(projectId, generation) && request === this.sessionsRequest) this.error.set(this.message(error));
    }
  }
  scheduleLoad(): void {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => void this.loadSessions(), 180);
  }
  schedulePoll(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => {
      if (this.projectId && this.selected()?.status === 'running') void this.loadSessions();
    }, 1800);
  }
  async reload(): Promise<void> { await this.loadAll(); }
  async openSession(id: string): Promise<void> {
    const generation = this.projectGeneration, projectId = this.projectId;
    this.selectedId.set(id);
    await this.loadDetail(id, generation, projectId);
  }
  async loadDetail(id: string, generation = this.projectGeneration, projectId = this.projectId): Promise<void> {
    if (!projectId || !id || !this.isCurrentProject(projectId, generation)) return;
    try {
      const response = await this.api<{project_id: string; session: SessionView}>('/studio/api/sessions/' + encodeURIComponent(id) + '?project_id=' + encodeURIComponent(projectId));
      if (!this.isCurrentProject(projectId, generation) || this.selectedId() !== id) return;
      const prior = this.selected();
      const preserveMetadataDraft = prior?.id === id && (this.selectedTitle() !== prior.title || this.selectedDescription() !== prior.description);
      this.selected.set(response.session);
      if (!preserveMetadataDraft) {
        this.selectedTitle.set(response.session.title);
        this.selectedDescription.set(response.session.description);
      }
    } catch (error) {
      if (this.isCurrentProject(projectId, generation)) this.error.set(this.message(error));
    }
  }
  async createSession(event: Event): Promise<void> {
    event.preventDefault();
    const generation = this.projectGeneration, projectId = this.projectId;
    if (!this.canStart() || !this.newTitle().trim() || !projectId) return;
    this.saving.set(true); this.error.set(''); this.notice.set('');
    try {
      const response = await this.api<{project_id: string; session: StudioSession}>('/studio/api/sessions', 'POST', {
        project_id: projectId, title: this.newTitle().trim(), description: this.newDescription().trim(), provider_id: this.newProvider(), role: this.newRole(), group_id: this.newGroupId() || null,
      });
      if (!this.isCurrentProject(projectId, generation)) return;
      this.newTitle.set(''); this.newDescription.set('');
      this.notice.set(response.session.status === 'running' ? 'Session started in its allocated worktree.' : 'Session record saved. Review its status and recovery details.');
      await this.loadSessions(generation, projectId);
      if (this.isCurrentProject(projectId, generation)) await this.openSession(response.session.id);
    } catch (error) {
      if (this.isCurrentProject(projectId, generation)) this.error.set(this.message(error));
    } finally {
      if (this.isCurrentProject(projectId, generation)) this.saving.set(false);
    }
  }
  async createGroup(event: Event): Promise<void> {
    event.preventDefault();
    if (!this.newGroupName().trim()) return;
    const generation = this.projectGeneration, projectId = this.projectId;
    await this.groupAction({ action: 'create', name: this.newGroupName().trim(), parent_id: this.newGroupParent() || null });
    if (this.isCurrentProject(projectId, generation)) this.newGroupName.set('');
  }
  focusNewGroup(): void { setTimeout(() => document.getElementById('new-session-group')?.focus(), 0); }
  editGroup(group: StudioSessionGroup): void {
    this.editingGroupId.set(group.id); this.editGroupName.set(group.name); this.editGroupParent.set(group.parent_id ?? '');
  }
  async saveGroup(id: string): Promise<void> {
    const generation = this.projectGeneration, projectId = this.projectId;
    if (!this.editGroupName().trim() || !projectId) return;
    if (this.editGroupParent() === id || this.isDescendant(id, this.editGroupParent())) { this.error.set('A group cannot be moved inside itself or one of its subgroups.'); return; }
    this.saving.set(true); this.error.set('');
    try {
      if (this.editGroupName().trim() !== this.groups().find(item => item.id === id)?.name) await this.api('/studio/api/session-groups', 'POST', { project_id: projectId, action: 'rename', id, name: this.editGroupName().trim() });
      if (!this.isCurrentProject(projectId, generation)) return;
      if ((this.editGroupParent() || null) !== (this.groups().find(item => item.id === id)?.parent_id ?? null)) await this.api('/studio/api/session-groups', 'POST', { project_id: projectId, action: 'move', id, parent_id: this.editGroupParent() || null });
      if (!this.isCurrentProject(projectId, generation)) return;
      this.editingGroupId.set('');
      await this.loadSessions(generation, projectId);
    } catch (error) {
      if (this.isCurrentProject(projectId, generation)) this.error.set(this.message(error));
    } finally {
      if (this.isCurrentProject(projectId, generation)) this.saving.set(false);
    }
  }
  async reorderGroup(group: StudioSessionGroup, delta: number): Promise<void> {
    const siblings = this.groups().filter(item => item.parent_id === group.parent_id).sort((a,b) => a.sort_order-b.sort_order);
    const next = siblings.findIndex(item => item.id === group.id) + delta;
    if (next < 0 || next >= siblings.length) return;
    await this.groupAction({ action: 'reorder', id: group.id, sort_order: next });
  }
  async deleteGroup(group: StudioSessionGroup): Promise<void> {
    const count = this.countForGroup(group.id);
    if (!window.confirm('Delete “' + group.name + '”? ' + count + ' session(s) and any child groups will move to its parent.')) return;
    const generation = this.projectGeneration, projectId = this.projectId;
    await this.groupAction({ action: 'delete', id: group.id });
    if (this.isCurrentProject(projectId, generation) && this.groupFilter() === group.id) this.groupFilter.set('');
  }
  async groupAction(body: Record<string, unknown>): Promise<void> {
    const generation = this.projectGeneration, projectId = this.projectId;
    if (!projectId) return;
    this.saving.set(true); this.error.set('');
    try {
      await this.api('/studio/api/session-groups', 'POST', { project_id: projectId, ...body });
      if (this.isCurrentProject(projectId, generation)) await this.loadSessions(generation, projectId);
    } catch (error) {
      if (this.isCurrentProject(projectId, generation)) this.error.set(this.message(error));
    } finally {
      if (this.isCurrentProject(projectId, generation)) this.saving.set(false);
    }
  }
  async setGroupFilter(id: string): Promise<void> { this.groupFilter.set(id); }
  async moveSession(id: string, rawGroupId: string): Promise<void> { await this.sessionAction(id, 'move', { group_id: rawGroupId || null }); }
  async reorderSession(session: StudioSession, delta: number): Promise<void> {
    const siblings = this.sessions().filter(item => item.group_id === session.group_id).sort((a,b) => a.sort_order-b.sort_order);
    const next = siblings.findIndex(item => item.id === session.id) + delta;
    if (next < 0 || next >= siblings.length) return;
    await this.sessionAction(session.id, 'reorder', { sort_order: next });
  }
  async saveMetadata(event: Event): Promise<void> {
    event.preventDefault();
    const session = this.selected(); if (!session) return;
    await this.sessionAction(session.id, 'metadata', { title: this.selectedTitle().trim(), description: this.selectedDescription().trim() });
  }
  async act(action: string): Promise<void> { const id = this.selectedId(); if (id) await this.sessionAction(id, action); }
  async sendMessage(event: Event): Promise<void> {
    event.preventDefault();
    const draft = this.messageDraft(), text = draft.trim(), id = this.selectedId();
    const generation = this.projectGeneration, projectId = this.projectId;
    if (!text || !id) return;
    await this.sessionAction(id, 'send', { message: text });
    if (this.isCurrentProject(projectId, generation) && this.messageDraft() === draft && !this.error()) this.messageDraft.set('');
  }
  async respond(response: AgentInteractionResponse): Promise<void> { if (this.selectedId()) await this.sessionAction(this.selectedId(), 'respond', { response }); }
  async submitQuestion(event: Extract<StudioSessionEvent, {type:'question_requested'}>): Promise<void> {
    if (event.questions?.length) {
      const answers = event.questions.map(question => ({ questionId: question.id, answers: [this.questionAnswer(event.requestId, question.id).trim()] })).filter(answer => answer.answers[0]);
      if (answers.length !== event.questions.length) { this.error.set('Answer each provider question before sending.'); return; }
      await this.respond({ kind: 'question', requestId: event.requestId, answers });
    } else {
      const answer = this.questionAnswer(event.requestId, 'answer').trim();
      if (!answer) { this.error.set('Enter an answer before sending.'); return; }
      await this.respond({ kind: 'question', requestId: event.requestId, answer });
    }
  }
  async sessionAction(id: string, action: string, fields: Record<string, unknown> = {}): Promise<void> {
    const generation = this.projectGeneration, projectId = this.projectId;
    if (!projectId) return;
    this.saving.set(true); this.error.set(''); this.notice.set('');
    try {
      const response = await this.api<{project_id: string; session: SessionView}>('/studio/api/sessions/' + encodeURIComponent(id) + '/action', 'POST', { project_id: projectId, action, ...fields });
      if (!this.isCurrentProject(projectId, generation)) return;
      if (this.selectedId() === id) {
        const prior = this.selected();
        const preserveMetadataDraft = prior?.id === id && (this.selectedTitle() !== prior.title || this.selectedDescription() !== prior.description);
        this.selected.set(response.session);
        if (!preserveMetadataDraft) {
          this.selectedTitle.set(response.session.title);
          this.selectedDescription.set(response.session.description);
        }
      }
      await this.loadSessions(generation, projectId);
    } catch (error) {
      if (this.isCurrentProject(projectId, generation)) this.error.set(this.message(error));
    } finally {
      if (this.isCurrentProject(projectId, generation)) this.saving.set(false);
    }
  }
  private async api<T>(url: string, method = 'GET', body?: unknown): Promise<ApiResponse<T>> {
    const response = await fetch(url, { method, credentials: 'same-origin', headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    let data: ApiResponse<T>;
    try { data = await response.json() as ApiResponse<T>; }
    catch { throw new Error('Studio returned an unreadable session response.'); }
    if (!response.ok) throw new Error(data.message || data.error || 'The session request could not be completed.');
    return data;
  }
  private message(error: unknown): string { return error instanceof Error ? error.message : 'Session workbench is unavailable.'; }
}
