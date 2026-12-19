import type { CDPSession, Page } from 'playwright';

export type RecordedBrowserAction = {
  kind: 'click' | 'fill_placeholder' | 'select' | 'press' | 'navigate';
  target?: import('../workflow/contract.js').WorkflowLocatorTarget;
  candidates?: import('../workflow/contract.js').WorkflowLocatorCandidate[];
  label?: string;
  choice?: string;
  choice_value?: string;
  key?: 'Enter' | 'Tab' | 'Escape' | 'ArrowDown' | 'ArrowUp' | 'Home' | 'End';
  route?: string;
  ambiguous?: boolean;
  at: number;
};

const RECORDER_WORLD = `umb.studio.operator.${Math.random().toString(36).slice(2)}`;
const unsafeLocatorText = /(?:password|passcode|secret|token|credential|authorization|api.?key|private.?key|username|user.?name|email|login|phone|address|card|cvv|ssn|account.?number)/i;
const unsafeLocatorValue = /(?:\b[^\s@]+@[^\s@]+\.[^\s@]+\b|\b[A-Fa-f0-9]{32,}\b|\b[A-Za-z0-9_-]{32,}\b|\b\d{5,}\b)/;
const isCleanLocatorText = (value: string): boolean => value.length > 0 && value.length <= 120 && value === value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim() && !unsafeLocatorText.test(value) && !unsafeLocatorValue.test(value);
const INIT = `(() => {
  if (location.origin !== __RECORDER_ORIGIN__) return;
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
    if (tag === 'nav') return 'navigation'; if (tag === 'main') return 'main'; if (tag === 'aside') return 'complementary'; if (tag === 'dialog') return 'dialog';
    if (tag === 'tr') return 'row'; if (tag === 'li') return 'listitem'; if (tag === 'ul' || tag === 'ol') return 'list'; if (tag === 'table') return 'table';
    if (tag === 'section' && element.hasAttribute('aria-label')) return 'region'; if (tag === 'form' && element.hasAttribute('aria-label')) return 'form';
    return '';
  };
  const routeOf = raw => { try { const url = new URL(raw, location.origin); if (url.origin !== location.origin) return ''; return url.pathname.split('/').map(part => { let value; try { value = decodeURIComponent(part); } catch { return ':segment'; } return !value ? '' : /^\\d+$/.test(value) || /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(value) || /[A-Za-z0-9_-]{32,}/.test(value) || /@/.test(value) || value.length > 40 ? ':segment' : value.replace(/[^A-Za-z0-9._~-]/g, '_'); }).join('/').slice(0, 180) || '/'; } catch { return ''; } };
  const frameFor = () => {
    if (window.top === window) return { frame: undefined, unique: true };
    const route = routeOf(location.href); if (!route) return { frame: undefined, unique: false };
    const rawName = String(window.name || ''), frameName = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(rawName) && !secret.test(rawName) && !entropy.test(rawName) ? rawName : undefined;
    const frame = { route, ...(frameName ? { name: frameName } : {}) };
    const matches = [];
    const visit = current => { try { const currentRoute = routeOf(current.location.href); if (currentRoute && currentRoute === route && (!frameName || current.name === frameName)) matches.push(current); for (let index = 0; index < current.frames.length; index++) visit(current.frames[index]); } catch {} };
    try { visit(window.top); } catch {}
    return { frame, unique: matches.length === 1 && matches[0] === window };
  };
  const explicitScopeName = element => {
    const aria = element.getAttribute('aria-label'); if (aria) return clean(aria).slice(0, 60);
    const labelled = element.getAttribute('aria-labelledby');
    if (labelled) { const refs = labelled.split(/\\s+/).map(id => document.getElementById(id)).filter(ref => ref && visible(ref)); return clean(refs.map(ref => ref.innerText || '').join(' ')).slice(0, 60); }
    return '';
  };
  const humanRole = role => ({button:'Button',link:'Link',navigation:'Navigation',dialog:'Dialog',row:'Row',menu:'Menu',listitem:'List item',region:'Section',form:'Form',group:'Group'}[role] || (role ? role[0].toUpperCase() + role.slice(1) : 'Control'));
  const allIn = (root, selector) => { try { const nodes = root.querySelectorAll(selector); return nodes.length <= 500 ? Array.from(nodes) : []; } catch { return []; } };
  const locatorMatches = (root, spec) => {
    if (spec.by === 'test_id') return allIn(root, '[data-testid]').filter(item => item.getAttribute('data-testid') === spec.value);
    if (spec.by === 'role') return allIn(root, 'a,button,input,textarea,select,summary,nav,main,aside,dialog,section,form,tr,li,ul,ol,table,[role]').filter(item => visible(item) && roleOf(item) === spec.role && nameOf(item) === spec.name);
    if (spec.by === 'placeholder') return allIn(root, '[placeholder]').filter(item => item.getAttribute('placeholder') === spec.value);
    if (spec.by === 'label') return allIn(root, 'input,textarea,select,[role]').filter(item => nameOf(item) === spec.value && ('labels' in item || item.getAttribute('aria-label') || item.getAttribute('aria-labelledby')));
    return [];
  };
  const resolvesTo = (element, candidate) => {
    let root = document;
    for (const scope of candidate.scope || []) { const matches = locatorMatches(root, scope); if (matches.length !== 1) return false; root = matches[0]; }
    const matches = locatorMatches(root, candidate); return matches.length === 1 && matches[0] === element;
  };
  const targetOf = element => {
    if (!element || !visible(element)) return { ambiguous: true };
    const role = roleOf(element), name = nameOf(element), frameResult = frameFor();
    const label = name || humanRole(role), scopeNodes = [];
    if (!frameResult.unique) return { label: label || 'Unlabeled control', ambiguous: true };
    for (let node = element.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
      const scopeRole = roleOf(node), scopeName = explicitScopeName(node), testId = stable(node.getAttribute('data-testid'));
      if (scopeRole && scopeName) scopeNodes.unshift({ node, spec: { by: 'role', role: scopeRole, name: scopeName }, label: scopeName });
      else if (testId) scopeNodes.unshift({ node, spec: { by: 'test_id', value: testId }, label: humanRole(scopeRole) + ' area' });
      if (scopeNodes.length >= 4) break;
    }
    const ranked = [], frame = frameResult.frame;
    const add = (spec, description, rank) => {
      const target = { ...spec, ...(frame ? { frame } : {}) };
      if (!resolvesTo(element, target)) return;
      const signature = JSON.stringify(target); if (ranked.some(item => item.signature === signature)) return;
      ranked.push({ target, description: String(description).slice(0, 200), verified: true, rank, signature });
    };
    const displayName = clean(name || '') || humanRole(role) + ' control';
    const testId = stable(element.getAttribute('data-testid'));
    if (testId) add({ by: 'test_id', value: testId }, 'Unique test ID: ' + displayName, 0);
    const paths = [];
    for (let start = 0; start < scopeNodes.length; start++) {
      for (let end = start + 1; end <= Math.min(scopeNodes.length, start + 3); end++) paths.push(scopeNodes.slice(start, end));
    }
    paths.sort((left, right) => right.length - left.length);
    if (role && name) {
      for (const path of paths) {
        const scope = path.map(item => item.spec), labels = path.map(item => item.label);
        const parts = [...labels, humanRole(role) + ' named ' + name];
        add({ by: 'role', role, name, scope }, parts.join(' → '), 2 + (3 - path.length));
      }
      add({ by: 'role', role, name }, humanRole(role) + ' named ' + name, 6);
    }
    if (testId) for (const path of paths) add({ by: 'test_id', value: testId, scope: path.map(item => item.spec) }, [...path.map(item => item.label), 'Test ID: ' + displayName].join(' → '), 1 + (3 - path.length));
    const placeholder = clean(element.getAttribute('placeholder'));
    if (placeholder) {
      for (const path of paths) { const parts = path.map(item => item.label); parts.push('Placeholder: ' + placeholder); add({ by: 'placeholder', value: placeholder, scope: path.map(item => item.spec) }, parts.join(' → '), 7); }
      add({ by: 'placeholder', value: placeholder }, 'Placeholder: ' + placeholder, 8);
    }
    ranked.sort((left, right) => left.rank - right.rank);
    const candidates = ranked.slice(0, 3).map(({ target, description, verified }) => ({ target, description, verified }));
    return { ...(candidates[0] ? { target: candidates[0].target } : {}), ...(candidates.length ? { candidates } : {}), label: label || 'Unlabeled control', ambiguous: candidates.length === 0 };
  };
  const emit = data => { if (!state.active || state.suppressed || state.events.length >= 300) { if (state.active && !state.suppressed) state.overflow = true; return; } const event={ ...data, at: Date.now() }; state.events.push(event); try { __RECORDER_BINDING__(JSON.stringify(event)); } catch {} };
  const interactive = element => element?.closest('button,a,input,select,textarea,[role="button"],[role="link"],[role="option"],[role="menuitem"],[role="tab"]');
  document.addEventListener('click', event => { if (!event.isTrusted) return; const element = interactive(event.composedPath().find(item => item instanceof Element)); if (!element || !visible(element)) return; const role = roleOf(element), tag = element.tagName.toLowerCase(); if (['textbox','searchbox'].includes(role) || tag === 'textarea' || tag === 'input' && !['button','submit','checkbox','radio'].includes((element.getAttribute('type') || 'text').toLowerCase())) return; const ref = targetOf(element); state.lastGesture = Date.now(); emit({ kind: 'click', ...(ref.target ? { target: ref.target } : {}), ...(ref.candidates ? { candidates: ref.candidates } : {}), label: ref.label, ambiguous: ref.ambiguous }); }, true);
  document.addEventListener('focusin', event => { const element = event.target; if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) || !visible(element)) return; const type = element instanceof HTMLInputElement ? (element.getAttribute('type') || 'text').toLowerCase() : 'textarea'; if (!['text','search','textarea'].includes(type) || secret.test(nameOf(element) || '') || element.isContentEditable || element.getAttribute('autocomplete')?.toLowerCase().includes('password')) return; state.filled.delete(element); }, true);
  document.addEventListener('input', event => { if (!event.isTrusted) return; const element = event.target; if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) || !visible(element) || state.filled.has(element)) return; const type = element instanceof HTMLInputElement ? (element.getAttribute('type') || 'text').toLowerCase() : 'textarea'; if (!['text','search','textarea'].includes(type)) return; const ref = targetOf(element),label=clean(ref.label); if (!label || secret.test(label)) return; state.filled.add(element); state.lastGesture = Date.now(); emit({ kind: 'fill_placeholder', ...(ref.target ? { target: ref.target } : {}), ...(ref.candidates ? { candidates: ref.candidates } : {}), label, ambiguous: ref.ambiguous }); }, true);
  document.addEventListener('change', event => { if (!event.isTrusted) return; const element = event.target; if (!(element instanceof HTMLSelectElement) || !visible(element)) return; const ref = targetOf(element), option = element.selectedOptions[0], choice = clean(option?.innerText), rawValue = option?.getAttribute('value'), duplicateValue = rawValue !== null && Array.from(element.options).filter(item => item.getAttribute('value') === rawValue).length !== 1, choiceValue = rawValue !== null && !duplicateValue ? stable(rawValue) : ''; if (!choice) return; state.lastGesture = Date.now(); emit({ kind: 'select', ...(ref.target ? { target: ref.target } : {}), ...(ref.candidates ? { candidates: ref.candidates } : {}), label: clean(ref.label), choice, ...(choiceValue ? { choice_value: choiceValue } : {}), ambiguous: ref.ambiguous || !choiceValue }); }, true);
  document.addEventListener('keydown', event => { if (!event.isTrusted || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || !['Enter','Tab','Escape','ArrowDown','ArrowUp','Home','End'].includes(event.key)) return; const element = event.target; if (element instanceof Element && (element.isContentEditable || element.closest('[contenteditable="true"]') || element instanceof HTMLInputElement && ['password','file','hidden'].includes((element.getAttribute('type')||'text').toLowerCase()) || secret.test(nameOf(element)||''))) return; const ref = element instanceof Element ? targetOf(element) : { target: undefined, label: '' }; state.lastGesture = Date.now(); const key = event.key; emit({ kind: 'press', ...(ref.target ? { target: ref.target } : {}), ...(ref.candidates ? { candidates: ref.candidates } : {}), label: ref.label, key, ambiguous: ref.ambiguous }); }, true);
  Object.defineProperty(globalThis, key, { value: { start(){ state.active = true; }, pause(){ state.active = false; }, suppress(value){ state.suppressed = value ? state.suppressed + 1 : Math.max(0, state.suppressed - 1); }, drain(){ const events = state.events.splice(0); const overflow = state.overflow; state.overflow = false; return { events, overflow }; }, stop(){ state.active = false; state.events.length = 0; } }, configurable: false });
})();`;

export function safeObservedRoute(rawUrl: string, expectedOrigin: string): string | undefined {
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
  private readonly contextIds = new Set<number>();
  private readonly trustedContextIds = new Set<number>();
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
    if (event.context.name !== RECORDER_WORLD || !event.context.auxData?.frameId) return;
    this.contextIds.add(event.context.id);
    this.trustedContextIds.add(event.context.id);
    while (this.trustedContextIds.size > 40) this.trustedContextIds.delete(this.trustedContextIds.values().next().value!);
    void this.initializeContext(event.context.id).catch(() => {});
  };
  private readonly onContextDestroyed = (event: { executionContextId: number }) => { this.contextIds.delete(event.executionContextId); this.trustedContextIds.delete(event.executionContextId); };
  private readonly onContextsCleared = () => { this.contextIds.clear(); this.trustedContextIds.clear(); };
  private readonly onBinding = (event: { name: string; payload: string; executionContextId: number }) => {
    if (this.closed || event.name !== this.bindingName || !this.trustedContextIds.has(event.executionContextId) || typeof event.payload !== 'string' || event.payload.length > 4096) return;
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
      const safeLocator = (raw: unknown): import('../workflow/contract.js').WorkflowLocatorTarget | undefined => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
        const value = raw as Record<string, unknown>, by = value.by;
        if (by !== 'role' && by !== 'label' && by !== 'placeholder' && by !== 'test_id') return;
        if (value.scope !== undefined && (!Array.isArray(value.scope) || value.scope.length > 3)) return;
        const scopeRaw = Array.isArray(value.scope) ? value.scope : [], scope: NonNullable<import('../workflow/contract.js').WorkflowLocatorTarget['scope']> = [];
        for (const entry of scopeRaw) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
          const item = entry as Record<string, unknown>, role = typeof item.role === 'string' ? item.role : '', name = typeof item.name === 'string' ? item.name : '', scopeValue = typeof item.value === 'string' ? item.value : '';
          if (item.by === 'role' && /^[a-z][a-z0-9_-]{0,39}$/.test(role) && name.length > 0 && name.length <= 60 && isCleanLocatorText(name)) scope.push({ by: 'role', role, name });
          else if (item.by === 'test_id' && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(scopeValue) && isCleanLocatorText(scopeValue)) scope.push({ by: 'test_id', value: scopeValue });
          else return;
        }
        let frame: import('../workflow/contract.js').WorkflowLocatorTarget['frame'];
        if (value.frame !== undefined) {
          if (!value.frame || typeof value.frame !== 'object' || Array.isArray(value.frame)) return;
          const rawFrame = value.frame as Record<string, unknown>, route = typeof rawFrame.route === 'string' ? rawFrame.route : '', frameName = typeof rawFrame.name === 'string' ? rawFrame.name : '';
          if (!/^\/(?!\/)[A-Za-z0-9/._~:-]{1,180}$/.test(route) || rawFrame.name !== undefined && (!/^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(frameName) || !isCleanLocatorText(frameName))) return;
          frame = { route, ...(frameName ? { name: frameName } : {}) };
        }
        const common = { ...(scope.length ? { scope } : {}), ...(frame ? { frame } : {}) };
        if (by === 'role') {
          const role = typeof value.role === 'string' ? value.role : '', name = typeof value.name === 'string' ? value.name : '';
          if (!/^[a-z][a-z0-9_-]{0,39}$/.test(role) || !isCleanLocatorText(name)) return;
          return { by, role, name, ...common };
        }
        const locatorValue = typeof value.value === 'string' ? value.value : '';
        if (!isCleanLocatorText(locatorValue) || by === 'test_id' && !/^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(locatorValue)) return;
        return { by, value: locatorValue, ...common };
      };
      const safeDescription = (raw: unknown) => typeof raw === 'string' && raw.length <= 200 && !/(?:username|user.?name|email|password|passcode|secret|token|credential|authorization|api.?key|private.?key|phone|address|account.?number|card|cvv|ssn)/i.test(raw) && !/(?:\b[^\s@]+@[^\s@]+\.[^\s@]+\b|\b[A-Fa-f0-9]{32,}\b|\b[A-Za-z0-9_-]{32,}\b|\b\d{5,}\b)/.test(raw) ? raw : undefined;
      item.target = safeLocator(target);
      if (Array.isArray(value.candidates)) {
        const candidates = value.candidates.slice(0, 3).flatMap((candidate: unknown) => {
          if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return [];
          const entry = candidate as Record<string, unknown>, candidateTarget = safeLocator(entry.target), description = safeDescription(entry.description);
          return entry.verified === true && candidateTarget && description ? [{ target: candidateTarget, description, verified: true as const }] : [];
        });
        if (candidates.length) item.candidates = candidates;
        if (candidates.length) item.target = candidates[0]!.target;
        else item.target = undefined;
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
      cdp.on('Runtime.executionContextDestroyed', capture.onContextDestroyed);
      cdp.on('Runtime.executionContextsCleared', capture.onContextsCleared);
      cdp.on('Runtime.bindingCalled', capture.onBinding);
      await cdp.send('Runtime.enable'); await cdp.send('Page.enable');
      await cdp.send('Runtime.addBinding', { name: capture.bindingName, executionContextName: RECORDER_WORLD });
      const installed = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: capture.source, worldName: RECORDER_WORLD }) as { identifier?: string };
      capture.scriptId = installed.identifier;
      const tree = await cdp.send('Page.getFrameTree') as { frameTree: { frame: { id: string; url: string }; childFrames?: any[] } };
      const initializeFrame = async (frame: { frame: { id: string; url: string }; childFrames?: any[] }) => {
        try {
          if (new URL(frame.frame.url).origin === url.origin) {
            const context = await cdp.send('Page.createIsolatedWorld', { frameId: frame.frame.id, worldName: RECORDER_WORLD, grantUniveralAccess: false }) as { executionContextId: number };
            capture.contextIds.add(context.executionContextId); capture.trustedContextIds.add(context.executionContextId);
            await capture.initializeContext(context.executionContextId);
          }
        } catch {}
        for (const child of frame.childFrames ?? []) await initializeFrame(child);
      };
      await initializeFrame(tree.frameTree);
      return capture;
    } catch (error) { await capture.close(); throw error; }
  }
  private async initializeContext(contextId: number): Promise<void> {
    if (this.closed) return;
    await this.cdp.send('Runtime.evaluate', { expression: this.source, contextId, returnByValue: true, awaitPromise: false });
    await this.cdp.send('Runtime.evaluate', { expression: `globalThis.__umbStudioOperatorCapture?.${this.active ? 'start' : 'pause'}()`, contextId, returnByValue: true, awaitPromise: false }).catch(() => {});
    if (this.suppressionDepth) await this.cdp.send('Runtime.evaluate', { expression: 'globalThis.__umbStudioOperatorCapture?.suppress(true)', contextId, returnByValue: true });
  }
  private async setRecordingEnabled(enabled: boolean): Promise<void> {
    if (this.closed) return;
    await Promise.all([...this.contextIds].map(contextId => this.cdp.send('Runtime.evaluate', { expression: `globalThis.__umbStudioOperatorCapture?.${enabled ? 'start' : 'pause'}()`, contextId, returnByValue: true, awaitPromise: false }).catch(() => {})));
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
    await Promise.all([...this.contextIds].map(contextId => this.cdp.send('Runtime.evaluate', { expression: 'globalThis.__umbStudioOperatorCapture?.suppress(true)', contextId, returnByValue: true }).catch(() => {})));
    try { return await operation(); }
    finally { this.suppressionDepth = Math.max(0, this.suppressionDepth - 1); await Promise.all([...this.contextIds].map(contextId => this.cdp.send('Runtime.evaluate', { expression: 'globalThis.__umbStudioOperatorCapture?.suppress(false)', contextId, returnByValue: true }).catch(() => {}))); }
  }
  async close(): Promise<void> {
    if (this.closed) return; this.closed = true; this.active = false;
    await Promise.all([...this.contextIds].map(contextId => this.cdp.send('Runtime.evaluate', { expression: 'globalThis.__umbStudioOperatorCapture?.stop()', contextId, returnByValue: true }).catch(() => {})));
    this.page.off('framenavigated', this.onNavigation);
    this.cdp.off('Runtime.executionContextCreated', this.onContext);
    this.cdp.off('Runtime.executionContextDestroyed', this.onContextDestroyed);
    this.cdp.off('Runtime.executionContextsCleared', this.onContextsCleared);
    this.cdp.off('Runtime.bindingCalled', this.onBinding);
    if (this.scriptId) try { await this.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: this.scriptId }); } catch {}
    await this.cdp.detach().catch(() => {});
  }
}
