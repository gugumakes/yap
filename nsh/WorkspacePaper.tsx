import { View, type JSX } from 'nsh';
import { workspaceWidth } from './sidebar';
import { ledger } from './store';

// Only the bookshelf lays its own covers and pages directly on the desk.
const books = () =>
  ledger.activePage === 'transactions' && ledger.effectiveRegisterViewMode === 'books';
const narrow = () => workspaceWidth() < 740;
const inset = () => (books() ? 0 : narrow() ? 5 : 12);
const binding = () => (books() || narrow() ? 0 : 14);

export const contentWidth = () =>
  books() ? workspaceWidth() : workspaceWidth() - 2 * (inset() + 1) - binding();

// Symmetric margins cancel out when centering the window-level receipt.
export const pageCenterOffset = (windowWidth: number) =>
  (windowWidth - workspaceWidth() + binding()) / 2;

export function WorkspacePaper(props: { children: JSX.Element }) {
  return (
    <View
      testID="workspace-paper"
      class="flex-1 min-w-0 min-h-0"
      classList={{ 'rounded-[3px] border border-line bg-paper shadow-sm': !books() }}
      style={{ margin: inset(), paddingLeft: binding() }}
    >
      <If when={binding()}>
        <View
          class="absolute inset-y-0 left-0 bg-linear-to-r from-ink/5 to-transparent border-r border-margin pointer-events-none"
          style={{ width: binding() }}
        />
      </If>
      {props.children}
    </View>
  );
}
