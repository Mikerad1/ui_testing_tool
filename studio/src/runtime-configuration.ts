import { ChangeDetectionStrategy, Component, EventEmitter, Input, OnChanges, Output, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Button } from '@ui-sdk/angular/button';

type Setting = { path: string; apply_point: 'live' | 'next_run' | 'listener_restart' | 'process_restart'; action: string; effective: unknown; configured: unknown; pending: boolean; editable: boolean };
type Snapshot = { project_id: string; source_revision: string; draft_blocking: boolean; settings: Setting[] };
type EditValues = Record<string, boolean | number | string>;

@Component({
  selector: 'umb-runtime-configuration',
  standalone: true,
  imports: [CommonModule, Button],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="runtime-panel" aria-label="Runtime configuration">
      <div class="runtime-head">
        <div><h2>Runtime configuration</h2><p>Values are validated as one project config. Live-compatible settings apply together; other changes stay pending until the action shown.</p></div>
        <button uiButton type="button" class="runtime-reload" (click)="reload()" [disabled]="busy()">Refresh</button>
      </div>
      @if (error()) { <p class="runtime-alert" role="alert">{{error()}}</p> }
      @if (notice()) { <p class="runtime-notice" role="status">{{notice()}}</p> }
      @if (snapshot(); as state) {
        <div class="runtime-meta"><span>Project <b>{{state.project_id}}</b></span><span>Config revision <code>{{state.source_revision.slice(0, 12)}}</code></span><span>{{pendingCount()}} pending</span></div>
        @if (state.draft_blocking) { <p class="runtime-alert">A Studio YAML draft is open. Save or discard it before applying runtime settings; this avoids publishing unrelated flow or knowledge edits.</p> }
        @if (disabled) { <p class="runtime-alert">Save or discard the open diagram edit before changing runtime settings. Applying configuration refreshes the project revision.</p> }
        <div class="runtime-grid" role="table" aria-label="Configuration settings and apply points">
          <div class="runtime-row runtime-labels" role="row"><span>Setting</span><span>Effective</span><span>Configured</span><span>Apply point</span></div>
          @for (setting of state.settings; track setting.path) {
            <div class="runtime-row" role="row" [class.pending-row]="setting.pending">
              <div class="runtime-name"><b>{{setting.path}}</b><small>{{setting.action}}</small></div>
              <span class="runtime-value">{{display(setting.effective)}}</span>
              <div class="runtime-value configured-value">
                @if (setting.editable) {
                  @if (isBoolean(setting.configured)) { <label class="runtime-toggle"><input type="checkbox" [checked]="editValue(setting.path, setting.configured) === true" (change)="setBoolean(setting.path, checked($event))"><span>{{editValue(setting.path, setting.configured) === true ? 'On' : 'Off'}}</span></label> }
                  @else if (setting.path === 'browser.diagnostics.capacity') { <input class="runtime-input" type="number" min="1" max="1000" [value]="editValue(setting.path, setting.configured)" (input)="setNumber(setting.path, inputValue($event))" [attr.aria-label]="setting.path"> }
                  @else if (setting.path === 'browser.snapshot.redact_selectors') { <textarea class="runtime-input selector-input" rows="2" [value]="editValue(setting.path, setting.configured)" (input)="setSelectors(inputValue($event))" aria-label="Snapshot selectors to redact, one per line"></textarea> }
                } @else { {{display(setting.configured)}} }
              </div>
              <span class="runtime-apply" [class.runtime-pending]="setting.pending">{{applyLabel(setting.apply_point, setting.pending)}}</span>
            </div>
          }
        </div>
        <div class="runtime-foot"><span>Environment variable names and values are hidden. Listener settings never rebind in place.</span><button uiButton class="runtime-save" type="button" (click)="apply()" [disabled]="busy() || state.draft_blocking || disabled || !canApply()">{{busy() ? 'Applying…' : 'Apply compatible settings'}}</button></div>
      } @else if (busy()) { <p class="runtime-loading">Loading effective and pending settings…</p> }
    </section>
  `,
  styles: [`
    :host{display:block}.runtime-panel{padding:18px 0 20px;border-bottom:1px solid #40535c;color:#edf3f5}.runtime-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px}.runtime-head h2{margin:0;color:#f3f1e8;font-size:15px;font-weight:650;letter-spacing:-.01em}.runtime-head p{max-width:720px;margin:5px 0 0;color:#b9c7c8;font-size:11px;line-height:1.5}.runtime-reload,.runtime-save{height:31px;padding:0 11px;border:1px solid #53686e;border-radius:4px;background:#20353e;color:#e8b08a;font-size:10px;font-weight:650;cursor:pointer}.runtime-save{background:#f0a172;border-color:#f0a172;color:#18252c}.runtime-reload:disabled,.runtime-save:disabled{opacity:.55;cursor:wait}.runtime-meta{display:flex;flex-wrap:wrap;gap:8px 18px;margin:13px 0 10px;color:#aebec0;font-size:10px}.runtime-meta b{color:#e4ece7}.runtime-meta code{color:#e8b58f;font:inherit}.runtime-grid{overflow:auto;border:1px solid #334751;border-radius:5px;background:#13232c}.runtime-row{display:grid;grid-template-columns:minmax(170px,1.3fr) minmax(120px,1fr) minmax(140px,1fr) minmax(120px,.8fr);align-items:center;gap:9px;padding:8px 10px;border-top:1px solid #263a44;font-size:10px}.runtime-row:first-child{border-top:0}.runtime-labels{position:sticky;top:0;background:#192b35;color:#93a8aa;font-size:9px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;z-index:1}.pending-row{background:rgba(200,139,90,.055)}.runtime-name{display:grid;gap:3px;min-width:0}.runtime-name b{color:#dce6e2;font-size:10px;font-weight:600;overflow-wrap:anywhere}.runtime-name small{color:#8fa4a8;font-size:9px;line-height:1.35}.runtime-value{color:#bfccca;font:9px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere;white-space:pre-wrap}.configured-value{color:#e4eae4}.runtime-apply{width:max-content;max-width:100%;padding:4px 6px;border:1px solid #3c5553;border-radius:3px;color:#a4dabc;font-size:8px;font-weight:700;letter-spacing:.04em;text-transform:uppercase}.runtime-pending{border-color:#725844;color:#f0c293}.runtime-toggle{display:inline-flex;align-items:center;gap:6px;color:#e4eae4;font:10px "IBM Plex Sans",sans-serif;cursor:pointer}.runtime-toggle input{accent-color:#e9a376}.runtime-input{width:100%;min-height:27px;border:1px solid #41565f;border-radius:4px;background:#192c36;color:#edf3f1;padding:5px 7px;font:10px "IBM Plex Sans",sans-serif}.selector-input{resize:vertical}.runtime-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:10px;color:#92a5a8;font-size:9px;line-height:1.45}.runtime-alert,.runtime-notice{margin:10px 0;padding:8px 10px;border:1px solid #765b4d;border-radius:4px;background:#292b2a;color:#f1c49c;font-size:10px;line-height:1.45}.runtime-alert{border-color:#8d5550;background:#392a2b;color:#ffc0b4}.runtime-loading{color:#b7c5c7;font-size:10px}.runtime-apply:hover{cursor:help}@media(max-width:800px){.runtime-row{grid-template-columns:minmax(130px,1.2fr) minmax(90px,1fr) minmax(110px,1fr);}.runtime-row>*:last-child{grid-column:2/-1}.runtime-labels>*:last-child{display:none}}@media(max-width:560px){.runtime-head{align-items:flex-start}.runtime-row{grid-template-columns:minmax(125px,1fr) minmax(100px,1fr)}.runtime-labels span:nth-child(3),.runtime-labels span:nth-child(4){display:none}.runtime-name{grid-column:1/-1}.runtime-row>*:last-child{grid-column:1/-1}.runtime-foot{align-items:flex-start;flex-direction:column}}
  `]
})
export class RuntimeConfigurationComponent implements OnChanges {
  @Input() projectId = '';
  @Input() disabled = false;
  @Output() updated = new EventEmitter<void>();
  readonly snapshot = signal<Snapshot | null>(null);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  readonly edits = signal<EditValues>({});

  ngOnChanges(): void { void this.reload(); }
  async reload(): Promise<void> {
    if (!this.projectId) return;
    this.busy.set(true); this.error.set(''); this.notice.set(''); this.edits.set({});
    try {
      const response = await fetch('/studio/api/runtime-config', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      const result = await response.json() as Snapshot & { message?: string };
      if (!response.ok) throw new Error(result.message ?? 'Could not load runtime configuration.');
      if (result.project_id !== this.projectId) throw new Error('The selected project changed. Refresh Studio before editing.');
      this.snapshot.set(result);
    } catch (error) { this.snapshot.set(null); this.error.set(error instanceof Error ? error.message : 'Could not load runtime configuration.'); }
    finally { this.busy.set(false); }
  }
  isBoolean(value: unknown): boolean { return typeof value === 'boolean'; }
  checked(event: Event): boolean { return (event.target as HTMLInputElement).checked; }
  inputValue(event: Event): string { return (event.target as HTMLInputElement | HTMLTextAreaElement).value; }
  display(value: unknown): string { if (value === null || value === undefined) return '—'; return typeof value === 'string' ? value : JSON.stringify(value); }
  editValue(path: string, fallback: unknown): boolean | number | string { return this.edits()[path] ?? (path === 'browser.snapshot.redact_selectors' ? Array.isArray(fallback) ? fallback.join('\n') : '' : fallback as boolean | number | string); }
  setBoolean(path: string, value: boolean): void { this.edits.update(current => ({ ...current, [path]: value })); }
  setNumber(path: string, value: string): void { this.edits.update(current => ({ ...current, [path]: Number(value) })); }
  setSelectors(value: string): void { this.edits.update(current => ({ ...current, 'browser.snapshot.redact_selectors': value })); }
  hasEdits(): boolean { return Object.keys(this.edits()).length > 0; }
  hasCompatiblePending(): boolean { return this.snapshot()?.settings.some(setting => setting.pending && (setting.apply_point === 'live' || setting.apply_point === 'next_run')) ?? false; }
  canApply(): boolean { return this.hasEdits() || this.hasCompatiblePending(); }
  pendingCount(): number { return this.snapshot()?.settings.filter(setting => setting.pending).length ?? 0; }
  applyLabel(point: Setting['apply_point'], pending: boolean): string { const labels = { live: 'Live', next_run: 'Next run', listener_restart: 'Listener restart', process_restart: 'Process restart' }; return pending ? `Pending · ${labels[point]}` : labels[point]; }
  async apply(): Promise<void> {
    const state = this.snapshot(); if (!state || !this.canApply()) return;
    const changes: Record<string, unknown> = { ...this.edits() };
    if (Object.hasOwn(changes, 'browser.snapshot.redact_selectors')) changes['browser.snapshot.redact_selectors'] = String(changes['browser.snapshot.redact_selectors'] ?? '').split('\n').map(item => item.trim()).filter(Boolean);
    this.busy.set(true); this.error.set(''); this.notice.set('');
    try {
      const response = await fetch('/studio/api/runtime-config/apply', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ project_id: this.projectId, source_revision: state.source_revision, changes }) });
      const result = await response.json() as { message?: string; applied?: boolean };
      if (!response.ok) throw new Error(result.message ?? 'Runtime settings were not applied.');
      await this.reload();
      this.notice.set('Compatible settings were saved and applied together. Restart-only changes remain pending.');
      this.updated.emit();
    } catch (error) { this.error.set(error instanceof Error ? error.message : 'Runtime settings were not applied.'); }
    finally { this.busy.set(false); }
  }
}
