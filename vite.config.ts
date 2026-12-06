import { cloudflare } from '@cloudflare/vite-plugin'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [cloudflare()],
  // An empty list keeps host checks on; extra hosts come from
  // __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS at runtime (e.g. the cloud preview).
  server: { port: 5173, strictPort: false, allowedHosts: [] },
})
