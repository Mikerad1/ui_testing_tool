import { Component, ChangeDetectionStrategy, signal } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { Button } from '@ui-sdk/angular/button';
import { WorkflowStudioComponent } from './workflow-studio';

type Project = { project_id: string; name: string };
type StudioSession = { authenticated: boolean; selected_project_id: string | null; instance_mode: boolean; projects: Project[] };

@Component({
  selector: 'umb-root',
  standalone: true,
  imports: [Button, WorkflowStudioComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrl: './studio-sign-in.css',
  template: `
    <main class="shell" [class.workspace-shell]="!!session()?.selected_project_id" [class.sign-in-shell]="!authenticated()">
      @if (authenticated() && !session()?.selected_project_id) {
      <header class="topbar">
        <a class="brand" href="/studio/" aria-label="UMB Studio home"><span class="brand-mark" aria-hidden="true">U</span><span>UMB <b>STUDIO</b></span></a>
        <span class="local"><i></i> LOCAL SESSION</span>
      </header>
      }

      @if (!authenticated()) {
        <section class="sign-in-hero" aria-label="UMB QA Studio">
          <a class="sign-in-brand" href="/studio/" aria-label="UMB Studio home"><span aria-hidden="true">U</span><b>UMB <small>QA STUDIO</small></b></a>
          <div class="sign-in-story">
            <p class="sign-in-promise">Keep every workflow <span>on course.</span></p>
            <p>Build reliable browser workflows, review observed screens, and trace QA outcomes back to their source.</p>
            <svg class="sign-in-course" viewBox="0 0 480 168" aria-hidden="true" focusable="false">
              <g fill="none" stroke="#a385c7" stroke-width="1" opacity=".58">
                <path d="M0 168C42 102 80 95 125 96s65-33 105-44 74-4 127-25 87-28 123-20"/>
                <path d="M0 150C46 84 78 83 127 85s60-40 105-43 79 8 129-14 88-27 119-21"/>
                <path d="M12 168C39 132 89 110 128 108s75-31 113-32 74 4 126-17 73-23 113-16"/>
              </g>
              <path d="M48 112L122 82 194 97 270 44 334 61 392 32" fill="none" stroke="#d9c4f3" stroke-width="3" />
              <g fill="#fff" stroke="#d9c4f3" stroke-width="2">
                <circle cx="48" cy="112" r="7"/><circle cx="122" cy="82" r="7"/><circle cx="194" cy="97" r="7"/><circle cx="270" cy="44" r="7"/><circle cx="392" cy="32" r="7"/>
              </g>
            </svg>
          </div>
          <div class="sign-in-local"><span>Project-scoped workspace</span><span>Local access</span></div>
        </section>
        <section class="sign-in-access" aria-labelledby="welcome-title">
          <div class="sign-in-content">
            <h1 id="welcome-title">Connect to your local session</h1>
            <p class="sign-in-intro">Enter the one-time operator code printed when UMB starts.</p>
            <div class="sign-in-terminal" id="operator-code-help">
              <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m4 6 4 4-4 4m6 0h5"/></svg>
              <div><b>From your terminal</b><p>Run <code>umb serve</code></p>
                <div class="sign-in-terminal-example"><span>Printed once at startup</span><code>UMB Studio operator code: <span aria-hidden="true">••••••••••••••••</span></code></div>
                <small>Each UMB start generates a fresh code. Keep the terminal output private.</small>
              </div>
            </div>
            <form (submit)="signIn($event)" [attr.aria-busy]="busy()">
              <label for="operator-code">Operator code</label>
              <input id="operator-code" name="operator-code" type="password" autocomplete="off" spellcheck="false" required [value]="code()" [disabled]="busy()" [attr.aria-invalid]="error() ? 'true' : null" [attr.aria-describedby]="error() ? 'operator-code-help sign-in-error' : 'operator-code-help'" (input)="code.set(inputValue($event))" placeholder="Paste the code from your terminal">
              @if (error()) { <p id="sign-in-error" class="sign-in-error" role="alert">{{error()}}</p> }
              <button uiButton class="sign-in-submit" type="submit" [disabled]="busy()">{{busy() ? 'Connecting…' : 'Open Studio'}}</button>
            </form>
            <div class="sign-in-security">
              <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7"/><path d="m6.5 10 2.2 2.2 4.8-4.8"/></svg>
              <div><b>Private local session</b><p>UMB uses a short-lived, HTTP-only session cookie. No email or password is needed.</p></div>
            </div>
          </div>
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
        <section class="editor-workspace" aria-label="Project workflow workspace">
          <umb-workflow-studio [projectId]="selectedProject()?.project_id ?? ''" [projectName]="selectedProject()?.name ?? 'Workspace'" [instanceMode]="session()?.instance_mode ?? false" (switchProject)="switchProject()"></umb-workflow-studio>
        </section>
      }
      @if (authenticated() && !session()?.selected_project_id) {
      <footer><span>UMB <b>STUDIO</b> <span class="dot">·</span> RUNNING ON YOUR MACHINE</span><span>v1.0</span></footer>
      }
    </main>
  `,
  styles: [`
    :host{display:block;min-height:100vh;color:#edf3f5;font-family:"IBM Plex Sans",sans-serif}
    *{box-sizing:border-box}::selection{background:#e9a376;color:#14232a}button,input{font:inherit}button:focus-visible,input:focus-visible{outline:3px solid #f2b185;outline-offset:3px}
    .shell{min-height:100vh;display:flex;flex-direction:column;align-items:center;padding:0 28px 26px;background:#101b28}
    .topbar,footer{width:min(1120px,100%);display:flex;align-items:center;justify-content:space-between}.topbar{height:76px;border-bottom:1px solid #263741}.brand{text-decoration:none;color:#f2f3ec;display:inline-flex;align-items:center;gap:11px;font-size:14px;font-weight:680;letter-spacing:.08em}.brand b,footer b{font-size:10px;letter-spacing:.2em;color:#b2c1c3;margin-left:4px}.brand-mark{display:grid;place-items:center;width:30px;height:30px;border-radius:9px 9px 9px 3px;color:#10242b;background:#f4a56f;font-size:17px;font-weight:800}.local,.status{font-size:10px;font-weight:700;letter-spacing:.16em;color:#b0c0c2;display:flex;gap:9px;align-items:center}.local i,.status i{width:7px;height:7px;background:#6bd0a3;border-radius:50%}
    .login-card{width:min(448px,100%);margin:auto;padding:48px 0 40px}.login-card h1,.workspace h1{font-size:clamp(40px,7vw,57px);letter-spacing:-.03em;line-height:.99;font-weight:520;margin:0 0 17px;color:#f3f1e8}.intro{font-size:15px;line-height:1.7;color:#b2c0c2;max-width:405px;margin:0 0 36px}.login-card form{display:flex;flex-direction:column}.login-card label{font-size:12px;color:#d5dedc;font-weight:650;margin-bottom:9px}.login-card input{height:52px;border:1px solid #40535c;background:#142430;border-radius:7px;color:#f3f1e8;padding:0 15px;font-size:14px;caret-color:#f0a172;transition:border-color .18s,box-shadow .18s}.login-card input:focus{border-color:#e9a376;box-shadow:0 0 0 3px rgba(233,163,118,.13)}.login-card input::placeholder{color:#a0b2b5}.primary{margin-top:16px;width:100%;height:49px;display:flex;align-items:center;justify-content:space-between;padding:0 17px;border:0;border-radius:7px;background:#f0a172;color:#18252c;font-weight:720;font-size:13px;cursor:pointer;transition:transform .15s,background .15s}.primary:hover:not(:disabled){background:#ffc092;transform:translateY(-1px)}.primary:disabled{opacity:.65;cursor:wait}.primary svg,.switch-project svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}.security-note{font-size:11px;color:#b0c0c2;display:flex;align-items:center;gap:8px;margin-top:19px}.security-note svg{width:15px;height:15px;flex:none;fill:none;stroke:#73d0a8;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}.error{border:1px solid #8d5550;background:#392a2b;border-radius:6px;color:#ffc0b4;padding:10px 12px;font-size:12px;margin:13px 0 0}.project-list{display:grid;gap:8px}.project-row{width:100%;display:flex;align-items:center;justify-content:space-between;text-align:left;padding:15px 14px;border-radius:6px;border:1px solid #40535c;background:#142430;color:#edf3f5;cursor:pointer}.project-row:hover{border-color:#e9a376;background:#192c37}.project-row b,.project-row small{display:block}.project-row b{font-size:13px;margin-bottom:5px}.project-row small{font-size:11px;color:#b4c3c5}.arrow{width:18px;height:18px;fill:none;stroke:#e9a376;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}.workspace{width:min(870px,100%);margin:auto;padding:75px 0 65px}.editor-workspace{width:min(1600px,100%);margin:0 auto;padding:23px 0 34px;flex:1;display:flex;flex-direction:column}.workspace-kicker{display:flex;justify-content:space-between;align-items:center}.project-id{color:#f1a576;font-size:12px;font-weight:650;letter-spacing:.06em}.workspace h1{font-size:clamp(42px,7vw,66px);margin:25px 0 16px}.workspace .intro{margin-bottom:42px}.empty-state{display:flex;align-items:center;gap:18px;padding:22px 0;border-top:1px solid #40535c;border-bottom:1px solid #40535c}.empty-icon{width:40px;height:40px;flex:none;fill:none;stroke:#f3a575;stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round}.empty-state b{font-size:13px}.empty-state p{color:#b8c6c8;font-size:12px;margin:7px 0 0;line-height:1.6}.soon{margin-left:auto;color:#b2c1c3;font-size:9px;letter-spacing:.14em;white-space:nowrap}.switch-project{margin-top:24px;background:none;border:0;color:#d2dcda;font-size:12px;padding:8px 0;cursor:pointer}.switch-project:hover{color:#f4a56f}.switch-project svg{margin-left:7px;color:#e9a376;vertical-align:middle}footer{color:#afbdc0;font-size:9px;letter-spacing:.12em;border-top:1px solid #263741;padding-top:19px}
    @media(max-width:600px){.shell{padding:0 14px 20px}.topbar{height:64px}.login-card{padding:36px 0}.login-card h1{font-size:45px}.editor-workspace{padding:14px 0 24px}footer{font-size:8px}}
    .shell.workspace-shell{display:block;background:var(--studio-paper);padding:0}.workspace-shell .editor-workspace{width:100%;max-width:none;padding:0}
  `]
})
class StudioApp {
  readonly code = signal('');
  readonly busy = signal(false);
  readonly error = signal('');
  readonly session = signal<StudioSession | null>(null);
  readonly authenticated = signal(false);
  selectedProject = signal<Project | null>(null);
  constructor() { void this.refresh(); }
  inputValue(event: Event): string { return (event.target as HTMLInputElement).value; }
  async refresh(): Promise<void> {
    try {
      const response = await fetch('/studio/api/session', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (!response.ok) return;
      const state = await response.json() as StudioSession;
      this.session.set(state);
      this.authenticated.set(state.authenticated);
      this.selectedProject.set(state.projects.find(project => project.project_id === state.selected_project_id) ?? null);
    } catch { this.error.set('Could not reach the local UMB server. Check that it is still running.'); }
  }
  async signIn(event: Event): Promise<void> {
    event.preventDefault();
    if (this.busy()) return;
    this.busy.set(true); this.error.set('');
    const operatorCode = this.code();
    this.code.set('');
    try {
      const response = await fetch('/studio/api/session', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ operator_code: operatorCode }) });
      if (!response.ok) throw new Error(response.status === 401 ? 'That code didn’t match. Check your UMB terminal and try again.' : 'Could not start a secure session.');
      const state = await response.json() as StudioSession; this.session.set(state); this.authenticated.set(true);
      this.selectedProject.set(state.projects.find(project => project.project_id === state.selected_project_id) ?? null);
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
    } catch (error) { this.error.set(error instanceof Error ? error.message : 'Could not select project.'); }
  }
  async switchProject(): Promise<void> {
    const state = this.session(); if (!state) return;
    this.selectedProject.set(null); this.session.set({ ...state, selected_project_id: null });
    // Session selection is reset by posting a blank ID, which the server treats as deselection.
    await this.selectProject('');
  }
}

bootstrapApplication(StudioApp).catch(error => console.error('UMB Studio failed to start', error));
