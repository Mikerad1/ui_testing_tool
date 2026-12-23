import { Component, ChangeDetectionStrategy, computed, signal } from '@angular/core';
import './tauri-desktop';
import { bootstrapApplication } from '@angular/platform-browser';
import { Button } from '@ui-sdk/angular/button';
import { WorkflowStudioComponent } from './workflow-studio';
import { desktopAvailable } from './desktop-tools';
import { RepositoryConfigurationComponent } from './repository-configuration';

type Project = { project_id: string; name: string; repositories?: { development_configured: boolean; test_qa_configured: boolean; security_qa_configured: boolean } };
type StudioSession = { authenticated: boolean; selected_project_id: string | null; instance_mode: boolean; projects: Project[] };

@Component({
  selector: 'umb-root',
  standalone: true,
  imports: [Button, WorkflowStudioComponent, RepositoryConfigurationComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrls: ['./studio-sign-in.css', './studio-project-selector.css'],
  template: `
    <main class="shell" [class.workspace-shell]="!!session()?.selected_project_id" [class.sign-in-shell]="!authenticated()" [class.project-selector-shell]="authenticated() && !session()?.selected_project_id">
      @if (desktopRelease(); as version) {
        <aside class="desktop-update" role="status">
          UMB {{ version }} is available.
          <button uiButton type="button" (click)="installDesktopUpdate()" [disabled]="installingUpdate()">{{ installingUpdate() ? 'Installing…' : 'Install update' }}</button>
          @if (updateError()) { <span>{{ updateError() }}</span> }
        </aside>
      }
      @if (!authenticated() && desktopAvailable()) {
        <section class="project-selector" aria-labelledby="desktop-connection-title">
          <h1 id="desktop-connection-title">Connect to the local service</h1>
          <p>{{ error() || 'Opening Studio…' }}</p>
          <button uiButton type="button" (click)="refresh()" [disabled]="busy()">Retry connection</button>
          <button uiButton type="button" (click)="desktopHome()" [disabled]="busy()">Workspace launcher</button>
        </section>
      } @else if (!authenticated()) {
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
        <header class="selector-topbar">
          <div class="selector-identity"><span class="selector-mark" aria-hidden="true">U</span><b>UMB <small>QA STUDIO</small></b><span class="selector-breadcrumb">Projects</span></div>
          <div class="selector-session"><span class="selector-local">Local session</span>
            @if (desktopAvailable()) { <button uiButton type="button" (click)="desktopHome()" [disabled]="busy()">Workspace launcher</button> }
            @else { <button uiButton type="button" (click)="endSession()" [disabled]="busy()">{{endingSession() ? 'Ending…' : 'End session'}}</button> }
          </div>
        </header>
        <section class="project-selector" aria-labelledby="project-title" [attr.aria-busy]="busy()">
          <div class="selector-heading"><h1 id="project-title">Choose a project</h1><p>Workflows, screen knowledge, and QA history stay with the selected project.</p></div>
          @if (error()) { <p class="selector-error" role="alert">{{error()}}</p> }
          <div class="selector-grid">
            <section class="selector-list" aria-labelledby="projects-title">
              <div class="selector-list-head"><h2 id="projects-title">Available projects</h2><span>{{filteredProjects().length}} of {{session()?.projects?.length ?? 0}}</span></div>
              <label class="selector-search" for="search-projects">Search projects<input id="search-projects" type="search" maxlength="120" placeholder="Name or project ID" [value]="projectQuery()" (input)="projectQuery.set(inputValue($event))"></label>
              <div class="project-list">
                @for (project of filteredProjects(); track project.project_id) {
                  <button uiButton class="project-row" type="button" [attr.aria-pressed]="projectPreview()?.project_id === project.project_id" (click)="previewProjectId.set(project.project_id)" [disabled]="busy()">
                    <span><b>{{project.name}}</b><small>{{project.project_id}} · {{project.repositories?.development_configured ? 'Development repo ready' : 'Development setup needed'}}</small></span>
                    @if (project.project_id === lastProjectId()) { <span class="selector-badge">Last opened</span> }
                  </button>
                } @empty {
                  @if (session()?.projects?.length) { <p class="selector-empty">No projects match that search.</p> }
                  @else { <p class="selector-empty">No projects are loaded in this local instance.</p> }
                }
              </div>
            </section>
            <section class="selector-preview" aria-labelledby="selected-project-title">
              @if (projectPreview(); as project) {
                <header class="selector-preview-head"><div><h2 id="selected-project-title">{{project.name}}</h2><p>{{project.project_id}} · Local project</p></div><span class="selector-badge">Ready</span></header>
                <h3>Project scope</h3>
                <dl class="selector-scope">
                  <div><dt>Flows</dt><dd>Design, validate, and publish browser workflows.</dd></div>
                  <div><dt>Screen discovery</dt><dd>Review observed screens and locator suggestions.</dd></div>
                  <div><dt>Project knowledge</dt><dd>Maintain screens, actions, and navigation rules.</dd></div>
                  <div><dt>QA history</dt><dd>Review issue-linked runs and attempts.</dd></div>
                </dl>
                <section class="selector-repositories" aria-labelledby="selector-repositories-title">
                  <div><h3 id="selector-repositories-title">Repositories</h3><p>Repository settings apply only to {{project.name}}.</p></div>
                  <dl>
                    <div><dt>Development</dt><dd>{{project.repositories?.development_configured ? 'Configured' : 'Needs setup for Dev worktrees'}}</dd></div>
                    <div><dt>Test QA</dt><dd>{{project.repositories?.test_qa_configured ? 'Configured' : 'Optional · not configured'}}</dd></div>
                    <div><dt>Security QA</dt><dd>{{project.repositories?.security_qa_configured ? 'Configured' : 'Optional · not configured'}}</dd></div>
                  </dl>
                  <button uiButton type="button" (click)="toggleRepositorySetup(project.project_id)" [attr.aria-expanded]="setupProjectId() === project.project_id" [disabled]="busy()">{{setupProjectId() === project.project_id ? 'Close repository setup' : 'Configure repositories'}}</button>
                  @if (setupProjectId() === project.project_id) {
                    @defer (on viewport) {
                      <umb-repository-configuration [projectId]="project.project_id" [standalone]="true" (saved)="refresh()"></umb-repository-configuration>
                    } @placeholder { <p>Repository setup is loading.</p> }
                  }
                </section>
                <footer class="selector-footer"><span>You can switch projects from the Studio sidebar.</span><button uiButton class="selector-open" type="button" (click)="selectProject(project.project_id)" [disabled]="busy()">{{busy() && !endingSession() ? 'Opening…' : 'Open project'}}</button></footer>
              } @else {
                <div class="selector-empty"><h2 id="selected-project-title">No project selected</h2><p>Choose a loaded project to see what’s in scope.</p></div>
              }
            </section>
          </div>
        </section>
      } @else {
        <section class="editor-workspace" aria-label="Project workflow workspace">
          <umb-workflow-studio [projectId]="selectedProject()?.project_id ?? ''" [projectName]="selectedProject()?.name ?? 'Workspace'" [instanceMode]="session()?.instance_mode ?? false" (switchProject)="switchProject()"></umb-workflow-studio>
        </section>
      }
    </main>
  `,
  styles: [`
    :host { display: block; min-height: 100vh; font-family: var(--studio-font); }
    * { box-sizing: border-box; }
    .shell.workspace-shell { min-height: 100vh; background: var(--studio-paper); }
    .editor-workspace { width: 100%; padding: 0; }
    .desktop-update { display:flex; align-items:center; gap:12px; padding:8px 16px; background:#392653; color:#fff; }
  `]
})
class StudioApp {
  readonly desktopAvailable = desktopAvailable;
  readonly desktopRelease = signal('');
  readonly updateError = signal('');
  readonly installingUpdate = signal(false);
  readonly code = signal('');
  readonly busy = signal(false);
  readonly error = signal('');
  readonly session = signal<StudioSession | null>(null);
  readonly authenticated = signal(false);
  selectedProject = signal<Project | null>(null);
  readonly projectQuery = signal('');
  readonly previewProjectId = signal('');
  readonly setupProjectId = signal('');
  readonly lastProjectId = signal('');
  readonly endingSession = signal(false);
  readonly filteredProjects = computed(() => {
    const query = this.projectQuery().trim().toLowerCase();
    return (this.session()?.projects ?? []).filter(project =>
      !query || project.name.toLowerCase().includes(query) || project.project_id.toLowerCase().includes(query));
  });
  readonly projectPreview = computed(() => {
    const projects = this.filteredProjects();
    return projects.find(project => project.project_id === this.previewProjectId()) ?? projects[0];
  });
  constructor() {
    void this.refresh();
    if (window.umbDesktop) void window.umbDesktop.update().then(info => this.desktopRelease.set(info.version ?? '')).catch(() => {});
  }
  async installDesktopUpdate(): Promise<void> {
    if (this.installingUpdate()) return;
    this.installingUpdate.set(true); this.updateError.set('');
    try { await window.umbDesktop?.installUpdate(); }
    catch (error) { this.updateError.set(typeof error === 'string' ? error : 'Could not install the update.'); }
    finally { this.installingUpdate.set(false); }
  }
  async desktopHome(): Promise<void> {
    try { await window.umbDesktop?.home(); }
    catch { this.error.set('Could not return to the launcher. Close and reopen UMB Desktop.'); }
  }
  inputValue(event: Event): string { return (event.target as HTMLInputElement).value; }
  toggleRepositorySetup(projectId: string): void { this.setupProjectId.set(this.setupProjectId() === projectId ? '' : projectId); }
  async refresh(): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true); this.error.set('');
    try {
      const getSession = () => fetch('/studio/api/session', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      let response = await getSession();
      if (response.status === 401 && window.umbDesktop) {
        try { await window.umbDesktop.ensureSession(); }
        catch { this.error.set('Desktop could not open the Studio session. Reopen the workspace from the launcher.'); return; }
        response = await getSession();
      }
      if (!response.ok) { this.error.set('Could not connect to the local service.'); return; }
      const state = await response.json() as StudioSession;
      this.session.set(state);
      this.authenticated.set(state.authenticated);
      this.selectedProject.set(state.projects.find(project => project.project_id === state.selected_project_id) ?? null);
    } catch { this.error.set(window.umbDesktop ? 'Could not reach the local service. Close and reopen UMB Desktop.' : 'Could not reach the local UMB server. Check that it is still running.'); }
    finally { this.busy.set(false); }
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
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      const response = await fetch('/studio/api/project', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ project_id: projectId }) });
      if (!response.ok) throw new Error('Could not select that project. Try again or refresh Studio.');
      const state = await response.json() as StudioSession;
      this.session.set(state);
      this.selectedProject.set(state.projects.find(project => project.project_id === state.selected_project_id) ?? null);
      if (state.selected_project_id) this.lastProjectId.set(state.selected_project_id);
    } catch (error) {
      this.error.set(error instanceof Error ? error.message : 'Could not select project.');
    } finally { this.busy.set(false); }
  }
  async switchProject(): Promise<void> {
    const current = this.selectedProject();
    if (!current) return;
    this.lastProjectId.set(current.project_id);
    this.projectQuery.set('');
    this.previewProjectId.set(current.project_id);
    await this.selectProject('');
  }
  async endSession(): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.endingSession.set(true);
    this.error.set('');
    try {
      const response = await fetch('/studio/api/logout', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: '{}',
      });
      if (!response.ok) throw new Error('Could not end this local session. Try again.');
      this.code.set('');
      this.selectedProject.set(null);
      this.session.set(null);
      this.projectQuery.set('');
      this.previewProjectId.set('');
      this.lastProjectId.set('');
      this.authenticated.set(false);
    } catch (error) {
      this.error.set(error instanceof Error ? error.message : 'Could not end this local session.');
    } finally {
      this.endingSession.set(false);
      this.busy.set(false);
    }
  }
}

bootstrapApplication(StudioApp).catch(error => console.error('UMB Studio failed to start', error));
