// The NSH CLI and its matching renderer are distributed as release archives,
// not npm packages. Prefer an existing installation of the tested version.
// Otherwise install only under the project's ignored .nsh folder.
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const version = '0.12.0';
const digests = {
  'nsh-linux-x86_64.tar.gz': '51bfac1ad4a0cda659142aa786fb90de2f141ef26c8c93571348c13a9a693cb0',
  'nsh-linux-arm64.tar.gz': 'f944b07238214d1e625d49dde7a15652d838f759e44524fbe62a3a9ba0d3cbf3',
  'nsh-macos-x86_64.tar.gz': 'c916ac8ee3759f7e00db51b7b743e4acc367d6373632f37e61d9b019d578a10f',
  'nsh-macos-arm64.tar.gz': '630bf19f5a5c056029a3d6d87053ba3432773b0d5abc936663c8932dd75ed5b2',
  'nsh-windows-x86_64.zip': 'd2301b25c0356f74ff3fdbcf738a527f0eaec168ede43b5263639e7460073430',
  'nsh-windows-arm64.zip': 'd1f85ef423a95f34018ac3995e8ffd6a31f163f0d7d5bff82ad8c7e27293a606',
};
const root = resolve(import.meta.dir, '..');
const cache = join(root, '.nsh', 'tools');
const os = { darwin: 'macos', linux: 'linux', win32: 'windows' }[process.platform];
const arch = process.arch === 'x64' ? 'x86_64' : process.arch;
const runtime = join(cache, version + '-' + os + '-' + arch);
const executable = join(runtime, 'bin', os === 'windows' ? 'nsh.exe' : 'nsh');

async function extract(asset, temp) {
  const url = 'https://github.com/longbridge/nsh/releases/download/v' + version + '/' + asset;
  const path = join(temp, asset);
  console.error('Downloading ' + asset + ' from the NSH ' + version + ' release');
  const response = await fetch(url);
  if (!response.ok) throw new Error('Download failed (' + response.status + '): ' + url);
  await Bun.write(path, response);
  const sha = new Bun.CryptoHasher('sha256');
  for await (const chunk of Bun.file(path).stream()) sha.update(chunk);
  if (sha.digest('hex') !== digests[asset]) throw new Error('Checksum mismatch for ' + asset);
  const unpack = Bun.spawnSync(['tar', '-xf', path, '-C', temp], { stderr: 'inherit' });
  if (!unpack.success) throw new Error('Could not unpack ' + asset);
}

async function cli() {
  if (existsSync(executable)) return executable;
  const installed = Bun.which('nsh');
  if (installed) {
    const check = Bun.spawnSync([installed, '--version']);
    if (check.success && check.stdout.toString().trim().split(/\s+/)[1] === version)
      return installed;
  }

  const asset = 'nsh-' + os + '-' + arch + (os === 'windows' ? '.zip' : '.tar.gz');
  if (!Object.hasOwn(digests, asset)) {
    throw new Error('Install NSH ' + version + ' for your platform and add nsh to PATH.');
  }
  await mkdir(cache, { recursive: true });
  const temp = await mkdtemp(join(cache, 'install-'));
  try {
    await extract(asset, temp);
    // Another command may have finished installing while this one downloaded.
    if (!existsSync(executable)) await rename(join(temp, 'nsh'), runtime);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  return executable;
}

const command = await cli();
// Use the native TypeScript compiler installed for this platform by Bun.
const tsc = join(
  root,
  'node_modules',
  '@typescript',
  'typescript-' + process.platform + '-' + process.arch,
  'lib',
  os === 'windows' ? 'tsc.exe' : 'tsc',
);
const env = { ...process.env, NSH_CACHE: process.env.NSH_CACHE || join(cache, 'cache') };
if (!env.NSH_TSC && existsSync(tsc)) env.NSH_TSC = tsc;
const child = Bun.spawn([command, ...process.argv.slice(2)], {
  cwd: root,
  env,
  stdin: 'inherit',
  stdout: 'inherit',
  stderr: 'inherit',
});
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => child.kill(signal));
}
process.exitCode = await child.exited;
