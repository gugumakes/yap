// The application has no filesystem grants. Give only the headless suite a
// private filesystem root, so it can edit test journals outside the native Workspace module.
import { cp, mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';

const root = resolve(import.meta.dir, '..');
const suite = join(root, 'nsh');
const args = process.argv;
const path = args[3] && !args[3].startsWith('-') ? resolve(args[3]) : undefined;
const bench = args[2] === 'bench';
if (bench || (args[2] === 'test' && (!path || path === suite || path.startsWith(suite + sep)))) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'yap-nsh-')));
  try {
    const files = join(temp, 'files');
    await mkdir(files);
    await cp(join(root, 'tests/fixtures/nsh'), join(files, 'ledger-fixture'), { recursive: true });
    if (!bench) {
      const { seedDemo } = await import('./testing/seed.mjs');
      await seedDemo(join(files, 'ledger-demo'));
    }
    const app = await Bun.file(join(root, 'nsh.json')).json();
    app.capabilities = {
      windows: true,
      fs: { read: [files], write: [files] },
      process: { env: ['YAP_TEST_DIR'] },
    };
    await Bun.write(join(temp, 'nsh.json'), JSON.stringify(app));
    for (const name of ['nsh.lock', 'package.json']) await cp(join(root, name), join(temp, name));
    await cp(suite, join(temp, 'nsh'), {
      recursive: true,
      filter: (file) => basename(file) !== '.nsh',
    });
    await mkdir(join(root, 'target'), { recursive: true });
    for (const name of ['assets', 'public', 'src']) {
      await cp(join(root, name), join(temp, name), { recursive: true });
    }
    for (const name of ['ext', 'target', 'node_modules']) {
      await symlink(join(root, name), join(temp, name), 'junction');
    }
    // openAt ignores overrides, but App initializes its own client with init.
    process.env.YAP_TEST_DIR = join(files, 'ledger');
    process.env.YAP_WORKSPACE = join(files, 'ledger', 'first');
    delete process.env.MONEY_WORKSPACE;
    if (bench) {
      const driver = join(temp, 'nsh/testing/measureNative.test.ts');
      await cp(join(suite, 'testing/measureNative.ts'), driver);
      args.splice(2, 1, 'test', driver);
    } else {
      args.splice(3, path ? 1 : 0, join(temp, 'nsh', relative(suite, path ?? suite)));
    }
    await import('../scripts/nsh.mjs');
    if (bench && !process.exitCode) {
      for (const size of [1000, 10000]) {
        console.log(await Bun.file(join(files, 'ledger', size + '.json')).text());
      }
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
} else {
  await import('../scripts/nsh.mjs');
}
