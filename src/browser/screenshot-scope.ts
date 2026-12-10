import { createHash } from 'node:crypto';
import { z } from 'zod';

const jira = /^[A-Za-z][A-Za-z0-9_]{0,79}-[1-9][0-9]{0,18}$/;
const github = /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{1,100})#([1-9][0-9]{0,18})$/;
const ado = /^ado:([1-9][0-9]{0,9})$/i;

export function screenshotTicketFolder(ticket: string): string | undefined {
  if (jira.test(ticket)) return ticket.toUpperCase();
  const gh = github.exec(ticket);
  if (gh && gh[2] !== '.' && gh[2] !== '..') return ['github', gh[1], gh[2], gh[3]].join('~').toLowerCase();
  const workItem = ado.exec(ticket);
  if (workItem && Number(workItem[1]) <= 2147483647) return 'azure~' + workItem[1];
  return undefined;
}

export const screenshotTicket = z.string().max(170).refine(value => Boolean(screenshotTicketFolder(value)),
  'Use an exact Jira key, GitHub owner/repo#number, or ado:<work item ID>.');

export function screenshotProjectFolder(projectId: string): string {
  // The digest keeps even same-root projects with case-only ID differences separate on Windows.
  const name = projectId.toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 48);
  const digest = createHash('sha256').update(projectId).digest('hex').slice(0, 12);
  return 'project-' + name + '--' + digest;
}
