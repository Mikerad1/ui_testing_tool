import { ChangeDetectionStrategy, Component, Input, OnChanges, SimpleChanges, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Button } from '@ui-sdk/angular/button';

type ProjectChoice = { project_id: string; name: string; selected: boolean };
type InstanceView = {
  source_revision: string;
  manifest: { server: { host: string; port: number; auth: { mode: 'token' | 'none'; token_env: string } }; max_browser_contexts: number };
  available_projects: ProjectChoice[];
  active_sessions: number;
  active_browser_contexts: number;
  listener_effective: { host: string; port: number; auth_mode: 'token' | 'none'; token_env: string };
};
type Changes = { host: string; port: number; authMode: 'token' | 'none'; tokenEnv: string; maxContexts: number };

@Component({
  selector: 'umb-instance-configuration',
  standalone: true,
  imports: [CommonModule, Button],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="instance-panel" aria-label="Shared instance manifest settings">
      <header><div><h2>Shared instance</h2><p>Manage the local listener, capacity, authentication, and loaded project access.</p></div><button uiButton type="button" (click)="reload()" [disabled]="busy()">Refresh</button></header>
      @if (error()) { <p class="alert" role="alert">{{error()}}</p> }
      @if (notice()) { <p class="notice" role="status">{{notice()}}</p> }
      @if (view(); as state) {
        <div class="running">
          <span class="badge positive">Running{{isLoopback(state.listener_effective.host) ? ' · loopback' : ''}}</span>
          <b>{{listenerAddress(state)}}</b>
          <span>{{state.listener_effective.auth_mode === 'token' ? 'Bearer token required' : 'MCP authentication disabled'}}</span>
          @if (listenerPending(state)) { <span class="badge warning">Saved listener changes pending restart</span> }
        </div>
        <div class="instance-grid">
          <div class="instance-main">
            <section class="card" aria-labelledby="instance-listener">
              <div class="card-head"><div><h3 id="instance-listener">Listener &amp; capacity</h3><p>Settings for <code>umb serve --instance</code>.</p></div><span class="badge">Instance manifest</span></div>
              <div class="fields">
                <label>Loopback bind address<input type="text" [value]="host()" (input)="host.set(inputValue($event)); resetReview()" [disabled]="disabled || busy()"><small>Only 127.0.0.1, localhost, or ::1 are accepted.</small></label>
                <label>Listener port<input type="number" min="1" max="65535" [value]="port()" (input)="setNumber('port',inputValue($event))" [disabled]="disabled || busy()"></label>
                <label>MCP authentication<select [value]="authMode()" (change)="authMode.set(inputValue($event) === 'none' ? 'none' : 'token'); resetReview()" [disabled]="disabled || busy()"><option value="token" [selected]="authMode() === 'token'">Bearer token required</option><option value="none" [selected]="authMode() === 'none'">Disabled</option></select><small>Authentication changes require a deliberate listener restart.</small></label>
                @if (authMode() === 'token') { <label>Token environment-variable name<input type="text" autocomplete="off" [value]="tokenEnv()" (input)="tokenEnv.set(inputValue($event)); resetReview()" [disabled]="disabled || busy()"><small>Only the name is shown. The token value never enters Studio.</small></label> }
                <label>Maximum browser contexts<input type="number" min="1" max="64" [value]="maxContexts()" (input)="setNumber('max',inputValue($event))" [disabled]="disabled || busy()"><small>Applies after restart, not to the current sessions.</small></label>
              </div>
            </section>
            <fieldset class="card"><legend>Project access after restart</legend>
              <p>Only projects already loaded by this running instance can be selected.</p>
              @for (project of projects(); track project.project_id) {
                <label class="project"><input type="checkbox" [checked]="project.selected" (change)="toggleProject(project.project_id,checked($event))" [disabled]="disabled || busy()"><span><b>{{project.name}}</b><small>{{project.project_id}}</small></span><em class="badge" [class.positive]="project.selected" [class.warning]="!project.selected">{{project.selected ? 'Included after restart' : 'Excluded after restart'}}</em></label>
              }
              <div class="scope-note"><b>Shared token scope</b><p>A bearer token can select every project included in this manifest. Arbitrary project paths cannot be added here.</p></div>
              @if (!selectedCount()) { <p class="alert" role="status">Keep at least one loaded project in the manifest.</p> }
            </fieldset>
            <section class="card review" aria-labelledby="instance-review-title">
              <h3 id="instance-review-title" tabindex="-1">{{review() ? 'Review restart-only changes' : 'Restart impact'}}</h3>
              @if (review()) { <p><b>{{summary()}}</b></p> }
              <ul><li>Edits save locally. The listener stays bound to its current address until restart.</li><li>Active sessions, browser contexts, and leases are not reset by saving.</li><li>Disabling authentication and changing project access require explicit confirmation.</li></ul>
              @if (review()) {
                @if (authWeakening()) { <label class="confirm"><input type="checkbox" [checked]="confirmSecurity()" (change)="confirmSecurity.set(checked($event))" [disabled]="busy()"><span>I intend to save this manifest with MCP authentication disabled.</span></label> }
                @if (membershipChanged()) { <label class="confirm"><input type="checkbox" [checked]="confirmScope()" (change)="confirmScope.set(checked($event))" [disabled]="busy()"><span>I reviewed the project access changes for every user of the shared MCP token.</span></label> }
                <div class="footer"><button type="button" (click)="resetReview()" [disabled]="busy()">Back to edit</button><button uiButton type="button" class="primary" (click)="apply()" [disabled]="!readyToSave()">{{busy() ? 'Saving…' : 'Save reviewed manifest'}}</button></div>
              } @else {
                <div class="footer"><button uiButton type="button" (click)="showReview()" [disabled]="!hasChanges() || !selectedCount() || disabled || busy()">Review shared impact</button><span>{{hasChanges() ? 'Unsaved changes' : 'No unsaved edits'}}</span></div>
              }
            </section>
          </div>
          <aside class="instance-status" aria-label="Running instance status">
            <dl><div class="card"><dt>Active sessions</dt><dd>{{state.active_sessions}}</dd><dd class="metric-note">Connected MCP clients</dd></div>
              <div class="card"><dt>Browser contexts</dt><dd>{{state.active_browser_contexts}}</dd><dd class="metric-note">Open in this instance</dd></div>
              <div class="card"><dt>Loaded projects</dt><dd>{{state.available_projects.length}}</dd><dd class="metric-note">{{selectedCount()}} selected for next restart</dd></div></dl>
            <div class="card boundary"><b>Instance boundary</b><p>Loopback only: 127.0.0.1, localhost, or ::1.</p></div>
          </aside>
        </div>
      } @else if (!error()) { <p class="loading" role="status">Reading local manifest…</p> }
    </section>
  `,
  styleUrl: './instance-configuration.css',
})
export class InstanceConfigurationComponent implements OnChanges {
  @Input() disabled = false;
  @Input() active = false;
  readonly view = signal<InstanceView | null>(null);
  readonly host = signal('');
  readonly port = signal(7317);
  readonly authMode = signal<'token' | 'none'>('token');
  readonly tokenEnv = signal('');
  readonly maxContexts = signal(8);
  readonly projects = signal<ProjectChoice[]>([]);
  readonly sourceRevision = signal('');
  readonly base = signal<Changes | null>(null);
  readonly baseProjectIds = signal<string[]>([]);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  readonly review = signal(false);
  readonly confirmSecurity = signal(false);
  readonly confirmScope = signal(false);
  ngOnChanges(changes: SimpleChanges): void {
    if (changes['active'] && this.active && !this.busy() && (!this.view() || !this.hasChanges())) void this.reload();
  }
  checked(event: Event): boolean { return (event.target as HTMLInputElement).checked; }
  inputValue(event: Event): string { return (event.target as HTMLInputElement | HTMLSelectElement).value; }
  setNumber(key: 'port' | 'max', value: string): void { if(key==='port')this.port.set(Number(value));else this.maxContexts.set(Number(value));this.resetReview(); }
  async reload(): Promise<void> {
    this.busy.set(true);this.error.set('');this.notice.set('');this.review.set(false);this.confirmSecurity.set(false);this.confirmScope.set(false);
    try{
      const response=await fetch('/studio/api/instance-config',{credentials:'same-origin',headers:{Accept:'application/json'}});
      const result=await response.json() as InstanceView&{message?:string};
      if(!response.ok)throw new Error(result.message??'Could not read the shared instance manifest.');
      this.view.set(result);this.sourceRevision.set(result.source_revision);this.host.set(result.manifest.server.host);this.port.set(result.manifest.server.port);this.authMode.set(result.manifest.server.auth.mode);this.tokenEnv.set(result.manifest.server.auth.token_env);this.maxContexts.set(result.manifest.max_browser_contexts);
      this.projects.set(structuredClone(result.available_projects));this.baseProjectIds.set(result.available_projects.filter(p=>p.selected).map(p=>p.project_id));this.base.set({host:result.manifest.server.host,port:result.manifest.server.port,authMode:result.manifest.server.auth.mode,tokenEnv:result.manifest.server.auth.token_env,maxContexts:result.manifest.max_browser_contexts});
    }catch(error){this.view.set(null);this.error.set(error instanceof Error?error.message:'Could not read the shared instance manifest.');}
    finally{this.busy.set(false);}
  }
  toggleProject(id:string,selected:boolean):void{this.projects.update(items=>items.map(item=>item.project_id===id?{...item,selected}:item));this.resetReview();}
  resetReview(): void { this.review.set(false); this.confirmSecurity.set(false); this.confirmScope.set(false); this.error.set(''); }
  showReview(): void { this.review.set(true); this.error.set(''); requestAnimationFrame(() => document.getElementById('instance-review-title')?.focus()); }
  selectedCount(): number { return this.projects().filter(project=>project.selected).length; }
  isLoopback(host: string): boolean { return ['127.0.0.1','localhost','::1'].includes(host); }
  listenerAddress(state: InstanceView): string {
    const {host,port}=state.listener_effective;
    return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
  }
  listenerPending(state: InstanceView): boolean {
    const live=state.listener_effective, saved=state.manifest.server;
    return live.host!==saved.host || live.port!==saved.port || live.auth_mode!==saved.auth.mode || (saved.auth.mode==='token' && live.token_env!==saved.auth.token_env);
  }
  readyToSave(): boolean { return !!this.view() && this.review() && this.hasChanges() && this.selectedCount()>0 && !this.disabled && !this.busy() && (!this.authWeakening() || this.confirmSecurity()) && (!this.membershipChanged() || this.confirmScope()); }
  private current():Changes{return{host:this.host(),port:this.port(),authMode:this.authMode(),tokenEnv:this.tokenEnv(),maxContexts:this.maxContexts()};}
  hasChanges():boolean{const before=this.base(),after=this.current();return !before||JSON.stringify(before)!==JSON.stringify(after)||JSON.stringify(this.baseProjectIds())!==JSON.stringify(this.projects().filter(p=>p.selected).map(p=>p.project_id));}
  membershipChanged():boolean{return JSON.stringify(this.baseProjectIds().slice().sort())!==JSON.stringify(this.projects().filter(p=>p.selected).map(p=>p.project_id).sort());}
  authWeakening():boolean{return this.base()?.authMode==='token'&&this.authMode()==='none';}
  summary():string{const before=this.base();if(!before)return 'Review changes before saving.';const items:string[]=[];if(before.host!==this.host()||before.port!==this.port())items.push('listener address/port');if(before.authMode!==this.authMode()||before.tokenEnv!==this.tokenEnv())items.push('listener authentication');if(before.maxContexts!==this.maxContexts())items.push('browser context cap');if(this.membershipChanged())items.push('project access after restart');return items.join(' · ')||'No changes.';}
  async apply():Promise<void>{
    if(!this.readyToSave())return;
    this.busy.set(true);this.error.set('');this.notice.set('');
    try{
      const response=await fetch('/studio/api/instance-config/apply',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({
        source_revision:this.sourceRevision(),
        changes:{'server.host':this.host(),'server.port':this.port(),'server.auth.mode':this.authMode(),...(this.authMode()==='token'?{'server.auth.token_env':this.tokenEnv()}:{}),'max_browser_contexts':this.maxContexts()},
        project_ids:this.projects().filter(item=>item.selected).map(item=>item.project_id),
        confirm_security_changes:this.confirmSecurity(),confirm_scope_changes:this.confirmScope(),
      })});
      const result=await response.json() as {message?:string};if(!response.ok)throw new Error(result.message??'Shared instance settings were not applied.');
      await this.reload();this.notice.set(result.message??'Reviewed manifest changes saved for a deliberate restart.');
    }catch(error){this.error.set(error instanceof Error?error.message:'Shared instance settings were not applied.');}
    finally{this.busy.set(false);}
  }
}
