import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { parse, parseCss, type AST } from 'svelte/compiler';

const css = readFileSync('src/app.css', 'utf8');
const rules = parseCss(css).children;

function declarations(rule: AST.CSS.Rule | AST.CSS.Atrule) {
  const values: Record<string, string> = {};
  for (const node of rule.block?.children ?? []) {
    if (node.type === 'Declaration') values[node.property] = node.value;
  }
  return values;
}

function luminance(color: string) {
  expect(color).toMatch(/^#[0-9a-f]{6}$/i);
  const [r, g, b] = color
    .slice(1)
    .match(/../g)!
    .map((channel) => {
      const srgb = parseInt(channel, 16) / 255;
      return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
    });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

test('both themes supply every Tailwind color and readable ink on paper and slips', () => {
  const theme = declarations(rules.find((r) => r.type === 'Atrule' && r.name === 'theme')!);
  const palettes = rules
    .filter(
      (r) => r.type === 'Rule' && css.slice(r.prelude.start, r.prelude.end).startsWith(':root'),
    )
    .map(declarations);
  expect(palettes.map((p) => p['color-scheme']).sort()).toEqual(['dark', 'light']);
  for (const palette of palettes) {
    for (const [name, value] of Object.entries(theme)) {
      if (!name.startsWith('--color-')) continue;
      const token = value.match(/^var\((--[\w-]+)\)$/)?.[1];
      expect(token && palette[token], name).toBeTruthy();
    }
    for (const surface of ['--bg-paper', '--bg-slip']) {
      for (const ink of ['--text-primary', '--text-secondary', '--text-muted']) {
        const background = luminance(palette[surface]);
        const foreground = luminance(palette[ink]);
        const ratio =
          (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05);
        expect(ratio, `${palette['color-scheme']} ${ink} on ${surface}`).toBeGreaterThanOrEqual(
          ink === '--text-primary' ? 7 : 4.5,
        );
      }
    }
  }
});

test('display and mono faces load offline with a swapping fallback', () => {
  const html = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
  for (const link of html.querySelectorAll('link[as="font"], link[rel="stylesheet"]')) {
    expect(link.getAttribute('href')).not.toMatch(/^(?:https?:)?\/\//i);
  }
  const faces = rules
    .filter((r) => r.type === 'Atrule' && r.name === 'font-face')
    .map(declarations);
  const families = faces.map((face) => {
    expect(face['font-display']).toBe('swap');
    const path = face.src.match(
      /^url\(['"]?(\/fonts\/[\w.-]+\.woff2)['"]?\)\s*format\(['"]woff2['"]\)$/,
    )?.[1];
    expect(path, face.src).toBeDefined();
    expect(readFileSync(`public${path}`).toString('ascii', 0, 4)).toBe('wOF2');
    return `${face['font-family'].replace(/['"]/g, '')} ${face['font-weight']}`;
  });
  expect(families).toEqual(
    expect.arrayContaining(['Special Elite 400', 'Courier Prime 400', 'Courier Prime 700']),
  );
});

test('reduced motion overrides animation and transition durations globally', () => {
  const reduced = rules.find(
    (r) =>
      r.type === 'Atrule' &&
      r.name === 'media' &&
      /prefers-reduced-motion:\s*reduce/.test(r.prelude),
  );
  const global = reduced?.block?.children.find(
    (r) =>
      r.type === 'Rule' &&
      css
        .slice(r.prelude.start, r.prelude.end)
        .split(',')
        .some((s) => s.trim() === '*'),
  );
  expect(global?.type).toBe('Rule');
  if (global?.type !== 'Rule') return;
  const values = declarations(global);
  for (const property of ['animation-duration', 'transition-duration']) {
    expect(values[property]).toMatch(/^(?:0(?:ms|s)?|0\.01ms)\s*!important$/);
  }
  expect(values['scroll-behavior']).toMatch(/^auto\s*!important$/);
});

function checkMarkup(node: unknown, path: string, source: string) {
  if (!node || typeof node !== 'object') return;
  if ('type' in node && node.type === 'RegularElement') {
    const element = node as AST.RegularElement;
    if (element.name === 'button') {
      const children = element.fragment.nodes.filter(
        (child) => child.type !== 'Comment' && (child.type !== 'Text' || child.data.trim()),
      );
      if (
        children.length === 1 &&
        'name' in children[0] &&
        ['Icon', 'svg'].includes(children[0].name)
      ) {
        const label = element.attributes.find(
          (attr) => attr.type === 'Attribute' && attr.name === 'aria-label' && attr.value !== true,
        );
        expect(label, `${path} icon button at offset ${element.start}`).toBeDefined();
      }
    }
    for (const attr of element.attributes) {
      if (attr.type !== 'Attribute' || attr.name !== 'class') continue;
      const classes = source.slice(attr.start, attr.end);
      expect(classes, path).not.toMatch(
        /\b(?:transition-all|bg-clip-text|backdrop-blur|rounded-lg|(?:bg|text|border)-(?:purple|violet)-\d+)\b/,
      );
      expect(classes, path).not.toMatch(/-(?:\$?\{|['"]\s*\+)/);
    }
  }
  for (const child of Object.values(node)) checkMarkup(child, path, source);
}

test('components label icon buttons, use complete utilities and avoid layout transitions', () => {
  for (const path of new Bun.Glob('src/**/*.{svelte,css}').scanSync('.')) {
    const source = readFileSync(path, 'utf8');
    const component = path.endsWith('.svelte') ? parse(source, { modern: true }) : null;
    if (component) checkMarkup(component.fragment, path, source);
    const styles = component ? (component.css?.content.styles ?? '') : source;
    expect(styles, path).not.toMatch(/@import\s+(?:url\()?['"]?(?:https?:)?\/\//i);
    if (path !== 'src/app.css') expect(styles, path).not.toMatch(/@font-face\b/i);
    expect(styles, path).not.toMatch(/backdrop-filter\s*:|background-clip\s*:\s*text|Cutive Mono/i);
    expect(styles, path).not.toMatch(
      /\btransition(?:-property)?\s*:[^;}]*\b(?:all|width|height|padding|margin)\b/i,
    );
  }
});
