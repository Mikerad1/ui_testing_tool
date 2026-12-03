import { z } from 'zod';
import {
  QaProjectIdentitySchema,
  SourceRefSchema,
  type QaProjectIdentity,
  type SourceRef,
} from './contracts/index.js';

const stableId = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const safeLocator = z.string().min(1).max(512).refine(value =>
  value === value.trim() && !/[\\\u0000-\u001f\u007f]/.test(value) && !value.split('/').some(part => part === '.' || part === '..'),
  'Source locators must be bounded and free of control or traversal segments',
);
const sourceOrigin = z.string().min(1).max(2048).url().refine(value => Boolean(normalizeOrigin(value)), 'Expected an HTTP(S) origin without credentials or a path');
const sourceUrl = z.string().min(1).max(4096).url();

export const LinkedContextProviderSchema = z.enum(['jira', 'confluence']);
export type LinkedContextProvider = z.infer<typeof LinkedContextProviderSchema>;

export const LinkedContextLinkTypeSchema = z.enum(['mandatory_issue', 'linked_issue', 'parent', 'epic', 'confluence_page']);
export type LinkedContextLinkType = z.infer<typeof LinkedContextLinkTypeSchema>;

export const LinkedContextTrustSchema = z.enum(['trusted', 'configured', 'untrusted']);
export type LinkedContextTrust = z.infer<typeof LinkedContextTrustSchema>;

const planLinkSchema = z.object({
  source_id: stableId,
  provider: LinkedContextProviderSchema,
  locator: safeLocator,
  origin: sourceOrigin,
  source_url: sourceUrl.optional(),
  link_type: LinkedContextLinkTypeSchema,
  source_ref: SourceRefSchema,
  trust_classification: LinkedContextTrustSchema,
  project_key: safeLocator.optional(),
  space_key: safeLocator.optional(),
  parent_source_id: stableId.optional(),
  parent_source_ids: z.array(stableId).min(1).max(10).optional(),
}).strict().superRefine((link, ctx) => {
  if (link.source_ref.source_id !== link.source_id) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['source_ref', 'source_id'], message: 'Source metadata must identify the planned source' });
  }
  if (link.provider === 'jira' && !link.project_key) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['project_key'], message: 'Jira sources require an approved project key' });
  }
  if (link.provider === 'confluence' && !link.space_key) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['space_key'], message: 'Confluence sources require an approved space key' });
  }
  if (link.provider === 'jira' && link.link_type === 'confluence_page') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['link_type'], message: 'Jira sources cannot be Confluence pages' });
  }
  if (link.provider === 'confluence' && link.link_type !== 'confluence_page') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['link_type'], message: 'Confluence sources must be Confluence pages' });
  }
  if (link.parent_source_id && link.parent_source_ids) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['parent_source_ids'], message: 'Use either parent_source_id or parent_source_ids, not both' });
  }
  if (link.provider === 'jira' && link.source_ref.source_type !== 'requirement') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['source_ref', 'source_type'], message: 'Jira context must retain requirement source metadata' });
  }
  if (link.provider === 'confluence' && link.source_ref.source_type !== 'documentation') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['source_ref', 'source_type'], message: 'Confluence context must retain documentation source metadata' });
  }
});

export type LinkedContextPlanLink = z.infer<typeof planLinkSchema>;

export const LinkedContextRetrievalPlanSchema = z.object({
  project: QaProjectIdentitySchema,
  mandatory_issue: planLinkSchema,
  links: z.array(planLinkSchema).max(500),
  allowed_origins: z.array(sourceOrigin).min(1).max(20),
  approved_jira_projects: z.array(safeLocator).max(100),
  approved_confluence_spaces: z.array(safeLocator).max(100),
  limits: z.object({
    max_depth: z.number().int().min(0).max(20),
    max_items: z.number().int().min(1).max(1000),
    max_bytes: z.number().int().min(1).max(5_000_000),
  }).strict(),
}).strict().superRefine((plan, ctx) => {
  if (plan.mandatory_issue.provider !== 'jira' || plan.mandatory_issue.link_type !== 'mandatory_issue') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['mandatory_issue'], message: 'The mandatory source must be a Jira issue' });
  }
  if (plan.mandatory_issue.parent_source_id || plan.mandatory_issue.parent_source_ids) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['mandatory_issue'], message: 'The mandatory issue cannot have a parent source' });
  }

  const links = [plan.mandatory_issue, ...plan.links];
  const sourceIds = new Set<string>();
  for (const [index, link] of links.entries()) {
    if (sourceIds.has(link.source_id)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: index === 0 ? ['mandatory_issue', 'source_id'] : ['links', index - 1, 'source_id'], message: 'Planned source IDs must be unique' });
    }
    sourceIds.add(link.source_id);
  }

  const origins = new Set<string>();
  for (const [index, origin] of plan.allowed_origins.entries()) {
    const normalized = normalizeOrigin(origin);
    if (!normalized || origins.has(normalized)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['allowed_origins', index], message: 'Allowed origins must be unique HTTP(S) origins' });
    }
    if (normalized) origins.add(normalized);
  }

});
export type LinkedContextRetrievalPlan = z.infer<typeof LinkedContextRetrievalPlanSchema>;

export const LinkedContextFailureCodeSchema = z.enum([
  'permission_denied',
  'missing_source',
  'provider_unavailable',
  'invalid_response',
  'stale_source',
  'unapproved_link',
  'unapproved_origin',
  'unapproved_project',
  'unapproved_space',
  'untrusted_source',
  'cycle_detected',
  'depth_limit_exceeded',
  'item_limit_exceeded',
  'byte_limit_exceeded',
]);
export type LinkedContextFailureCode = z.infer<typeof LinkedContextFailureCodeSchema>;

export type LinkedContextProviderFailure = {
  ok: false;
  code: 'permission_denied' | 'not_found' | 'provider_unavailable';
};

export type LinkedContextProviderResult<T> = { ok: true; value: T } | LinkedContextProviderFailure;

export type LinkedContextDocument = {
  content: string;
  revision: string;
};

export type LinkedContextProviderInput = {
  project: QaProjectIdentity;
  origin: string;
  locator: string;
  source_ref: SourceRef;
  max_content_bytes: number;
};

/** Read-only provider port. It intentionally exposes no write or search operation. */
export interface JiraLinkedContextProvider {
  readIssue(input: LinkedContextProviderInput & { project_key: string }): Promise<LinkedContextProviderResult<LinkedContextDocument>>;
}

/** Read-only provider port. It intentionally exposes no write or search operation. */
export interface ConfluenceLinkedContextProvider {
  readPage(input: LinkedContextProviderInput & { space_key: string }): Promise<LinkedContextProviderResult<LinkedContextDocument>>;
}

export type LinkedContextProviders = {
  jira: JiraLinkedContextProvider;
  confluence: ConfluenceLinkedContextProvider;
};

export type LinkedContextFailure = {
  source_id: string;
  link_type: LinkedContextLinkType;
  code: LinkedContextFailureCode;
  message: string;
};

export type LinkedContextExcerpt = {
  source_id: string;
  link_type: LinkedContextLinkType;
  depth: number;
  content: string;
  bytes: number;
  source_ref: SourceRef;
  trust_classification: LinkedContextTrust;
};

export type LinkedContextRetrievalResult = {
  project: QaProjectIdentity;
  mandatory_issue_source_id: string;
  excerpts: LinkedContextExcerpt[];
  failures: LinkedContextFailure[];
  stats: {
    included_items: number;
    included_bytes: number;
    truncated: boolean;
  };
};

type TraversalState = {
  visitedKeys: Set<string>;
  failures: LinkedContextFailure[];
  failureKeys: Set<string>;
  excerpts: LinkedContextExcerpt[];
  bytes: number;
  truncated: boolean;
};

export class LinkedContextRetriever {
  constructor(private readonly providers: LinkedContextProviders) {}

  async retrieve(input: unknown): Promise<LinkedContextRetrievalResult> {
    const plan = LinkedContextRetrievalPlanSchema.parse(input);
    const state: TraversalState = {
      visitedKeys: new Set(),
      failures: [],
      failureKeys: new Set(),
      excerpts: [],
      bytes: 0,
      truncated: false,
    };
    const children = new Map<string, LinkedContextPlanLink[]>();
    const knownSourceIds = new Set([plan.mandatory_issue.source_id, ...plan.links.map(link => link.source_id)]);

    for (const link of plan.links) {
      const parentIds = link.parent_source_ids ?? (link.parent_source_id ? [link.parent_source_id] : [plan.mandatory_issue.source_id]);
      for (const parentId of parentIds) {
        const siblings = children.get(parentId) ?? [];
        siblings.push(link);
        children.set(parentId, siblings);
        if (!knownSourceIds.has(parentId)) {
          this.addFailure(state, link, 'missing_source', 'The retrieval plan references a missing parent source');
        }
      }
    }

    await this.readLink(plan, plan.mandatory_issue, 0, state);
    await this.visitChildren(
      plan,
      plan.mandatory_issue.source_id,
      [plan.mandatory_issue.source_id],
      [this.linkKey(plan.mandatory_issue)],
      1,
      children,
      state,
    );

    return {
      project: plan.project,
      mandatory_issue_source_id: plan.mandatory_issue.source_id,
      excerpts: state.excerpts,
      failures: state.failures,
      stats: {
        included_items: state.excerpts.length,
        included_bytes: state.bytes,
        truncated: state.truncated,
      },
    };
  }

  private async visitChildren(
    plan: LinkedContextRetrievalPlan,
    parentId: string,
    path: string[],
    pathKeys: string[],
    depth: number,
    children: Map<string, LinkedContextPlanLink[]>,
    state: TraversalState,
  ): Promise<void> {
    for (const link of children.get(parentId) ?? []) {
      if (path.includes(link.source_id) || pathKeys.includes(this.linkKey(link))) {
        this.addFailure(state, link, 'cycle_detected', 'The retrieval plan contains a cycle');
        continue;
      }
      if (depth > plan.limits.max_depth) {
        state.truncated = true;
        this.addFailure(state, link, 'depth_limit_exceeded', 'The configured retrieval depth limit was reached');
        continue;
      }
      const shouldTraverse = await this.readLink(plan, link, depth, state);
      if (shouldTraverse) {
        await this.visitChildren(plan, link.source_id, [...path, link.source_id], [...pathKeys, this.linkKey(link)], depth + 1, children, state);
      }
    }
  }

  private async readLink(
    plan: LinkedContextRetrievalPlan,
    link: LinkedContextPlanLink,
    depth: number,
    state: TraversalState,
  ): Promise<boolean> {
    const key = this.linkKey(link);
    if (state.visitedKeys.has(key)) return false;

    const approval = this.validateApproval(plan, link);
    if (approval) {
      this.addFailure(state, link, approval.code, approval.message);
      return false;
    }
    if (link.trust_classification === 'untrusted') {
      this.addFailure(state, link, 'untrusted_source', 'Untrusted sources are not eligible for retrieval');
      return false;
    }
    state.visitedKeys.add(key);
    if (state.excerpts.length >= plan.limits.max_items) {
      state.truncated = true;
      this.addFailure(state, link, 'item_limit_exceeded', 'The configured retrieval item limit was reached');
      return false;
    }
    const remainingBytes = plan.limits.max_bytes - state.bytes;
    if (remainingBytes <= 0) {
      state.truncated = true;
      this.addFailure(state, link, 'byte_limit_exceeded', 'The configured retrieval byte limit was reached');
      return false;
    }

    const document = await this.fetch(link, plan.project, remainingBytes);
    if (!document.ok) {
      const code = document.code === 'not_found' ? 'missing_source' : document.code;
      this.addFailure(state, link, code, failureMessage(code));
      return false;
    }
    if (!isDocument(document.value)) {
      this.addFailure(state, link, 'invalid_response', 'The provider returned an invalid read-only source document');
      return false;
    }
    if (document.value.revision !== link.source_ref.revision) {
      this.addFailure(state, link, 'stale_source', 'The provider revision does not match the immutable planned source revision');
      return false;
    }

    const bytes = Buffer.byteLength(document.value.content, 'utf8');
    if (bytes > remainingBytes) {
      state.truncated = true;
      this.addFailure(state, link, 'byte_limit_exceeded', 'The source would exceed the configured retrieval byte limit');
      return false;
    }
    state.bytes += bytes;
    state.excerpts.push({
      source_id: link.source_id,
      link_type: link.link_type,
      depth,
      content: document.value.content,
      bytes,
      source_ref: link.source_ref,
      trust_classification: link.trust_classification,
    });
    return true;
  }

  private linkKey(link: LinkedContextPlanLink): string {
    return `${link.provider}:${normalizeOrigin(link.origin) ?? link.origin}:${link.locator}`;
  }

  private async fetch(
    link: LinkedContextPlanLink,
    project: QaProjectIdentity,
    maxContentBytes: number,
  ): Promise<LinkedContextProviderResult<LinkedContextDocument>> {
    const input = {
      project,
      origin: normalizeOrigin(link.origin) ?? link.origin,
      locator: link.locator,
      source_ref: link.source_ref,
      max_content_bytes: maxContentBytes,
    };
    try {
      if (link.provider === 'jira') {
        return await this.providers.jira.readIssue({ ...input, project_key: link.project_key! });
      }
      return await this.providers.confluence.readPage({ ...input, space_key: link.space_key! });
    } catch {
      return { ok: false, code: 'provider_unavailable' };
    }
  }

  private validateApproval(plan: LinkedContextRetrievalPlan, link: LinkedContextPlanLink): { code: LinkedContextFailureCode; message: string } | undefined {
    const allowedOrigins = new Set(plan.allowed_origins.map(normalizeOrigin).filter((origin): origin is string => Boolean(origin)));
    const origin = normalizeOrigin(link.origin);
    if (!origin || !allowedOrigins.has(origin) || (link.source_url && urlOrigin(link.source_url) !== origin)) {
      return { code: 'unapproved_origin', message: 'The source origin is not approved by the retrieval plan' };
    }
    if (link.provider === 'jira' && !plan.approved_jira_projects.includes(link.project_key!)) {
      return { code: 'unapproved_project', message: 'The Jira project is not approved by the retrieval plan' };
    }
    if (link.provider === 'confluence' && !plan.approved_confluence_spaces.includes(link.space_key!)) {
      return { code: 'unapproved_space', message: 'The Confluence space is not approved by the retrieval plan' };
    }
    if (link.link_type === 'linked_issue' || link.link_type === 'parent' || link.link_type === 'epic' || link.link_type === 'confluence_page') return undefined;
    if (link.link_type === 'mandatory_issue') return undefined;
    return { code: 'unapproved_link', message: 'The source link type is not approved by the retrieval plan' };
  }

  private addFailure(state: TraversalState, link: LinkedContextPlanLink, code: LinkedContextFailureCode, message: string): void {
    const key = `${link.source_id}:${code}`;
    if (state.failureKeys.has(key)) return;
    state.failureKeys.add(key);
    state.failures.push({ source_id: link.source_id, link_type: link.link_type, code, message });
  }
}

export function createLinkedContextRetriever(providers: LinkedContextProviders): LinkedContextRetriever {
  return new LinkedContextRetriever(providers);
}

export function retrieveLinkedContext(input: unknown, providers: LinkedContextProviders): Promise<LinkedContextRetrievalResult> {
  return createLinkedContextRetriever(providers).retrieve(input);
}

export function normalizeOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

function urlOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

function isDocument(value: LinkedContextDocument): boolean {
  return typeof value === 'object'
    && value !== null
    && typeof value.content === 'string'
    && typeof value.revision === 'string'
    && value.revision.length > 0;
}

function failureMessage(code: LinkedContextFailureCode | 'provider_unavailable' | 'missing_source'): string {
  switch (code) {
    case 'permission_denied': return 'The provider denied permission to read the source';
    case 'missing_source': return 'The requested source was not found';
    case 'provider_unavailable': return 'The read-only provider is unavailable';
    default: return 'The provider could not read the source';
  }
}
