import type {Snapshot} from './chat.js';
import {SOURCE_BADGES} from './app-helpers.js';
import {builtinSlashItems, commandByName, commandGroups} from './commands.js';
import {tr} from './locale.js';
import type {Choice, SlashItem} from './panels.js';
import {oneLine} from './text.js';

export function slashItems(
  commands: Snapshot['commands'],
  hasWorkspace: boolean,
  ready = false,
): SlashItem[] {
  const builtins = builtinSlashItems(hasWorkspace);
  if (ready && !commands.some((c) => c.name.toLowerCase() === 'btw'))
    builtins.push({command: '/btw', description: tr('临时追问', 'Side question')});
  if (ready && !commands.some((c) => c.name.toLowerCase() === 'review'))
    builtins.push({command: '/review', description: tr('代码审查', 'Code review')});
  const seen = new Set(builtins.map((item) => item.command));
  const dynamic: SlashItem[] = [];
  for (const cmd of commands) {
    if (cmd.name.startsWith('__')) continue;
    const name = '/' + cmd.name;
    if (seen.has(name) || commandByName.get(name)?.hidden) continue;
    seen.add(name);
    dynamic.push({
      command: name,
      fromPi: true,
      description: oneLine(cmd.description || tr('Pi 命令', 'Pi command')),
      badge: SOURCE_BADGES[cmd.source] ?? cmd.source,
    });
  }
  return [...builtins, ...dynamic];
}

export function commandChoices(items: readonly SlashItem[], run: (item: SlashItem) => void): Choice[] {
  const groups = new Map(Object.keys(commandGroups).map((group) => [group, [] as Choice[]]));
  const aliases = new Map(
    [...commandByName.values()].filter((e) => e.alias).map((e) => [e.alias, e.command]),
  );
  const dynamicAliases = new Map<string, string>([
    ['/side-question', '/btw'],
    ['/code-review', '/review'],
  ]);
  const builtinAliasNames = new Set(dynamicAliases.values());
  for (const item of items) {
    if (!item.fromPi && builtinAliasNames.has(item.command)) continue;
    const entry = item.fromPi ? undefined : commandByName.get(item.command);
    if (entry?.alias) continue;
    const group = entry?.group ?? 'extensions';
    const shortcut = entry?.shortcut;
    const detail =
      shortcut && !item.description.includes(shortcut)
        ? shortcut + ' · ' + item.description
        : item.description;
    groups.get(group)!.push({
      label: item.command,
      group: commandGroups[group],
      detail,
      search: entry
        ? [
            entry.zh,
            entry.en,
            aliases.get(item.command),
            dynamicAliases.get(item.command),
            shortcut,
            commandGroups[group],
          ].join(' ')
        : item.badge,
      action: () => run(item),
    });
  }
  return [...groups.values()].flat();
}

export function matchingSlashItems(items: readonly SlashItem[], prefix: string) {
  const exact: SlashItem[] = [];
  const starts: SlashItem[] = [];
  const other: SlashItem[] = [];
  const needle = prefix.toLowerCase();
  for (const item of items) {
    const command = item.command.toLowerCase();
    if (command === needle) exact.push(item);
    else if (commandByName.get(command)?.alias) continue;
    else if (command.startsWith(needle)) starts.push(item);
    else if (command.includes(needle) || item.description.toLowerCase().includes(needle.slice(1)))
      other.push(item);
  }
  return [...exact, ...starts, ...other];
}
