import type { CDPSession, Page } from 'playwright';
import type { WorkflowLocatorCandidate, WorkflowLocatorTarget } from '../workflow/contract.js';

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

const makeRecorderWorld = () => `umb.studio.operator.${Math.random().toString(36).slice(2)}`;
const unsafeLocatorText = /(?:password|passcode|secret|token|credential|authorization|api.?key|private.?key|username|user.?name|email|login|phone|address|card|cvv|ssn|account.?number)/i;
const unsafeLocatorValue = /(?:\b[^\s@]+@[^\s@]+\.[^\s@]+\b|\b[A-Fa-f0-9]{32,}\b|\b[A-Za-z0-9_-]{32,}\b|\b\d{5,}\b)/;
const isCleanLocatorText = (value: string): boolean => value.length > 0 && value.length <= 120 && value === value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim() && !unsafeLocatorText.test(value) && !unsafeLocatorValue.test(value);
// Generated CSS is limited to named IDs, fragments, and bounded non-positional tag/class paths.
export function isSafeRecordedCss(value: unknown, scoped=false): value is string {
  if(typeof value!=='string'||!isCleanLocatorText(value))return false;
  if(/^(?:#[A-Za-z][A-Za-z0-9_-]{0,59}|a\[href="#[A-Za-z][A-Za-z0-9_-]{0,59}"\]|\[aria-controls="[A-Za-z][A-Za-z0-9_-]{0,59}"\])$/.test(value)&&!/\d(?:[\x22\]]*)$/.test(value))return true;
  return value.split(' > ').length<=10&&(scoped||/[.#]/.test(value))&&/^(?:[a-z][a-z0-9-]{0,49}(?:[.#][A-Za-z][A-Za-z0-9_-]{0,39}){0,2})(?: > [a-z][a-z0-9-]{0,49}(?:[.#][A-Za-z][A-Za-z0-9_-]{0,39}){0,2})*$/.test(value)&&!/[.#][A-Za-z][A-Za-z0-9_-]*\d(?:[.# ]|$)/.test(value);
}
export function safeRecordedDirectPath(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.length > 0 && value.length <= 6 && value.every(part => typeof part === 'string' && /^[a-z][a-z0-9-]{0,49}$/.test(part) && isCleanLocatorText(part)) ? [...value] : undefined;
}
export function safeRecordedBranchPath(value:unknown):string[]|undefined { return Array.isArray(value)&&value.length>=1&&value.length<=10&&value.every(part=>typeof part==='string'&&/^[a-z][a-z0-9-]{0,49}$/.test(part)&&isCleanLocatorText(part))?[...value]:undefined; }
export type OperatorPickPreview={requestId:string;previewId:string;label:string;candidates:WorkflowLocatorCandidate[]};
export function safeOperatorLocatorTarget(raw:unknown):WorkflowLocatorTarget|undefined{
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return;
  const value=raw as Record<string,unknown>,by=value.by;if(by!=='role'&&by!=='label'&&by!=='placeholder'&&by!=='test_id'&&by!=='text'&&by!=='css')return;
  if(value.scope!==undefined&&(!Array.isArray(value.scope)||value.scope.length>3))return;
  const scope:NonNullable<WorkflowLocatorTarget['scope']>=[];
  for(const item of Array.isArray(value.scope)?value.scope:[]){
    if(!item||typeof item!=='object'||Array.isArray(item))return;
    const entry=item as Record<string,unknown>,entryValue=typeof entry.value==='string'?entry.value:'';
    if(entry.by==='role'&&typeof entry.role==='string'&&/^[a-z][a-z0-9_-]{0,39}$/.test(entry.role)&&typeof entry.name==='string'&&entry.name.length<=60&&isCleanLocatorText(entry.name))scope.push({by:'role',role:entry.role,name:entry.name});
    else if(entry.by==='branch_scope'&&(entry.anchor==='heading'||entry.anchor==='disclosure'||entry.anchor==='text')&&entryValue.length<=60&&isCleanLocatorText(entryValue)){const path=safeRecordedBranchPath(entry.path);if(!path)return;scope.push({by:'branch_scope',anchor:entry.anchor,value:entryValue,path});}
    else if((entry.by==='heading_parent'||entry.by==='disclosure_parent')&&entryValue.length<=60&&isCleanLocatorText(entryValue))scope.push({by:entry.by,value:entryValue});
    else if((entry.by==='test_id'||entry.by==='id')&&/^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(entryValue)&&isCleanLocatorText(entryValue))scope.push({by:entry.by,value:entryValue});
    else return;
  }
  let frame:WorkflowLocatorTarget['frame'];
  if(value.frame!==undefined){if(!value.frame||typeof value.frame!=='object'||Array.isArray(value.frame))return;const item=value.frame as Record<string,unknown>,route=typeof item.route==='string'?item.route:'',name=typeof item.name==='string'?item.name:'';if(!/^\/(?!\/)[A-Za-z0-9/._~:-]{0,179}$/.test(route)||item.name!==undefined&&(!/^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(name)||!isCleanLocatorText(name)))return;frame={route,...(name?{name}:{})};}
  const direct_path=safeRecordedDirectPath(value.direct_path);
  if(value.direct_path!==undefined&&(!direct_path||!scope.length||!['text','role'].includes(by)))return;
  const common={...(scope.length?{scope}:{}),...(frame?{frame}:{}),...(direct_path?{direct_path}:{})};
  if(by==='role'){const role=typeof value.role==='string'?value.role:'',name=typeof value.name==='string'?value.name:'';if(!/^[a-z][a-z0-9_-]{0,39}$/.test(role)||!isCleanLocatorText(name))return;return{by,role,name,...common};}
  const locatorValue=typeof value.value==='string'?value.value:'';if(!isCleanLocatorText(locatorValue)||by==='css'&&!isSafeRecordedCss(locatorValue,scope.length>0)||by==='test_id'&&!/^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(locatorValue))return;return{by,value:locatorValue,...common};
}
export function safeOperatorPickCandidates(raw:unknown):WorkflowLocatorCandidate[]{
  if(!Array.isArray(raw))return[];
  return raw.slice(0,12).flatMap(item=>{if(!item||typeof item!=='object'||Array.isArray(item))return[];const candidate=item as Record<string,unknown>,target=safeOperatorLocatorTarget(candidate.target),description=typeof candidate.description==='string'?candidate.description:'';return candidate.verified===true&&target&&description.length>0&&description.length<=120&&!unsafeLocatorText.test(description)&&!unsafeLocatorValue.test(description)?[{target,description,verified:true as const}]:[];}).slice(0,3);
}
const INIT = `(() => {
  if (location.origin !== __RECORDER_ORIGIN__) return;
  const unsafeLocatorText = __LOCATOR_UNSAFE_TEXT__;
  const unsafeLocatorValue = __LOCATOR_UNSAFE_VALUE__;
  const isCleanLocatorText = __LOCATOR_CLEAN_TEXT__;
  const isSafeRecordedCss = __LOCATOR_SAFE_CSS__;
  const safeRecordedDirectPath = __LOCATOR_DIRECT_PATH__;
  const safeRecordedBranchPath = __LOCATOR_BRANCH_PATH__;
  const safeOperatorLocatorTarget = __LOCATOR_TARGET__;
  const key = '__umbStudioOperatorCapture';
  if (globalThis[key]) return;
  const state = { active: false, suppressed: 0, events: [], overflow: false, filled: new WeakSet(), lastGesture: 0, lastPath: location.pathname, picker: null };
  const secret = /(?:password|passcode|secret|token|credential|authorization|api.?key|private.?key|username|user.?name|email|login|phone|address|card|cvv|ssn|account.?number)/i;
  const email = /\\b[^\\s@]+@[^\\s@]+\\.[^\\s@]+\\b/;
  const entropy = /(?:\\b[A-Fa-f0-9]{32,}\\b|\\b[A-Za-z0-9_-]{32,}\\b|\\b\\d{5,}\\b)/;
  const clean = value => { const text = String(value ?? '').replace(/[\\u0000-\\u001f\\u007f]/g, ' ').replace(/\\s+/g, ' ').trim().slice(0, 120); return !text || secret.test(text) || email.test(text) || entropy.test(text) ? '' : text; };
  const stable = value => { const text = String(value ?? ''); return /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(text) && !secret.test(text) && !entropy.test(text) ? text : ''; };
  const visible = element => { const rect = element.getBoundingClientRect(), style = getComputedStyle(element); return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && !element.closest('[hidden],[aria-hidden="true"]'); };
  const heading = element => /^h[1-6]$/i.test(element.tagName) || element.getAttribute('role') === 'heading';
  const customControl = element => !element.matches('input,textarea,select,[contenteditable]') && !element.querySelector('input,textarea,select,[contenteditable]') && (element.matches('[aria-expanded],[aria-controls],[tabindex]:not([tabindex="-1"])') || getComputedStyle(element).cursor === 'pointer');
  // Match semantic names without decorative arrows/icons marked aria-hidden.
  const accessibleText = element => {
    const parts=[]; let visited=0, length=0, overflow=false;
    const walk=node=>{
      if(++visited>600||length>500){overflow=true;return;}
      if(node.nodeType===Node.TEXT_NODE){const value=node.nodeValue||'';parts.push(value);length+=value.length;return;}
      if(!(node instanceof Element)||node.matches('script,style,noscript,template,[hidden],[aria-hidden="true"]'))return;
      const style=getComputedStyle(node);if(style.display==='none'||style.visibility==='hidden')return;
      for(const child of node.childNodes){walk(child);if(overflow)return;}
    };
    walk(element);
    return overflow?'':clean(parts.join(' '));
  };
  const nameOf = element => {
    const aria = element.getAttribute('aria-label'); if (aria) return clean(aria);
    const labelled = element.getAttribute('aria-labelledby');
    if (labelled) { const refs = labelled.split(/\\s+/).map(id => document.getElementById(id)).filter(ref => ref && visible(ref)); const value = clean(refs.map(ref => ref.innerText || '').join(' ')); if (value) return value; }
    const labels = 'labels' in element ? Array.from(element.labels || []).filter(label => visible(label)).map(label => label.innerText || '').join(' ') : '';
    if (labels) return clean(labels);
    const legend = element.closest('fieldset')?.querySelector(':scope > legend'); if (legend && visible(legend)) return clean(legend.innerText);
    const placeholder = element.getAttribute('placeholder'); if (placeholder) return clean(placeholder);
    if (heading(element) || customControl(element) || ['button','a'].includes(element.tagName.toLowerCase()) || ['button','link','option','menuitem','tab'].includes(element.getAttribute('role') || '')) return accessibleText(element);
    return clean(element.getAttribute('title'));
  };
  const roleOf = element => {
    const role = element.getAttribute('role'); if (role) return role.toLowerCase();
    const tag = element.tagName.toLowerCase(), type = tag === 'input' ? (element.getAttribute('type') || 'text').toLowerCase() : '';
    if (heading(element)) return 'heading';
    if (tag === 'a') return 'link'; if (tag === 'button' || ['button','submit'].includes(type)) return 'button'; if (tag === 'select') return 'combobox'; if (tag === 'textarea') return 'textbox';
    if (tag === 'input') return ({ checkbox: 'checkbox', radio: 'radio', search: 'searchbox' }[type] || 'textbox');
    if (tag === 'nav') return 'navigation'; if (tag === 'main') return 'main'; if (tag === 'aside') return 'complementary'; if (tag === 'dialog') return 'dialog';
    if (tag === 'tr') return 'row'; if (tag === 'li') return 'listitem'; if (tag === 'ul' || tag === 'ol') return 'list'; if (tag === 'table') return 'table';
    if (tag === 'section' && element.hasAttribute('aria-label')) return 'region'; if (tag === 'form' && element.hasAttribute('aria-label')) return 'form';
    return '';
  };
  const routeOf = raw => { try { const url = new URL(raw, location.origin); if (url.origin !== location.origin) return ''; return url.pathname.split('/').map(part => { let value; try { value = decodeURIComponent(part); } catch { return ':segment'; } return !value ? '' : /^\\d+$/.test(value) || /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(value) || /[A-Za-z0-9_-]{32,}/.test(value) || /[.@]/.test(value) || /(?:token|secret|password|auth|session|customer|account|order)/i.test(value) || value.length > 40 ? ':segment' : value.replace(/[^A-Za-z0-9._~-]/g, '_'); }).join('/').slice(0, 180) || '/'; } catch { return ''; } };
  const frameFor = () => {
    if (window.top === window) return { frame: undefined, unique: true };
    const route = routeOf(location.href); if (!route) return { frame: undefined, unique: false };
    const rawName = String(window.name || ''), frameName = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(rawName) && !secret.test(rawName) && !entropy.test(rawName) ? rawName : undefined;
    const frame = { route, ...(frameName ? { name: frameName } : {}) };
    const matches = [];
    const visit = current => { try { const currentRoute = routeOf(current.location.href); if (current!==window.top && currentRoute && currentRoute === route && (!frameName || current.name === frameName)) matches.push(current); for (let index = 0; index < current.frames.length; index++) visit(current.frames[index]); } catch {} };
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
  const allIn = (root, selector) => { try { const nodes = root.querySelectorAll(selector); return nodes.length <= 30000 ? Array.from(nodes) : []; } catch { return []; } };
  const textOf = element => { const raw=String(element.textContent ?? '').replace(/\\s+/g,' ').trim(); return raw.length<=120?clean(raw):''; };
  const disclosure = element => element.hasAttribute('aria-expanded') && roleOf(element) === 'button';
  const locatorMatches = (root, spec) => {
    if(spec.by==='branch_scope'){
      const selector=spec.anchor==='heading'?'h1,h2,h3,h4,h5,h6,[role="heading"]':'[aria-expanded]';
      const anchors=spec.anchor==='text'?locatorMatches(root,{by:'text',value:spec.value}):allIn(root,selector).filter(item=>visible(item)&&(spec.anchor==='heading'?heading(item):disclosure(item))&&nameOf(item)===spec.value);
      if(anchors.length!==1||!visible(anchors[0]))return [];
      let node=anchors[0];
      for(const tag of spec.path){node=node.parentElement;if(!node||node===root||node.tagName.toLowerCase()!==tag)return [];}
      return [node];
    }
    if (spec.by === 'disclosure_parent') return [...new Set(allIn(root,'[aria-expanded]').filter(item=>disclosure(item)&&visible(item)&&nameOf(item)===spec.value&&item.parentElement!==root).map(item=>item.parentElement))];
    if (spec.by === 'heading_parent') return [...new Set(allIn(root, 'h1,h2,h3,h4,h5,h6,[role="heading"]').filter(item => visible(item) && nameOf(item) === spec.value && item.parentElement !== root).map(item => item.parentElement))];
    if (spec.by === 'text') return allIn(root, '*').filter(item => !item.closest('script,style,noscript,template') && textOf(item) === spec.value && !Array.from(item.children).some(child => textOf(child) === spec.value));
    if (spec.by === 'css') return allIn(root, spec.value);
    if (spec.by === 'test_id') return allIn(root, '[data-testid]').filter(item => item.getAttribute('data-testid') === spec.value);
    if (spec.by === 'id') return allIn(root, '[id]').filter(item => item.id === spec.value);
    if (spec.by === 'role') return allIn(root, 'a,button,input,textarea,select,summary,nav,main,aside,dialog,section,form,tr,li,ul,ol,table,[role]').filter(item => visible(item) && roleOf(item) === spec.role && nameOf(item) === spec.name);
    if (spec.by === 'placeholder') return allIn(root, '[placeholder]').filter(item => item.getAttribute('placeholder') === spec.value);
    if (spec.by === 'label') return allIn(root, 'input,textarea,select,[role]').filter(item => nameOf(item) === spec.value && ('labels' in item || item.getAttribute('aria-label') || item.getAttribute('aria-labelledby')));
    return [];
  };
  const resolvesTo = (element, candidate) => {
    let root = document;
    for (const scope of candidate.scope || []) { const matches = locatorMatches(root, scope); if (matches.length !== 1) return false; root = matches[0]; }
    let matches = locatorMatches(root, candidate);
    if(candidate.direct_path){const structural=allIn(root,':scope > '+candidate.direct_path.join(' > '));matches=matches.filter(item=>structural.includes(item));}
    return matches.length === 1 && matches[0] === element;
  };
  const targetOf = element => {
    if (!element || !visible(element)) return { ambiguous: true };
    const role = roleOf(element), name = nameOf(element), frameResult = frameFor();
    const label = name || humanRole(role), scopeNodes = [];
    if (!frameResult.unique) return { label: label || 'Unlabeled control', ambiguous: true };
    for (let node = element.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
      const scopeRole = roleOf(node), scopeName = explicitScopeName(node), testId = stable(node.getAttribute('data-testid')), id = stable(node.getAttribute('id'));
      if (scopeRole && scopeName) scopeNodes.unshift({ node, spec: { by: 'role', role: scopeRole, name: scopeName }, label: scopeName });
      else if (testId) scopeNodes.unshift({ node, spec: { by: 'test_id', value: testId }, label: humanRole(scopeRole) + ' area' });
      else if (id) scopeNodes.unshift({ node, spec: { by: 'id', value: id }, label: scopeName || clean(node.getAttribute('title')) || id.replace(/[-_]+/g, ' ') });
      else {
        const headings = Array.from(node.children).filter(child => heading(child) && visible(child));
        const title = headings.length === 1 ? nameOf(headings[0]) : '';
        if (title && title.length <= 60) scopeNodes.unshift({node,spec:{by:'heading_parent',value:title},label:title});
        else {
          const disclosures=Array.from(node.children).filter(child=>child!==element && disclosure(child) && visible(child));
          const title=disclosures.length===1?nameOf(disclosures[0]):'';
          if(title&&title.length<=60)scopeNodes.unshift({node,spec:{by:'disclosure_parent',value:title},label:title});
        }
        // A drawer header can sit in a wrapper beside, rather than above, the content branch.
        // Anchor the common section by a unique semantic title and bounded upward tag path.
        if(!scopeNodes.some(item=>item.node===node)){
          const targetBranch=Array.from(node.children).find(child=>child===element||child.contains(element));
          const anchors=allIn(node,'h1,h2,h3,h4,h5,h6,[role="heading"],[aria-expanded]').filter(item=>{
            if(!visible(item)||!(heading(item)||disclosure(item)))return false;
            const branch=Array.from(node.children).find(child=>child===item||child.contains(item));
            return branch&&branch!==targetBranch;
          });
          if(anchors.length===1){
            const anchor=anchors[0],title=nameOf(anchor),path=[];
            let parent=anchor.parentElement;
            while(parent&&path.length<4){
              const tag=parent.tagName.toLowerCase();
              if(!/^[a-z][a-z0-9-]{0,49}$/.test(tag)||!clean(tag))break;
              path.push(tag);if(parent===node)break;parent=parent.parentElement;
            }
            if(parent===node&&path.length>=2&&title&&title.length<=60){
              scopeNodes.unshift({node,spec:{by:'branch_scope',anchor:heading(anchor)?'heading':'disclosure',value:title,path},label:title});
            }
          }
        }
      }
      if (scopeNodes.length >= 4) break;
    }
    const ranked = [], frame = frameResult.frame;
    const add = (spec, description, rank) => {
      const target = safeOperatorLocatorTarget({ ...spec, ...(frame ? { frame } : {}) });
      if (!target || !description || description.length>120 || clean(description)!==description || !resolvesTo(element, target)) return;
      const signature = JSON.stringify(target); if (ranked.some(item => item.signature === signature)) return;
      ranked.push({ target, description: String(description).slice(0, 200), verified: true, rank, signature });
    };
    const displayName = clean(name || '') || humanRole(role) + ' control';
    const testId = stable(element.getAttribute('data-testid'));
    if (testId) add({ by: 'test_id', value: testId }, 'Unique test ID: ' + displayName, 0);
    // Named stable attributes distinguish repeated labels even without a semantic ancestor.
    // Avoid numeric suffixes often used by generated component IDs.
    const stableNamed = value => { const id=stable(value); return id && id.length<=60 && !/\\d$/.test(id) ? id : ''; };
    const id = stableNamed(element.id);
    if (id && name) add({by:'css',value:'#'+id},'Named element ID: '+displayName,5);
    const controlled=stableNamed(element.getAttribute('aria-controls'));
    if(controlled&&name)add({by:'css',value:'[aria-controls="'+controlled+'"]'},'Disclosure target: '+controlled.replace(/[-_]+/g,' '),5);
    const href = element.tagName.toLowerCase() === 'a' ? element.getAttribute('href') || '' : '';
    const fragment = href.startsWith('#') ? stableNamed(href.slice(1)) : '';
    if (fragment && name) add({by:'css',value:'a[href="#'+fragment+'"]'},'Link destination: '+fragment.replace(/[-_]+/g,' '),5);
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
    // Only offer text if it resolves to the actual interacted element, not a similarly named child.
    const text = textOf(element);
    if (text && text === name && (role === 'button' || role === 'link' || customControl(element))) {
      for (const path of paths) add({by:'text',value:text,scope:path.map(item=>item.spec)},[...path.map(item=>item.label),'Text: '+text].join(' → '),7);
      add({by:'text',value:text},'Text: '+text,9);
    }
    const placeholder = clean(element.getAttribute('placeholder'));
    if (placeholder) {
      for (const path of paths) { const parts = path.map(item => item.label); parts.push('Placeholder: ' + placeholder); add({ by: 'placeholder', value: placeholder, scope: path.map(item => item.spec) }, parts.join(' → '), 7); }
      add({ by: 'placeholder', value: placeholder }, 'Placeholder: ' + placeholder, 8);
    }
    // Relative tag paths are a last resort for controls directly under different
    // levels of the same named drawer. Keep the exact semantic name as a guard.
    if (ranked.length < 3 && name) for (const path of paths) {
      const anchor=path[path.length-1].node, direct_path=[];
      let node=element;
      for (; node && node!==anchor && direct_path.length<6;node=node.parentElement) {
        const tag=node.tagName.toLowerCase();
        if(!/^[a-z][a-z0-9-]{0,49}$/.test(tag)||!clean(tag)){break;}
        direct_path.unshift(tag);
      }
      if(node!==anchor||!direct_path.length)continue;
      const spec=role?{by:'role',role,name}:text&&text===name?{by:'text',value:text}:null;
      if(spec)add({...spec,scope:path.map(item=>item.spec),direct_path},[...path.map(item=>item.label),'Exact structural path to '+displayName].join(' → '),20+(3-path.length));
    }
    // General fallback: a group may have no heading role, or several unrelated labels.
    // Try independently identifiable sibling labels, not just one semantic heading.
    if(ranked.length<3 && name){
      const anchorSpecs=[], targetSpec=role?{by:'role',role,name}:text&&text===name?{by:'text',value:text}:null;
      let ancestor=element.parentElement;
      for(let depth=0;ancestor&&ancestor!==document.body&&depth<10;depth++,ancestor=ancestor.parentElement){
        const targetBranch=Array.from(ancestor.children).find(child=>child===element||child.contains(element));
        if(!targetBranch)continue;
        for(const branch of ancestor.children){
          if(branch===targetBranch||!visible(branch))continue;
          const leaves=[branch,...allIn(branch,'h1,h2,h3,h4,h5,h6,span,label,div,p,summary,[role],[aria-expanded]')].filter(item=>visible(item));
          for(const anchor of leaves.slice(0,80)){
            const title=textOf(anchor);if(!title||title===name||title.length>60||Array.from(anchor.children).some(child=>textOf(child)===title))continue;
            const path=[];let parent=anchor.parentElement;
            while(parent&&path.length<10){const tag=parent.tagName.toLowerCase();if(!/^[a-z][a-z0-9-]{0,49}$/.test(tag)||!clean(tag))break;path.push(tag);if(parent===ancestor)break;parent=parent.parentElement;}
            if(parent!==ancestor||!path.length)continue;
            const spec={by:'branch_scope',anchor:'text',value:title,path};
            if(!anchorSpecs.some(item=>JSON.stringify(item)===JSON.stringify(spec)))anchorSpecs.push(spec);
            if(targetSpec)add({...targetSpec,scope:[spec]},title+' → '+displayName,13+depth);
            if(anchorSpecs.length>=40||ranked.length>=3)break;
          }
          if(anchorSpecs.length>=40||ranked.length>=3)break;
        }
        if(anchorSpecs.length>=40||ranked.length>=3)break;
      }
      // Exact structural CSS paths use stable names/classes, never child indices or text values.
      const stableClass=value=>{const token=stable(value);return token&&token.length<=40&&!/\\d$/.test(token)&&!/(?:^|[-_])(?:active|selected|open|closed|focused|disabled|hover|expanded|collapsed|umb)(?:$|[-_])/i.test(token)?token:'';};
      const segmentFor=node=>{
        const tag=node.tagName.toLowerCase();if(!/^[a-z][a-z0-9-]{0,49}$/.test(tag)||!clean(tag))return [];
        const id=stableClass(node.id),classes=Array.from(node.classList).map(stableClass).filter(Boolean).sort().slice(0,4);
        return [...(id?[tag+'#'+id]:[]),...classes.map(cls=>tag+'.'+cls),...(classes.length>1?[tag+'.'+classes[0]+'.'+classes[1]]:[]),tag];
      };
      const segments=[];let node=element;
      for(let level=0;node&&node!==document.body&&level<10;node=node.parentElement,level++){
        const options=segmentFor(node);if(!options.length)break;segments.unshift(options);
        for(const part of options){
          const combinations=[ [part,...segments.slice(1).map(parts=>parts.at(-1))], [part,...segments.slice(1).map(parts=>parts[0])] ];
          for(const path of combinations){
            const selector=path.join(' > ');
            if(selector.length<=120&&/[.#]/.test(selector))add({by:'css',value:selector},'Exact structural match: '+displayName,24+level);
            for(const spec of anchorSpecs.slice(0,12)) if(selector.length<=120)add({by:'css',value:selector,scope:[spec]},spec.value+' → '+displayName+' (structure)',26+level);
          }
        }
        if(ranked.length>=3)break;
      }
    }
    ranked.sort((left, right) => left.rank - right.rank);
    const candidates = ranked.slice(0, 3).map(({ target, description, verified }) => ({ target, description, verified }));
    return { ...(candidates[0] ? { target: candidates[0].target } : {}), ...(candidates.length ? { candidates } : {}), label: label || 'Unlabeled control', ambiguous: candidates.length === 0 };
  };
  const emit = data => { if (!state.active || state.suppressed || state.events.length >= 300) { if (state.active && !state.suppressed) state.overflow = true; return; } const event={ ...data, at: Date.now() }; state.events.push(event); try { __RECORDER_BINDING__(JSON.stringify(event)); } catch {} };
  const interactive = element => {
    const explicit = element?.closest('button,a,input,select,textarea,summary,[role="button"],[role="link"],[role="option"],[role="menuitem"],[role="tab"],[aria-expanded],[aria-controls],[tabindex]:not([tabindex="-1"])');
    if (explicit) return explicit;
    // Pointer cursors inherit into icons and labels. Pick the boundary of the pointer region.
    for (let node = element; node && node !== document.body && node !== document.documentElement; node = node.parentElement) if (getComputedStyle(node).cursor === 'pointer' && (!node.parentElement || getComputedStyle(node.parentElement).cursor !== 'pointer')) return node;
    return null;
  };
  const clearPickOverlay = () => { state.picker?.overlay?.remove(); state.picker.overlay = undefined; state.picker.element = undefined; state.picker.current = undefined; };
  const showPickOverlay = (element, description, verified) => {
    clearPickOverlay(); if (!element || !state.picker) return;
    const rect = element.getBoundingClientRect(); if (rect.width <= 0 || rect.height <= 0) return;
    const overlay = document.createElement('div'); overlay.setAttribute('data-umb-locator-pick', state.picker.id);
    overlay.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;box-sizing:border-box;left:' + Math.max(0, rect.left) + 'px;top:' + Math.max(0, rect.top) + 'px;width:' + Math.min(rect.width, innerWidth) + 'px;height:' + Math.min(rect.height, innerHeight) + 'px;border:2px solid ' + (verified ? '#6429b5' : '#9a6700') + ';border-radius:4px;background:' + (verified ? 'rgba(100,41,181,.08)' : 'rgba(154,103,0,.08)');
    const label = document.createElement('span'); label.textContent = verified ? 'Verified target: ' + description : 'No unique locator for this control';
    label.style.cssText = 'position:absolute;left:0;top:0;max-width:min(420px,80vw);transform:translateY(-100%);padding:5px 8px;border-radius:4px;background:' + (verified ? '#6429b5' : '#805600') + ';color:white;font:600 12px/1.35 system-ui,sans-serif;white-space:normal;box-shadow:0 2px 8px rgba(0,0,0,.2)';
    overlay.append(label); (document.documentElement || document.body).append(overlay); state.picker.overlay = overlay; state.picker.element = element;
  };
  const sendPickPreview = (element, ref) => {
    if (!state.picker) return;
    const candidates = Array.isArray(ref.candidates) ? ref.candidates.slice(0, 3) : [];
    const previewId = state.picker.id + '.' + (++state.picker.generation).toString(36) + '.' + Math.random().toString(36).slice(2, 10);
    showPickOverlay(element, candidates[0]?.description || '', candidates.length > 0);
    state.picker.current = { element, previewId, candidates, label: clean(ref.label) || 'Unlabeled control' };
    try { __RECORDER_BINDING__(JSON.stringify({ kind: 'pick_hover', request_id: state.picker.id, preview_id: previewId, label: state.picker.current.label, candidates })); } catch {}
  };
  const onPickPointerMove = event => {
    if (!state.picker) return;
    const element = interactive(event.composedPath().find(item => item instanceof Element));
    if (element === state.picker.element && state.picker.current?.candidates?.length) return;
    if (element === state.picker.element && Date.now()-(state.picker.lastChecked||0)<350)return;
    state.picker.lastChecked=Date.now();
    if (!element || !visible(element) || element instanceof HTMLInputElement && ['password','hidden','file'].includes((element.getAttribute('type') || 'text').toLowerCase())) {
      if (state.picker.current?.element) { clearPickOverlay(); sendPickPreview(undefined, { label: '', candidates: [] }); }
      return;
    }
    sendPickPreview(element, targetOf(element));
  };
  const onPickKeydown = event => {
    if (!state.picker || !event.isTrusted || event.key !== 'Escape' || event.ctrlKey || event.metaKey || event.altKey) return;
    const requestId = state.picker.id; event.preventDefault(); event.stopImmediatePropagation(); endPick(requestId);
    try { __RECORDER_BINDING__(JSON.stringify({ kind: 'pick_cancel', request_id: requestId })); } catch {}
  };
  const beginPick = requestId => {
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9-]{36}$/.test(requestId)) return false;
    state.active = false; state.picker = { id: requestId, generation: 0 }; document.addEventListener('pointermove', onPickPointerMove, true); document.addEventListener('keydown', onPickKeydown, true); return true;
  };
  const endPick = requestId => {
    if (!state.picker || state.picker.id !== requestId) return false;
    clearPickOverlay(); document.removeEventListener('pointermove', onPickPointerMove, true); document.removeEventListener('keydown', onPickKeydown, true); state.picker = null; return true;
  };
  const confirmPick = (requestId, previewId) => {
    const current = state.picker?.id === requestId ? state.picker.current : undefined;
    if (!current) return { preview_id: '', label: '', candidates: [] };
    if (previewId !== undefined && current.previewId !== previewId) return { preview_id: current.previewId, label: current.label, candidates: [] };
    if (!current.element || !current.element.isConnected) return { preview_id: current.previewId, label: current.label, candidates: [] };
    const ref = targetOf(current.element), candidates = Array.isArray(ref.candidates) ? ref.candidates.slice(0, 3) : [];
    return { preview_id: current.previewId, label: clean(ref.label) || 'Unlabeled control', candidates };
  };
  const previewPick = (requestId, previewId, targetJson) => {
    const current = state.picker?.id === requestId ? state.picker.current : undefined;
    if (!current || current.previewId !== previewId || !current.element || !current.element.isConnected) return false;
    const ref = targetOf(current.element), candidates = Array.isArray(ref.candidates) ? ref.candidates.slice(0, 3) : [];
    if (JSON.stringify(candidates) !== JSON.stringify(current.candidates)) return false;
    const candidate = candidates.find(item => JSON.stringify(item.target) === targetJson);
    if (!candidate) return false;
    showPickOverlay(current.element, candidate.description, true); state.picker.current = current;
    return true;
  };
  document.addEventListener('click', event => { if (!event.isTrusted) return; const element = interactive(event.composedPath().find(item => item instanceof Element)); if (!element || !visible(element)) return; const role = roleOf(element), tag = element.tagName.toLowerCase(); if (['textbox','searchbox'].includes(role) || tag === 'textarea' || tag === 'input' && !['button','submit','checkbox','radio'].includes((element.getAttribute('type') || 'text').toLowerCase())) return; const ref = targetOf(element); state.lastGesture = Date.now(); emit({ kind: 'click', ...(ref.target ? { target: ref.target } : {}), ...(ref.candidates ? { candidates: ref.candidates } : {}), label: ref.label, ambiguous: ref.ambiguous }); }, true);
  document.addEventListener('focusin', event => { const element = event.target; if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) || !visible(element)) return; const type = element instanceof HTMLInputElement ? (element.getAttribute('type') || 'text').toLowerCase() : 'textarea'; if (!['text','search','textarea'].includes(type) || secret.test(nameOf(element) || '') || element.isContentEditable || element.getAttribute('autocomplete')?.toLowerCase().includes('password')) return; state.filled.delete(element); }, true);
  document.addEventListener('input', event => { if (!event.isTrusted) return; const element = event.target; if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) || !visible(element) || state.filled.has(element)) return; const type = element instanceof HTMLInputElement ? (element.getAttribute('type') || 'text').toLowerCase() : 'textarea'; if (!['text','search','textarea'].includes(type)) return; const ref = targetOf(element),label=clean(ref.label); if (!label || secret.test(label)) return; state.filled.add(element); state.lastGesture = Date.now(); emit({ kind: 'fill_placeholder', ...(ref.target ? { target: ref.target } : {}), ...(ref.candidates ? { candidates: ref.candidates } : {}), label, ambiguous: ref.ambiguous }); }, true);
  document.addEventListener('change', event => { if (!event.isTrusted) return; const element = event.target; if (!(element instanceof HTMLSelectElement) || !visible(element)) return; const ref = targetOf(element), option = element.selectedOptions[0], choice = clean(option?.innerText), rawValue = option?.getAttribute('value'), duplicateValue = rawValue !== null && Array.from(element.options).filter(item => item.getAttribute('value') === rawValue).length !== 1, choiceValue = rawValue !== null && !duplicateValue ? stable(rawValue) : ''; if (!choice) return; state.lastGesture = Date.now(); emit({ kind: 'select', ...(ref.target ? { target: ref.target } : {}), ...(ref.candidates ? { candidates: ref.candidates } : {}), label: clean(ref.label), choice, ...(choiceValue ? { choice_value: choiceValue } : {}), ambiguous: ref.ambiguous || !choiceValue }); }, true);
  document.addEventListener('keydown', event => { if (!event.isTrusted || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || !['Enter','Tab','Escape','ArrowDown','ArrowUp','Home','End'].includes(event.key)) return; const element = event.target; if (element instanceof Element && (element.isContentEditable || element.closest('[contenteditable="true"]') || element instanceof HTMLInputElement && ['password','file','hidden'].includes((element.getAttribute('type')||'text').toLowerCase()) || secret.test(nameOf(element)||''))) return; const ref = element instanceof Element ? targetOf(element) : { target: undefined, label: '' }; state.lastGesture = Date.now(); const key = event.key; emit({ kind: 'press', ...(ref.target ? { target: ref.target } : {}), ...(ref.candidates ? { candidates: ref.candidates } : {}), label: ref.label, key, ambiguous: ref.ambiguous }); }, true);
  Object.defineProperty(globalThis, key, { value: { start(){ state.active = true; }, pause(){ state.active = false; }, beginPick, endPick, confirmPick, previewPick, suppress(value){ state.suppressed = value ? state.suppressed + 1 : Math.max(0, state.suppressed - 1); }, drain(){ const events = state.events.splice(0); const overflow = state.overflow; state.overflow = false; return { events, overflow }; }, stop(){ state.active = false; state.events.length = 0; if(state.picker)endPick(state.picker.id); } }, configurable: false });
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
  private active: boolean;
  private closed = false;
  private scriptId?: string;
  private suppressionDepth = 0;
  private readonly bindingName = `__umb_capture_${Math.random().toString(36).slice(2)}`;
  private readonly worldName = makeRecorderWorld();
  private events: RecordedBrowserAction[] = [];
  private overflow = false;
  private lastNavigationGestureAt = 0;
  private lastObservedRoute: string;
  private picker?:{requestId:string;contextId?:number;preview?:OperatorPickPreview;onPreview:(preview:OperatorPickPreview)=>void;onCancelled:(message:string)=>void};
  private readonly onNavigation = (frame: import('playwright').Frame): void => {
    if (this.closed || frame !== this.page.mainFrame() || this.page.isClosed()) return;
    const route = safeObservedRoute(this.page.url(), this.origin);
    if(this.picker){if(!route||route!==this.lastObservedRoute){const requestId=this.picker.requestId;void this.cancelLocatorPick(requestId,'The page changed while choosing a target. Return to the recorded page and try again.');}return;}
    if(!this.active||Date.now() - this.lastNavigationGestureAt > 5000 || this.events.length >= 300) return;
    if (!route || route === this.lastObservedRoute) return;
    this.lastObservedRoute = route;
    this.events.push({ kind: 'navigate', route, label: 'Observed route after recent operator gesture', at: Date.now() });
  };
  private readonly source: string;
  private readonly onContext = (event: { context: { id: number; name?: string; auxData?: { frameId?: string } } }) => {
    if (event.context.name !== this.worldName || !event.context.auxData?.frameId) return;
    this.contextIds.add(event.context.id);
    this.trustedContextIds.add(event.context.id);
    while (this.trustedContextIds.size > 40) this.trustedContextIds.delete(this.trustedContextIds.values().next().value!);
    void this.initializeContext(event.context.id).catch(() => {});
  };
  private readonly onContextDestroyed = (event: { executionContextId: number }) => { this.contextIds.delete(event.executionContextId); this.trustedContextIds.delete(event.executionContextId); if(this.picker?.contextId===event.executionContextId){this.picker.contextId=undefined;this.picker.preview=undefined;} };
  private readonly onContextsCleared = () => { this.contextIds.clear(); this.trustedContextIds.clear(); if(this.picker){this.picker.contextId=undefined;this.picker.preview=undefined;} };
  private readonly onBinding = (event: { name: string; payload: string; executionContextId: number }) => {
    if (this.closed || event.name !== this.bindingName || !this.trustedContextIds.has(event.executionContextId) || typeof event.payload !== 'string' || event.payload.length > 16384) return;
    try {
      const value = JSON.parse(event.payload) as Record<string, unknown>;
      if(value.kind==='pick_hover'){
        const requestId=typeof value.request_id==='string'?value.request_id:'',previewId=typeof value.preview_id==='string'?value.preview_id:'';if(!this.picker||this.picker.requestId!==requestId||!new RegExp('^'+requestId+'\\.[A-Za-z0-9]+\\.[A-Za-z0-9]{1,16}$').test(previewId))return;
        const candidates=safeOperatorPickCandidates(value.candidates),label=typeof value.label==='string'&&isCleanLocatorText(value.label)?value.label:'Unlabeled control',preview:OperatorPickPreview={requestId,previewId,label,candidates};
        this.picker.contextId=event.executionContextId;this.picker.preview=preview;this.picker.onPreview(preview);return;
      }
      if(value.kind==='pick_cancel'){
        const requestId=typeof value.request_id==='string'?value.request_id:'';if(!this.picker||this.picker.requestId!==requestId)return;const current=this.picker;this.picker=undefined;current.onCancelled('Target picking was cancelled.');return;
      }
      if (!value || typeof value !== 'object' || Array.isArray(value) || !['click','fill_placeholder','select','press','navigate'].includes(String(value.kind))) return;
      const item: RecordedBrowserAction = { kind: value.kind as RecordedBrowserAction['kind'], at: typeof value.at === 'number' && Number.isFinite(value.at) ? value.at : Date.now() };
      if (typeof value.label === 'string' && value.label.length <= 120) item.label = value.label;
      if (typeof value.choice === 'string' && value.choice.length <= 120) item.choice = value.choice;
      if (typeof value.choice_value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(value.choice_value) && !/(?:password|passcode|secret|token|credential|authorization|api.?key|private.?key|username|user.?name|email|login|phone|address|card|cvv|ssn|account.?number)/i.test(value.choice_value) && !/(?:[A-Fa-f0-9]{32,}|[A-Za-z0-9_-]{32,}|\d{5,})/.test(value.choice_value)) item.choice_value = value.choice_value;
      if (item.kind === 'navigate' && typeof value.route === 'string' && /^\/(?!\/)[A-Za-z0-9/._~:-]{0,180}$/.test(value.route)) item.route = value.route;
      if (typeof value.key === 'string' && ['Enter','Tab','Escape','ArrowDown','ArrowUp','Home','End'].includes(value.key)) item.key = value.key as NonNullable<RecordedBrowserAction['key']>;
      item.ambiguous = value.ambiguous === true;
      const target = value.target as Record<string, unknown> | undefined;
      item.target=safeOperatorLocatorTarget(target);
      if(Array.isArray(value.candidates)){
        const candidates=safeOperatorPickCandidates(value.candidates);
        item.candidates=candidates.length?candidates:undefined;
        item.target=candidates[0]?.target;
      }
      if (item.kind === 'navigate' && !item.route || item.kind === 'press' && !item.key) return;
      if (item.kind !== 'navigate' && !item.target) item.ambiguous = true;
      if (this.events.length >= 300) { this.overflow = true; return; }
      this.events.push(item);
      if (item.kind === 'click' || item.kind === 'press' && item.key === 'Enter') this.lastNavigationGestureAt = Date.now();
    } catch { /* Invalid isolated-world metadata is ignored. */ }
  };

  private constructor(private readonly page: Page, readonly tabId: string, readonly origin: string, cdp: CDPSession, captureEvents=true) { this.cdp = cdp; this.active=captureEvents; this.lastObservedRoute = safeObservedRoute(page.url(), origin) ?? '/'; this.source = INIT
    .replace('__RECORDER_ORIGIN__',JSON.stringify(origin))
    .replace('__LOCATOR_UNSAFE_TEXT__',()=>unsafeLocatorText.toString())
    .replace('__LOCATOR_UNSAFE_VALUE__',()=>unsafeLocatorValue.toString())
    .replace('__LOCATOR_CLEAN_TEXT__',()=>isCleanLocatorText.toString())
    .replace('__LOCATOR_SAFE_CSS__',()=>isSafeRecordedCss.toString())
    .replace('__LOCATOR_DIRECT_PATH__',()=>safeRecordedDirectPath.toString())
    .replace('__LOCATOR_BRANCH_PATH__',()=>safeRecordedBranchPath.toString())
    .replace('__LOCATOR_TARGET__',()=>safeOperatorLocatorTarget.toString())
    .replaceAll('__RECORDER_BINDING__', `globalThis[${JSON.stringify(this.bindingName)}]`); }
  static async attach(page: Page, tabId: string, allowedOrigins: Set<string>, captureEvents=true): Promise<OperatorCapture> {
    if (page.isClosed()) throw new Error('The selected browser tab is closed.');
    const url = new URL(page.url());
    if (!allowedOrigins.has(url.origin) || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Operator recording is only allowed on an authorized project origin.');
    const cdp = await page.context().newCDPSession(page);
    const capture = new OperatorCapture(page, tabId, url.origin, cdp, captureEvents);
    try {
      page.on('framenavigated', capture.onNavigation);
      cdp.on('Runtime.executionContextCreated', capture.onContext);
      cdp.on('Runtime.executionContextDestroyed', capture.onContextDestroyed);
      cdp.on('Runtime.executionContextsCleared', capture.onContextsCleared);
      cdp.on('Runtime.bindingCalled', capture.onBinding);
      await cdp.send('Runtime.enable'); await cdp.send('Page.enable');
      await cdp.send('Runtime.addBinding', { name: capture.bindingName, executionContextName: capture.worldName });
      const installed = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: capture.source, worldName: capture.worldName }) as { identifier?: string };
      capture.scriptId = installed.identifier;
      const tree = await cdp.send('Page.getFrameTree') as { frameTree: { frame: { id: string; url: string }; childFrames?: any[] } };
      const initializeFrame = async (frame: { frame: { id: string; url: string }; childFrames?: any[] }) => {
        try {
          if (new URL(frame.frame.url).origin === url.origin) {
            const context = await cdp.send('Page.createIsolatedWorld', { frameId: frame.frame.id, worldName: capture.worldName, grantUniveralAccess: false }) as { executionContextId: number };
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
    if(this.picker)await this.cdp.send('Runtime.evaluate',{expression:`globalThis.__umbStudioOperatorCapture?.beginPick(${JSON.stringify(this.picker.requestId)})`,contextId,returnByValue:true,awaitPromise:false}).catch(()=>{});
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
  async beginLocatorPick(requestId:string,onPreview:(preview:OperatorPickPreview)=>void,onCancelled:(message:string)=>void):Promise<void>{
    if(this.closed||this.active||this.picker||!this.contextIds.size)throw new Error('The selected browser is already recording or cannot start locator recovery.');
    this.picker={requestId,onPreview,onCancelled};
    const results=await Promise.all([...this.contextIds].map(contextId=>this.cdp.send('Runtime.evaluate',{expression:`globalThis.__umbStudioOperatorCapture?.beginPick(${JSON.stringify(requestId)})`,contextId,returnByValue:true,awaitPromise:false}).catch(()=>undefined)));
    if(!results.some(result=>result?.result?.value===true)){this.picker=undefined;throw new Error('The selected browser page changed before locator recovery could start.');}
  }
  async confirmLocatorPick(requestId:string,previewId:string):Promise<OperatorPickPreview>{
    const picker=this.picker,shown=picker?.preview;if(!picker||picker.requestId!==requestId||!shown||shown.previewId!==previewId||picker.contextId===undefined||!this.trustedContextIds.has(picker.contextId))throw new Error('The highlighted control changed. Review the latest preview before accepting.');
    const result=await this.cdp.send('Runtime.evaluate',{expression:`globalThis.__umbStudioOperatorCapture?.confirmPick(${JSON.stringify(requestId)},${JSON.stringify(previewId)})`,contextId:picker.contextId,returnByValue:true,awaitPromise:false});
    const value=result.result?.value as {preview_id?:unknown;label?:unknown;candidates?:unknown}|undefined,candidates=safeOperatorPickCandidates(value?.candidates),label=typeof value?.label==='string'&&isCleanLocatorText(value.label)?value.label:'Unlabeled control',confirmedPreviewId=typeof value?.preview_id==='string'?value.preview_id:'';
    if(confirmedPreviewId!==shown.previewId||label!==shown.label||JSON.stringify(candidates)!==JSON.stringify(shown.candidates))throw new Error('The highlighted control changed. Review the latest preview before accepting.');
    return{requestId,previewId:confirmedPreviewId,label,candidates};
  }
  async previewLocatorPick(requestId:string,previewId:string,target:import('../workflow/contract.js').WorkflowLocatorTarget):Promise<boolean>{
    const picker=this.picker,shown=picker?.preview;
    if(!picker||picker.requestId!==requestId||!shown||shown.previewId!==previewId||picker.contextId===undefined||!this.trustedContextIds.has(picker.contextId)||!shown.candidates.some(candidate=>JSON.stringify(candidate.target)===JSON.stringify(target)))return false;
    const result=await this.cdp.send('Runtime.evaluate',{expression:`globalThis.__umbStudioOperatorCapture?.previewPick(${JSON.stringify(requestId)},${JSON.stringify(previewId)},${JSON.stringify(JSON.stringify(target))})`,contextId:picker.contextId,returnByValue:true,awaitPromise:false});
    return result.result?.value===true&&this.picker===picker&&picker.preview?.previewId===previewId;
  }
  async endLocatorPick(requestId:string):Promise<void>{
    const picker=this.picker;if(!picker||picker.requestId!==requestId)return;this.picker=undefined;
    await Promise.all([...this.contextIds].map(contextId=>this.cdp.send('Runtime.evaluate',{expression:`globalThis.__umbStudioOperatorCapture?.endPick(${JSON.stringify(requestId)})`,contextId,returnByValue:true,awaitPromise:false}).catch(()=>{})));
  }
  async cancelLocatorPick(requestId:string,message='Target picking was cancelled.'):Promise<void>{
    const picker=this.picker;if(!picker||picker.requestId!==requestId)return;await this.endLocatorPick(requestId);picker.onCancelled(message);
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
    const picker=this.picker;this.picker=undefined;
    await Promise.all([...this.contextIds].map(contextId => this.cdp.send('Runtime.evaluate', { expression: `globalThis.__umbStudioOperatorCapture?.${picker?'endPick('+JSON.stringify(picker.requestId)+')':'stop()'}`, contextId, returnByValue: true }).catch(() => {})));
    this.page.off('framenavigated', this.onNavigation);
    this.cdp.off('Runtime.executionContextCreated', this.onContext);
    this.cdp.off('Runtime.executionContextDestroyed', this.onContextDestroyed);
    this.cdp.off('Runtime.executionContextsCleared', this.onContextsCleared);
    this.cdp.off('Runtime.bindingCalled', this.onBinding);
    if (this.scriptId) try { await this.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: this.scriptId }); } catch {}
    await this.cdp.detach().catch(() => {});
  }
}
