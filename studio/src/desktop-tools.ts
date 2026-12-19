import { ChangeDetectionStrategy, Component, Input, OnDestroy, signal } from '@angular/core';
import { desktopCommands, type DesktopCommand } from '../../src/desktop/commands.js';

type Result = { ok: boolean; output: string };
type Update = { version?: string; message?: string };
export type DesktopApi = {
  ensureSession(): Promise<boolean>;
  home(): Promise<boolean>;
  run(id: string, values: Record<string, string | boolean>, projectId: string): Promise<Result>;
  lastResult(): Promise<Result | undefined>;
  connection(kind: string, projectId: string): Promise<unknown>;
  endpoint(action: string, projectId: string, tokenEnv?: string): Promise<{ active: boolean }>;
  status(): Promise<{ watch: boolean; endpoint: boolean; sessions: number }>;
  watch(enabled: boolean): Promise<unknown>;
  update(): Promise<Update>;
  installUpdate(): Promise<unknown>;
  onUpdate(callback: (update: Update) => void): () => void;
  onSessions(callback: (count: number) => void): () => void;
};
declare global { interface Window { umbDesktop?: DesktopApi } }
export const desktopAvailable = () => typeof window !== 'undefined' && Boolean(window.umbDesktop);

@Component({
  selector: 'umb-desktop-tools', standalone: true, changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="tools">
      <section><h2>Desktop workspace</h2><p>Manage the local service and connect external clients.</p>
        <div class="actions">
          <button (click)="callHome()" [disabled]="busy()">Workspace launcher</button>
          <button (click)="copy('http')" [disabled]="busy()">Copy HTTP MCP settings</button>
          <button (click)="copy('stdio')" [disabled]="busy()">Copy stdio MCP settings</button>
          <button (click)="toggleEndpoint()" [disabled]="busy()">{{ endpointActive() ? 'Stop' : 'Start' }} Playwright endpoint</button>
          @if (endpointActive()) { <button (click)="copy('playwright')" [disabled]="busy()">Copy Playwright settings</button> }
        </div>
        <label class="check"><input type="checkbox" [checked]="watching()" (change)="toggleWatch($event)" [disabled]="busy()"> Watch knowledge files</label>
        @if (!endpointActive()) {
          <label>Playwright token environment variable, optional
            <input [value]="tokenEnv()" (input)="tokenEnv.set(inputValue($event))" placeholder="Generate a random token">
          </label>
        }
        <p>{{ sessions() }} connected agent sessions</p>
      </section>
      <section><h2>CLI tools</h2><p>Run project operations with the same rules as the CLI.</p>
        <label>Operation<select [value]="selected()" (change)="select(inputValue($event))">
          @for (command of commands; track command.id) { <option [value]="command.id">{{ command.group }} · {{ command.label }}</option> }
        </select></label>
        @if (command(); as item) {
          <p>{{ item.description }}</p>
          <form (submit)="execute($event)">
            @for (field of item.fields; track field.key) {
              @if (field.kind === 'boolean') {
                <label class="check"><input type="checkbox" [checked]="values()[field.key] === true" (change)="set(field.key, checked($event))"> {{ field.label }}</label>
              } @else if (field.kind === 'select') {
                <label>{{ field.label }}<select [value]="values()[field.key] || ''" (change)="set(field.key, inputValue($event))" [required]="!!field.required">
                  <option value="">Select</option>@for (option of field.options; track option) { <option [value]="option">{{ option }}</option> }
                </select></label>
              } @else if (field.kind === 'lines') {
                <label>{{ field.label }}<textarea [value]="values()[field.key] || ''" (input)="set(field.key, inputValue($event))" [required]="!!field.required"></textarea></label>
              } @else {
                <label>{{ field.label }}<input [type]="field.kind === 'number' ? 'number' : 'text'" [attr.min]="field.min ?? null" [attr.max]="field.max ?? null" [value]="values()[field.key] || ''" (input)="set(field.key, inputValue($event))" [required]="!!field.required"></label>
              }
            }
            <button type="submit" [disabled]="busy()">{{ busy() ? 'Working…' : 'Run operation' }}</button>
          </form>
        }
      </section>
      <section><h2>Desktop updates</h2><p>{{ updateInfo().version ? 'UMB ' + updateInfo().version + ' is available.' : updateInfo().message }}</p>
        <div class="actions"><button (click)="checkUpdate()" [disabled]="busy()">Check for updates</button>
        @if (updateInfo().version) { <button (click)="install()" [disabled]="busy()">Install update</button> }</div>
      </section>
      @if (result(); as output) { <section><h2>{{ output.ok ? 'Result' : 'Operation notice' }}</h2><pre role="status">{{ output.output }}</pre></section> }
    </div>`,
  styles: [`
    .tools{display:grid;gap:16px;max-width:900px;color:var(--studio-ink)}
    section{padding:20px;border:1px solid var(--studio-line);background:var(--studio-surface);border-radius:12px}
    h2{margin:0 0 8px;font-size:19px}p{color:var(--studio-muted);line-height:1.5}
    .actions{display:flex;flex-wrap:wrap;gap:8px}form,label{display:grid;gap:6px}form{gap:12px;margin-top:12px}
    label{font-size:13px;font-weight:600;margin-top:10px}.check{display:flex;align-items:center;gap:8px}
    button,input,select,textarea{font:inherit;border:1px solid var(--studio-line);border-radius:6px;padding:8px 12px;color:var(--studio-ink);background:var(--studio-surface)}
    button{cursor:pointer}button:disabled{opacity:.55;cursor:wait}form button{justify-self:start;background:var(--studio-course);color:white}
    pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:380px;overflow:auto;font-size:12px}
  `],
})
export class DesktopToolsComponent implements OnDestroy {
  @Input({ required: true }) projectId = '';
  readonly commands = desktopCommands;
  readonly selected = signal(desktopCommands[0]!.id);
  readonly values = signal<Record<string, string | boolean>>({});
  readonly busy = signal(false);
  readonly result = signal<Result | undefined>(undefined);
  readonly watching = signal(false);
  readonly endpointActive = signal(false);
  readonly tokenEnv = signal('');
  readonly sessions = signal(0);
  readonly updateInfo = signal<Update>({ message: 'Checking for updates…' });
  private unsubscribe?: () => void;
  private unsubscribeSessions?: () => void;
  private readonly api = window.umbDesktop!;
  constructor() {
    this.select(this.selected());
    void this.api.status().then(s => { this.watching.set(s.watch); this.endpointActive.set(s.endpoint); this.sessions.set(s.sessions); });
    void this.api.lastResult().then(result => this.result.set(result));
    this.unsubscribe = this.api.onUpdate(info => this.updateInfo.set(info));
    this.unsubscribeSessions = this.api.onSessions(count => this.sessions.set(count));
    void this.checkUpdate();
  }
  ngOnDestroy() { this.unsubscribe?.(); this.unsubscribeSessions?.(); }
  inputValue(event: Event) { return (event.target as HTMLInputElement).value; }
  checked(event: Event) { return (event.target as HTMLInputElement).checked; }
  command(): DesktopCommand { return this.commands.find(item => item.id === this.selected())!; }
  select(id: string) {
    this.selected.set(id);
    const initial: Record<string, string | boolean> = {};
    for (const field of this.command().fields) if (field.default !== undefined) initial[field.key] = field.default;
    this.values.set(initial);
  }
  set(key: string, value: string | boolean | number) { this.values.update(current => ({ ...current, [key]: typeof value === 'number' ? String(value) : value })); }
  private async perform(fn: () => Promise<unknown>) {
    if (this.busy()) return;
    this.busy.set(true);
    try { await fn(); } catch (error) { this.result.set({ ok: false, output: error instanceof Error ? error.message : typeof error === 'string' ? error : 'Operation failed.' }); }
    finally { this.busy.set(false); }
  }
  execute(event: Event) { event.preventDefault(); void this.perform(async () => this.result.set(await this.api.run(this.selected(), this.values(), this.projectId))); }
  callHome() { void this.perform(() => this.api.home()); }
  copy(kind: string) { void this.perform(async () => { await this.api.connection(kind, this.projectId); this.result.set({ ok: true, output: 'Connection settings copied to the clipboard.' }); }); }
  toggleEndpoint() { void this.perform(async () => { const state = await this.api.endpoint(this.endpointActive() ? 'stop' : 'start', this.projectId, this.tokenEnv().trim()); this.endpointActive.set(state.active); }); }
  toggleWatch(event: Event) {
    const input = event.target as HTMLInputElement;
    void this.perform(async () => {
      const changed = await this.api.watch(input.checked);
      if (changed === true) this.watching.set(input.checked);
      else input.checked = this.watching();
    });
  }
  async checkUpdate() { try { this.updateInfo.set(await this.api.update()); } catch { this.updateInfo.set({ message: 'Could not check for updates.' }); } }
  install() { void this.perform(() => this.api.installUpdate()); }
}
