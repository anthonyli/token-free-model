import { GatewayError } from './errors.js';
import { builtinGroups } from './builtin-groups.js';

function bad(message) {
  throw new GatewayError(message, { code: 'invalid_config' });
}

export function normalizeGroups(groups = {}) {
  if (!groups || typeof groups !== 'object' || Array.isArray(groups)) bad('groups 必须是分组对象');
  return Object.fromEntries(Object.entries(groups).map(([id, members]) => {
    if (!/^[a-zA-Z0-9\p{Script=Han}][a-zA-Z0-9_\p{Script=Han}-]{0,47}$/u.test(id)) {
      bad('分组名需为 1 到 48 个中英文、数字、下划线或短横线，以中英文或数字开头');
    }
    if (!Array.isArray(members) || !members.length || members.some((model) =>
      typeof model !== 'string' || model.startsWith('group/') || model.trim() !== model ||
      !/^[a-z0-9][a-z0-9._-]{0,63}\/[^\r\n*]{1,512}$/.test(model))) {
      bad('分组至少需要一个完整的 渠道/模型ID，不支持嵌套分组或通配符');
    }
    return [id, [...new Set(members)]];
  }));
}

export function automatic(model) {
  return model === 'auto' || model === 'auto-local' || model.startsWith('group/');
}

// Preserve existing model and group IDs. The long alias remains valid after
// a conflicting user group is renamed, so previously copied names still work.
export function builtinRoutes({ providers, groups }) {
  if (Array.isArray(providers) && providers.some(p => p?.id === 'group')) return [];
  return builtinGroups.map(group => {
    const key = group.id.slice(6);
    const alternate = 'group/builtin/' + key;
    return { ...group, match: group.id, alternate, id: Object.hasOwn(groups ?? {}, key) ? alternate : group.id };
  });
}

// Only user groups count here. Built-in groups like chat would otherwise
// make almost every model a grouped model.
export function groupOrder(group, entries, groupedIDs) {
  const available = new Map(entries.map(e => [e.publicID, e]));
  const ordered = [];
  for (const id of group) {
    const entry = available.get(id);
    if (entry) {
      ordered.push(entry);
      available.delete(id);
    }
  }
  const ungrouped = [];
  for (const entry of available.values()) {
    (groupedIDs.has(entry.publicID) ? ordered : ungrouped).push(entry);
  }
  return ordered.concat(ungrouped);
}
