import * as v from 'vscode';
import { Training } from '../parsing/problem';
import { dateOf } from '../storage/workspace-store';

export type Item = v.TreeItem & { children?: Item[] };
type Label = { text: string; icon: string };

export class Tree implements v.TreeDataProvider<Item> {
  readonly changes = new v.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changes.event;
  private roots: Item[] = [];

  getTreeItem(item: Item) { return item; }
  getChildren(item?: Item) { return item ? item.children ?? [] : this.roots; }

  update(t: Training, score?: (doc: number) => Label, summary?: (ids: number[]) => string) {
    const years = new Map<string, Item>();
    for (const chapter of t.chapters) {
      const first = chapter.pids.map(n => t.problems.get(n)).find(p => p && dateOf(p.pid));
      const date = first && dateOf(first.pid);
      const key = date?.year ?? '其他';
      let year = years.get(key);
      if (!year) {
        year = new v.TreeItem(key, v.TreeItemCollapsibleState.Collapsed);
        year.id = 'year.' + key;
        year.children = [];
        years.set(key, year);
      }
      const title = date ? `${date.month} 月 · ${chapter.title}` : chapter.title;
      const group: Item = new v.TreeItem(title, v.TreeItemCollapsibleState.Collapsed);
      group.id = year.id + '.' + year.children!.length;
      group.description = summary?.(chapter.pids) ?? chapter.pids.length + ' 题';
      group.tooltip = title + '\n' + group.description;
      group.children = chapter.pids.map(n => {
        const p = t.problems.get(n);
        if (!p) {
          const item = new v.TreeItem('#' + n + ' · 缺失或不可见');
          item.iconPath = new v.ThemeIcon('warning');
          return item;
        }
        const label = score?.(n);
        const item = new v.TreeItem(p.pid + '  ' + p.title);
        item.id = group.id + '.' + n;
        item.description = label?.text;
        item.tooltip = [p.pid + '  ' + p.title, label?.text].filter(Boolean).join('\n');
        item.iconPath = new v.ThemeIcon(label?.icon ?? 'circle-outline');
        item.command = { command: 'csp.openProblem', title: '打开题目', arguments: [n] };
        item.contextValue = 'problem';
        return item;
      });
      year.children!.push(group);
    }
    this.roots = [...years.values()];
    this.changes.fire();
  }
}
