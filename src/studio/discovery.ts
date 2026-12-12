import { createHash } from 'node:crypto';
import type { SnapshotElement } from '../browser/snapshot.js';

export type DiscoveryLocator = { by: 'role' | 'label' | 'placeholder' | 'test_id' | 'text' | 'css'; role?: string; name?: string; value?: string; exact?: boolean };
export type RawChoice = { label: string; value?: string; match_target?: { by: 'test_id'; value: string }; selected: boolean; disabled: boolean };
export type RawChoiceGroup = { kind: 'select' | 'radio' | 'custom_select' | 'custom_radio'; label: string; locator?: DiscoveryLocator; member_ids?: string[]; options: RawChoice[]; complete: boolean; visible: boolean; enabled: boolean; unique: boolean };
export type DiscoveryControl = { id: string; label: string; type: string; role: string; locator: DiscoveryLocator; visible: boolean; enabled: boolean; locator_review_required?: boolean; hierarchy?: string[]; options?: Array<{ id: string; label: string; value?: string; match_target?: { by: 'test_id'; value: string }; locator: DiscoveryLocator; selected: boolean; disabled: boolean; locator_review_required?: boolean }>; options_complete?: boolean; note?: string };
export type DiscoveredScreen = { id: string; name: string; route: string; controls: DiscoveryControl[]; partial: boolean; truncated?: boolean; skipped: number; unsupported: number; revision: number };

const secretName = /(?:password|passcode|secret|token|credential|authorization|api.?key|private.?key)/i;
const highEntropy = /(?:\b[A-Fa-f0-9]{32,}\b|\b[A-Za-z0-9_-]{32,}\b)/;
const email = /\b[^\s@]+@[^\s@]+\.[^\s@]+\b/;
const uuid = /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i;

function digest(value: string): string { return createHash('sha256').update(value).digest('hex').slice(0, 12); }
function cleanText(value: unknown, limit = 160): string | undefined {
  if (typeof value !== 'string') return;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);
  if (!text || email.test(text) || highEntropy.test(text) || secretName.test(text)) return;
  return text;
}
function stableValue(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 80 || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/.test(value) || uuid.test(value) || secretName.test(value) || highEntropy.test(value)) return;
  return value;
}
function safeChoiceValue(value: unknown, label: string): string | undefined {
  const candidate=stableValue(value);
  if(!candidate)return;
  const words=(text:string)=>text.toLocaleLowerCase().replace(/[_-]+/g,' ').replace(/[^a-z0-9 ]/g,' ').split(/\s+/).filter(Boolean);
  const valueWords=words(candidate),labelWords=new Set(words(label));
  return valueWords.length&&valueWords.every(word=>labelWords.has(word))?candidate:undefined;
}
const knownRoute = new Set(['home','dashboard','login','reset','invoice','invoices','payment','payments','customer','customers','order','orders','settings','profile','reports','users','products','account','admin','create','new','edit','view','list','detail','search','form','overview','billing','supplier','suppliers','transaction','transactions','employees','employee','projects','project']);
const dynamicRouteParents = new Set(['account','accounts','customer','customers','employee','employees','invoice','invoices','order','orders','payment','payments','product','products','project','projects','supplier','suppliers','transaction','transactions','user','users']);
function routePath(rawUrl: string, exactPath: boolean): { route: string; generalized: boolean } {
  try {
    const url = new URL(rawUrl);
    if(url.pathname.startsWith('//'))return {route:'/:segment',generalized:true};
    if(exactPath && url.pathname.length<=240)return {route:url.pathname||'/',generalized:false};
    let generalized = false;
    let previous: string | undefined;
    const path = url.pathname.split('/').map(part => {
      const decoded = decodeURIComponent(part);
      if (!decoded) return '';
      const normalized=decoded.toLowerCase();
      if (previous&&dynamicRouteParents.has(previous)||!knownRoute.has(normalized)||decoded.length > 80 || /^\d+$/.test(decoded) || uuid.test(decoded) || email.test(decoded) || highEntropy.test(decoded)) { generalized = true; previous=undefined; return ':segment'; }
      previous=normalized;
      return decoded.replace(/[^A-Za-z0-9._~-]/g, '_');
    }).join('/');
    return { route: path.slice(0, 240) || '/', generalized };
  } catch { return { route: '/', generalized: true }; }
}
function locatorFor(element: SnapshotElement): DiscoveryLocator | undefined {
  const testId = element.selector.match(/^getByTestId\(("(?:[^"\\]|\\.)*")\)$/);
  if (testId) {
    try { const value = stableValue(JSON.parse(testId[1]!)); if (value) return { by: 'test_id', value }; } catch { /* fall through to manual mapping */ }
  }
  const scoped=element.selector.match(/^css(?:Review)?\(("(?:[^"\\]|\\.)*")\)$/);
  if(scoped)try{const value:unknown=JSON.parse(scoped[1]!);if(typeof value==='string'&&value.length<=500)return { by:'css',value };}catch{/* fall through */}
  const label = cleanText(element.accessibleName || element.label || element.content || element.placeholder);
  const role = cleanText(element.role, 40);
  if (role && label) return { by: 'role', role, name: label, exact: true };
  const fieldLabel = cleanText(element.label);
  if (fieldLabel) return { by: 'label', value: fieldLabel, exact: true };
  const placeholder = cleanText(element.placeholder);
  if (placeholder) return { by: 'placeholder', value: placeholder, exact: true };
  return;
}
function locatorWasSuggested(element: SnapshotElement, locator: DiscoveryLocator): boolean {
  if (locator.by === 'css') return element.selector.startsWith('css(');
  if (locator.by === 'test_id') return element.selector.startsWith('getByTestId(');
  if (locator.by === 'role') return element.selector.startsWith('getByRole(') && element.selector.includes(JSON.stringify(locator.name ?? ''));
  if (locator.by === 'label') return element.selector.startsWith('getByLabel(');
  if (locator.by === 'placeholder') return element.selector.startsWith('getByPlaceholder(');
  return false;
}
function locatorKey(locator: DiscoveryLocator): string { return JSON.stringify(locator); }

function safeOptions(group: RawChoiceGroup): { options: DiscoveryControl['options']; complete: boolean } {
  const used = new Map<string, number>(), options: NonNullable<DiscoveryControl['options']> = [];
  const labelCounts=new Map<string,number>();for(const option of group.options){const label=cleanText(option.label);if(label)labelCounts.set(label,(labelCounts.get(label)??0)+1);}
  let complete = group.complete;
  for (const option of group.options.slice(0, 80)) {
    const label = cleanText(option.label);
    if (!label) { complete = false; continue; }
    const value = safeChoiceValue(option.value,label),matchTarget=option.match_target&&/^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(option.match_target.value)&&!secretName.test(option.match_target.value)&&!highEntropy.test(option.match_target.value)?option.match_target:undefined, identity = value ?? matchTarget?.value ?? label;
    const duplicate = (used.get(identity) ?? 0) + 1; used.set(identity, duplicate);
    const id = `option_${digest(`${group.kind}|${identity}|${duplicate}`)}`;
    const ambiguous=(labelCounts.get(label)??0)>1;if(ambiguous)complete=false;
    options.push({ id, label, ...(value ? { value } : {}), ...(matchTarget?{match_target:matchTarget}:{}),locator: { by: 'role', role: group.kind.includes('radio') ? 'radio' : 'option', name: label, exact: true }, selected: option.selected === true, disabled: option.disabled === true,locator_review_required:ambiguous });
  }
  if (group.options.length > 80) complete = false;
  return { options, complete };
}

/** Turn an existing compact, value-redacted browser snapshot into a draft-safe observation. */
export function buildDiscoveredScreen(input: { url: string; revision: number; elements: SnapshotElement[]; choices?: RawChoiceGroup[]; truncated?: boolean; unsupported?: number; exactPath?: boolean }): DiscoveredScreen {
  const routeInfo = routePath(input.url,input.exactPath===true), route=routeInfo.route, screenId = `screen_${digest(route)}`;
  const choices = (input.choices ?? []).map(group => ({ group, label: cleanText(group.label), locator: group.locator }));
  const used = new Set<string>(), controls: DiscoveryControl[] = [];
  const unsupported=Number.isSafeInteger(input.unsupported)&&input.unsupported!>0?Math.min(input.unsupported!,250):0;
  let skipped = 0, partial = input.truncated === true||unsupported>0;
  for (const entry of choices) {
    const { group, label, locator } = entry;
    if (!label || !locator || !['select', 'radio', 'custom_select', 'custom_radio'].includes(group.kind)) { skipped++; partial = true; continue; }
    const safe = safeOptions(group); if (!safe.complete) partial = true;
    const type = group.kind.includes('radio') ? 'radio group' : group.kind.includes('select') ? 'dropdown' : 'choice group';
    const id = `control_${digest(`${type}|${locatorKey(locator)}`)}`;
    if (used.has(id)) { skipped++; partial = true; continue; }
    used.add(id);
    const notes = [!safe.complete ? 'Some choices are not available to inspect without opening the control manually.' : '', !group.unique ? 'This locator is ambiguous; review or map it before adding it to knowledge.' : ''].filter(Boolean);
    controls.push({ id, label, type, role: group.kind.includes('radio') ? locator.role ?? 'group' : 'combobox', locator, visible: group.visible, enabled: group.enabled, locator_review_required: !group.unique, options: safe.options, options_complete: safe.complete, ...(notes.length ? { note: notes.join(' ') } : {}) });
  }
  for (const element of input.elements) {
    if (element.type === 'input' && ['password', 'hidden', 'file'].includes((element.inputType ?? '').toLowerCase())) { skipped++; continue; }
    const label = cleanText(element.accessibleName || element.label || element.content || element.placeholder);
    if (!label) { skipped++; partial = true; continue; }
    const role = cleanText(element.role, 40) ?? cleanText(element.type, 40) ?? 'control';
    const locator = locatorFor(element);
    if (!locator) { skipped++; partial = true; continue; }
    const labelKey=label.toLocaleLowerCase();
    if ((element.type === 'select' || role.toLowerCase() === 'combobox') && choices.some(x => x.group.kind.includes('select') && x.label?.toLocaleLowerCase()===labelKey)) continue;
    if (role.toLowerCase() === 'radio' && choices.some(x => x.group.kind.includes('radio') && x.group.member_ids?.includes(element.umbId))) continue;
    const id = `control_${digest(`${element.type}|${locatorKey(locator)}`)}`;
    if (used.has(id)) { skipped++; partial = true; continue; }
    used.add(id);
    const suggested=locatorWasSuggested(element,locator);
    const hierarchy=(element as SnapshotElement & {discoveryPath?:string[]}).discoveryPath?.map(item=>cleanText(item,100)).filter((item): item is string=>Boolean(item));
    if(!suggested)partial=true;
    controls.push({ id, label, type: element.inputType && element.inputType !== 'text' ? element.inputType : element.type, role, locator, ...(hierarchy?.length?{hierarchy}:{}), visible: element.state?.visible === true, enabled: element.state?.enabled !== false, locator_review_required: !suggested, ...(!suggested ? {note:locator.by==='css'?'This locator depends on the current page structure. Review or map it before saving.':'Suggested locator may not be unique; review or map it before adding it to knowledge.'} : {}) });
  }
  if (skipped || routeInfo.generalized) partial = true;
  controls.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
  return { id: screenId, name: `Discovered screen · ${route}`, route, controls, partial, truncated:input.truncated===true, skipped, unsupported, revision: input.revision };
}

export function safeDiscoveryText(value: unknown): string | undefined { return cleanText(value, 160); }
