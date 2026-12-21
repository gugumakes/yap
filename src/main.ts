import { mount } from 'svelte';
import './app.css';
import App from './App.svelte';

// Let phones zoom and pan across the standalone demo's desktop layout.
if (import.meta.env.MODE === 'demo' && window.self === window.top) {
  document.querySelector('meta[name="viewport"]')?.setAttribute('content', 'width=1120');
}

const target = document.getElementById('app');
if (!target) {
  throw new Error('Root element #app not found');
}

mount(App, { target });
