import { platform } from 'nsh';

export const DOUBLE_ESC_WINDOW_MS = 450;
export function isMacPlatform() {
  return platform.os === 'macos';
}
