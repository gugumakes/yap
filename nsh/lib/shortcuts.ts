import { platform } from 'nsh';

export const primary = platform.os === 'macos' ? '⌘' : 'Ctrl+';

// Each surface owns its pair of Escape presses. A second press consumes
// the pair so that a third press starts a new sequence.
export function escapeSequence() {
  let last = 0;
  return {
    press() {
      const now = Date.now();
      const double = !!last && now - last <= 450;
      last = double ? 0 : now;
      return double;
    },
    reset() {
      last = 0;
    },
  };
}
