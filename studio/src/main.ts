import { Component, ChangeDetectionStrategy, signal } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { Button } from '@ui-sdk/angular/button';
import { DraftValidationSummaryComponent, StudioDraftApi, type StudioDraftStatus } from './draft-validation';

type Project = { project_id: string; name: string };
type StudioSession = { authenticated: boolean; selected_project_id: string | null; projects: Project[] };

@Component({
  selector: 'umb-root',
  standalone: true,
  imports: [Button, DraftValidationSummaryComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <main class="shell">
      <header class="topbar">
        <a class="brand" href="/studio/" aria-label="UMB Studio home"><span class="brand-mark" aria-hidden="true">U</span><span>UMB <b>STUDIO</b></span></a>
        <span class="local"><i></i> LOCAL SESSION</span>
      </header>

      @if (!authenticated()) {
        <section class="login-card" aria-labelledby="welcome-title">
          <h1 id="welcome-title">Make the next<br>step clearer.</h1>
          <p class="intro">Edit and share your UMB workflows locally. Your project files stay on this machine.</p>
          <form (submit)="signIn($event)">
            <label for="operator-code">Operator code</label>
            <input id="operator-code" name="operator-code" type="password" autocomplete="off" spellcheck="false" required [value]="code()" (input)="code.set(inputValue($event))" placeholder="Enter the code from your UMB terminal">
            @if (error()) { <p class="error" role="alert">{{error()}}</p> }
            <button uiButton class="primary" type="submit" [disabled]="busy()">{{busy() ? 'Connecting…' : 'Open Studio'}} <svg aria-hidden="true" viewBox="0 0 20 20"><path d="M5 15 15 5M6 5h9v9"/></svg></button>
          </form>
          <p class="security-note"><svg aria-hidden="true" viewBox="0 0 20 20"><rect x="4" y="9" width="12" height="8" rx="1.5"/><path d="M6.5 9V6.5a3.5 3.5 0 0 1 7 0V9"/></svg> Private to this computer · No account or cloud connection</p>
        </section>
      } @else if (!session()?.selected_project_id) {
        <section class="login-card project-card" aria-labelledby="project-title">
          <h1 id="project-title">Choose a<br>workspace.</h1>
          <p class="intro">Select the project whose local workflow files you want to work with.</p>
          <div class="project-list">
            @for (project of session()?.projects ?? []; track project.project_id) {
              <button class="project-row" type="button" (click)="selectProject(project.project_id)"><span><b>{{project.name}}</b><small>{{project.project_id}}</small></span><svg class="arrow" aria-hidden="true" viewBox="0 0 20 20"><path d="M4 10h11M10 5l5 5-5 5"/></svg></button>
            }
          </div>
          @if (error()) { <p class="error" role="alert">{{error()}}</p> }
        </section>
      } @else {
        <section class="workspace" aria-labelledby="workspace-title">
          <div class="workspace-kicker"><span class="project-id">{{selectedProject()?.project_id}}</span><span class="status"><i></i> PROJECT CONNECTED</span></div>
          <h1 id="workspace-title">Good work starts<br>with a clear flow.</h1>
          <p class="intro">This workspace is ready. Visual flow editing is the next step.</p>
          <umb-draft-validation-summary [loading]="draftLoading()" [error]="draftError()" [validation]="draft()?.validation ?? null" [sourceRevision]="draft()?.source_revision ?? ''" [draftRevision]="draft()?.draft_revision ?? null" [configApply]="draft()?.config_apply ?? 'unchanged'" [knowledgeApply]="draft()?.knowledge_apply ?? 'unchanged'" [stale]="draft()?.stale ?? false"></umb-draft-validation-summary>
          <div class="empty-state"><svg class="empty-icon" aria-hidden="true" viewBox="0 0 40 40"><rect x="4" y="7" width="11" height="9" rx="2"/><rect x="25" y="24" width="11" height="9" rx="2"/><path d="M15 11.5h5a5 5 0 0 1 5 5v7.5"/></svg><div><b>Your workflows will live here.</b><p>Draft, validate and publish diagrams without leaving your machine.</p></div><span class="soon">FLOW EDITOR · COMING NEXT</span></div>
          <button class="switch-project" type="button" (click)="switchProject()">Choose another project <svg aria-hidden="true" viewBox="0 0 20 20"><path d="M4 10h11M10 5l5 5-5 5"/></svg></button>
        </section>
      }
      <footer><span>UMB <b>STUDIO</b> <span class="dot">·</span> RUNNING ON YOUR MACHINE</span><span>v1.0</span></footer>
    </main>
  `,
  styles: [`
    :host{display:block;min-height:100vh;color:#edf3f5;font-family:"IBM Plex Sans",sans-serif}
    *{box-sizing:border-box}::selection{background:#e9a376;color:#14232a}button,input{font:inherit}button:focus-visible,input:focus-visible{outline:3px solid #f2b185;outline-offset:3px}
    .shell{min-height:100vh;display:flex;flex-direction:column;align-items:center;padding:0 28px 26px;background:#101b28}
    .topbar,footer{width:min(1120px,100%);display:flex;align-items:center;justify-content:space-between}.topbar{height:76px;border-bottom:1px solid #263741}.brand{text-decoration:none;color:#f2f3ec;display:inline-flex;align-items:center;gap:11px;font-size:14px;font-weight:680;letter-spacing:.08em}.brand b,footer b{font-size:10px;letter-spacing:.2em;color:#b2c1c3;margin-left:4px}.brand-mark{display:grid;place-items:center;width:30px;height:30px;border-radius:9px 9px 9px 3px;color:#10242b;background:#f4a56f;font-size:17px;font-weight:800}.local,.status{font-size:10px;font-weight:700;letter-spacing:.16em;color:#b0c0c2;display:flex;gap:9px;align-items:center}.local i,.status i{width:7px;height:7px;background:#6bd0a3;border-radius:50%}
    .login-card{width:min(448px,100%);margin:auto;padding:48px 0 40px}.login-card h1,.workspace h1{font-size:clamp(40px,7vw,57px);letter-spacing:-.03em;line-height:.99;font-weight:520;margin:0 0 17px;color:#f3f1e8}.intro{font-size:15px;line-height:1.7;color:#b2c0c2;max-width:405px;margin:0 0 36px}.login-card form{display:flex;flex-direction:column}.login-card label{font-size:12px;color:#d5dedc;font-weight:650;margin-bottom:9px}.login-card input{height:52px;border:1px solid #40535c;background:#142430;border-radius:7px;color:#f3f1e8;padding:0 15px;font-size:14px;caret-color:#f0a172;transition:border-color .18s,box-shadow .18s}.login-card input:focus{border-color:#e9a376;box-shadow:0 0 0 3px rgba(233,163,118,.13)}.login-card input::placeholder{color:#a0b2b5}.primary{margin-top:16px;width:100%;height:49px;display:flex;align-items:center;justify-content:space-between;padding:0 17px;border:0;border-radius:7px;background:#f0a172;color:#18252c;font-weight:720;font-size:13px;cursor:pointer;transition:transform .15s,background .15s}.primary:hover:not(:disabled){background:#ffc092;transform:translateY(-1px)}.primary:disabled{opacity:.65;cursor:wait}.primary svg,.switch-project svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}.security-note{font-size:11px;color:#b0c0c2;display:flex;align-items:center;gap:8px;margin-top:19px}.security-note svg{width:15px;height:15px;flex:none;fill:none;stroke:#73d0a8;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}.error{border:1px solid #8d5550;background:#392a2b;border-radius:6px;color:#ffc0b4;padding:10px 12px;font-size:12px;margin:13px 0 0}.project-list{display:grid;gap:8px}.project-row{width:100%;display:flex;align-items:center;justify-content:space-between;text-align:left;padding:15px 14px;border-radius:6px;border:1px solid #40535c;background:#142430;color:#edf3f5;cursor:pointer}.project-row:hover{border-color:#e9a376;background:#192c37}.project-row b,.project-row small{display:block}.project-row b{font-size:13px;margin-bottom:5px}.project-row small{font-size:11px;color:#b4c3c5}.arrow{width:18px;height:18px;fill:none;stroke:#e9a376;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}.workspace{width:min(870px,100%);margin:auto;padding:75px 0 65px}.workspace-kicker{display:flex;justify-content:space-between;align-items:center}.project-id{color:#f1a576;font-size:12px;font-weight:650;letter-spacing:.06em}.workspace h1{font-size:clamp(42px,7vw,66px);margin:25px 0 16px}.workspace .intro{margin-bottom:42px}.empty-state{display:flex;align-items:center;gap:18px;padding:22px 0;border-top:1px solid #40535c;border-bottom:1px solid #40535c}.empty-icon{width:40px;height:40px;flex:none;fill:none;stroke:#f3a575;stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round}.empty-state b{font-size:13px}.empty-state p{color:#b8c6c8;font-size:12px;margin:7px 0 0;line-height:1.6}.soon{margin-left:auto;color:#b2c1c3;font-size:9px;letter-spacing:.14em;white-space:nowrap}.switch-project{margin-top:24px;background:none;border:0;color:#d2dcda;font-size:12px;padding:8px 0;cursor:pointer}.switch-project:hover{color:#f4a56f}.switch-project svg{margin-left:7px;color:#e9a376;vertical-align:middle}footer{color:#afbdc0;font-size:9px;letter-spacing:.12em;border-top:1px solid #263741;padding-top:19px}
    @media(max-width:600px){.shell{padding:0 20px 20px}.topbar{height:64px}.login-card{padding:36px 0}.login-card h1{font-size:45px}.workspace{padding:42px 0}.workspace-kicker{align-items:flex-start;gap:12px;flex-direction:column}.empty-state{align-items:flex-start;flex-wrap:wrap}.soon{margin:0 0 0 58px}footer{font-size:8px}}
  `]
})
class StudioApp {
  readonly code = signal('');
  readonly busy = signal(false);
  readonly error = signal('');
  readonly session = signal<StudioSession | null>(null);
  readonly authenticated = signal(false);
  selectedProject = signal<Project | null>(null);
  readonly draft = signal<StudioDraftStatus | null>(null);
  readonly draftLoading = signal(false);
  readonly draftError = signal('');

  constructor(private readonly draftApi: StudioDraftApi) { void this.refresh(); }
  inputValue(event: Event): string { return (event.target as HTMLInputElement).value; }
  async refresh(): Promise<void> {
    try {
      const response = await fetch('/studio/api/session', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (!response.ok) return;
      const state = await response.json() as StudioSession;
      this.session.set(state);
      this.authenticated.set(state.authenticated);
      this.selectedProject.set(state.projects.find(project => project.project_id === state.selected_project_id) ?? null);
      if (state.selected_project_id) void this.refreshDraft();
    } catch { this.error.set('Could not reach the local UMB server. Check that it is still running.'); }
  }
  async signIn(event: Event): Promise<void> {
    event.preventDefault(); this.busy.set(true); this.error.set('');
    try {
      const response = await fetch('/studio/api/session', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ operator_code: this.code() }) });
      this.code.set('');
      if (!response.ok) throw new Error(response.status === 401 ? 'That code didn’t match. Check your UMB terminal and try again.' : 'Could not start a secure session.');
      const state = await response.json() as StudioSession; this.session.set(state); this.authenticated.set(true);
      this.selectedProject.set(state.projects.find(project => project.project_id === state.selected_project_id) ?? null);
      if (state.selected_project_id) void this.refreshDraft();
    } catch (error) { this.error.set(error instanceof Error ? error.message : 'Could not connect to UMB.'); }
    finally { this.busy.set(false); }
  }
  async selectProject(projectId: string): Promise<void> {
    this.error.set('');
    try {
      const response = await fetch('/studio/api/project', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ project_id: projectId }) });
      if (!response.ok) throw new Error('Could not select that project. Refresh Studio and try again.');
      const state = await response.json() as StudioSession; this.session.set(state);
      this.selectedProject.set(state.projects.find(project => project.project_id === state.selected_project_id) ?? null);
      if (state.selected_project_id) void this.refreshDraft();
    } catch (error) { this.error.set(error instanceof Error ? error.message : 'Could not select project.'); }
  }
  async switchProject(): Promise<void> {
    const state = this.session(); if (!state) return;
    this.selectedProject.set(null); this.session.set({ ...state, selected_project_id: null });
    this.draft.set(null); this.draftError.set('');
    // Session selection is reset by posting a blank ID, which the server treats as deselection.
    await this.selectProject('');
  }
  async refreshDraft(): Promise<void> {
    this.draftLoading.set(true); this.draftError.set('');
    try { this.draft.set(await this.draftApi.getStatus()); }
    catch (error) { this.draft.set(null); this.draftError.set(error instanceof Error ? error.message : 'Could not load project YAML status.'); }
    finally { this.draftLoading.set(false); }
  }
}

bootstrapApplication(StudioApp).catch(error => console.error('UMB Studio failed to start', error));
