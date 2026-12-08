import { plugin } from 'bun';
import { readFileSync } from 'node:fs';
import { compile, compileModule } from 'svelte/compiler';
import { GlobalWindow } from 'happy-dom';

// 1. Register happy-dom browser globals for Svelte 5 client mounting in bun test
const win = new GlobalWindow({ url: 'http://localhost:1420/' });
for (const key of Object.getOwnPropertyNames(win)) {
  if (key in globalThis) continue;
  if (
    /^(HTML|SVG|DOM|CSS|Event|Mouse|Keyboard|Focus|Input|Node|Element|Character|Text|Comment|Mutation|Resize|Custom|Shadow|Document|Window)/.test(
      key,
    )
  ) {
    try {
      (globalThis as Record<string, unknown>)[key] = (win as unknown as Record<string, unknown>)[
        key
      ];
    } catch {
      // skip read-only
    }
  }
}
Object.assign(globalThis, {
  window: win,
  document: win.document,
  navigator: win.navigator,
  HTMLElement: win.HTMLElement,
  SVGElement: win.SVGElement,
  HTMLMediaElement: (win as unknown as Record<string, unknown>).HTMLMediaElement ?? class {},
  Element: win.Element,
  Node: win.Node,
  Text: win.Text,
  Comment: win.Comment,
  customElements: win.customElements,
  getComputedStyle: win.getComputedStyle.bind(win),
  Event: win.Event,
  CustomEvent: win.CustomEvent,
  KeyboardEvent: win.KeyboardEvent,
  MouseEvent: win.MouseEvent,
  FocusEvent: win.FocusEvent,
  InputEvent: win.InputEvent,
  MutationObserver: win.MutationObserver,
  ResizeObserver:
    win.ResizeObserver ??
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  localStorage: win.localStorage,
});

// 2. Compile .svelte and .svelte.ts files on the fly using Svelte 5's compiler (client mode)
plugin({
  name: 'svelte5-bun-test',
  setup(build) {
    build.onLoad({ filter: /\.svelte$/ }, (args) => {
      const source = readFileSync(args.path, 'utf8');
      // Strip TS types via Bun.Transpiler inside <script lang="ts"> before Svelte compile?
      // Svelte 5's compile() natively handles TypeScript syntax in modern Svelte 5.59!
      const compiled = compile(source, {
        filename: args.path,
        generate: 'client',
        dev: true,
        css: 'injected',
      });
      return {
        contents: compiled.js.code,
        loader: 'js',
      };
    });

    build.onLoad({ filter: /\.svelte\.ts$/ }, (args) => {
      const source = readFileSync(args.path, 'utf8');
      const transpiler = new Bun.Transpiler({ loader: 'ts' });
      const jsSource = transpiler.transformSync(source);
      const compiled = compileModule(jsSource, {
        filename: args.path,
        generate: 'client',
        dev: true,
      });
      return {
        contents: compiled.js.code,
        loader: 'js',
      };
    });
  },
});
