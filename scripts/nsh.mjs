// The NSH CLI and its matching renderer are distributed as release archives,
// not npm packages. Prefer an existing installation of the tested version.
// Otherwise install only under the project's ignored .nsh folder.
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const version = '0.11.1';
const digests = {
  'nsh-linux-x86_64.tar.gz': '2458511b198e31e2c561a5ca4ac34bc84d0f4bcf3359eff6980d3c23385087b5',
  'nsh-linux-arm64.tar.gz': 'e5e0d2682134d42f060d3e081e18db92f96632b795269995d5ddeb85867a2e23',
  'nsh-macos-x86_64.tar.gz': 'e55aea7dc651340f83a15d0a3e35955ccd40bd8e31e25bb5a3bed71bae8aa607',
  'nsh-macos-arm64.tar.gz': 'd9256eac09a4ace10a65efadf1b0251a7bd8da655676c7fa828d42bcad7ecbbd',
  'nsh-windows-x86_64.zip': '1fd76c6694523373cdcc0e7fdc9c9c18d3e8d4e8bd88e7c925d0a51134435be6',
  'nsh-windows-arm64.zip': 'b78a87133f4de4ce191f59957b5bffda5e6de70e1ff722b3b099801c599d24d2',
  'nsh-web.tar.gz': 'ff93fe790e0443219fe157598dee6bf35bc5cd7c7b6cfbd9a352f2ad72d613f3',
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
    await extract('nsh-web.tar.gz', temp);
    // Another command may have finished installing while this one downloaded.
    if (!existsSync(executable)) await rename(join(temp, 'nsh'), runtime);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  return executable;
}

const command = await cli();
// Keep NSH's compiler separate from Svelte's TypeScript 5 API. Bun verifies and
// installs the native compiler for this OS only, including on offline rebuilds.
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
