import { Canvas, Path2D, token, type Tokens } from 'nsh';

// All paths share a 24 point view box. The stroke follows the surrounding control.
const paths: Record<string, string> = {
  filter: 'M3 4h18l-7 9v6l-4 2v-8Z',
  tag: 'M3 3h9l10 10-9 9L3 12ZM8 8h.01',
  scissors:
    'M9 6a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM9 18a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM8 8l13 13M8 16 21 3',
  plus: 'M12 5v14M5 12h14',
  x: 'M6 6l12 12M6 18 18 6',
  check: 'M4 12l5 5L20 6',
  'chevron-down': 'M6 9l6 6 6-6',
  'chevron-up': 'M6 15l6-6 6 6',
  'chevron-right': 'M9 6l6 6-6 6',
  'chevron-left': 'M15 6l-6 6 6 6',
  'arrow-left': 'M20 12H4m7-7-7 7 7 7',
  'arrow-right': 'M4 12h16m-7-7 7 7-7 7',
  'arrow-up': 'M12 20V4m-7 7 7-7 7 7',
  'arrow-down': 'M12 4v16m7-7-7 7-7-7',
  'arrow-up-right': 'M5 19 19 5H7m12 0v12',
  'arrow-down-left': 'M19 5 5 19V7m0 12h12',
  'arrow-left-right': 'M3 7h17l-4-4m5 14H4l4 4',
  search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0ZM16 16l5 5',
  calendar: 'M5 5h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V7q0-2 2-2ZM3 10h18M8 3v4m8-4v4',
  history: 'M3 11a9 9 0 1 1 2 7M3 5v6h6m3-4v5l3 2',
  pencil: 'M4 16 17 3q1-1 2 0l2 2q1 1 0 2L8 20l-5 1zM14 6l4 4',
  'trash-2': 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7',
  copy: 'M9 9h12v12H9ZM5 15H3V3h12v2',
  list: 'M8 5h13M8 12h13M8 19h13M3 5h.2M3 12h.2M3 19h.2',
  'book-open': 'M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5q-6-2-10 1v14',
  split: 'M12 21v-5Q12 10 4 5m0 5V5h5m11 5V5h-5m5 0-5 5',
  equal: 'M4 9h16M4 15h16',
  'more-horizontal': 'M5 12h.3M12 12h.3M19 12h.3',
  scale: 'M12 3v18M5 6h14M2 14l3-8 3 8a3 3 0 0 1-6 0ZM16 14l3-8 3 8a3 3 0 0 1-6 0ZM8 21h8',
  'circle-check': 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM7.5 12l3 3 6-6',
  'circle-alert': 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 7v6m0 4v.1',
  'chart-no-axes-combined': 'M4 21v-5m5 5V11m6 10v-7m5 7V8M3 11l6-6 6 3 6-6',
  wallet:
    'M19 8V5a2 2 0 0 0-2-2L5 5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V10a2 2 0 0 0-2-2H4m17 5h-5a2 2 0 0 0 0 4h5',
  'credit-card': 'M4 5h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2ZM2 10h20M6 15h3',
  landmark: 'M2 8l10-5 10 5H2ZM3 21h18M6 11v7m6-7v7m6-7v7',
  settings:
    'M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM10 2h4l1 3 3-1 3 3-1 3 2 1v3l-3 1 1 3-3 3-3-1-1 2h-3l-1-3-3 1-3-3 1-3-2-1v-3l3-1-1-3 3-3 2 1z',
  dashboard: 'M3 3h7v8H3zM14 3h7v5h-7zM3 15h7v6H3zM14 12h7v9h-7z',
  pie: 'M10 3a9.5 9.5 0 1 0 11 11H10ZM14 2v8h8a9 9 0 0 0-8-8Z',
  sliders:
    'M3 7h4m4 0h10M3 17h10m4 0h4M11 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0Zm6 10a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z',
  folder: 'M3 5h6l2 3h10v12H3z',
  terminal: 'M4 6l6 6-6 6m9 0h7',
  moon: 'M21 14a9.4 9.4 0 1 1-11-11 9.2 9.2 0 0 0 11 11Z',
  sun: 'M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',
  'git-branch':
    'M6 3v12M6 15a3 3 0 1 1 0 6 3 3 0 1 1 0-6ZM18 3a3 3 0 1 1 0 6 3 3 0 1 1 0-6ZM18 9q0 9-9 9',
  command: 'M8 8H5a3 3 0 1 1 3-3v14a3 3 0 1 1-3-3h14a3 3 0 1 1-3 3V5a3 3 0 1 1 3 3H8Z',
  help: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM9 9a3 3 0 1 1 4 3q-1 .4-1 2M12 17v.1',
  refresh: 'M21 4v5h-5M3 20v-5h5M4 9a9 9 0 0 1 17 0M3 15a9 9 0 0 0 17 0',
  undo: 'M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12H9',
  redo: 'M15 14 20 9l-5-5M20 9H10a6 6 0 0 0 0 12h5',
  trending: 'M3 17l6-7 4 4 8-9h-6m6 0v7',
  globe: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM2 12h20M12 2q-8 10 0 20 8-10 0-20Z',
  receipt: 'M5 3l3 2 4-2 4 2 3-2v18l-3-2-4 2-4-2-3 2ZM9 10h6m-6 4h4',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 6v6l4 2',
};

const cache = new Map<string, Path2D>();

export type ColorToken = Exclude<keyof Tokens, 'radius' | `font-${string}`>;

export function Icon(props: { name: string; size?: number; tone?: ColorToken }) {
  return (
    <Canvas
      accessibilityElementsHidden
      style={{ width: props.size ?? 18, height: props.size ?? 18, flexShrink: 0 }}
      draw={(cx, size) => {
        const name = props.name;
        let path = cache.get(name);
        if (!path) {
          path = new Path2D(paths[name] ?? paths.help);
          cache.set(name, path);
        }
        cx.scale(size.width / 24, size.height / 24);
        cx.strokeStyle = token(props.tone ?? 'ink');
        cx.lineCap = 'round';
        cx.lineJoin = 'round';
        cx.lineWidth = name === 'more-horizontal' ? 3.5 : 1.85;
        cx.stroke(path);
      }}
    />
  );
}
