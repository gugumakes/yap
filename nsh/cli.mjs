// The application has no filesystem grants. Give only the headless suite a
// private filesystem root, so it can edit real journals outside LedgerBridge.
import { cp, mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const suite = join(root, 'nsh');
const args = process.argv;
const path = args[3] && resolve(args[3]);
if (args[2] === 'test' && (path === suite || path === join(suite, 'Native.test.tsx'))) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'yap-nsh-')));
  try {
    const files = join(temp, 'files');
    await mkdir(files);
    const app = await Bun.file(join(root, 'nsh.json')).json();
    app.capabilities = {
      windows: true,
      fs: { read: [files], write: [files] },
      process: { env: ['YAP_TEST_DIR'] },
    };
    await Bun.write(join(temp, 'nsh.json'), JSON.stringify(app));
    await cp(join(root, 'nsh.lock'), join(temp, 'nsh.lock'));
    await cp(suite, join(temp, 'nsh'), {
      recursive: true,
      filter: (file) => basename(file) !== '.nsh',
    });
    await mkdir(join(root, 'target'), { recursive: true });
    for (const name of ['assets', 'public']) {
      await cp(join(root, name), join(temp, name), { recursive: true });
    }
    for (const name of ['ext', 'target', 'node_modules']) {
      await symlink(join(root, name), join(temp, name), 'junction');
    }
    // openAt ignores overrides, but App initializes its own client with init.
    process.env.YAP_TEST_DIR = join(files, 'ledger');
    process.env.YAP_WORKSPACE = join(files, 'ledger', 'first');
    delete process.env.MONEY_WORKSPACE;
    args[3] = path === suite ? join(temp, 'nsh') : join(temp, 'nsh', 'Native.test.tsx');
    await import('../scripts/nsh.mjs');
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
} else {
  await import('../scripts/nsh.mjs');
}
