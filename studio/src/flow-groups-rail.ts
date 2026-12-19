import { Component, EventEmitter, Input, OnChanges, Output } from '@angular/core';
import { parse, stringify } from 'yaml';
import { FLOW_GROUPS_PATH, addFlowGroup, assignFlowGroup, emptyFlowGroups, groupTree, removeFlowGroup, updateFlowGroup, validateFlowGroups, type FlowGroup, type FlowGroups } from '../../src/knowledge/flow-groups.js';
import type { WorkflowFile } from './flow-model';

export function readFlowGroups(files: Array<{ path: string; content: string }>): FlowGroups {
  const file = files.find(item => item.path === FLOW_GROUPS_PATH);
  return file ? validateFlowGroups(parse(file.content, { uniqueKeys: true, maxAliasCount: 25 })) : emptyFlowGroups();
}
export const dumpFlowGroups = (data: FlowGroups) => stringify(data, { lineWidth: 0 });

type Row = { key: string; kind: 'group' | 'flow' | 'ungrouped'; depth: number; group?: FlowGroup; flow?: WorkflowFile };
type Edit = { kind: 'create' | 'rename' | 'moveGroup' | 'moveFlow' | 'delete'; id: string; name: string; parent: string };

@Component({
  selector: 'umb-flow-groups-rail',
  standalone: true,
  template: `
    <div class="rail-heading">
      <span>PROJECT FLOWS</span>
      <div class="rail-actions">
        <button type="button" (click)="start('create')" [disabled]="editingDisabled" aria-label="Create group" title="Create group">+ Group</button>
        <button type="button" (click)="newFlow.emit()" [disabled]="busy" aria-label="Create a flow" title="Create flow">+</button>
      </div>
    </div>
    @if (edit; as form) {
      <form class="group-form" (submit)="submit($event)">
        <strong>{{ formTitle(form.kind) }}</strong>
        @if (form.kind === 'create' || form.kind === 'rename') {
          <label>Group name <input required maxlength="120" [value]="form.name" (input)="form.name = value($event)" /></label>
        }
        @if (form.kind === 'moveGroup' || form.kind === 'moveFlow') {
          <label>Destination
            <select [value]="form.parent" (change)="form.parent = value($event)">
              <option value="">{{ form.kind === 'moveFlow' ? 'Ungrouped' : 'Top level' }}</option>
              @for (option of destinations(form); track option.id) { <option [value]="option.id">{{ option.label }}</option> }
            </select>
          </label>
        }
        @if (form.kind === 'delete') {
          <p>Direct flows and subgroups move to the parent. Conflicting subgroup names receive a number.</p>
        }
        @if (error) { <p role="alert">{{ error }}</p> }
        <div class="form-actions">
          <button type="submit" [disabled]="editingDisabled">{{ form.kind === 'delete' ? 'Delete group' : 'Save' }}</button>
          <button type="button" (click)="edit = null; error = ''">Cancel</button>
        </div>
      </form>
    }
    <div class="group-list">
      @for (row of rows; track row.key) {
        <div class="tree-row" [style.padding-left.px]="Math.min(row.depth, 16) * 12">
          @if (row.kind === 'group' && row.group; as group) {
            <button type="button" class="group-toggle" (click)="toggle(group.id)" [attr.aria-expanded]="!collapsed.has(group.id)">
              <span aria-hidden="true">{{ collapsed.has(group.id) ? '▸' : '▾' }}</span><strong>{{ group.name }}</strong>
            </button>
            <details class="actions" #menu>
              <summary [attr.aria-label]="'Actions for ' + group.name">⋯</summary>
              <div class="action-menu">
                <button type="button" (click)="start('create', group.id); menu.open = false" [disabled]="editingDisabled">Add subgroup</button>
                <button type="button" (click)="start('rename', group.id); menu.open = false" [disabled]="editingDisabled">Rename</button>
                <button type="button" (click)="start('moveGroup', group.id); menu.open = false" [disabled]="editingDisabled">Move</button>
                <button type="button" (click)="exportGroup.emit(group.id); menu.open = false" [disabled]="editingDisabled">Export group</button>
                <button type="button" (click)="start('delete', group.id); menu.open = false" [disabled]="editingDisabled">Delete group</button>
              </div>
            </details>
          } @else if (row.kind === 'ungrouped') {
            <button type="button" class="group-toggle" (click)="toggle('')"
              [attr.aria-expanded]="!collapsed.has('')"><span aria-hidden="true">{{ collapsed.has('') ? '▸' : '▾' }}</span><strong>Ungrouped</strong></button>
          } @else if (row.flow; as flow) {
            <button type="button" class="flow-link" [class.active]="flow.path === selectedPath" (click)="selectFlow.emit(flow.path)"
              [disabled]="busy" [attr.aria-current]="flow.path === selectedPath ? 'page' : null">
              <span class="flow-icon" aria-hidden="true">{{ flow.doc.name.slice(0, 1).toUpperCase() }}</span>
              <span class="flow-copy"><b>{{ flow.doc.name }}</b><small>{{ flow.doc.id }}</small></span>
              @if (flow.isDraft) { <span class="flow-version">Draft</span> }
            </button>
            <button type="button" class="move-flow" (click)="start('moveFlow', flow.doc.id)" [disabled]="editingDisabled"
              [attr.aria-label]="'Move ' + flow.doc.name + ' (' + flow.doc.id + ')'">↗</button>
          }
        </div>
      } @empty { <p class="empty">No flows in this project yet.</p> }
    </div>
  `,
  styles: [`
    :host{display:block;color:inherit}
    .rail-heading,.rail-actions,.tree-row,.form-actions{display:flex;align-items:center;gap:6px}
    .rail-heading{justify-content:space-between;margin-bottom:12px;color:#a9bcbb;font-size:10px;letter-spacing:.1em;font-weight:700}
    button,summary,select,input{font:inherit}
    button,summary{cursor:pointer}
    button:disabled{opacity:.45;cursor:not-allowed}
    .rail-actions button,.form-actions button,.move-flow{border:1px solid #43565e;background:#20343d;color:#e2b391;border-radius:4px;padding:4px 7px;font-size:11px}
    .group-list{display:grid;gap:3px}
    .tree-row{position:relative;min-width:0;gap:3px}
    .group-toggle,.flow-link{min-width:0;flex:1;text-align:left;border:1px solid transparent;background:transparent;color:#d6e1dd;border-radius:5px;display:flex;align-items:center;gap:7px}
    .group-toggle{padding:8px 4px;font-size:12px}
    .group-toggle strong,.flow-copy b,.flow-copy small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .flow-link{padding:7px 4px}
    .flow-link:hover,.group-toggle:hover,.flow-link.active{background:#233943;border-color:#40555e}
    .flow-icon{display:grid;place-items:center;width:24px;height:24px;flex:none;border-radius:4px;background:#2b4147;color:#e2b391;font-size:11px}
    .flow-copy{display:grid;gap:2px;min-width:0;font-size:11px}.flow-copy small,.flow-version,.empty{font-size:9px;color:#9dafae}
    .actions{position:relative;color:#b3c5c2}.actions summary{list-style:none;padding:5px;font-size:17px}.actions summary::-webkit-details-marker{display:none}
    .action-menu{position:absolute;right:0;top:100%;z-index:5;display:grid;min-width:120px;background:#1b303a;border:1px solid #465e68;border-radius:5px;padding:4px;box-shadow:0 5px 15px #0005}
    .action-menu button{background:transparent;border:0;color:#d9e4df;text-align:left;padding:6px;font-size:11px}.action-menu button:hover{background:#304751}
    .group-form{display:grid;gap:8px;margin-bottom:10px;padding:9px;border:1px solid #43565e;border-radius:5px;background:#192b34;font-size:11px}
    .group-form label{display:grid;gap:4px}.group-form input,.group-form select{width:100%;min-width:0;box-sizing:border-box;background:#10212a;color:#e0e9e4;border:1px solid #43565e;border-radius:4px;padding:5px}
    .group-form p{margin:0;line-height:1.4}.group-form [role=alert]{color:#ffb5a5}.move-flow{padding:3px 5px}
  `],
})
export class FlowGroupsRailComponent implements OnChanges {
  @Input() groups: FlowGroups = emptyFlowGroups();
  @Input() flows: WorkflowFile[] = [];
  @Input() selectedPath = '';
  @Input() busy = false;
  @Input() editingDisabled = false;
  @Output() selectFlow = new EventEmitter<string>();
  @Output() newFlow = new EventEmitter<void>();
  @Output() groupsChanged = new EventEmitter<FlowGroups>();
  @Output() exportGroup = new EventEmitter<string>();
  readonly Math = Math;
  collapsed = new Set<string>();
  rows: Row[] = [];
  edit: Edit | null = null;
  error = '';
  ngOnChanges(): void { this.buildRows(); }
  value(event: Event): string { return (event.target as HTMLInputElement | HTMLSelectElement).value; }
  toggle(id: string): void { if (this.collapsed.has(id)) this.collapsed.delete(id); else this.collapsed.add(id); this.buildRows(); }
  private buildRows(): void {
    const children = new Map<string | null, FlowGroup[]>(), flows = new Map<string | null, WorkflowFile[]>();
    for (const group of this.groups.groups) { const list = children.get(group.parent_id) ?? []; list.push(group); children.set(group.parent_id, list); }
    const memberships = new Map(Object.entries(this.groups.memberships));
    for (const flow of this.flows) { const parent = memberships.get(flow.doc.id) ?? null; const list = flows.get(parent) ?? []; list.push(flow); flows.set(parent, list); }
    for (const list of children.values()) list.sort((a, b) => a.name.localeCompare(b.name));
    const result: Row[] = [], stack: Row[] = [];
    const roots = children.get(null) ?? [];
    stack.push({ key: 'ungrouped', kind: 'ungrouped', depth: 0 });
    for (let i = roots.length - 1; i >= 0; i--) stack.push({ key: 'g:' + roots[i]!.id, kind: 'group', group: roots[i], depth: 0 });
    while (stack.length) {
      const row = stack.pop()!; result.push(row);
      if (row.kind === 'flow') continue;
      const id = row.group?.id ?? null;
      if (this.collapsed.has(id ?? '')) continue;
      const ownFlows = flows.get(id) ?? [], subgroups = id === null ? [] : children.get(id) ?? [];
      for (let i = ownFlows.length - 1; i >= 0; i--) stack.push({ key: 'f:' + ownFlows[i]!.path, kind: 'flow', flow: ownFlows[i], depth: row.depth + 1 });
      for (let i = subgroups.length - 1; i >= 0; i--) stack.push({ key: 'g:' + subgroups[i]!.id, kind: 'group', group: subgroups[i], depth: row.depth + 1 });
    }
    this.rows = result;
  }
  start(kind: Edit['kind'], id = ''): void {
    if (this.editingDisabled) return;
    const group = this.groups.groups.find(item => item.id === id);
    this.edit = { kind, id, name: kind === 'rename' ? group?.name ?? '' : '', parent: kind === 'create' ? id : kind === 'moveFlow' ? new Map(Object.entries(this.groups.memberships)).get(id) ?? '' : group?.parent_id ?? '' };
    this.error = '';
  }
  formTitle(kind: Edit['kind']): string { return ({ create: 'Create group', rename: 'Rename group', moveGroup: 'Move group', moveFlow: 'Move flow', delete: 'Delete group' })[kind]; }
  destinations(form: Edit): Array<{ id: string; label: string }> {
    const excluded = new Set(form.kind === 'moveGroup' ? groupTree(this.groups, form.id).map(g => g.id) : []);
    const byId = new Map(this.groups.groups.map(g => [g.id, g]));
    return this.groups.groups.filter(g => !excluded.has(g.id)).map(g => {
      const path = [g.name]; let parent = g.parent_id;
      while (parent && path.length < 20) { const next = byId.get(parent); if (!next) break; path.unshift(next.name); parent = next.parent_id; }
      return { id: g.id, label: path.join(' / ') };
    }).sort((a, b) => a.label.localeCompare(b.label));
  }
  submit(event: Event): void {
    event.preventDefault(); const form = this.edit; if (!form || this.editingDisabled) return;
    try {
      let next = this.groups;
      if (form.kind === 'create') next = addFlowGroup(next, 'g_' + crypto.randomUUID(), form.name, form.parent || null);
      if (form.kind === 'rename') next = updateFlowGroup(next, form.id, { name: form.name });
      if (form.kind === 'moveGroup') next = updateFlowGroup(next, form.id, { parent_id: form.parent || null });
      if (form.kind === 'moveFlow') next = assignFlowGroup(next, form.id, form.parent || null);
      if (form.kind === 'delete') next = removeFlowGroup(next, form.id);
      if (form.kind === 'create' && form.parent) this.collapsed.delete(form.parent);
      this.edit = null; this.error = ''; this.groupsChanged.emit(next);
    } catch (error) { this.error = error instanceof Error ? error.message : 'Could not update groups.'; }
  }
}
