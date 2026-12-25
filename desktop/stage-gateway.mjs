// Use the same allowlist for both desktop packages. Never copy a workspace,
// a provider file, or the user's installed plugins into a release.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const resources = resolve(process.argv[2]);
const root = dirname(import.meta.dirname);
const go = (...args) => execFileSync('go', args, { cwd: import.meta.dirname, encoding: 'utf8' }).trim();
const gateway = join(resources, 'gateway');
for (const file of [
  'bin/server.js', 'package.json', 'LICENSE', 'PRIVACY.md', 'THIRD_PARTY_NOTICES',
  'examples/agnes.config.json', 'config/providers.json', 'config/pricing.json',
  'config/offers.json', 'config/official-pages.json', 'config/agnes-prices.json',
  ...readdirSync(join(root, 'src')).filter(name => name.endsWith('.js')).map(name => 'src/' + name),
]) {
  const target = join(gateway, file);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(join(root, file), target);
}
copyFileSync(join(go('env', 'GOROOT'), 'LICENSE'), join(resources, 'License-go.txt'));
go('mod', 'download');
for (const mod of ['github.com/egoist/mygo', 'github.com/ebitengine/purego', 'golang.org/x/net', 'golang.org/x/text', 'golang.org/x/sys']) {
  const dir = go('list', '-m', '-f', '{{.Dir}}', mod);
  copyFileSync(join(dir, 'LICENSE'), join(resources, 'License-' + basename(mod) + '.txt'));
  if (readdirSync(dir).includes('PATENTS')) copyFileSync(join(dir, 'PATENTS'), join(resources, 'Patents-' + basename(mod) + '.txt'));
}
