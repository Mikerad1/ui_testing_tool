import type { Frame, Locator } from 'playwright';

export type SnapshotMode = 'compact' | 'detailed' | 'raw';

export type SnapshotState = {
  visible?: boolean;
  enabled?: boolean;
  editable?: boolean;
  required?: boolean;
  checked?: boolean;
  selected?: boolean;
  expanded?: boolean;
  focused?: boolean;
  invalid?: boolean;
};

export type SnapshotValidation = {
  required?: boolean;
  type?: string;
  format?: string;
  min?: string;
  max?: string;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  step?: string;
  message?: string;
};

export type SnapshotElement = {
  umbId: string;
  selector: string;
  type: string;
  content?: string;
  accessibleName?: string;
  role?: string;
  parentId?: string;
  context?: Array<{ kind: string; id: string; name?: string }>;
  label?: string;
  value?: string;
  placeholder?: string;
  inputType?: string;
  state?: SnapshotState;
  actions?: string[];
  validation?: SnapshotValidation;
  attributes?: Record<string, string>;
  frameId?: string;
};

export type SnapshotFilters = {
  interactive_only?: boolean;
  types?: string[];
  parent_id?: string;
  text?: string;
  visible_only?: boolean;
};

export type ExtractedSnapshotElement = SnapshotElement & {
  _index: number;
  _frame: Frame;
  _identityKey: string;
  _cssSelector: string;
  _testId?: string;
  _elementId?: string;
  _name?: string;
  _placeholder?: string;
};

export const SNAPSHOT_DOM_SELECTOR = 'body *';

/** Extract meaningful DOM elements in one browser round trip. Page data is treated as untrusted text. */
export async function extractFrameSnapshot(frame: Frame, options: {
  frameId: string;
  frameEpoch: number;
  identityKey: string;
  redactSelectors: string[];
}): Promise<{ elements: ExtractedSnapshotElement[]; mutationVersion: number; sensitiveValues: string[] }> {
  const extracted = await frame.locator(SNAPSHOT_DOM_SELECTOR).evaluateAll((nodes, opts) => {
    // tsx/esbuild may preserve nested function names with a __name helper. Playwright
    // serializes this callback into the page, where the module-level helper is absent.
    const previousNameHelper = Object.getOwnPropertyDescriptor(window, '__name');
    const installNameHelper = typeof (window as any).__name !== 'function';
    if (installNameHelper) Object.defineProperty(window, '__name', { value: [function(target: (...args: any[]) => any) { return target; }][0], configurable: true });
    try {
    const win = window as any;
    const symbol = Symbol.for(opts.identityKey);
    let state = win[symbol] as { epoch: number; document: Document; next: number; ids: WeakMap<Element, string>; version: number; observer?: MutationObserver } | undefined;
    if (!state || state.document !== document) {
      state = { epoch: opts.frameEpoch, document, next: 1, ids: new WeakMap<Element, string>(), version: 0 };
      Object.defineProperty(win, symbol, { value: state, configurable: true, enumerable: false });
    }
    if (!state.observer) state.observer = new MutationObserver(() => { state!.version++; });
    state.observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    // Mutations inside a shadow root do not bubble to the document observer.
    for (const node of nodes) {
      const element = node as HTMLElement;
      if (element.shadowRoot) state.observer.observe(element.shadowRoot, { subtree: true, childList: true, attributes: true, characterData: true });
    }
    const idFor = (element: Element) => {
      let id = state!.ids.get(element);
      if (!id) { id = `${opts.frameId}-v${opts.frameEpoch}-e${state!.next++}`; state!.ids.set(element, id); }
      return id;
    };
    const normalize = (value: string | null | undefined) => (value ?? '').replace(/\s+/g, ' ').trim();
    const directText = (element: Element) => normalize([...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent ?? '').join(' '));
    const semanticType = (element: HTMLElement) => {
      const tag = element.tagName.toLowerCase();
      const role = element.getAttribute('role')?.toLowerCase();
      const roleTypes: Record<string, string> = { button: 'button', link: 'link', textbox: 'input', searchbox: 'input', checkbox: 'input', radio: 'input', switch: 'input', slider: 'input', spinbutton: 'input', combobox: 'select', heading: 'heading', row: 'row', cell: 'cell', columnheader: 'columnheader', rowheader: 'rowheader', table: 'table', form: 'form', dialog: 'dialog', alert: 'alert', navigation: 'navigation', list: 'list', listitem: 'listitem', tab: 'tab', menuitem: 'menuitem' };
      if (role && roleTypes[role]) return roleTypes[role]!;
      if (tag === 'a' && element.hasAttribute('href')) return 'link';
      if (tag === 'input') return 'input';
      if (tag === 'textarea') return 'input';
      if (tag === 'select') return 'select';
      const tags: Record<string, string> = { button: 'button', label: 'label', form: 'form', fieldset: 'form', legend: 'label', table: 'table', tr: 'row', td: 'cell', th: 'columnheader', dialog: 'dialog', nav: 'navigation', main: 'main', section: 'section', article: 'card', li: 'listitem', ul: 'list', ol: 'list', summary: 'button' };
      if (/^h[1-6]$/.test(tag)) return 'heading';
      return tags[tag] ?? tag;
    };
    const visible = (element: HTMLElement) => {
      const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const roleFor = (element: HTMLElement) => {
      const given = element.getAttribute('role');
      if (given) return given;
      const tag = element.tagName.toLowerCase();
      const inputType = (element as HTMLInputElement).type?.toLowerCase();
      const roles: Record<string, string> = { button: 'button', textarea: 'textbox', select: 'combobox', nav: 'navigation', main: 'main', form: 'form', table: 'table', tr: 'row', td: 'cell', th: 'columnheader', dialog: 'dialog', label: 'label' };
      if (tag === 'input') return ({ button: 'button', submit: 'button', reset: 'button', image: 'button', checkbox: 'checkbox', radio: 'radio', range: 'slider', search: 'searchbox', email: 'textbox', password: 'textbox', number: 'spinbutton', file: 'button', hidden: '' } as Record<string, string>)[inputType] ?? 'textbox';
      if (/^h[1-6]$/.test(tag)) return 'heading';
      return roles[tag] ?? undefined;
    };
    const accessibleName = (element: HTMLElement) => {
      const labelledBy = element.getAttribute('aria-labelledby');
      if (labelledBy) {
        const root = element.getRootNode() as Document | ShadowRoot;
        const text = labelledBy.split(/\s+/).map(id => root.getElementById?.(id)?.textContent ?? '').join(' ');
        if (normalize(text)) return normalize(text);
      }
      const aria = normalize(element.getAttribute('aria-label'));
      if (aria) return aria;
      const control = element as HTMLInputElement;
      if (control.labels?.length) {
        const labels = [...control.labels].map(label => normalize(label.textContent)).filter(Boolean).join(' ');
        if (labels) return labels;
      }
      const tag = element.tagName.toLowerCase();
      if (tag === 'img') return normalize(element.getAttribute('alt'));
      if (tag === 'input' && ['submit', 'button', 'reset'].includes(control.type)) return normalize(control.value || element.getAttribute('value'));
      const role = roleFor(element)?.toLowerCase() ?? '';
      if (['input', 'textarea', 'select'].includes(tag) || ['textbox', 'searchbox', 'spinbutton', 'combobox'].includes(role)) return normalize(element.getAttribute('placeholder') || element.getAttribute('title')).slice(0, 500);
      const textNamed = ['button', 'a', 'summary', 'label', 'tr', 'td', 'th', 'option'].includes(tag) || /^h[1-6]$/.test(tag) || ['button', 'link', 'heading', 'row', 'cell', 'columnheader', 'rowheader', 'listitem', 'menuitem', 'tab', 'alert', 'status'].includes(role);
      if (textNamed) return normalize(element.getAttribute('title') || element.textContent).slice(0, 500);
      if (tag === 'table') return normalize(element.getAttribute('title') || element.querySelector(':scope > caption')?.textContent).slice(0, 500);
      const authorNamed = ['dialog', 'navigation', 'main', 'form', 'table', 'region', 'group', 'search'].includes(role) || ['form', 'table', 'dialog', 'nav', 'main'].includes(tag);
      return authorNamed ? normalize(element.getAttribute('title')).slice(0, 500) : '';
    };
    const cssEscape = (value: string) => (window as any).CSS?.escape ? CSS.escape(value) : value.replace(/[^a-zA-Z0-9_-]/g, character => `\\${character}`);
    const cssPath = (element: HTMLElement) => {
      const parts: string[] = [];
      let current: Element | null = element;
      while (current && current !== document.body) {
        const html = current as HTMLElement, tag = html.tagName.toLowerCase();
        if (html.id) { parts.unshift(`#${cssEscape(html.id)}`); break; }
        const testId = html.getAttribute('data-testid');
        if (testId) { parts.unshift(`[data-testid="${testId.replace(/["\\]/g, '\\$&')}"]`); break; }
        const parent = html.parentElement;
        const siblings = parent ? [...parent.children].filter(child => child.tagName === html.tagName) : [];
        const ordinal = siblings.indexOf(html) + 1;
        parts.unshift(`${tag}:nth-of-type(${Math.max(1, ordinal)})`);
        const parentNode = html.parentNode;
        current = parentNode instanceof ShadowRoot ? parentNode.host : html.parentElement;
      }
      return `body ${parts.join(' ')}`;
    };
    const all = nodes.map((node, index) => ({ element: node as HTMLElement, index }));
    const meaningful = (element: HTMLElement) => {
      const tag = element.tagName.toLowerCase();
      const interactive = ['a', 'button', 'input', 'textarea', 'select', 'summary'].includes(tag) || element.isContentEditable || Boolean(element.getAttribute('role') && !['presentation', 'none'].includes(element.getAttribute('role')!.toLowerCase()));
      const semantic = /^h[1-6]$/.test(tag) || ['label', 'form', 'fieldset', 'legend', 'table', 'tr', 'td', 'th', 'dialog', 'nav', 'main', 'section', 'article', 'li', 'ul', 'ol'].includes(tag) || element.hasAttribute('aria-live') || ['alert', 'status', 'dialog', 'table', 'row', 'cell', 'heading', 'navigation', 'main', 'list', 'listitem'].includes(element.getAttribute('role')?.toLowerCase() ?? '') || Boolean(element.shadowRoot);
      const text = directText(element);
      return interactive || semantic || Boolean(text && !['script', 'style', 'svg', 'path', 'noscript'].includes(tag));
    };
    const chosen = all.filter(({ element }) => meaningful(element));
    const ids = new Map<Element, string>();
    for (const { element } of chosen) ids.set(element, idFor(element));
    const configuredFor = (element: Element, includeAncestors = true) => opts.redactSelectors.some(selector => {
      try {
        let current: Element | null = element;
        while (current) {
          if (current.matches(selector)) return true;
          if (!includeAncestors) break;
          if (current.parentElement) current = current.parentElement;
          else { const root = current.getRootNode(); current = root instanceof ShadowRoot ? root.host : null; }
        }
        return false;
      } catch { throw new Error(`Invalid browser.snapshot.redact_selectors CSS selector: ${selector}`); }
    });
    const ancestors = (element: Element) => {
      const result: Element[] = [];
      let parent: Node | null = element.parentNode;
      while (parent) {
        if (parent instanceof Element) { result.push(parent); parent = parent.parentNode; }
        else if (parent instanceof ShadowRoot) parent = parent.host;
        else break;
      }
      return result;
    };
    const attributes = (element: HTMLElement) => {
      const names = ['data-testid', 'name', 'type', 'href', 'aria-label', 'placeholder', 'title', 'alt', 'role'];
      return Object.fromEntries(names.flatMap(name => {
        const value = element.getAttribute(name);
        if (value === null) return [];
        if (name === 'href') { try { const url = new URL(value, location.href), sensitiveKey = /^(?:access[_-]?token|auth(?:orization)?(?:[_-]?token)?|code(?:[_-]?verifier)?|credential|id[_-]?token|jwt|(?:api|client|private|signing|shared)[_-]?(?:key|secret)|key|password|refresh[_-]?token|secret|session(?:[_-]?id)?|sid|state|token)$/i, keys: string[] = []; url.username = ''; url.password = ''; url.searchParams.forEach((_value, key) => keys.push(key)); for (const key of keys) if (sensitiveKey.test(key)) url.searchParams.set(key, '[redacted]'); if (url.hash.includes('=')) { const hash = url.hash.slice(1), queryIndex = hash.indexOf('?'), prefix = queryIndex >= 0 ? hash.slice(0, queryIndex + 1) : '', params = new URLSearchParams(queryIndex >= 0 ? hash.slice(queryIndex + 1) : hash), hashKeys: string[] = []; params.forEach((_value, key) => hashKeys.push(key)); for (const key of hashKeys) if (sensitiveKey.test(key)) params.set(key, '[redacted]'); url.hash = prefix + params.toString(); } return [[name, safeText(url.href).slice(0, 200)]]; } catch { return []; } }
        return [[name, safeText(value).slice(0, 200)]];
      }));
    };
    const sensitiveValues: string[] = [];
    const safeText = (value: string | null | undefined) => {
      let text = normalize(value);
      for (const sensitive of sensitiveValues) { const normalized = normalize(sensitive); if (normalized) text = text.split(normalized).join('[redacted]'); }
      return text.replace(/(https?:\/\/)[^/@\s]+@/gi, '$1[redacted]@').replace(/([?&#](?:access[_-]?token|auth(?:orization)?(?:[_-]?token)?|code(?:[_-]?verifier)?|credential|id[_-]?token|jwt|(?:api|client|private|signing|shared)[_-]?(?:key|secret)|key|password|refresh[_-]?token|secret|session(?:[_-]?id)?|sid|state|token)=)[^&#\s)\]}]+/gi, '$1[redacted]');
    };
    const collectSensitiveSubtree = (root: Element | ShadowRoot) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const parent = walker.currentNode.parentElement;
        if (parent?.closest('label,[role="label"]')) continue;
        const text = normalize(walker.currentNode.textContent);
        if (text) sensitiveValues.push(text);
      }
      const controls = root.querySelectorAll('input, textarea, select');
      for (const descendant of controls) { const value = 'value' in descendant ? String((descendant as HTMLInputElement).value ?? '') : ''; if (value) sensitiveValues.push(value); }
      if (root instanceof Element && (root as HTMLElement).shadowRoot) collectSensitiveSubtree((root as HTMLElement).shadowRoot!);
      for (const host of root.querySelectorAll('*')) if ((host as HTMLElement).shadowRoot) collectSensitiveSubtree((host as HTMLElement).shadowRoot!);
    };
    for (const node of nodes) {
      const element = node as HTMLElement;
      if (element.tagName.toLowerCase() === 'input' && ['password', 'hidden'].includes((element as HTMLInputElement).type.toLowerCase())) {
        const value = String((element as HTMLInputElement).value ?? '');
        if (value) sensitiveValues.push(value);
      }
      if (!configuredFor(element, false)) continue;
      collectSensitiveSubtree(element);
    }
    const records = chosen.map(({ element, index }) => {
      const tag = element.tagName.toLowerCase();
      const control = element as HTMLInputElement;
      const inputType = tag === 'input' ? (control.type || 'text').toLowerCase() : tag === 'textarea' ? 'textarea' : undefined;
      const configuredRedaction = configuredFor(element);
      const password = tag === 'input' && inputType === 'password';
      const hiddenInput = tag === 'input' && inputType === 'hidden';
      const rawValue = 'value' in element ? String((element as HTMLInputElement).value ?? '') : undefined;
      if ((password || hiddenInput || configuredRedaction) && rawValue) sensitiveValues.push(rawValue);
      const direct = safeText(directText(element));
      const contentText = configuredRedaction ? '' : direct.slice(0, 1000);
      const role = roleFor(element) || undefined;
      const name = configuredRedaction ? undefined : safeText(accessibleName(element)) || undefined;
      const content = name && contentText === name ? '' : contentText;
      const parent = ancestors(element).find(item => ids.has(item));
      const ancestorElements = ancestors(element);
      const context = ancestorElements.flatMap(item => {
        const contextRole = item.getAttribute('role')?.toLowerCase();
        const kind = item.shadowRoot ? 'shadow'
          : item.tagName.toLowerCase() === 'tr' || contextRole === 'row' ? 'row'
          : item.tagName.toLowerCase() === 'form' ? 'form'
            : item.tagName.toLowerCase() === 'dialog' || contextRole === 'dialog' ? 'dialog'
              : item.tagName.toLowerCase() === 'article' ? 'card'
                : contextRole === 'menu' || contextRole === 'menubar' ? 'menu'
                  : ['section', 'nav', 'main'].includes(item.tagName.toLowerCase()) ? item.tagName.toLowerCase() : '';
        const id = ids.get(item);
        if (!kind || !id) return [];
        const candidateName = safeText(accessibleName(item as HTMLElement) || directText(item)).slice(0, 120);
        const contextName = configuredFor(item) || sensitiveValues.some(value => value.length > 0 && candidateName.includes(value)) ? '' : candidateName;
        return [{ kind, id, ...(contextName ? { name: contextName } : {}) }];
      }).slice(0, 5);
      const headingContainer = ancestorElements.find(item => ['section', 'article', 'main', 'nav'].includes(item.tagName.toLowerCase()));
      const heading = headingContainer?.querySelector(':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6');
      const headingId = heading ? ids.get(heading) : undefined;
      if (heading && headingId && !context.some(item => item.id === headingId)) {
        const headingName = safeText(accessibleName(heading as HTMLElement));
        context.push({ kind: 'heading', id: headingId, ...(headingName ? { name: headingName } : {}) });
      }
      const disabled = element.matches(':disabled') || element.getAttribute('aria-disabled') === 'true';
      const editable = (element.isContentEditable || ['input', 'textarea', 'select'].includes(tag)) && !disabled && element.getAttribute('aria-readonly') !== 'true' && (!(tag === 'input' || tag === 'textarea') || !control.readOnly);
      const state: Record<string, boolean> = { visible: visible(element) };
      if (['button', 'a', 'input', 'textarea', 'select', 'summary'].includes(tag) || element.isContentEditable || ['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'textbox', 'searchbox', 'combobox'].includes(role?.toLowerCase() ?? '')) state.enabled = !disabled;
      if (['input', 'textarea', 'select'].includes(tag) || element.isContentEditable || ['textbox', 'searchbox', 'spinbutton'].includes(role?.toLowerCase() ?? '')) state.editable = Boolean(editable);
      if ('required' in element) state.required = Boolean((element as HTMLInputElement).required);
      else if (element.hasAttribute('aria-required')) state.required = element.getAttribute('aria-required') === 'true';
      if (tag === 'input' && ['checkbox', 'radio'].includes(inputType ?? '')) state.checked = Boolean(control.checked);
      else if (element.hasAttribute('aria-checked')) state.checked = element.getAttribute('aria-checked') === 'true';
      if (tag === 'option') state.selected = Boolean((element as HTMLOptionElement).selected);
      else if (element.hasAttribute('aria-selected')) state.selected = element.getAttribute('aria-selected') === 'true';
      if (element.hasAttribute('aria-expanded')) state.expanded = element.getAttribute('aria-expanded') === 'true';
      const root = element.getRootNode() as Document | ShadowRoot;
      if ((root instanceof ShadowRoot ? root.activeElement : document.activeElement) === element) state.focused = true;
      const ariaInvalid = element.getAttribute('aria-invalid');
      const invalid = ariaInvalid !== null && ariaInvalid !== 'false' || ('validity' in element && !(element as HTMLInputElement).validity.valid);
      if ('validity' in element || ariaInvalid !== null) state.invalid = invalid;
      const validation: Record<string, string | number | boolean> = {};
      if ('required' in element && (element as HTMLInputElement).required || element.getAttribute('aria-required') === 'true') validation.required = true;
      if (tag === 'input' && inputType) validation.type = inputType;
      if (tag === 'input' && inputType === 'email') validation.format = 'email';
      for (const [property, key] of [['min', 'min'], ['max', 'max'], ['minLength', 'minLength'], ['maxLength', 'maxLength'], ['pattern', 'pattern'], ['step', 'step']] as const) {
        const value = (element as any)[property];
        if (value !== undefined && value !== null && value !== '' && value !== -1) validation[key] = value;
      }
      if (invalid && !configuredRedaction) {
        const errorIds = [element.getAttribute('aria-errormessage'), element.getAttribute('aria-describedby')].filter(Boolean).join(' ').split(/\s+/).filter(Boolean);
        const appMessage = errorIds.map(id => (element.getRootNode() as Document | ShadowRoot).getElementById?.(id)?.textContent ?? '').map(normalize).filter(Boolean).join(' ');
        const message = appMessage || ('validationMessage' in element ? (element as HTMLInputElement).validationMessage : '');
        if (message) validation.message = safeText(message).slice(0, 300);
      }
      const stableAttrs = attributes(element);
      return {
        index,
        umbId: ids.get(element)!,
        tag,
        type: semanticType(element),
        role,
        content,
        accessibleName: name,
        parentId: parent ? ids.get(parent) : undefined,
        context: context.length ? context : undefined,
        label: ['input', 'textarea', 'select'].includes(tag) && control.labels?.length ? safeText([...control.labels].map(label => label.textContent).filter(Boolean).join(' ')).slice(0, 200) || undefined : undefined,
        value: rawValue !== undefined && !password && !hiddenInput && !configuredRedaction ? safeText(rawValue).slice(0, 500) : undefined,
        placeholder: safeText(element.getAttribute('placeholder')) || undefined,
        inputType,
        state,
        contentEditable: element.isContentEditable,
        actions: [],
        validation: Object.keys(validation).length ? validation : undefined,
        attributes: stableAttrs,
        testId: element.getAttribute('data-testid') || undefined,
        id: element.id || undefined,
        name: element.getAttribute('name') || undefined,
        cssSelector: cssPath(element),
        sensitive: password || hiddenInput || configuredRedaction,
        frameId: opts.frameId,
      };
    });
    return { records, mutationVersion: state.version, sensitiveValues };
    } finally {
      if (installNameHelper) {
        if (previousNameHelper) Object.defineProperty(window, '__name', previousNameHelper);
        else delete (window as any).__name;
      }
    }
  }, options);

  const entries: ExtractedSnapshotElement[] = [];
  for (const item of extracted.records) {
    const actions = inferSnapshotActions({ tag: item.tag, role: item.role, inputType: item.inputType, enabled: item.state?.enabled, editable: item.state?.editable, contentEditable: item.contentEditable });
    entries.push({
      umbId: item.umbId,
      selector: '',
      type: item.type,
      ...(item.content ? { content: item.content } : {}),
      ...(item.accessibleName ? { accessibleName: item.accessibleName } : {}),
      ...(item.role ? { role: item.role } : {}),
      ...(item.parentId ? { parentId: item.parentId } : {}),
      ...(item.context ? { context: item.context } : {}),
      ...(item.label ? { label: item.label } : {}),
      ...(item.value !== undefined ? { value: item.value } : {}),
      ...(item.placeholder ? { placeholder: item.placeholder } : {}),
      ...(item.inputType ? { inputType: item.inputType } : {}),
      ...(Object.keys(item.state ?? {}).length ? { state: item.state } : {}),
      ...(actions.length ? { actions } : {}),
      ...(item.validation ? { validation: item.validation as SnapshotValidation } : {}),
      ...(Object.keys(item.attributes ?? {}).length ? { attributes: item.attributes } : {}),
      frameId: item.frameId,
      _index: item.index,
      _frame: frame,
      _identityKey: options.identityKey,
      _cssSelector: item.cssSelector,
      ...(item.testId ? { _testId: item.testId } : {}),
      ...(item.id ? { _elementId: item.id } : {}),
      ...(item.name ? { _name: item.name } : {}),
      ...(item.placeholder ? { _placeholder: item.placeholder } : {}),
    });
  }
  return { elements: entries, mutationVersion: extracted.mutationVersion, sensitiveValues: extracted.sensitiveValues };
}
export async function reliableSnapshotSelector(frame: Frame, item: ExtractedSnapshotElement): Promise<string> {
  const candidates: Array<{ selector: string; locator: Locator }> = [];
  if (item._testId) candidates.push({ selector: `getByTestId(${JSON.stringify(item._testId)})`, locator: frame.getByTestId(item._testId) });
  if (item._elementId) { const css = `[id=${JSON.stringify(item._elementId)}]`; candidates.push({ selector: `locator(${JSON.stringify(css)})`, locator: frame.locator(css) }); }
  if (item.role) candidates.push({ selector: `getByRole(${JSON.stringify(item.role)}, { name: ${JSON.stringify(item.accessibleName ?? '')}, exact: true })`, locator: frame.getByRole(item.role as any, { name: item.accessibleName ?? '', exact: true }) });
  if (item.label) candidates.push({ selector: `getByLabel(${JSON.stringify(item.label)}, { exact: true })`, locator: frame.getByLabel(item.label, { exact: true }) });
  if (item._name) { const css = `[name=${JSON.stringify(item._name)}]`; candidates.push({ selector: `locator(${JSON.stringify(css)})`, locator: frame.locator(css) }); }
  if (item._placeholder) candidates.push({ selector: `getByPlaceholder(${JSON.stringify(item._placeholder)}, { exact: true })`, locator: frame.getByPlaceholder(item._placeholder, { exact: true }) });
  candidates.push({ selector: `locator(${JSON.stringify(item._cssSelector)})`, locator: frame.locator(item._cssSelector) });
  for (const candidate of candidates) {
    try { if (await candidate.locator.count() === 1) return candidate.selector; } catch { /* Try the next stable selector form. */ }
  }
  return `locator(${JSON.stringify(item._cssSelector)})`;
}

const SECRET_QUERY_KEYS = /^(?:access[_-]?token|auth(?:orization)?(?:[_-]?token)?|code(?:[_-]?verifier)?|credential|id[_-]?token|jwt|(?:api|client|private|signing|shared)[_-]?(?:key|secret)|key|password|refresh[_-]?token|secret|session(?:[_-]?id)?|sid|state|token)$/i;

export function sanitizeSnapshotUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = '';
    url.password = '';
    const queryKeys: string[] = [];
    url.searchParams.forEach((_value, key) => queryKeys.push(key));
    for (const key of queryKeys) {
      if (SECRET_QUERY_KEYS.test(key)) url.searchParams.set(key, '[redacted]');
    }
    if (url.hash.startsWith('#') && url.hash.includes('=')) {
      const hash = url.hash.slice(1), queryIndex = hash.indexOf('?'), prefix = queryIndex >= 0 ? hash.slice(0, queryIndex + 1) : '', paramText = queryIndex >= 0 ? hash.slice(queryIndex + 1) : hash;
      const params = new URLSearchParams(paramText), hashKeys: string[] = [];
      params.forEach((_value, key) => hashKeys.push(key));
      for (const key of hashKeys) if (SECRET_QUERY_KEYS.test(key)) params.set(key, '[redacted]');
      url.hash = prefix + params.toString();
    }
    return url.href;
  } catch {
    return raw.slice(0, 2048);
  }
}

export function inferSnapshotActions(input: {
  tag: string;
  role?: string;
  inputType?: string;
  enabled?: boolean;
  editable?: boolean;
  contentEditable?: boolean;
}): string[] {
  if (input.enabled === false) return [];
  const tag = input.tag.toLowerCase();
  const role = input.role?.toLowerCase() ?? '';
  const inputType = input.inputType?.toLowerCase() ?? '';
  const actions: string[] = [];
  const clickable = ['button', 'summary', 'textarea', 'select'].includes(tag) || tag === 'input' && inputType !== 'hidden' || input.contentEditable || ['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'textbox', 'searchbox', 'combobox'].includes(role);
  if (clickable) actions.push('click');
  const fillableInputTypes = ['', 'text', 'search', 'email', 'url', 'tel', 'password', 'number', 'date', 'datetime-local', 'month', 'time', 'week'];
  if ((tag === 'textarea' || tag === 'input' && fillableInputTypes.includes(inputType) || input.contentEditable) && input.editable !== false) actions.push('fill', 'type');
  if (tag === 'select' && input.editable !== false) actions.push('select');
  if (tag === 'input' && inputType === 'file') actions.push('upload');
  const keyboardable = ['button', 'summary', 'textarea', 'select'].includes(tag) || tag === 'input' && inputType !== 'hidden' || input.contentEditable || ['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'slider', 'spinbutton', 'switch', 'textbox', 'searchbox', 'combobox'].includes(role);
  if (keyboardable) actions.push('press');
  return [...new Set(actions)];
}

function isSnapshotInteractive(element: SnapshotElement): boolean {
  if (element.actions?.length) return true;
  if (element.inputType === 'hidden') return false;
  return ['button', 'link', 'input', 'select'].includes(element.type.toLowerCase()) || ['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'slider', 'spinbutton', 'switch', 'textbox', 'searchbox', 'combobox'].includes(element.role?.toLowerCase() ?? '');
}

export function filterSnapshotElements<T extends SnapshotElement>(elements: T[], filters: SnapshotFilters): T[] {
  const types = filters.types?.length ? new Set(filters.types.map(type => type.toLowerCase())) : undefined;
  const text = filters.text?.normalize('NFKC').toLocaleLowerCase();
  const descendants = new Set<string>();
  if (filters.parent_id) {
    descendants.add(filters.parent_id);
    let changed = true;
    while (changed) {
      changed = false;
      for (const element of elements) {
        if (!descendants.has(element.umbId) && ((element.parentId && descendants.has(element.parentId)) || element.context?.some(item => descendants.has(item.id)))) {
          descendants.add(element.umbId);
          changed = true;
        }
      }
    }
  }
  return elements.filter(element => {
    if (filters.interactive_only && !isSnapshotInteractive(element)) return false;
    if (types && !types.has(element.type.toLowerCase())) return false;
    if (filters.visible_only && element.state?.visible !== true) return false;
    if (filters.parent_id && !descendants.has(element.umbId)) return false;
    if (text) {
      const haystack = [element.content, element.accessibleName, element.label].filter(Boolean).join(' ').normalize('NFKC').toLocaleLowerCase();
      if (!haystack.includes(text)) return false;
    }
    return true;
  });
}

export function redactRawSnapshot(raw: string, sensitiveValues: string[] = []): string {
  let result = raw
    .replace(/(https?:\/\/)[^/@\s]+@/gi, '$1[redacted]@')
    .replace(/([?&#](?:access[_-]?token|auth(?:orization)?(?:[_-]?token)?|code(?:[_-]?verifier)?|credential|id[_-]?token|jwt|(?:api|client|private|signing|shared)[_-]?(?:key|secret)|key|password|refresh[_-]?token|secret|session(?:[_-]?id)?|sid|state|token)=)[^&#\s)\]}]+/gi, '$1[redacted]');
  for (const value of new Set(sensitiveValues.filter(value => value.length > 0))) {
    const htmlEscaped = value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const candidates = new Set([value, htmlEscaped, encodeURIComponent(value), JSON.stringify(value).slice(1, -1), value.replace(/\s+/g, ' ').trim()]);
    for (const candidate of candidates) if (candidate) result = result.split(candidate).join('[redacted]');
  }
  return result;
}

export function toSnapshotElement(raw: SnapshotElement, mode: SnapshotMode): SnapshotElement {
  const output: SnapshotElement = {
    umbId: raw.umbId,
    selector: raw.selector,
    type: raw.type,
    ...(raw.content ? { content: raw.content.slice(0, mode === 'compact' ? 120 : 500) } : {}),
    ...(raw.accessibleName ? { accessibleName: raw.accessibleName.slice(0, 200) } : {}),
    ...(raw.role ? { role: raw.role } : {}),
    ...(raw.parentId ? { parentId: raw.parentId } : {}),
    ...(raw.context?.length ? { context: raw.context } : {}),
    ...(raw.label ? { label: raw.label.slice(0, 200) } : {}),
    ...(raw.value !== undefined ? { value: raw.value.slice(0, 500) } : {}),
    ...(raw.placeholder ? { placeholder: raw.placeholder.slice(0, 200) } : {}),
    ...(raw.inputType ? { inputType: raw.inputType } : {}),
    ...(raw.state && Object.keys(raw.state).length ? { state: { ...raw.state } } : {}),
    ...(raw.actions?.length ? { actions: [...raw.actions] } : {}),
    ...(raw.frameId ? { frameId: raw.frameId } : {}),
  };
  if (mode === 'detailed' || mode === 'raw') {
    if (raw.validation && Object.keys(raw.validation).length) output.validation = { ...raw.validation };
    if (raw.attributes && Object.keys(raw.attributes).length) output.attributes = { ...raw.attributes };
  }
  return output;
}
