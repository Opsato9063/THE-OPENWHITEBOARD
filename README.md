# Open whiteboard

A shared-canvas whiteboard site: a welcome screen with an optional name, then a
Konva canvas where you can draw, drop text, pin sticky notes, add links, erase,
pan, zoom and undo/redo.

There is one board and everyone shares it. Changes are saved to a D1 database before they are broadcast to the room over Freebuff Sites realtime, so someone on another device or in another country sees the same canvas. A reload always restores from the server, and edits that could not be sent yet are queued temporarily in `localStorage` and replayed, so a refresh never wipes work.

There are no accounts. The board is public: anyone who opens the site can draw
and erase. Undo only reverses your own last change, never someone else's.

## Run it

```sh
bun install
bun run dev        # http://localhost:5173 (Vite + the Worker in workerd)
bun run build      # dist/client (assets) + dist/saas_landing/index.js (Worker)
```

## Edit it if want

- `index.html` holds the welcome screen, board chrome, toolbar and add-item modal.
- `src/main.ts` is the whiteboard: Konva stage, tools, shared-board sync, undo
  stacks, eraser and view persistence.
- `src/realtime.ts` is the same-origin realtime client (ticket, socket,
  renewal, reconnect).
- `src/worker/index.ts` is the Cloudflare Worker: `/api/board` (snapshot and
  changes), `/api/realtime/ticket`, plus the leftover `/api/subscribe` stub.
- `src/styles.css` holds all the styling.
