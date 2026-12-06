import type { CDPSession, Page } from 'playwright';

export type RecordedBrowserAction = {
  kind: 'click' | 'fill_placeholder' | 'select' | 'press' | 'navigate';
  target?: { by: 'role' | 'label' | 'placeholder' | 'test_id'; role?: string; name?: string; value?: string };
  label?: string;
  choice?: string;
  choice_value?: string;
  key?: 'Enter' | 'Tab' | 'Escape' | 'ArrowDown' | 'ArrowUp' | 'Home' | 'End';
  route?: string;
  ambiguous?: boolean;
  at: number;
};

const RECORDER_WORLD = `umb.studio.operator.${Math.random().toString(36).slice(2)}`;
const INIT = `(() => {
  if (window.top !== window || location.origin !== __RECORDER_ORIGIN__) return;
  const key = '__umbStudioOperatorCapture';
  if (globalThis[key]) return;
  const state = { active: false, suppressed: 0, events: [], overflow: false, filled: new WeakSet(), lastGesture: 0, lastPath: location.pathname };
  const secret = /(?:password|passcode|secret|token|credential|authorization|api.?key|private.?key|username|user.?name|email|login|phone|address|card|cvv|ssn|account.?number)/i;
  const email = /\\b[^\\s@]+@[^\\s@]+\\.[^\\s@]+\\b/;
  const entropy = /(?:\\b[A-Fa-f0-9]{32,}\\b|\\b[A-Za-z0-9_-]{32,}\\b|\\b\\d{5,}\\b)/;
  const clean = value => { const text = String(value ?? '').replace(/[\\u0000-\\u001f\\u007f]/g, ' ').replace(/\\s+/g, ' ').trim().slice(0, 120); return !text || secret.test(text) || email.test(text) || entropy.test(text) ? '' : text; };
  const stable = value => { const text = String(value ?? ''); return /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(text) && !secret.test(text) && !entropy.test(text) ? text : ''; };
  const visible = element => { const rect = element.getBoundingClientRect(), style = getComputedStyle(element); return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && !element.closest('[hidden],[aria-hidden="true"]'); };
  const nameOf = element => {
    const aria = element.getAttribute('aria-label'); if (aria) return clean(aria);
    const labelled = element.getAttribute('aria-labelledby');
    if (labelled) { const refs = labelled.split(/\\s+/).map(id => document.getElementById(id)).filter(ref => ref && visible(ref)); const value = clean(refs.map(ref => ref.innerText || '').join(' ')); if (value) return value; }
    const labels = 'labels' in element ? Array.from(element.labels || []).filter(label => visible(label)).map(label => label.innerText || '').join(' ') : '';
    if (labels) return clean(labels);
    const legend = element.closest('fieldset')?.querySelector(':scope > legend'); if (legend && visible(legend)) return clean(legend.innerText);
    const placeholder = element.getAttribute('placeholder'); if (placeholder) return clean(placeholder);
    if (['button','a'].includes(element.tagName.toLowerCase()) || ['button','link','option','menuitem','tab'].includes(element.getAttribute('role') || '')) return clean(element.innerText);
    return clean(element.getAttribute('title'));
  };
  const roleOf = element => {
    const role = element.getAttribute('role'); if (role) return role.toLowerCase();
    const tag = element.tagName.toLowerCase(), type = tag === 'input' ? (element.getAttribute('type') || 'text').toLowerCase() : '';
    if (tag === 'a') return 'link'; if (tag === 'button' || ['button','submit'].includes(type)) return 'button'; if (tag === 'select') return 'combobox'; if (tag === 'textarea') return 'textbox';
    if (tag === 'input') return ({ checkbox: 'checkbox', radio: 'radio', search: 'searchbox' }[type] || 'textbox');
    return '';
  };
  const routeOf = raw => { try { const url = new URL(raw, location.origin); if (url.origin !== location.origin) return ''; return url.pathname.split('/').map(part => { let value; try { value = decodeURIComponent(part); } catch { return ':segment'; } return !value ? '' : /^\\d+$/.test(value) || /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(value) || /[A-Za-z0-9_-]{32,}/.test(value) || /@/.test(value) || value.length > 40 ? ':segment' : value.replace(/[^A-Za-z0-9._~-]/g, '_'); }).join('/').slice(0, 180) || '/'; } catch { return ''; } };
  const targetOf = element => {
    if (!element || !visible(element)) return { ambiguous: true };
    const role = roleOf(element), name = nameOf(element), testId = stable(element.getAttribute('data-testid'));
    if (testId) { const count = document.querySelectorAll('[data-testid]').length; if (count <= 250 && Array.from(document.querySelectorAll('[data-testid]')).filter(item => item.getAttribute('data-testid') === testId).length === 1) return { target: { by: 'test_id', value: testId }, label: name, ambiguous: false }; }
    if (role && name) { const matches = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role]')).filter(item => visible(item) && roleOf(item) === role && nameOf(item) === name); return { target: { by: 'role', role, name }, label: name, ambiguous: matches.length !== 1 }; }
    const placeholder = clean(element.getAttribute('placeholder')); if (placeholder) return { target: { by: 'placeholder', value: placeholder }, label: name || placeholder, ambiguous: Array.from(document.querySelectorAll('[placeholder]')).filter(item => visible(item) && clean(item.getAttribute('placeholder')) === placeholder).length !== 1 };
    const label = name || role || 'Unlabeled control'; return { target: role ? { by: 'role', role } : undefined, label, ambiguous: true };
  };
  const emit = data => { if (!state.active || state.suppressed || state.events.length >= 300) { if (state.active && !state.suppressed) state.overflow = true; return; } const event={ ...data, at: Date.now() }; state.events.push(event); try { __RECORDER_BINDING__(JSON.stringify(event)); } catch {} };
  const interactive = element => element?.closest('button,a,input,select,textarea,[role="button"],[role="link"],[role="option"],[role="menuitem"],[role="tab"]');
  document.addEventListener('click', event => { if (!event.isTrusted) return; const element = interactive(event.composedPath().find(item => item instanceof Element)); if (!element || !visible(element)) return; const role = roleOf(element), tag = element.tagName.toLowerCase(); if (['textbox','searchbox'].includes(role) || tag === 'textarea' || tag === 'input' && !['button','submit','checkbox','radio'].includes((element.getAttribute('type') || 'text').toLowerCase())) return; const ref = targetOf(element); if (!ref.target) { emit({ kind: 'click', label: ref.label, ambiguous: true }); return; } state.lastGesture = Date.now(); emit({ kind: 'click', target: ref.target, label: ref.label, ambiguous: ref.ambiguous }); }, true);
  document.addEventListener('focusin', event => { const element = event.target; if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) || !visible(element)) return; const type = element instanceof HTMLInputElement ? (element.getAttribute('type') || 'text').toLowerCase() : 'textarea'; if (!['text','search','textarea'].includes(type) || secret.test(nameOf(element) || '') || element.isContentEditable || element.getAttribute('autocomplete')?.toLowerCase().includes('password')) return; state.filled.delete(element); }, true);
  document.addEventListener('input', event => { if (!event.isTrusted) return; const element = event.target; if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) || !visible(element) || state.filled.has(element)) return; const type = element instanceof HTMLInputElement ? (element.getAttribute('type') || 'text').toLowerCase() : 'textarea'; if (!['text','search','textarea'].includes(type)) return; const ref = targetOf(element),label=clean(ref.label); if (!label || secret.test(label) || !ref.target) return; state.filled.add(element); state.lastGesture = Date.now(); emit({ kind: 'fill_placeholder', target: ref.target, label, ambiguous: ref.ambiguous }); }, true);
  document.addEventListener('change', event => { if (!event.isTrusted) return; const element = event.target; if (!(element instanceof HTMLSelectElement) || !visible(element)) return; const ref = targetOf(element), option = element.selectedOptions[0], choice = clean(option?.innerText), rawValue = option?.getAttribute('value'), duplicateValue = rawValue !== null && Array.from(element.options).filter(item => item.getAttribute('value') === rawValue).length !== 1, choiceValue = rawValue !== null && !duplicateValue ? stable(rawValue) : ''; if (!choice || !ref.target) return; state.lastGesture = Date.now(); emit({ kind: 'select', target: ref.target, label: clean(ref.label), choice, ...(choiceValue ? { choice_value: choiceValue } : {}), ambiguous: ref.ambiguous || !choiceValue }); }, true);
  document.addEventListener('keydown', event => { if (!event.isTrusted || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || !['Enter','Tab','Escape','ArrowDown','ArrowUp','Home','End'].includes(event.key)) return; const element = event.target; if (element instanceof Element && (element.isContentEditable || element.closest('[contenteditable="true"]') || element instanceof HTMLInputElement && ['password','file','hidden'].includes((element.getAttribute('type')||'text').toLowerCase()) || secret.test(nameOf(element)||''))) return; const ref = element instanceof Element ? targetOf(element) : { target: undefined, label: '' }; state.lastGesture = Date.now(); const key = event.key; emit({ kind: 'press', ...(ref.target ? { target: ref.target } : {}), label: ref.label, key, ambiguous: ref.ambiguous }); }, true);
  Object.defineProperty(globalThis, key, { value: { start(){ state.active = true; }, pause(){ state.active = false; }, suppress(value){ state.suppressed = value ? state.suppressed + 1 : Math.max(0, state.suppressed - 1); }, drain(){ const events = state.events.splice(0); const overflow = state.overflow; state.overflow = false; return { events, overflow }; }, stop(){ state.active = false; state.events.length = 0; } }, configurable: false });
})();`;

function safeObservedRoute(rawUrl: string, expectedOrigin: string): string | undefined {
  try {
    const url = new URL(rawUrl);
    if (url.origin !== expectedOrigin || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
    const parts = url.pathname.split('/').map(part => {
      let decoded: string; try { decoded = decodeURIComponent(part); } catch { return ':segment'; }
      if (!decoded) return '';
      if (decoded.length > 40 || /^\d+$/.test(decoded) || /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(decoded) || /[A-Za-z0-9_-]{32,}/.test(decoded) || /[.@]/.test(decoded) || /(?:token|secret|password|auth|session|customer|account|order)/i.test(decoded)) return ':segment';
      return decoded.replace(/[^A-Za-z0-9._~-]/g, '_');
    }).join('/');
    return parts.startsWith('/') && !parts.startsWith('//') ? (parts.slice(0, 180) || '/') : '/';
  } catch { return; }
}

export class OperatorCapture {
  private cdp: CDPSession;
  private contextId?: number;
  private readonly trustedContextIds = new Set<number>();
  private frameId = '';
  private active = true;
  private closed = false;
  private scriptId?: string;
  private suppressionDepth = 0;
  private readonly bindingName = `__umb_capture_${Math.random().toString(36).slice(2)}`;
  private events: RecordedBrowserAction[] = [];
  private overflow = false;
  private lastNavigationGestureAt = 0;
  private lastObservedRoute: string;
  private readonly onNavigation = (frame: import('playwright').Frame): void => {
    if (this.closed || !this.active || frame !== this.page.mainFrame() || Date.now() - this.lastNavigationGestureAt > 5000 || this.events.length >= 300 || this.page.isClosed()) return;
    const route = safeObservedRoute(this.page.url(), this.origin);
    if (!route || route === this.lastObservedRoute) return;
    this.lastObservedRoute = route;
    this.events.push({ kind: 'navigate', route, label: 'Observed route after recent operator gesture', at: Date.now() });
  };
  private readonly source: string;
  private readonly onContext = (event: { context: { id: number; name?: string; auxData?: { frameId?: string } } }) => {
    if (event.context.name !== RECORDER_WORLD || event.context.auxData?.frameId !== this.frameId) return;
    this.contextId = event.context.id;
    this.trustedContextIds.add(event.context.id);
    while (this.trustedContextIds.size > 40) this.trustedContextIds.delete(this.trustedContextIds.values().next().value!);
    void this.initializeContext().catch(() => {});
  };
  private readonly onBinding = (event: { name: string; payload: string; executionContextId: number }) => {
    if (this.closed || event.name !== this.bindingName || !this.trustedContextIds.has(event.executionContextId) || typeof event.payload !== 'string' || event.payload.length > 2048) return;
    try {
      const value = JSON.parse(event.payload) as Record<string, unknown>;
      if (!value || typeof value !== 'object' || Array.isArray(value) || !['click','fill_placeholder','select','press','navigate'].includes(String(value.kind))) return;
      const item: RecordedBrowserAction = { kind: value.kind as RecordedBrowserAction['kind'], at: typeof value.at === 'number' && Number.isFinite(value.at) ? value.at : Date.now() };
      if (typeof value.label === 'string' && value.label.length <= 120) item.label = value.label;
      if (typeof value.choice === 'string' && value.choice.length <= 120) item.choice = value.choice;
      if (typeof value.choice_value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(value.choice_value) && !/(?:password|passcode|secret|token|credential|authorization|api.?key|private.?key|username|user.?name|email|login|phone|address|card|cvv|ssn|account.?number)/i.test(value.choice_value) && !/(?:[A-Fa-f0-9]{32,}|[A-Za-z0-9_-]{32,}|\d{5,})/.test(value.choice_value)) item.choice_value = value.choice_value;
      if (item.kind === 'navigate' && typeof value.route === 'string' && /^\/(?!\/)[A-Za-z0-9/._~:-]{0,180}$/.test(value.route)) item.route = value.route;
      if (typeof value.key === 'string' && ['Enter','Tab','Escape','ArrowDown','ArrowUp','Home','End'].includes(value.key)) item.key = value.key as NonNullable<RecordedBrowserAction['key']>;
      item.ambiguous = value.ambiguous === true;
      const target = value.target as Record<string, unknown> | undefined;
      if (target && typeof target === 'object' && ['role','label','placeholder','test_id'].includes(String(target.by))) {
        item.target = { by: target.by as NonNullable<RecordedBrowserAction['target']>['by'], ...(typeof target.role === 'string' && target.role.length <= 40 ? { role: target.role } : {}), ...(typeof target.name === 'string' && target.name.length <= 120 ? { name: target.name } : {}), ...(typeof target.value === 'string' && target.value.length <= 120 ? { value: target.value } : {}) };
      }
      if (item.kind === 'navigate' && !item.route || item.kind === 'press' && !item.key) return;
      if (item.kind !== 'navigate' && !item.target) item.ambiguous = true;
      if (this.events.length >= 300) { this.overflow = true; return; }
      this.events.push(item);
      if (item.kind === 'click' || item.kind === 'press' && item.key === 'Enter') this.lastNavigationGestureAt = Date.now();
    } catch { /* Invalid isolated-world metadata is ignored. */ }
  };

  private constructor(private readonly page: Page, readonly tabId: string, readonly origin: string, cdp: CDPSession) { this.cdp = cdp; this.lastObservedRoute = safeObservedRoute(page.url(), origin) ?? '/'; this.source = INIT.replace('__RECORDER_ORIGIN__', JSON.stringify(origin)).replaceAll('__RECORDER_BINDING__', `globalThis[${JSON.stringify(this.bindingName)}]`); }
  static async attach(page: Page, tabId: string, allowedOrigins: Set<string>): Promise<OperatorCapture> {
    if (page.isClosed()) throw new Error('The selected browser tab is closed.');
    const url = new URL(page.url());
    if (!allowedOrigins.has(url.origin) || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Operator recording is only allowed on an authorized project origin.');
    const cdp = await page.context().newCDPSession(page);
    const capture = new OperatorCapture(page, tabId, url.origin, cdp);
    try {
      page.on('framenavigated', capture.onNavigation);
      cdp.on('Runtime.executionContextCreated', capture.onContext);
      cdp.on('Runtime.bindingCalled', capture.onBinding);
      await cdp.send('Runtime.enable'); await cdp.send('Page.enable');
      await cdp.send('Runtime.addBinding', { name: capture.bindingName, executionContextName: RECORDER_WORLD });
      const tree = await cdp.send('Page.getFrameTree') as { frameTree: { frame: { id: string } } };
      capture.frameId = tree.frameTree.frame.id;
      const installed = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: capture.source, worldName: RECORDER_WORLD }) as { identifier?: string };
      capture.scriptId = installed.identifier;
      const current = await cdp.send('Page.createIsolatedWorld', { frameId: capture.frameId, worldName: RECORDER_WORLD, grantUniveralAccess: false }) as { executionContextId: number };
      capture.contextId = current.executionContextId;
      await capture.initializeContext();
      return capture;
    } catch (error) { await capture.close(); throw error; }
  }
  private async initializeContext(): Promise<void> {
    if (this.closed || this.contextId === undefined) return;
    await this.cdp.send('Runtime.evaluate', { expression: this.source, contextId: this.contextId, returnByValue: true, awaitPromise: false });
    await this.setRecordingEnabled(this.active);
    if (this.suppressionDepth) await this.cdp.send('Runtime.evaluate', { expression: 'globalThis.__umbStudioOperatorCapture?.suppress(true)', contextId: this.contextId, returnByValue: true });
  }
  private async setRecordingEnabled(enabled: boolean): Promise<void> {
    if (this.closed || this.contextId === undefined) return;
    await this.cdp.send('Runtime.evaluate', { expression: `globalThis.__umbStudioOperatorCapture?.${enabled ? 'start' : 'pause'}()`, contextId: this.contextId, returnByValue: true, awaitPromise: false }).catch(() => {});
  }
  async pause(): Promise<void> { this.active = false; await this.setRecordingEnabled(false); }
  async resume(): Promise<void> {
    if (this.closed || this.page.isClosed() || this.page.url() === 'about:blank' || new URL(this.page.url()).origin !== this.origin) throw new Error('The original authorized tab is no longer available. Start a new recording.');
    this.active = true; await this.setRecordingEnabled(true);
  }
  async drain(): Promise<{ events: RecordedBrowserAction[]; overflow: boolean }> {
    const events = this.events.splice(0);
    const overflow = this.overflow; this.overflow = false;
    return { events, overflow };
  }
  async suppress<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed) return operation();
    this.suppressionDepth++;
    await this.cdp.send('Runtime.evaluate', { expression: 'globalThis.__umbStudioOperatorCapture?.suppress(true)', contextId: this.contextId, returnByValue: true }).catch(() => {});
    try { return await operation(); }
    finally { this.suppressionDepth = Math.max(0, this.suppressionDepth - 1); await this.cdp.send('Runtime.evaluate', { expression: 'globalThis.__umbStudioOperatorCapture?.suppress(false)', contextId: this.contextId, returnByValue: true }).catch(() => {}); }
  }
  async close(): Promise<void> {
    if (this.closed) return; this.closed = true; this.active = false;
    try { await this.cdp.send('Runtime.evaluate', { expression: 'globalThis.__umbStudioOperatorCapture?.stop()', contextId: this.contextId, returnByValue: true }); } catch {}
    this.page.off('framenavigated', this.onNavigation);
    this.cdp.off('Runtime.executionContextCreated', this.onContext);
    this.cdp.off('Runtime.bindingCalled', this.onBinding);
    if (this.scriptId) try { await this.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: this.scriptId }); } catch {}
    await this.cdp.detach().catch(() => {});
  }
}
