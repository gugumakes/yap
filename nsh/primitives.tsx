import { split, type JSX, type Component, Text, View } from 'nsh';

// Keep conditionally displayed controls unmounted until needed. Their
// labels and handlers may only be valid while the parent selection exists.
type Visibility = { when?: unknown };
function visible(props: Visibility, render: () => JSX.Element) {
  return 'when' in props ? <If when={props.when}>{render}</If> : render();
}

export function whenVisible<P extends object>(render: Component<P>) {
  return (props: P & Visibility) => visible(props, () => render(props));
}

function styled<T extends typeof View | typeof Text>(Element: T) {
  return (base: string) => (props: Parameters<T>[0] & Visibility) => {
    const [own, rest] = split(props, ['class', 'when', 'children']);
    return visible(props, () => (
      <Element {...rest} class={base + ' ' + (own.class ?? '')}>
        {own.children}
      </Element>
    ));
  };
}

const viewStyle = styled(View);
const textStyle = styled(Text);
export const Row = viewStyle('flex-row items-center');
export const Block = viewStyle('');
export const Figure = textStyle('text-sm text-ink tabular-nums');
export const Caption = textStyle('text-xs text-muted');
export const Note = textStyle('text-sm text-muted');
export const Body = textStyle('text-sm text-ink');
export const FinePrint = textStyle('text-[12px] text-muted');
export const Meta = textStyle('text-[13px] text-muted');
export const Secondary = textStyle('text-[13px] text-secondary');
export const Warning = textStyle('text-sm text-warning');
export const Problem = textStyle('text-sm text-negative');
export const ConditionalText = textStyle('');

// FangSong has no bold face. Thicken both scripts equally without changing glyphs or advances.
export function MemoTitle(props: { class?: string; children: JSX.Element }) {
  return (
    <Body class={'font-normal ' + (props.class ?? '')} style={{ textShadow: [{ x: 0.4, y: 0 }] }}>
      {props.children}
    </Body>
  );
}
