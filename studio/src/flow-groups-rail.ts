import { ChangeDetectorRef, Component, ElementRef, EventEmitter, HostListener, inject, Input, OnChanges, OnDestroy, OnInit, Output, ViewChild } from '@angular/core';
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
  templateUrl: './flow-groups-rail.html',
  styleUrl: './flow-groups-rail.css',
})
export class FlowGroupsRailComponent implements OnChanges, OnInit, OnDestroy {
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
  openMenu: string | null = null;
  private readonly changeDetector = inject(ChangeDetectorRef);
  private menuAnchor: HTMLButtonElement | null = null;
  private readonly onScroll = (event: Event): void => {
    if (!this.openMenu || (event.target instanceof Element && event.target.closest('.action-menu'))) return;
    this.openMenu = null;
    this.changeDetector.markForCheck();
  };
  ngOnInit(): void { document.addEventListener('scroll', this.onScroll, true); }
  ngOnDestroy(): void { document.removeEventListener('scroll', this.onScroll, true); }
  @HostListener('window:resize') onResize(): void { this.openMenu = null; }
  @HostListener('document:pointerdown', ['$event']) onPointerDown(event: PointerEvent): void {
    if (!this.openMenu) return;
    const target = event.target;
    if (target instanceof Element && (target.closest('.action-menu') || this.menuAnchor?.contains(target))) return;
    this.openMenu = null;
  }
  @ViewChild('actionMenu') set actionMenu(menu: ElementRef<HTMLDivElement> | undefined) {
    const anchor = this.menuAnchor, element = menu?.nativeElement;
    if (!anchor || !element) return;
    const rect = anchor.getBoundingClientRect(), bounds = element.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.right - bounds.width, window.innerWidth - bounds.width - 8));
    const below = rect.bottom + 4, above = rect.top - bounds.height - 4;
    const top = below + bounds.height <= window.innerHeight - 8 ? below : Math.max(8, above);
    element.style.left = left + 'px';
    element.style.top = top + 'px';
    element.style.visibility = 'visible';
  }
  @ViewChild('editForm') set editForm(form: ElementRef<HTMLFormElement> | undefined) {
    if (!form) return;
    const element = form.nativeElement;
    queueMicrotask(() => {
      if (element.isConnected) element.querySelector<HTMLElement>('input, select, button[type=submit]')?.focus();
    });
  }
  ngOnChanges(): void {
    if (this.openMenu && !this.groups.groups.some(group => group.id === this.openMenu)) this.openMenu = null;
    this.buildRows();
  }
  toggleMenu(event: Event, id: string): void {
    this.menuAnchor = event.currentTarget as HTMLButtonElement;
    this.openMenu = this.openMenu === id ? null : id;
  }
  closeMenuOnFocusOut(event: FocusEvent, id: string): void {
    const entry = (event.currentTarget as HTMLElement).closest('.tree-entry');
    if (this.openMenu === id && !(event.relatedTarget instanceof Node && entry?.contains(event.relatedTarget))) this.openMenu = null;
  }
  closeMenu(event: Event, id: string): void {
    event.preventDefault();
    event.stopPropagation();
    const entry = (event.currentTarget as HTMLElement).closest('.tree-entry');
    if (this.openMenu === id) this.openMenu = null;
    entry?.querySelector<HTMLButtonElement>('.row-action')?.focus();
  }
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
    this.openMenu = null;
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
