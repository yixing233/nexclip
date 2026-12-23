import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { defineConfig, type PreviewServer, type ViteDevServer } from 'vite'
import react from '@vitejs/plugin-react'
import LandingPage from './src/pages/LandingPage.tsx'
import LoginTemplate from './src/pages/LoginTemplate.tsx'

function serveHome(server: ViteDevServer | PreviewServer) {
  server.middlewares.use((req, _res, next) => {
    if (req.url?.split('?')[0] === '/') req.url = '/landing.html' + req.url.slice(1)
    next()
  })
}

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'static-home',
      configureServer: serveHome,
      configurePreviewServer: serveHome,
      transformIndexHtml: {
        order: 'pre',
        handler(html, context) {
          const entryCss = readFileSync(new URL('./src/login.css', import.meta.url), 'utf8')
          const modes = ['user'] as const
          const templates = modes.map(mode =>
            '<template id="login-' + mode + '">' +
            renderToStaticMarkup(createElement(LoginTemplate, { mode })) + '</template>',
          ).join('')
          html = html.replace('<!-- entry-style -->', () => '<style>' + entryCss + '</style>')
            .replace('<!-- login-templates -->', () => templates)
          if (context.path !== '/landing.html') return html
          const css = readFileSync(new URL('./src/landing.css', import.meta.url), 'utf8')
          return html.replace('<!-- landing-style -->', '<style>' + css + '</style>')
            .replace('<!-- landing-content -->', () => renderToStaticMarkup(createElement(LandingPage)))
        },
      },
    },
  ],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:5033',
      '/hubs': { target: 'http://localhost:5033', ws: true },
    },
  },
  build: {
    rolldownOptions: {
      input: ['index.html', 'landing.html'],
      output: {
        codeSplitting: {
          groups: [
            // One small request for both public entry points, even on a cold CDN.
            { name: 'entry', test: /[/\\]src[/\\]entry\.ts$|modulepreload-polyfill/, priority: 40 },
            { name: 'core', test: /[/\\]src[/\\]main\.tsx$/, priority: 30 },
            { name: 'controls', test: /node_modules/, minShareCount: 2, priority: 20 },
            { name: 'user', test: /[/\\]src[/\\](?:pages[/\\]UserPage\.tsx|hub\.ts)$/, priority: 10 },
          ],
        },
      },
    },
    outDir: 'dist',
    emptyOutDir: true,
  },
})
