// Invoked after codesign verification. Normal builds never read the release key.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const publicFile = join(here, 'release.pub');
const secretFile = process.env.TFM_RELEASE_KEY || join(homedir(), '.config/token-free-model/release.pem');
const encodePublic = key => key.export({format:'jwk'}).x;
const [mode, app, arch, version, build, original] = process.argv.slice(2);
if (!['release','local','sign'].includes(mode) || !/^[1-9]\d*$/.test(build)) throw Error('无效的构建参数');

const product = 'token-free-model';
const output = dirname(app);
const archive = mode === 'sign' ? original : join(output, 'TFM-'+version+'-macos-'+arch+'.zip');
const manifest = 'TFM-macos-'+arch+'.json';
const details = spawnSync('/usr/bin/codesign', ['-d','--verbose=4',app], {encoding:'utf8'});
const cdhash = details.stderr.match(/^CDHash=([a-f0-9]{40})$/m)?.[1];
if (details.status || !cdhash || !/^(arm64|amd64)$/.test(arch) || !/^\d+\.\d+\.\d+$/.test(version))
  throw Error('请检查应用签名、芯片架构和版本号');
// For a reviewed draft, sign the exact bytes downloaded from GitHub.
if (mode !== 'sign') execFileSync('/usr/bin/ditto', ['-c','-k','--norsrc','--keepParent',app,archive]);
const zip = readFileSync(archive);
const sha256 = createHash('sha256').update(zip).digest('hex');
const payload = JSON.stringify({product, platform:'darwin', arch, version, build:Number(build), bytes:zip.length, sha256, cdhash});

if (mode === 'release' || mode === 'sign') {
  const key = createPrivateKey(readFileSync(secretFile));
  if (encodePublic(createPublicKey(key)) !== readFileSync(publicFile,'utf8').trim()) throw Error('发布密钥与客户端公钥不匹配');
  const signature = sign(null, Buffer.from(payload), key).toString('base64');
  const release = mode === 'sign' ? dirname(archive) : join(here, '../dist/releases', version);
  mkdirSync(release, {recursive:true});
  if (mode === 'release') copyFileSync(archive, join(release, 'TFM-'+version+'-macos-'+arch+'.zip'));
  writeFileSync(join(release,manifest), JSON.stringify({payload,signature})+'\n');
  if (mode === 'sign') process.exit(0);
  console.log('已生成签名更新包', release);
}

// Publish the small receipt last, so a running app never reads a partial zip.
const feed = join(homedir(), 'Library/Application Support', 'me.sangmu.token-free-model', 'updates', arch);
mkdirSync(feed, {recursive:true,mode:0o700});
const current = join(feed, 'local.json');
let old;
try { old = JSON.parse(readFileSync(current,'utf8')); } catch (error) {
  if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
}
if (old?.build >= Number(build)) process.exit(0);
const filename = join(feed,'local-'+build+'.zip');
copyFileSync(archive,filename+'.tmp');
renameSync(filename+'.tmp',filename);
writeFileSync(current+'.'+build,payload,{mode:0o600});
renameSync(current+'.'+build,current);
if (Number.isSafeInteger(old?.build)) rmSync(join(feed,'local-'+old.build+'.zip'),{force:true});
