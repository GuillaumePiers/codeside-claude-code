import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],

  // Пути должны быть относительными: статику отдаёт обработчик внутри плагина,
  // и корень там свой.
  base: './',

  build: {
    /**
     * The panel inside the IDE only. remote.html (the same interface in an ordinary browser over the
     * shell's local channel, see src/remote) is not built: remote access is not ported to Codeside. The
     * harness is deliberately not here either - it is a dev-only page, and the build guards against it
     * reaching dist at all (see package.json).
     */
    rollupOptions: {
      input: {
        index: 'index.html',
      },
    },
    outDir: 'dist',
    emptyOutDir: true,
    // В архив плагина карты кода не кладём: мегабайт на каждую сборку, а смотреть
    // их всё равно удобнее на dev-сервере, где они есть всегда.
    sourcemap: false,
  },

  server: {
    port: 5173,
    strictPort: true,
  },
})
