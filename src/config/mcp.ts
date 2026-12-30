import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';

const envReferenceSchema = z.string().trim().min(1).max(128).regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Use an environment-variable name, never a resolved value.');
const mcpNameSchema = z.string().trim().min(1).max(64).regex(/^[A-Za-z][A-Za-z0-9_-]*$/, 'Use a simple server name without dots or spaces.');
const safeText = (maxLength = 2_048, nonEmpty = false) => {
  const source = nonEmpty ? z.string().trim().min(1).max(maxLength) : z.string().max(maxLength);
  return source
    .refine(value => !/[\u0000-\u001f\u007f]/.test(value), 'Control characters are not supported.')
    .refine(value => !/(?:Bearer\s+\S+|\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{24,}|github_pat_[A-Za-z0-9_]{24,}|xox[baprs]-[A-Za-z0-9-]{12,})\b|\b(?:api[_-]?key|client[_-]?secret|password|access[_-]?token|bearer|secret)\s*[:=]\s*[^\s]+)/i.test(value), 'Put credentials in an environment-variable reference, not in an argument or URL.');
};

function validMcpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase());
    return (url.protocol === 'https:' || (url.protocol === 'http:' && local))
      && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}
const mcpUrlSchema = z.string().trim().min(1).max(2_048).refine(validMcpUrl, 'Use HTTPS, or HTTP on localhost only, without embedded credentials, query strings, or fragments.');
const relativeWorkingDirectorySchema = z.string().trim().min(1).max(1_024).refine(value => {
  if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value) || /^[A-Za-z]:/.test(value)) return false;
  return value.split(/[\\/]/).every(part => part !== '..' && part !== '');
}, 'Working directory must be relative to the allocated session worktree and cannot traverse outside it.');

const stdioMcpServerSchema = z.object({
  name: mcpNameSchema,
  enabled: z.boolean().default(false),
  transport: z.literal('stdio'),
  command: safeText(1_024, true),
  args: z.array(safeText()).max(128).default([]),
  cwd: relativeWorkingDirectorySchema.optional(),
  env_vars: z.array(envReferenceSchema).max(64).default([]),
}).strict();

const httpHeaderReferenceSchema = z.object({
  header: z.string().trim().min(1).max(128).regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, 'Enter a valid HTTP header name.'),
  env_var: envReferenceSchema,
}).strict();

const streamableHttpMcpServerSchema = z.object({
  name: mcpNameSchema,
  enabled: z.boolean().default(false),
  transport: z.literal('streamable_http'),
  url: mcpUrlSchema,
  bearer_token_env_var: envReferenceSchema.optional(),
  env_http_headers: z.array(httpHeaderReferenceSchema).max(32).default([]),
}).strict();

const mcpServerUnion = z.discriminatedUnion('transport', [stdioMcpServerSchema, streamableHttpMcpServerSchema]);
export const McpServerConfigSchema = mcpServerUnion.superRefine((value, context) => {
  if (value.transport === 'stdio') {
    if (value.args.some(argument => /^--?(?:api[_-]?key|token|access[_-]?token|password|client[_-]?secret|secret)(?:$|=)/i.test(argument.trim()))) {
      context.addIssue({ code: 'custom', path: ['args'], message: 'Pass credential names through environment-variable references, not credential arguments.' });
    }
    return;
  }
  const names = value.env_http_headers.map(item => item.header.toLowerCase());
  if (new Set(names).size !== names.length) context.addIssue({ code: 'custom', path: ['env_http_headers'], message: 'HTTP header names must be unique, ignoring case.' });
  if (value.env_http_headers.some(item => item.header.toLowerCase() === 'authorization') && value.bearer_token_env_var) {
    context.addIssue({ code: 'custom', path: ['env_http_headers'], message: 'Use either a bearer token reference or an Authorization header reference, not both.' });
  }
});
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const McpServersSchema = z.array(McpServerConfigSchema).max(64).superRefine((servers, context) => {
  const names = new Set<string>();
  servers.forEach((server, index) => {
    if (names.has(server.name)) context.addIssue({ code: 'custom', path: [index, 'name'], message: 'Server names must be unique within this project.' });
    names.add(server.name);
  });
});

export function projectMcpProviderKey(projectId: string, name: string): string {
  const projectKey = createHash('sha256').update(projectId).digest('hex').slice(0, 12);
  return `mcp_${projectKey}_${name}`;
}
