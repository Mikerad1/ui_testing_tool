import { ChangeDetectionStrategy, Component, Input, OnChanges, OnDestroy, computed, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { Button } from '@ui-sdk/angular/button';

type NoteRow = { id: string; title: string; preview: string; saved_at: string };
type Note = Omit<NoteRow, 'preview'> & { content: string; corrected: 0 | 1 };
type Scope = { project_id: string; environment: string; can_edit: boolean };
type Page = Scope & { notes: NoteRow[]; next_offset: number | null };
type Detail = Scope & { note: Note };
const utf8 = new TextEncoder();

@Component({
  standalone: true,
  selector: 'umb-learnings',
  imports: [Button, DatePipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrl: './learnings.css',
  template: `
    <section aria-label="Saved agent learnings">
      <header class="intro">
        <p>Notes agents saved for this project. Correct a note to change what agents retrieve next time.</p>
        @if (environment()) { <span class="scope">Environment: {{environment()}}</span> }
      </header>
      <form class="search" (submit)="search($event)">
        <label for="learning-query">Find a learning</label>
        <div><input id="learning-query" type="search" maxlength="160" [value]="query()" (input)="query.set(value($event))" [disabled]="editing()"><button uiButton type="submit" [disabled]="busy() || editing()">Search</button></div>
      </form>
      @if (error()) { <p class="error" role="alert">{{error()}}</p> }
      @if (notice()) { <p class="notice" role="status">{{notice()}}</p> }
      @if (busy() && !rows().length) { <p role="status">Loading learnings…</p> }
      @if (!busy() && !rows().length && !error()) {
        <p class="empty">{{activeQuery() ? 'No learnings match your search.' : 'No agent-saved learnings yet for this project and environment.'}}</p>
      }
      <div class="layout">
        @if (rows().length) {
          <ul aria-label="Learnings">
            @for (row of rows(); track row.id) {
              <li>
                <button uiButton type="button" class="record" [attr.aria-pressed]="note()?.id === row.id" [disabled]="editing()" (click)="open(row.id)">
                  <strong>{{row.title}}</strong><span>{{row.preview}}</span><time [attr.datetime]="row.saved_at">{{row.saved_at | date:'medium'}}</time>
                </button>
              </li>
            }
          </ul>
        }
        @if (note(); as selected) {
          <article aria-labelledby="learning-title">
            <h2 id="learning-title">{{selected.title}}</h2>
            <p class="meta">{{selected.corrected ? 'Corrected in Studio' : 'Saved by an agent'}} · {{selected.saved_at | date:'medium'}}</p>
            @if (editing()) {
              <form class="editor" (submit)="save($event)">
                <label for="learning-title-input">Title</label>
                <input id="learning-title-input" [value]="title()" maxlength="500" (input)="title.set(value($event))" [disabled]="busy()">
                <label for="learning-content">Learning</label>
                <textarea id="learning-content" rows="9" [value]="content()" (input)="content.set(value($event))" [disabled]="busy()"></textarea>
                <p class="meta">The correction replaces the active note. The previous version is retained in the database.</p>
                @if (!withinLimits()) { <p class="error" role="alert">Enter a non-empty title and note within the size limits.</p> }
                <div class="actions">
                  <button uiButton type="submit" class="primary" [disabled]="busy() || !withinLimits()">Save correction</button>
                  <button uiButton type="button" [disabled]="busy()" (click)="cancel()">Cancel</button>
                </div>
              </form>
            } @else {
              <p class="note">{{selected.content}}</p>
              @if (canEdit()) { <button uiButton type="button" (click)="edit()" [disabled]="busy()">Edit learning</button> }
              @else { <p class="meta">Editing requires persistent learning to be enabled for this project.</p> }
            }
          </article>
        }
      </div>
      @if (next() !== null) { <button uiButton type="button" [disabled]="busy() || editing()" (click)="more()">Load more learnings</button> }
    </section>
  `,
})
export class LearningsComponent implements OnChanges, OnDestroy {
  @Input({ required: true }) projectId = '';
  readonly rows = signal<NoteRow[]>([]);
  readonly note = signal<Note | null>(null);
  readonly query = signal('');
  readonly activeQuery = signal('');
  readonly environment = signal('');
  readonly canEdit = signal(false);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  readonly editing = signal(false);
  readonly title = signal('');
  readonly content = signal('');
  readonly next = signal<number | null>(null);
  readonly withinLimits = computed(() => Boolean(this.title().trim() && this.content().trim()
    && utf8.encode(this.title().trim()).length <= 500 && utf8.encode(this.content()).length <= 64 * 1024));
  private request?: AbortController;

  ngOnChanges(): void {
    this.request?.abort();
    this.rows.set([]); this.note.set(null); this.next.set(null); this.environment.set('');
    this.query.set(''); this.activeQuery.set(''); this.editing.set(false); this.notice.set('');
    if (this.projectId) void this.list(0);
  }

  ngOnDestroy(): void { this.request?.abort(); }
  value(event: Event): string { return (event.target as HTMLInputElement | HTMLTextAreaElement).value; }

  search(event: Event): void {
    event.preventDefault();
    this.activeQuery.set(this.query().trim()); this.note.set(null); this.notice.set('');
    void this.list(0);
  }

  more(): void { const offset = this.next(); if (offset !== null) void this.list(offset); }

  private async call<T extends Scope>(params: URLSearchParams, body?: unknown): Promise<T | undefined> {
    this.request?.abort();
    const controller = new AbortController(), project = this.projectId;
    this.request = controller; this.busy.set(true); this.error.set('');
    try {
      params.set('project_id', project);
      const response = await fetch('./api/learnings?' + params, {
        signal: controller.signal, cache: 'no-store',
        ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'The saved learning could not be loaded. Try searching again.');
      if (controller.signal.aborted || this.projectId !== project || data.project_id !== project) return;
      this.environment.set(data.environment); this.canEdit.set(data.can_edit);
      return data as T;
    } catch (error) {
      if (!controller.signal.aborted) this.error.set(error instanceof Error ? error.message : 'The operation failed.');
    } finally {
      if (!controller.signal.aborted) this.busy.set(false);
    }
    return undefined;
  }

  private async list(offset: number): Promise<void> {
    if (!offset) { this.rows.set([]); this.next.set(null); }
    const data = await this.call<Page>(new URLSearchParams({ q: this.activeQuery(), offset: String(offset) }));
    if (!data) return;
    const existing = offset ? this.rows() : [];
    const ids = new Set(existing.map(row => row.id));
    this.rows.set([...existing, ...data.notes.filter(row => !ids.has(row.id))]); this.next.set(data.next_offset);
  }

  async open(id: string): Promise<void> {
    this.note.set(null); this.notice.set('');
    const data = await this.call<Detail>(new URLSearchParams({ id }));
    if (data) this.note.set(data.note);
  }

  edit(): void {
    const note = this.note(); if (!note) return;
    this.title.set(note.title); this.content.set(note.content);
    this.notice.set(''); this.error.set(''); this.editing.set(true);
  }

  cancel(): void { this.editing.set(false); this.error.set(''); }

  async save(event: Event): Promise<void> {
    event.preventDefault();
    const note = this.note();
    if (!note || !this.withinLimits() || this.busy()) return;
    const data = await this.call<Detail>(new URLSearchParams(), {
      project_id: this.projectId, id: note.id, title: this.title().trim(), content: this.content(),
    });
    if (!data) return;
    this.note.set(data.note); this.editing.set(false);
    this.notice.set(data.note.id === note.id ? 'No changes to save.' : 'Correction saved. Agents will retrieve the updated note.');
    await this.list(0);
  }
}
