/** Project metadata for the Studio flow tree. Flow IDs remain the identities of executable flows. */
export const FLOW_GROUPS_SOURCE = 'flow-groups.yaml';
export const FLOW_GROUPS_PATH = `knowledge/${FLOW_GROUPS_SOURCE}`;
export const MAX_FLOW_GROUPS = 8192;
export const MAX_GROUP_METADATA_BYTES = 16 * 1024 * 1024;
export const MAX_GROUP_BUNDLE_BYTES = 16 * 1024 * 1024;
export const MAX_GROUP_BUNDLE_FLOWS = 1000;
export const MAX_GROUP_BUNDLE_SCREENS = 2048;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/;

export type FlowGroup = { id: string; name: string; parent_id: string | null };
export type FlowGroups = { schema_version: 1; kind: 'flow_groups'; groups: FlowGroup[]; memberships: Record<string, string> };
export const emptyFlowGroups = (): FlowGroups => ({ schema_version: 1, kind: 'flow_groups', groups: [], memberships: {} });
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const keysOnly = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every(key => keys.includes(key));
const validId = (value: unknown): value is string => typeof value === 'string' && idPattern.test(value);
const nameKey = (name: string) => name.trim().toLowerCase();

export function validateFlowGroups(value: unknown, workflowIds?: ReadonlySet<string>): FlowGroups {
  if (!object(value) || !keysOnly(value, ['schema_version', 'kind', 'groups', 'memberships']) || value['schema_version'] !== 1 || value['kind'] !== 'flow_groups' || !Array.isArray(value['groups']) || value['groups'].length > MAX_FLOW_GROUPS || !object(value['memberships'])) throw new Error('Invalid flow group metadata.');
  const groups: FlowGroup[] = [], byId = new Map<string, FlowGroup>(), siblings = new Set<string>();
  for (const raw of value['groups']) {
    if (!object(raw) || !keysOnly(raw, ['id', 'name', 'parent_id'])) throw new Error('Invalid or duplicate flow group.');
    const { id, name, parent_id } = raw;
    if (!validId(id) || typeof name !== 'string' || !name.trim() || name.trim().length > 120 || !(parent_id === null || validId(parent_id)) || byId.has(id)) throw new Error('Invalid or duplicate flow group.');
    const group = { id, name: name.trim(), parent_id };
    const sibling = JSON.stringify([group.parent_id, nameKey(group.name)]);
    if (siblings.has(sibling)) throw new Error('A group with this name already exists under this parent.');
    siblings.add(sibling); byId.set(group.id, group); groups.push(group);
  }
  const done = new Set<string>();
  for (const group of groups) {
    const chain = new Set<string>(); let current: FlowGroup | undefined = group;
    while (current && !done.has(current.id)) {
      if (chain.has(current.id)) throw new Error('A flow group cannot contain itself.');
      chain.add(current.id);
      if (current.parent_id !== null && !byId.has(current.parent_id)) throw new Error('A parent group does not exist.');
      current = current.parent_id === null ? undefined : byId.get(current.parent_id);
    }
    for (const id of chain) done.add(id);
  }
  const entries = Object.entries(value['memberships']);
  if (entries.length > MAX_FLOW_GROUPS) throw new Error('Too many flow group assignments.');
  for (const [flow, group] of entries) {
    if (!validId(flow) || !validId(group) || !byId.has(group) || (workflowIds && !workflowIds.has(flow))) throw new Error('Invalid flow group assignment.');
  }
  return { schema_version: 1, kind: 'flow_groups', groups, memberships: Object.fromEntries(entries) as Record<string, string> };
}

export function uniqueGroupName(groups: FlowGroup[], parent: string | null, name: string, except?: string): string {
  const used = new Set(groups.filter(g => g.parent_id === parent && g.id !== except).map(g => nameKey(g.name)));
  const base = name.trim().slice(0, 120) || 'New group';
  if (!used.has(nameKey(base))) return base;
  for (let n = 2; ; n++) {
    const suffix = ` (${n})`, candidate = base.slice(0, 120 - suffix.length) + suffix;
    if (!used.has(nameKey(candidate))) return candidate;
  }
}

export function addFlowGroup(data: FlowGroups, id: string, name: string, parent_id: string | null): FlowGroups {
  return validateFlowGroups({ ...data, groups: [...data.groups, { id, name, parent_id }] });
}
export function updateFlowGroup(data: FlowGroups, id: string, patch: Partial<Pick<FlowGroup, 'name' | 'parent_id'>>): FlowGroups {
  if (!data.groups.some(g => g.id === id)) throw new Error('Group was not found.');
  return validateFlowGroups({ ...data, groups: data.groups.map(g => g.id === id ? { ...g, ...patch } : g) });
}
export function removeFlowGroup(data: FlowGroups, id: string): FlowGroups {
  const group = data.groups.find(g => g.id === id);
  if (!group) throw new Error('Group was not found.');
  const groups = data.groups.filter(g => g.id !== id).map(g => ({ ...g }));
  for (const child of groups.filter(g => g.parent_id === id)) {
    child.parent_id = group.parent_id;
    child.name = uniqueGroupName(groups, group.parent_id, child.name, child.id);
  }
  const memberships = Object.fromEntries(Object.entries(data.memberships).flatMap(([flow, parent]) => parent !== id ? [[flow, parent]] : group.parent_id === null ? [] : [[flow, group.parent_id]]));
  return validateFlowGroups({ ...data, groups, memberships });
}
export function assignFlowGroup(data: FlowGroups, flow: string, group: string | null): FlowGroups {
  const memberships = new Map(Object.entries(data.memberships));
  if (group === null) memberships.delete(flow); else memberships.set(flow, group);
  return validateFlowGroups({ ...data, memberships: Object.fromEntries(memberships) });
}

/** Parents precede children even if the source file lists them in another order. */
export function groupTree(data: FlowGroups, root: string): FlowGroup[] {
  const byParent = new Map<string | null, FlowGroup[]>();
  for (const group of data.groups) { const children = byParent.get(group.parent_id) ?? []; children.push(group); byParent.set(group.parent_id, children); }
  const first = data.groups.find(g => g.id === root);
  if (!first) throw new Error('Choose an existing group to export.');
  const result = [first];
  for (let i = 0; i < result.length; i++) result.push(...(byParent.get(result[i]!.id) ?? []));
  return result;
}
