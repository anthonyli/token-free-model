import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const desktop = import.meta.dirname;
const root = resolve(desktop, '..');
const { version } = JSON.parse(readFileSync(join(root, 'package.json')));
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid package version');
const portableOnly = process.argv.includes('--portable-only');
const target = 'windows-amd64';
const out = join(root, 'dist', 'installers', version);
const base = 'TFM-' + version + '-' + target;
const nodeVersion = 'v22.23.5';
const node = 'node-' + nodeVersion + '-win-x64';
const checksum = '4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3';
const run = (program, args, cwd, env = process.env) => execFileSync(program, args, { cwd, env, stdio: 'inherit' });

mkdirSync(out, { recursive: true });
const stage = mkdtempSync(join(root, 'dist', '.win-'));
try {
  // Run the project's pinned MyGo tool in a fresh directory. Its NSIS
  // installer and our portable ZIP should contain the same executable and data.
  for (const file of readdirSync(desktop)) {
    if (['go.mod','go.sum','release.pub'].includes(file) || file.endsWith('.go') && !file.endsWith('_test.go')) {
      copyFileSync(join(desktop, file), join(stage, file));
    }
  }
  cpSync(join(desktop, 'ui'), join(stage, 'ui'), { recursive: true });
  copyFileSync(join(root, 'assets/brand/icon.png'), join(stage, 'icon.png'));
  writeFileSync(join(stage, 'mygo.json'), JSON.stringify({
    name: 'TF', slug: 'tfm', identifier: 'me.sangmu.token-free-model', version,
    publisher: 'Anthony Li', icon: 'icon.png', license: 'Apache-2.0',
  }));
  const resources = join(stage, 'resources');
  run(process.execPath, [join(desktop, 'stage-gateway.mjs'), resources], desktop);

  const archive = join(stage, 'node.zip');
  if (process.env.TFM_WINDOWS_NODE_ZIP) {
    copyFileSync(resolve(process.env.TFM_WINDOWS_NODE_ZIP), archive);
  } else {
    run('curl', ['-fsSL', '--retry', '3', '--max-time', '180', '-o', archive,
      'https://nodejs.org/dist/' + nodeVersion + '/' + node + '.zip'], stage);
  }
  if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== checksum) {
    throw new Error('Node.js ZIP does not match the pinned SHA-256');
  }
  // Keep native tar arguments relative, even under a non-ASCII user profile.
  run('tar', ['-xf', 'node.zip', node + '/node.exe', node + '/LICENSE', node + '/node_modules/npm'], stage);
  renameSync(join(stage, node), join(resources, 'runtime'));

  const mygo = execFileSync('go', ['list', '-m', '-f', '{{.Version}}', 'github.com/egoist/mygo'],
    { cwd: desktop, encoding: 'utf8' }).trim();
  run('go', ['run', 'github.com/egoist/mygo/cmd/mygo@' + mygo, 'build', '-platform', 'windows/amd64',
    ...(portableOnly ? ['-skip-installer'] : [])], stage,
    { ...process.env, CGO_ENABLED: '0', MYGO_LDFLAGS: '-X main.desktopBuild=' + Date.now() });
  const app = join(stage, 'dist', target);
  const setup = base + '-setup.exe';
  if (!portableOnly) renameSync(join(app, 'tfm-setup-' + version + '-amd64.exe'), join(stage, setup));
  const zip = base + '.zip';
  // Windows and macOS both ship bsdtar. Archive only the installed files.
  run('tar', ['-a', '-cf', zip, 'TF.exe', ...readdirSync(resources)], app);
  renameSync(join(app, zip), join(stage, zip));
  for (const file of portableOnly ? [zip] : [zip, setup]) {
    renameSync(join(stage, file), join(out, file));
    console.log(join(out, file));
  }
} finally {
  rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
}
