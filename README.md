# Open whiteboard

A shared-canvas whiteboard site: a welcome screen with an optional name, then a
Konva canvas where you can draw, drop text, pin sticky notes, add links, erase,
pan, zoom and undo/redo. Drawings are kept in `localStorage` (this browser only)
— there is no account or server sync yet.

## Run it

```sh
bun install
bun run dev        # http://localhost:5173 (Vite + the Worker in workerd)
bun run build      # dist/client (assets) + dist/saas_landing/index.js (Worker)
```

## Edit it

- `index.html` holds the welcome screen, board chrome, toolbar and add-item modal.
- `src/main.ts` is the whole whiteboard: Konva stage, tools, history, eraser,
  zoom and the `localStorage` persistence (`open-whiteboard-local-v1`).
- `src/styles.css` holds all the styling.
- `src/worker/index.ts` is the Cloudflare Worker. `/api/subscribe` is left over
  from the starter; every other route falls through to the built assets.

## Deploy with Freebuff Sites

`deploy.json` already points at the build output. After `bun run build`, deploy
it with the `sites_deploy` tool (or the Sites API) from this directory.
