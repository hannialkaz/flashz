import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

// FLASHZ_BASE is set when building for a subfolder, such as GitHub Pages (/flashz/).
const base = process.env.FLASHZ_BASE || '/';

export default defineConfig({
  base,
  plugins: [
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icon.svg', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png'],
      manifest: {
        name: 'Flashz',
        short_name: 'Flashz',
        description: 'Spaced repetition flashcards in black and white.',
        theme_color: '#000000',
        background_color: '#000000',
        display: 'standalone',
        start_url: base,
        scope: base,
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          { src: 'icon.svg', sizes: 'any', type: 'image/svg+xml' }
        ]
      },
      workbox: {
        globPatterns: ['**/*.{js,mjs,css,html,svg,png,woff2}'],
        navigateFallback: base + 'index.html'
      }
    })
  ]
});
