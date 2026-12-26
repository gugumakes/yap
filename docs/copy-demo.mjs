import { access, cp, rm } from 'node:fs/promises';

// Keep the NSH application name in its manifest while serving it under /demo/.
// Replace the generated output so VitePress never ships stale hashed bundles.
const source = new URL('../dist/YAP/', import.meta.url);
const destination = new URL('./public/demo/', import.meta.url);
await access(new URL('index.html', source));
await rm(destination, { recursive: true, force: true });
await cp(source, destination, { recursive: true });
