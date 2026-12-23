import path from 'node:path';
import { z } from 'zod';

export function isAbsoluteRepositoryPath(value: string): boolean {
  return path.isAbsolute(value) || path.win32.isAbsolute(value);
}

/** Return a stable, credential-free identity for the configured Git remote. */
export function normalizeRepositoryRemoteIdentity(value: string): string | undefined {
  const input = value.trim();
  if (!input || /[\r\n\0]/.test(input)) return undefined;

  const scp = input.match(/^(?:[^@/:\s]+@)?([^/:\s]+):(.+)$/);
  if (scp && !input.includes('://')) {
    const host = scp[1]!.toLowerCase(), remotePath = scp[2]!.replace(/^\/+/, '');
    if (!remotePath || remotePath.split('/').some(part => part === '..')) return undefined;
    return `ssh://${host}/${remotePath}`;
  }

  try {
    const url = new URL(input);
    if (!['http:', 'https:', 'ssh:', 'file:'].includes(url.protocol) || url.search || url.hash) return undefined;
    if (url.protocol === 'file:') {
      if (url.username || url.password || !url.pathname || url.hostname && url.hostname !== 'localhost') return undefined;
      return `file://${url.pathname.replace(/\/$/, '')}`;
    }
    if (!url.hostname || url.pathname.split('/').some(part => part === '..')) return undefined;
    // Credentials belong to Git's credential helper, never to the project config.
    url.username = '';
    url.password = '';
    url.hostname = url.hostname.toLowerCase();
    url.pathname = url.pathname.replace(/\/$/, '');
    return url.href.replace(/\/$/, '');
  } catch {
    return undefined;
  }
}

const repositoryPathSchema = z.string().trim().min(1).max(2048)
  .refine(isAbsoluteRepositoryPath, 'Repository path must be absolute.');
const remoteNameSchema = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const remoteUrlSchema = z.string().trim().min(1).max(2048)
  .refine(value => normalizeRepositoryRemoteIdentity(value) === value.trim(), 'Remote identity must be a credential-free HTTP(S), SSH, or file URL.');

export const repositoryConfigSchema = z.object({
  path: repositoryPathSchema,
  remote_name: remoteNameSchema,
  remote_url: remoteUrlSchema,
}).strict();

export const developmentRepositoryConfigSchema = repositoryConfigSchema.extend({
  base_branch: z.string().trim().min(1).max(255).regex(/^[^\r\n\0]+$/),
}).strict();

export const projectRepositoriesSchema = z.object({
  development: developmentRepositoryConfigSchema.optional(),
  test_qa: repositoryConfigSchema.optional(),
  security_qa: repositoryConfigSchema.optional(),
}).strict();

export type RepositoryConfig = z.infer<typeof repositoryConfigSchema>;
export type DevelopmentRepositoryConfig = z.infer<typeof developmentRepositoryConfigSchema>;
export type ProjectRepositories = z.infer<typeof projectRepositoriesSchema>;
export type RepositoryRole = keyof ProjectRepositories;
