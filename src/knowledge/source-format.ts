import { parse } from 'yaml';

export function isWorkflowJson(filename: string): boolean {
  return /\.json$/i.test(filename);
}

export function parseKnowledgeSource(filename: string, content: string): unknown {
  return isWorkflowJson(filename) ? JSON.parse(content) : parse(content, { uniqueKeys: true, maxAliasCount: 25 });
}

export function isKnowledgeSource(filename: string): boolean {
  return /\.ya?ml$/i.test(filename) || /^workflows[\\/].+\.json$/i.test(filename);
}

export function formatWorkflowJson(doc: unknown): string {
  return JSON.stringify(doc, null, 2) + '\n';
}
