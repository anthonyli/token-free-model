import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';

// Keep existing budgets and plugin accounts together, without copying secrets.
export function dataDirectory(cwd = process.cwd()) {
  const current = resolve(cwd, '.tfm');
  if (lstatSync(current, { throwIfNoEntry: false })) return current;
  const legacy = resolve(cwd, '.open-free-llm');
  return lstatSync(legacy, { throwIfNoEntry: false })?.isDirectory() ? legacy : current;
}
