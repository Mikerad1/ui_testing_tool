import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { parse } from 'yaml';
import { z } from 'zod';
import { safePath, type Config } from '../config/config.js';
import type { Store } from '../memory/store.js';
import { parseStoredWorkflowDocument, type WorkflowDocument } from '../workflow/contract.js';

const id = z.string().min(1).max(120).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const claimSchema = z.object({ resource: id, mode: z.enum(['shared', 'exclusive']) }).strict();
const screenRuleSchema = z.object({ uses: z.array(claimSchema).max(100) }).strict();
const actionRuleSchema = z.object({ uses: z.array(claimSchema).max(100) }).strict();
const scopeSchema = z.object({ screens: z.array(id).min(1).max(200), uses: z.array(claimSchema).max(100).default([]) }).strict();
export const coordinationSchema = z.object({
  version: z.literal(1),
  resources: z.array(id).max(500),
  screens: z.record(id, screenRuleSchema).default({}),
  actions: z.record(id, z.record(z.string().min(1).max(120), actionRuleSchema)).default({}),
  workflows: z.record(id, z.object({ uses: z.array(claimSchema).max(100) }).strict()).default({}),
  scopes: z.record(id, scopeSchema).default({}),
}).strict().superRefine((rules, ctx) => {
  const resourceIds = new Set(rules.resources);
  if (resourceIds.size !== rules.resources.length) ctx.addIssue({ code: 'custom', path: ['resources'], message: 'Resource IDs must be unique' });
  const checkClaims = (claims: Array<{ resource: string }>, pathParts: (string | number)[]) => {
    for (const claim of claims) if (!resourceIds.has(claim.resource)) ctx.addIssue({ code: 'custom', path: pathParts, message: `Unknown coordination resource: ${claim.resource}` });
  };
  for (const [screenId, rule] of Object.entries(rules.screens)) checkClaims(rule.uses, ['screens', screenId, 'uses']);
  for (const [screenId, actions] of Object.entries(rules.actions)) for (const [actionId, rule] of Object.entries(actions)) checkClaims(rule.uses, ['actions', screenId, actionId, 'uses']);
  for (const [workflowId, rule] of Object.entries(rules.workflows)) checkClaims(rule.uses, ['workflows', workflowId, 'uses']);
  for (const [scopeId, rule] of Object.entries(rules.scopes)) checkClaims(rule.uses, ['scopes', scopeId, 'uses']);
});

export type ResourceClaim = z.infer<typeof claimSchema>;
export type ParsedRules = z.infer<typeof coordinationSchema>;
export type CoordinationReferenceCatalog = { screens: Array<{ id: string; actions: string[] }>; workflows: string[] };

/** The same strict parser used by the CLI, exposed for local Studio forms and coverage tests. */
export function parseCoordinationRules(value: unknown): ParsedRules { return coordinationSchema.parse(value); }

/** Validate authored coordination rules against this project's loaded YAML knowledge only. */
export function validateCoordinationDocument(project: { config: Config; projectRoot: string; store: Store }, value: unknown): ParsedRules {
  const parsed = parseCoordinationRules(value);
  const validator = new CoordinationRules(project.config.project.id, parsed, project.store, project.config.coordination?.path ?? './umb-coordination.yaml');
  validator.loadKnowledge();
  validator.validateReferences(validator.filename);
  return parsed;
}

/** Reference choices are deliberately scoped to one selected project/store. */
export function coordinationReferenceCatalog(store: Store): CoordinationReferenceCatalog {
  const screenRows = store.db.prepare("SELECT canonical_key,attributes_json FROM nodes WHERE project_id=? AND environment=? AND type='screen' AND origin='yaml' AND tombstone=0 ORDER BY canonical_key COLLATE BINARY").all(store.projectId, store.memoryEnvironment) as Array<{ canonical_key: string; attributes_json: string }>;
  const screens = screenRows.flatMap(row => {
    try {
      const value = JSON.parse(row.attributes_json) as { actions?: Array<{ id?: unknown }> };
      const id = screenKey(row.canonical_key);
      return [{ id, actions: Array.isArray(value.actions) ? value.actions.flatMap(action => typeof action.id === 'string' ? [action.id] : []).sort() : [] }];
    } catch { return []; }
  });
  const workflowRows = store.db.prepare("SELECT canonical_key FROM nodes WHERE project_id=? AND environment=? AND type='workflow' AND origin='yaml' AND tombstone=0 AND conflict_status='none' ORDER BY canonical_key COLLATE BINARY").all(store.projectId, store.memoryEnvironment) as Array<{ canonical_key: string }>;
  return { screens, workflows: workflowRows.map(row => row.canonical_key.replace(/^workflow:/, '')).sort() };
}
export type LeasePlan = {
  kind: 'project' | 'workflow' | 'scope';
  selector: string;
  claims: ResourceClaim[];
  projectWide: boolean;
  screens: string[];
};
export type CoordinationLease = LeasePlan & { id: string; projectId: string; sessionId: string; acquiredAt: string };
export type CoordinationConflict = { code: 'coordination_conflict'; blocking_lease_id: string; blocking_session_id: string; blocking_kind: LeasePlan['kind']; blocking_selector: string; blocking_scope: string; conflicting_resources: string[] };

export class CoordinationConflictError extends Error {
  constructor(readonly conflict: CoordinationConflict) { super(`coordination_conflict: ${conflict.blocking_kind} lease ${conflict.blocking_selector} is held by session ${conflict.blocking_session_id}`); }
}

const screenKey = (value: string) => value.replace(/^screen:/, '');
const normalizeRoute = (route: string) => {
  try { const url = new URL(route, 'http://umb.invalid'); return url.pathname.replace(/\/$/, '') || '/'; }
  catch { return route; }
};
function routeRegex(pattern: string): RegExp {
  const escaped = normalizeRoute(pattern).split('/').map(segment => segment.startsWith(':') ? '[^/]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/');
  return new RegExp(`^${escaped}/?$`);
}
const mergeClaims = (claims: ResourceClaim[]) => {
  const modes = new Map<string, 'shared' | 'exclusive'>();
  for (const claim of claims) if (claim.mode === 'exclusive' || !modes.has(claim.resource)) modes.set(claim.resource, claim.mode);
  return [...modes].sort(([a], [b]) => a.localeCompare(b)).map(([resource, mode]) => ({ resource, mode }));
};
const hasClaims = (claims: ResourceClaim[]) => claims.length > 0;

export class CoordinationRules {
  readonly #screens = new Map<string, Record<string, any>>();
  readonly #screenRoutes: Array<{ screen: string; route: string }> = [];
  readonly #applicationRoutes: Array<{ screen: string; route: string }> = [];
  #baseUrl?: string;

  constructor(readonly projectId: string, readonly config: ParsedRules, readonly store: Store, readonly filename: string) {}

  static async load(project: { config: Config; projectRoot: string; store: Store }): Promise<CoordinationRules | undefined> {
    const filename = project.config.coordination?.path;
    if (!filename) return undefined;
    let resolved: string;
    try { resolved = await safePath(project.projectRoot, filename, false); }
    catch (error) { throw new Error(`Could not resolve coordination file ${filename}: ${error instanceof Error ? error.message : String(error)}`); }
    let data: unknown;
    try { data = parse(await readFile(resolved, 'utf8'), { uniqueKeys: true, version: '1.2' }); }
    catch (error) { throw new Error(`Could not read coordination file ${filename}: ${error instanceof Error ? error.message : String(error)}`); }
    let config: ParsedRules;
    try { config = coordinationSchema.parse(data); }
    catch (error) { throw new Error(`Invalid coordination file ${filename}: ${error instanceof Error ? error.message : String(error)}`); }
    const rules = new CoordinationRules(project.config.project.id, config, project.store, filename);
    rules.loadKnowledge();
    rules.validateReferences(filename);
    return rules;
  }

  loadKnowledge() {
    this.#screens.clear();this.#screenRoutes.length=0;this.#applicationRoutes.length=0;this.#baseUrl=undefined;
    const screens = this.store.db.prepare("SELECT canonical_key,attributes_json FROM nodes WHERE project_id=? AND environment=? AND type='screen' AND origin='yaml' AND tombstone=0").all(this.store.projectId, this.store.memoryEnvironment) as Array<{ canonical_key: string; attributes_json: string }>;
    for (const row of screens) {
      try {
        const doc = JSON.parse(row.attributes_json) as Record<string, any>, key = screenKey(row.canonical_key);
        this.#screens.set(key, doc);
        if (typeof doc.route === 'string') this.#screenRoutes.push({ screen: key, route: doc.route });
      } catch { throw new Error(`Malformed YAML screen knowledge for ${row.canonical_key}`); }
    }
    const applications = this.store.db.prepare("SELECT attributes_json FROM nodes WHERE project_id=? AND environment=? AND type='application' AND origin='yaml' AND tombstone=0 ORDER BY id LIMIT 1").all(this.store.projectId, this.store.memoryEnvironment) as Array<{ attributes_json: string }>;
    for (const row of applications) {
      try {
        const doc = JSON.parse(row.attributes_json) as Record<string, any>;
        if(typeof doc.base_url==='string')this.#baseUrl=doc.base_url;
        for (const route of doc.route_patterns ?? []) if (typeof route?.screen === 'string' && typeof route?.path === 'string') this.#applicationRoutes.push({ screen: screenKey(route.screen), route: route.path });
      } catch { throw new Error('Malformed YAML application route knowledge'); }
    }
  }

  validateReferences(filename: string) {
    const fail = (message: string): never => { throw new Error(`Invalid coordination file ${filename}: ${message}`); };
    for (const screenId of Object.keys(this.config.screens)) if (!this.#screens.has(screenId)) fail(`unknown screen ${screenId}`);
    for (const [screenId, actions] of Object.entries(this.config.actions)) {
      const screen = this.#screens.get(screenId);
      if (!screen) return fail(`unknown screen ${screenId} in actions`);
      const knownActions = new Set((screen.actions ?? []).map((action: any) => action.id));
      for (const actionId of Object.keys(actions)) if (!knownActions.has(actionId)) fail(`unknown action ${screenId}.${actionId}`);
    }
    for (const [workflowId] of Object.entries(this.config.workflows)) if (!this.store.currentYamlWorkflow(workflowId)) fail(`unknown workflow ${workflowId}`);
    for (const [scopeId, scope] of Object.entries(this.config.scopes)) for (const screenId of scope.screens) if (!this.#screens.has(screenId)) fail(`scope ${scopeId} references unknown screen ${screenId}`);
  }

  private refreshKnowledge() {
    this.loadKnowledge();
    try { this.validateReferences(this.filename); }
    catch (error) { throw new Error(`coordination_mapping_required: knowledge changed and invalidated the coordination mapping; update ${this.filename} and restart UMB. ${error instanceof Error ? error.message : String(error)}`); }
  }

  listScopes(active: CoordinationLease[], projectId: string, sessionId: string) {
    this.refreshKnowledge();
    const scopes = Object.entries(this.config.scopes).sort(([a], [b]) => a.localeCompare(b)).map(([scope, rule]) => {
      const plan = this.scopePlan(scope);
      const available = !active.some(lease => lease.sessionId !== sessionId && (plan.projectWide || lease.projectWide || plan.claims.some(left => lease.claims.some(right => left.resource === right.resource && (left.mode === 'exclusive' || right.mode === 'exclusive')))));
      return { scope, screens: rule.screens, resources: plan.claims, project_wide: plan.projectWide, available };
    });
    return { configured: true, project_id: projectId, resources: this.config.resources, scopes, active_leases: active.map(({ id, sessionId, kind, selector, claims, projectWide, acquiredAt }) => ({ lease_id: id, session_id: sessionId, kind, selector, resources: claims, project_wide: projectWide, acquired_at: acquiredAt })) };
  }

  private plan(kind: LeasePlan['kind'], selector: string, claims: ResourceClaim[], screens: string[] = [], forceProject = false): LeasePlan {
    const merged = mergeClaims(claims);
    return { kind: forceProject || !hasClaims(merged) ? 'project' : kind, selector: forceProject || !hasClaims(merged) ? 'project' : selector, claims: forceProject || !hasClaims(merged) ? [] : merged, projectWide: forceProject || !hasClaims(merged), screens };
  }

  projectPlan(): LeasePlan { return this.plan('project', 'project', [], [], true); }

  scopePlan(scopeId: string): LeasePlan {
    this.refreshKnowledge();
    const scope = this.config.scopes[scopeId];
    if (!scope) throw new Error(`invalid_input: unknown coordination scope ${scopeId}`);
    const claims: ResourceClaim[] = [...scope.uses];
    for (const screenId of scope.screens) {
      const screenRule = this.config.screens[screenId];
      if (!screenRule) return this.plan('scope', scopeId, [], scope.screens, true);
      claims.push(...this.screenBaseClaims(screenId));
      for (const rule of Object.values(this.config.actions[screenId] ?? {})) claims.push(...rule.uses);
    }
    return this.plan('scope', scopeId, claims, scope.screens);
  }

  workflowPlan(workflowId: string): LeasePlan {
    this.refreshKnowledge();
    if (!this.store.currentYamlWorkflow(workflowId)) throw new Error(`invalid_input: unknown YAML workflow ${workflowId}`);
    const screens = new Set<string>(), claims: ResourceClaim[] = [];
    const addScreen = (value: string) => {
      const key = screenKey(value);
      if (!this.#screens.has(key) || !this.config.screens[key]) return false;
      screens.add(key); claims.push(...this.screenBaseClaims(key)); return true;
    };
    const locatorMatches = (locator: any, candidate: any) => {
      const keys = ['by', 'role', 'name', 'value', 'exact'];
      return keys.every(key => candidate[key] === undefined || locator?.[key] === candidate[key]) && candidate.by === locator?.by;
    };
    const visitTarget = (target: any, mutating: boolean, activeScreen?: string) => {
      if (!target || typeof target !== 'object') return { ok: true, screen: activeScreen };
      const hasScreenElement = 'screen' in target && 'element' in target;
      const sid = hasScreenElement ? screenKey(String(target.screen)) : activeScreen;
      if (!sid || !addScreen(sid)) return { ok: false };
      const screen = this.#screens.get(sid)!;
      const elements = (screen.elements ?? []).filter((element: any) => hasScreenElement
        ? element.id === target.element
        : locatorMatches(element.locator, target) || (element.fallback_locators ?? []).some((locator: any) => locatorMatches(locator, target)));
      if (elements.length !== 1) return { ok: false };
      const matching = (screen.actions ?? []).filter((action: any) => action.element === elements[0]!.id);
      if (matching.length > 1) return { ok: false };
      if (mutating && matching.length === 1) {
        const actionRule = this.config.actions[sid]?.[matching[0]!.id];
        if (!actionRule) return { ok: false };
        claims.push(...actionRule.uses);
      }
      const destination = matching[0]?.effect?.navigates_to;
      if (destination && !addScreen(destination)) return { ok: false };
      return { ok: true, screen: destination ? screenKey(destination) : sid };
    };
    const walkWorkflow=(id:string,path:Set<string>):boolean=>{
      if(path.has(id))return false;
      const node=this.store.currentYamlWorkflow(id) as any;if(!node)return false;
      let workflow:WorkflowDocument;try{workflow=parseStoredWorkflowDocument(JSON.parse(node.attributes_json));}catch{return false;}
      if(workflow.id!==id)return false;path.add(id);claims.push(...(this.config.workflows[id]?.uses??[]));
      if(workflow.start_screen&&!addScreen(workflow.start_screen))return false;
      if(workflow.end_screen&&!addScreen(workflow.end_screen))return false;
      let activeScreen=workflow.start_screen?screenKey(workflow.start_screen):undefined;
      for(const check of workflow.preconditions??[])if('target'in check&&check.target&&!visitTarget(check.target,false,activeScreen).ok)return false;
      for(const step of workflow.steps){
        if(step.action==='run_flow'){if(!walkWorkflow(step.workflow_id,path))return false;continue;}
        if('target'in step&&step.target&&typeof step.target==='object'){
          const mutating=['click','fill','type','press','select'].includes(step.action),visited=visitTarget(step.target,mutating,activeScreen);
          if(!visited.ok)return false;activeScreen=visited.screen;
        }else if(step.action==='navigate'){
          const screen=this.resolveRoute(step.path);if(!screen||!addScreen(screen))return false;activeScreen=screen;
        }
      }
      path.delete(id);return true;
    };
    if(!walkWorkflow(workflowId,new Set()))return this.plan('workflow',workflowId,[],[],true);
    return this.plan('workflow', workflowId, claims, [...screens]);
  }

  resolveRoute(value: string): string | undefined {
    this.refreshKnowledge();
    const route = normalizeRoute(value), candidates = [...this.#applicationRoutes, ...this.#screenRoutes].filter(item => routeRegex(item.route).test(route));
    if (!candidates.length) return undefined;
    const specificity = (pattern: string) => normalizeRoute(pattern).replace(/:[^/]+/g, '').length;
    candidates.sort((a, b) => specificity(b.route) - specificity(a.route));
    const best = specificity(candidates[0]!.route), matches = [...new Set(candidates.filter(item => specificity(item.route) === best).map(item => item.screen))];
    return matches.length === 1 ? matches[0] : undefined;
  }

  screenForUrl(value: string): string | undefined {
    try { const url = new URL(value, this.#baseUrl ?? 'http://umb.invalid'); return this.resolveRoute(url.pathname); }
    catch { return undefined; }
  }

  scopeScreens(scopeId: string): string[] { return this.config.scopes[scopeId]?.screens ?? []; }
  private screenBaseClaims(screenId: string): ResourceClaim[] {
    const rule = this.config.screens[screenId];
    if (!rule) return [];
    return rule.uses.length ? rule.uses : [{ resource: `$screen:${screenId}`, mode: 'exclusive' }];
  }
  claimsForScreen(screenId: string): ResourceClaim[] {
    const claims = [...this.screenBaseClaims(screenId)];
    for (const rule of Object.values(this.config.actions[screenId] ?? {})) claims.push(...rule.uses);
    return mergeClaims(claims);
  }
  targetElementIsKnown(screenId: string, target: any): boolean {
    this.refreshKnowledge();
    if (!target || typeof target !== 'object' || typeof target.by !== 'string' || target.by === 'ref') return false;
    const screen = this.#screens.get(screenId); if (!screen) return false;
    const keys = ['by', 'role', 'name', 'value', 'exact'];
    const candidate = (locator: any) => keys.every(key => target[key] === undefined || locator?.[key] === target[key]) && target.by === locator?.by;
    return (screen.elements ?? []).filter((element: any) => candidate(element.locator) || (element.fallback_locators ?? []).some(candidate)).length === 1;
  }
  actionForTarget(screenId: string, target: any): { id: string; destination?: string } | null | undefined {
    this.refreshKnowledge();
    if (!target || typeof target !== 'object' || target.by === 'ref') return undefined;
    const screen = this.#screens.get(screenId); if (!screen) return undefined;
    const keys = ['by', 'role', 'name', 'value', 'exact'];
    const candidate = (locator: any) => keys.every(key => target[key] === undefined || locator?.[key] === target[key]) && target.by === locator?.by;
    const elements = (screen.elements ?? []).filter((element: any) => candidate(element.locator) || (element.fallback_locators ?? []).some(candidate));
    if (elements.length !== 1) return elements.length > 1 ? null : undefined;
    const actions = (screen.actions ?? []).filter((action: any) => action.element === elements[0]!.id);
    if (actions.length !== 1) return actions.length > 1 ? null : undefined;
    const destination = actions[0]!.effect?.navigates_to;
    return { id: actions[0]!.id, ...(typeof destination === 'string' ? { destination: screenKey(destination) } : {}) };
  }
  actionDestination(screenId: string, target: any): string | undefined {
    this.refreshKnowledge();
    if (!target || typeof target !== 'object' || target.by === 'ref') return undefined;
    const screen = this.#screens.get(screenId); if (!screen) return undefined;
    const keys = ['by', 'role', 'name', 'value', 'exact'];
    const candidate = (locator: any) => keys.every(key => target[key] === undefined || locator?.[key] === target[key]) && target.by === locator?.by;
    const elements = (screen.elements ?? []).filter((element: any) => candidate(element.locator) || (element.fallback_locators ?? []).some(candidate));
    if (elements.length !== 1) return undefined;
    const actions = (screen.actions ?? []).filter((action: any) => action.element === elements[0]!.id);
    if (actions.length !== 1 || !actions[0]!.effect?.navigates_to) return undefined;
    return screenKey(actions[0]!.effect.navigates_to);
  }
}

export class CoordinationManager {
  readonly #leases = new Map<string, CoordinationLease>();
  readonly #operatorEnded = new Map<string, Set<string>>();
  readonly #rules = new Map<string, CoordinationRules | undefined>();
  constructor(entries: Array<{ projectId: string; rules?: CoordinationRules }>, readonly allowScopedLeases = true) { for (const entry of entries) this.#rules.set(entry.projectId, entry.rules); }
  rules(projectId: string) { return this.#rules.get(projectId); }
  current(projectId: string, sessionId: string) { return [...this.#leases.values()].find(lease => lease.projectId === projectId && lease.sessionId === sessionId); }
  active(projectId: string) { return [...this.#leases.values()].filter(lease => lease.projectId === projectId); }
  list(projectId: string, sessionId: string) {
    const rules = this.#rules.get(projectId);
    if (!rules) return { configured: false, parallel_scopes: this.allowScopedLeases, project_id: projectId, resources: [], scopes: [], active_leases: this.active(projectId).map(lease => this.publicLease(lease)) };
    const listed=rules.listScopes(this.active(projectId), projectId, sessionId);
    return this.allowScopedLeases?{...listed,parallel_scopes:true}:{...listed,parallel_scopes:false,scopes:listed.scopes.map(scope=>({...scope,available:!this.active(projectId).some(lease=>lease.sessionId!==sessionId)}))};
  }
  scopePlan(projectId: string, scope: string): LeasePlan {
    const rules = this.#rules.get(projectId);
    if (!rules) throw new Error(`invalid_input: project ${projectId} has no configured coordination scopes`);
    const plan = rules.scopePlan(scope);
    return this.allowScopedLeases ? plan : { ...this.projectPlan(), kind: 'scope', selector: scope };
  }
  workflowPlan(projectId: string, workflowId: string): LeasePlan {
    const rules = this.#rules.get(projectId);
    if (!rules) return this.projectPlan();
    const plan = rules.workflowPlan(workflowId);
    return this.allowScopedLeases ? plan : { ...this.projectPlan(), kind: 'workflow', selector: workflowId };
  }
  projectPlan(): LeasePlan { return { kind: 'project', selector: 'project', claims: [], projectWide: true, screens: [] }; }
  acquire(projectId: string, sessionId: string, plan: LeasePlan): CoordinationLease {
    const current = this.current(projectId, sessionId);
    if (current && current.kind === plan.kind && current.selector === plan.selector && current.projectWide === plan.projectWide && JSON.stringify(current.claims) === JSON.stringify(plan.claims)) return current;
    const blocking = this.active(projectId).find(lease => lease.sessionId !== sessionId && this.conflicts(plan, lease));
    if (blocking) {
      const conflictingResources = plan.projectWide || blocking.projectWide ? ['*'] : plan.claims.filter(left => blocking.claims.some(right => left.resource === right.resource && (left.mode === 'exclusive' || right.mode === 'exclusive'))).map(claim => claim.resource);
      throw new CoordinationConflictError({ code: 'coordination_conflict', blocking_lease_id: blocking.id, blocking_session_id: blocking.sessionId, blocking_kind: blocking.kind, blocking_selector: blocking.selector, blocking_scope: blocking.selector, conflicting_resources: conflictingResources });
    }
    if (current) this.#leases.delete(current.id);
    const lease: CoordinationLease = { ...plan, id: randomUUID(), projectId, sessionId, acquiredAt: new Date().toISOString() };
    this.#leases.set(lease.id, lease);
    this.#operatorEnded.get(sessionId)?.delete(projectId);
    return lease;
  }
  ensureProjectLease(projectId: string, sessionId: string): CoordinationLease {
    if (this.#operatorEnded.get(sessionId)?.has(projectId)) throw new Error('coordination_lease_ended: Studio ended this lease. Wait for the operator before acquiring another lease.');
    return this.current(projectId, sessionId) ?? this.acquire(projectId, sessionId, this.projectPlan());
  }
  release(projectId: string, sessionId: string, leaseId: string) {
    const lease = this.#leases.get(leaseId);
    if (!lease || lease.projectId !== projectId || lease.sessionId !== sessionId) throw new Error('coordination_stale_lease: lease is missing, expired, or belongs to another session');
    this.#leases.delete(leaseId); return lease;
  }
  /** Studio-only: release exactly the reviewed lease, and disallow silent reacquisition. */
  endByOperator(projectId: string, leaseId: string) {
    const lease = this.#leases.get(leaseId);
    if (!lease || lease.projectId !== projectId) return false;
    this.#leases.delete(lease.id);
    const projects = this.#operatorEnded.get(lease.sessionId) ?? new Set<string>();
    projects.add(projectId);
    this.#operatorEnded.set(lease.sessionId, projects);
    return true;
  }
  releaseSession(sessionId: string) {
    for (const [id, lease] of this.#leases) if (lease.sessionId === sessionId) this.#leases.delete(id);
    this.#operatorEnded.delete(sessionId);
  }
  requireWorkflow(projectId: string, sessionId: string, workflowId: string): CoordinationLease {
    let lease = this.current(projectId, sessionId);
    if (!lease) lease = this.ensureProjectLease(projectId, sessionId);
    if (lease.projectWide) return lease;
    const required = this.workflowPlan(projectId, workflowId);
    if (required.projectWide) return this.acquire(projectId, sessionId, this.projectPlan());
    if (lease.kind === 'workflow' && lease.selector === workflowId && required.screens.every(screen => lease!.screens.includes(screen)) && required.claims.every(claim => this.claimCovers(lease!.claims, claim))) return lease;
    if (lease.kind === 'scope') {
      if (required.screens.every(screen => lease!.screens.includes(screen)) && required.claims.every(claim => this.claimCovers(lease!.claims, claim))) return lease;
    }
    throw new Error(`coordination_mapping_required: active ${lease.kind} lease does not cover workflow ${workflowId}; acquire its workflow lease or a wider scope`);
  }
  requireBrowser(projectId: string, sessionId: string, rules: CoordinationRules | undefined, input: { name: string; url?: string; target?: any; currentUrl?: string }): CoordinationLease {
    const lease = this.ensureProjectLease(projectId, sessionId);
    if (lease.projectWide) return lease;
    if (!rules) throw new Error('coordination_mapping_required: browser action requires a configured scope');
    const url = input.url ?? input.currentUrl;
    const screen = url ? rules.screenForUrl(url) : undefined;
    if (!screen || !lease.screens.includes(screen)) throw new Error(`coordination_mapping_required: ${input.name} targets an unknown screen or a screen outside ${lease.kind} ${lease.selector}; release and use the project-wide fallback`);
    if (input.name === 'browser_tab_create' && !input.url) throw new Error(`coordination_mapping_required: browser_tab_create requires a mapped destination URL under ${lease.kind} ${lease.selector}`);
    if (lease.kind === 'workflow' && !['browser_status', 'browser_errors', 'browser_diagnostics', 'browser_screenshot', 'browser_snapshot', 'browser_find', 'browser_wait_for', 'browser_tabs', 'test_assert', 'memory_recall'].includes(input.name)) throw new Error(`coordination_mapping_required: workflow lease ${lease.selector} only permits that workflow and read-only inspection`);
    if (lease.kind !== 'scope' && lease.kind !== 'workflow') throw new Error('coordination_mapping_required: browser action requires a configured scope');
    const target = input.target;
    if (['browser_click', 'browser_fill', 'browser_press', 'browser_select', 'browser_type', 'browser_keyboard', 'browser_upload'].includes(input.name) && !target) throw new Error(`coordination_mapping_required: ${input.name} requires a mapped target under scope ${lease.selector}`);
    if (target && typeof target === 'object' && !rules.targetElementIsKnown(screen, target)) throw new Error(`coordination_mapping_required: target is not mapped to a screen element on ${screen}; release and use the project-wide fallback`);
    const mutating = ['browser_click', 'browser_fill', 'browser_press', 'browser_select', 'browser_type', 'browser_keyboard', 'browser_upload'].includes(input.name);
    const action = mutating && target ? rules.actionForTarget(screen, target) : undefined;
    if (action === null) throw new Error(`coordination_mapping_required: target maps to multiple actions on ${screen}; release and use the project-wide fallback`);
    if (action && !rules.config.actions[screen]?.[action.id]) throw new Error(`coordination_mapping_required: action ${screen}.${action.id} has no coordination mapping; release and use the project-wide fallback`);
    const destination = action?.destination;
    if (destination && !lease.screens.includes(destination)) throw new Error(`coordination_mapping_required: action on ${screen} navigates to ${destination}, outside ${lease.kind} ${lease.selector}`);
    if (['browser_back', 'browser_forward', 'browser_tab_select'].includes(input.name)) throw new Error(`coordination_mapping_required: ${input.name} has an unknown destination; release and use the project-wide fallback`);
    return lease;
  }
  private claimCovers(held: ResourceClaim[], required: ResourceClaim) {
    const mode = held.find(claim => claim.resource === required.resource)?.mode;
    return mode === 'exclusive' || mode === required.mode;
  }
  private conflicts(request: LeasePlan, held: CoordinationLease | LeasePlan) {
    if (request.projectWide || held.projectWide) return true;
    return request.claims.some(left => held.claims.some(right => left.resource === right.resource && (left.mode === 'exclusive' || right.mode === 'exclusive')));
  }
  private publicLease(lease: CoordinationLease) { return { lease_id: lease.id, session_id: lease.sessionId, kind: lease.kind, selector: lease.selector, resources: lease.claims, project_wide: lease.projectWide, acquired_at: lease.acquiredAt }; }
}
