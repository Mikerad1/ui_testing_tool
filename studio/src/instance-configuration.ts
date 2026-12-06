import { ChangeDetectionStrategy, Component, Input, OnChanges, signal } from '@angular/core';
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
      <header><div><h3>Shared instance manifest</h3><p>Settings for <code>umb serve --instance</code>.</p></div><button uiButton type="button" (click)="reload()" [disabled]="busy()">Refresh</button></header>
      @if (error()) { <p class="alert" role="alert">{{error()}}</p> }
      @if (notice()) { <p class="notice" role="status">{{notice()}}</p> }
      @if (view(); as state) {
        <div class="meta">Listener now <b>{{state.listener_effective.host}}:{{state.listener_effective.port}}</b> · {{state.active_sessions}} active session(s) · {{state.active_browser_contexts}} browser context(s)</div>
        <p class="help">This form edits only the selected local manifest. The listener, capacity, browser contexts, sessions, and leases stay unchanged until you restart UMB. The shared token can select every project included in this manifest.</p>
        <div class="fields">
          <label>Loopback bind address<input type="text" [value]="host()" (input)="host.set(inputValue($event))" [disabled]="disabled || busy()"><small>Only 127.0.0.1, localhost, or ::1 are accepted.</small></label>
          <label>Listener port<input type="number" min="1" max="65535" [value]="port()" (input)="setNumber('port',inputValue($event))" [disabled]="disabled || busy()"></label>
          <label>MCP authentication<select [value]="authMode()" (change)="authMode.set(inputValue($event) === 'none' ? 'none' : 'token')" [disabled]="disabled || busy()"><option value="token">Bearer token required</option><option value="none">Disabled</option></select><small>Authentication changes require a deliberate listener restart.</small></label>
          @if (authMode() === 'token') { <label>Token environment-variable name<input type="text" autocomplete="off" [value]="tokenEnv()" (input)="tokenEnv.set(inputValue($event))" [disabled]="disabled || busy()"><small>Only the name is shown. Token values never enter Studio or YAML.</small></label> }
          <label>Maximum browser contexts<input type="number" min="1" max="64" [value]="maxContexts()" (input)="setNumber('max',inputValue($event))" [disabled]="disabled || busy()"><small>Applies after restart, not to the current sessions.</small></label>
        </div>
        <fieldset><legend>Project access after restart</legend><p class="help">Only projects already loaded by this running instance are available here. Adding an unregistered path is intentionally not supported.</p>
          @for (project of projects(); track project.project_id) { <label class="project"><input type="checkbox" [checked]="project.selected" (change)="toggleProject(project.project_id,checked($event))" [disabled]="disabled || busy()"><span><b>{{project.name}}</b><small>{{project.project_id}}</small></span><em>{{project.selected ? 'Included' : 'Excluded after restart'}}</em></label> }
        </fieldset>
        @if (hasChanges() && !review()) { <div class="footer"><span>Unpublished · no listener or membership change yet</span><button uiButton type="button" (click)="review.set(true)" [disabled]="disabled || busy()">Review shared impact</button></div> }
        @if (review()) {
          <section class="review"><h4>Review restart-only changes</h4><p>{{summary()}}</p><ul><li>The listener stays bound to its current address until you restart UMB.</li><li>Active MCP sessions and browser leases are not reset by saving.</li><li>Project membership is limited to this instance’s already registered projects; selected projects become available to every authorized MCP client after restart.</li></ul>
            @if (authWeakening()) { <label class="confirm"><input type="checkbox" [checked]="confirmSecurity()" (change)="confirmSecurity.set(checked($event))"><span>I intend to save this manifest with MCP authentication disabled.</span></label> }
            @if (membershipChanged()) { <label class="confirm"><input type="checkbox" [checked]="confirmScope()" (change)="confirmScope.set(checked($event))"><span>I reviewed the project access changes for every user of the shared MCP token.</span></label> }
            <div class="footer"><button type="button" class="minor" (click)="review.set(false)">Back to edit</button><button uiButton type="button" (click)="apply()" [disabled]="disabled || busy() || (authWeakening() && !confirmSecurity()) || (membershipChanged() && !confirmScope())">{{busy() ? 'Saving…' : 'Save reviewed manifest'}}</button></div>
          </section>
        }
      } @else if (!error()) { <p class="loading">Reading local manifest…</p> }
    </section>
  `,
  styles: [`
    :host{display:block;color:#e8eeeb;font:inherit}.instance-panel{padding:13px 0}.instance-panel>header,.footer{display:flex;align-items:center;justify-content:space-between;gap:10px}.instance-panel h3{margin:0;font-size:12px}.instance-panel header p,.help{margin:4px 0;color:#a5b8ba;font-size:9px;line-height:1.5}.meta{margin:9px 0;padding:8px 9px;border:1px solid #30464d;border-radius:4px;background:#13242d;color:#b8c7c7;font-size:9px}.meta b{color:#e3ebe6}.fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.instance-panel label:not(.project):not(.confirm){display:grid;gap:4px;color:#cbd6d4;font-size:9px}.instance-panel input:not([type=checkbox]),.instance-panel select{min-height:29px;padding:5px 7px;border:1px solid #405861;border-radius:4px;background:#172c36;color:#edf2ee;font:inherit;font-size:10px}.instance-panel input:focus-visible,.instance-panel select:focus-visible,.instance-panel button:focus-visible{outline:2px solid #f0aa7c;outline-offset:2px}.instance-panel small{color:#91a8aa;font-size:8px}.instance-panel fieldset{margin:11px 0;padding:9px;border:1px solid #30464d;border-radius:4px;background:#142630}.instance-panel legend{padding:0 5px;color:#e2e9e5;font-size:10px;font-weight:650}.project{display:flex;align-items:center;gap:8px;padding:8px;border-bottom:1px solid #2b4048;color:#dce5e1;font-size:9px}.project input,.confirm input{accent-color:#e8a171}.project span{display:grid;gap:3px}.project em{margin-left:auto;color:#b3c0c0;font-size:8px;font-style:normal}.footer{margin-top:10px;padding-top:9px;border-top:1px solid #30434c;color:#a2b4b5;font-size:9px}.review{margin-top:10px;padding:11px;border:1px solid #52665d;border-radius:4px;background:#172c32}.review h4{margin:0;font-size:11px}.review ul{padding-left:18px;color:#aabbbc;font-size:9px;line-height:1.55}.review .confirm{display:flex;align-items:flex-start;gap:7px;margin:7px 0;color:#f0d5ad;font-size:9px;line-height:1.5}.minor{border:1px solid #405760;border-radius:4px;background:#1a303a;color:#e6b08b;padding:5px 8px;font-size:9px}.alert,.notice{padding:8px;border:1px solid #8d5550;border-radius:4px;background:#382b2d;color:#ffc1b5;font-size:10px}.notice{border-color:#47725e;background:#18342d;color:#a9e3c5}.loading{color:#a6b8ba;font-size:10px}@media(max-width:650px){.fields{grid-template-columns:1fr}.project em{font-size:0}.project em:after{content:'Next start';font-size:8px}}
  `],
})
export class InstanceConfigurationComponent implements OnChanges {
  @Input() disabled = false;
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
  ngOnChanges(): void { void this.reload(); }
  checked(event: Event): boolean { return (event.target as HTMLInputElement).checked; }
  inputValue(event: Event): string { return (event.target as HTMLInputElement | HTMLSelectElement).value; }
  setNumber(key: 'port' | 'max', value: string): void { if(value==='')return; if(key==='port')this.port.set(Number(value));else this.maxContexts.set(Number(value));this.review.set(false); }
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
  toggleProject(id:string,selected:boolean):void{this.projects.update(items=>items.map(item=>item.project_id===id?{...item,selected}:item));this.review.set(false);this.confirmScope.set(false);}
  private current():Changes{return{host:this.host(),port:this.port(),authMode:this.authMode(),tokenEnv:this.tokenEnv(),maxContexts:this.maxContexts()};}
  hasChanges():boolean{const before=this.base(),after=this.current();return !before||JSON.stringify(before)!==JSON.stringify(after)||JSON.stringify(this.baseProjectIds())!==JSON.stringify(this.projects().filter(p=>p.selected).map(p=>p.project_id));}
  membershipChanged():boolean{return JSON.stringify(this.baseProjectIds().slice().sort())!==JSON.stringify(this.projects().filter(p=>p.selected).map(p=>p.project_id).sort());}
  authWeakening():boolean{return this.base()?.authMode==='token'&&this.authMode()==='none';}
  summary():string{const before=this.base();if(!before)return 'Review changes before saving.';const items:string[]=[];if(before.host!==this.host()||before.port!==this.port())items.push('listener address/port');if(before.authMode!==this.authMode()||before.tokenEnv!==this.tokenEnv())items.push('listener authentication');if(before.maxContexts!==this.maxContexts())items.push('browser context cap');if(this.membershipChanged())items.push('project access after restart');return items.join(' · ')||'No changes.';}
  async apply():Promise<void>{
    const view=this.view();if(!view||!this.review()||!this.hasChanges())return;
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
