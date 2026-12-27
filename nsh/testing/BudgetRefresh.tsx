// Drive a real store refresh while a modal owns the app's normal shortcuts.
import '../App';
import { keymap } from 'nsh';
import { ledger } from '../store';

keymap.bind('mod+r', () => void ledger.reload(), { when: 'always', overFocused: true });
