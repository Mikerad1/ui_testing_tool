import { ChangeDetectionStrategy, Component, Input, OnInit, signal } from '@angular/core';
import { Button } from '@ui-sdk/angular/button';

type Status = {
  project_id: string;
  nlp: { state: 'ready'|'disabled'|'unavailable'|'starting'|'not_checked'; checked_at: string|null; can_restart: boolean };
  knowledge: 'loaded'|'deferred'|'invalid'|'disabled'|'not_checked';
  restarting: boolean;
  operator_browser: boolean;
  agent_sessions: number;
  integrations: Record<string, boolean>;
};

@Component({
  selector:'umb-helper-status',
  standalone:true,
  imports:[Button],
  changeDetection:ChangeDetectionStrategy.OnPush,
  styleUrl:'./helper-status.css',
  template:`
    <section class="helper-panel" aria-labelledby="helper-title">
      <header>
        <div><h2 id="helper-title">Project helpers</h2><p>See what’s running and what still needs attention for {{projectId}}.</p></div>
        <button uiButton type="button" (click)="load()" [disabled]="busy()">Refresh status</button>
      </header>
      @if (message()) { <p class="notice" role="status">{{message()}}</p> }
      @if (error()) { <p class="error" role="alert">{{error()}}</p> }
      @if (status(); as state) {
        <div class="helper-grid">
          <article class="helper-card">
            <h3>Knowledge helper</h3>
            <p><span class="badge" [attr.data-state]="state.nlp.state">{{busy() && restarting() || state.restarting ? 'Restarting' : helperLabel(state.nlp.state)}}</span></p>
            <p>Processes project knowledge and persistent learning writes. Restarting it doesn’t restart MCP or close browser sessions.</p>
            @if (state.nlp.checked_at) { <p>Last observed: <time [dateTime]="state.nlp.checked_at">{{formatTime(state.nlp.checked_at)}}</time></p> }
            <button uiButton type="button" class="primary" (click)="load(true)" [disabled]="busy() || state.restarting || !state.nlp.can_restart">Restart knowledge helper</button>
            @if (state.nlp.state === 'disabled') { <p>Enable persistent learning in Runtime config before restarting the helper.</p> }
          </article>
          <article class="helper-card">
            <h3>Project knowledge</h3>
            <p><span class="badge" [attr.data-state]="state.knowledge">{{knowledgeLabel(state.knowledge)}}</span></p>
            <p>UMB keeps the last valid graph if it can’t load the project’s knowledge files.</p>
          </article>
          <article class="helper-card">
            <h3>Browsers</h3>
            <p>Studio project browser: <b>{{state.operator_browser ? 'Open' : 'Not open'}}</b></p>
            <p>Agent MCP browser sessions: <b>{{state.agent_sessions}}</b></p>
          </article>
          <article class="helper-card">
            <h3>QA integrations</h3>
            <p>{{state.integrations['qa'] ? 'QA enabled' : 'QA disabled'}}. Configured integrations aren’t contacted by this panel.</p>
            <dl>@for (entry of integrations; track entry.key) {
              <div><dt>{{entry.label}}</dt><dd>{{state.integrations[entry.key] ? 'Configured' : 'Off'}}</dd></div>
            }</dl>
          </article>
        </div>
      } @else if (busy()) { <p role="status">Reading helper status…</p> }
    </section>
  `,
})
export class HelperStatusComponent implements OnInit {
  @Input({required:true}) projectId = '';
  readonly status=signal<Status|null>(null);
  readonly busy=signal(false);
  readonly restarting=signal(false);
  readonly message=signal('');
  readonly error=signal('');
  readonly integrations=[
    {key:'jira',label:'Jira'},{key:'azure_devops',label:'Azure DevOps'},
    {key:'github',label:'GitHub'},{key:'github_projects',label:'GitHub Projects'},
    {key:'xray',label:'Xray'},{key:'qa_model',label:'QA model'},
  ];

  ngOnInit(): void { void this.load(); }
  helperLabel(state:Status['nlp']['state']):string {
    return {ready:'Ready',disabled:'Disabled',unavailable:'Unavailable',starting:'Starting',not_checked:'Not checked yet'}[state];
  }
  knowledgeLabel(state:Status['knowledge']):string {
    return {loaded:'Loaded',disabled:'Persistent loading off',deferred:'Load deferred',invalid:'Load failed',not_checked:'Not checked yet'}[state];
  }
  formatTime(value:string):string { return new Date(value).toLocaleString(); }
  async load(restart=false):Promise<void>{
    if(this.busy())return;
    this.busy.set(true);this.restarting.set(restart);this.error.set('');this.message.set('');
    try{
      const response=await fetch('/studio/api/helper-status'+(restart?'/restart':''),{
        method:restart?'POST':'GET',credentials:'same-origin',
        headers:{Accept:'application/json',...(restart?{'Content-Type':'application/json'}:{})},
        ...(restart?{body:JSON.stringify({project_id:this.projectId})}:{}),
      });
      const result=await response.json() as Status & {message?:string};
      if(result.project_id===this.projectId)this.status.set(result);
      if(!response.ok || result.project_id!==this.projectId)throw Error(result.message??'Could not read the selected project’s helpers.');
      if(restart)this.message.set(result.message??'Knowledge helper restarted.');
    }catch(error){this.error.set(error instanceof Error?error.message:'Could not read helper status.');}
    finally{this.busy.set(false);this.restarting.set(false);}
  }
}
