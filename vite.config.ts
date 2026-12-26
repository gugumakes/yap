import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [tailwindcss(), svelte()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: [
        '**/src-tauri/**',
        '**/crates/**',
        '**/target/**',
        '**/workspace/**',
        '**/.ledger-state/**',
        '**/*.db',
        '**/*.db-*',
      ],
    },
  },
  build: {
    outDir: 'dist/svelte',
    target: 'es2022',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('/node_modules/') && !id.includes('/d3-') && !id.includes('/internmap/'))
            return 'vendor';
        },
      },
    },
  },
});
