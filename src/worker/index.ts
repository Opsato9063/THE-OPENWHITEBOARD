import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { getCookie, setCookie } from 'hono/cookie'
import { createRealtimeTicket, publishRealtime } from '../../freebuff-realtime/server.js'

// The Worker in front of the static site. Everything that is not an API route
// falls through to the built assets (single-page-application mode).
//
// The whiteboard is one public room shared by every visitor. Drawings are
// stored in D1 so a reload (or a different device) always restores the board
// from the server, and each change is broadcast to the room after it is saved.
type Kind = 'stroke' | 'text' | 'note' | 'link'
type Item = {
  id: string
  kind: Kind
  x?: number
  y?: number
  text?: string
  color?: string
  width?: number
  points?: number[]
  url?: string
  author?: string
  fontSize?: number
  scale?: number
  pinned?: boolean
  likes?: string[]
}
type Op =
  | { op: 'add'; item: Item }
  | { op: 'move'; id: string; x: number; y: number }
  | { op: 'pin'; id: string; pinned: boolean }
  | { op: 'like'; id: string; by: string; liked: boolean }
  | { op: 'remove'; id: string; by: string }
  | { op: 'delete'; ids: string[] }

type Env = {
  ASSETS: Fetcher
  DB: D1Database
  REALTIME: DurableObjectNamespace
}

const ROOM = 'board:main'
const MAX_BODY = 128 * 1024
const KINDS = new Set<string>(['stroke', 'text', 'note', 'link'])
// One board moderator: this name may delete anything on the board.
// Spaces and letter case are ignored, so "BETA TESTER 250512" also matches.
const ADMIN_NAME = 'betatester250512'
const nameKey = (value: string) => (value || '').replace(/\s+/g, '').toLowerCase()

// Request limits. The body size limit alone still lets one client loop and add
// thousands of items, which also fills D1. So every client spends tokens from a
// small bucket, and the isolate keeps one shared bucket for writes. A normal
// visit (one stroke per pen lift, an occasional move) stays far below these.
type Bucket = { tokens: number; at: number }
const buckets = new Map<string, Bucket>()
const MAX_BUCKETS = 4096
const WRITE_RATE = 4 // continuous writes per second, per client
const WRITE_BURST = 60
const READ_RATE = 4 // board snapshots per second, per client
const READ_BURST = 30
const ROOM_WRITE_RATE = 40 // continuous writes per second, for the whole isolate
const ROOM_WRITE_BURST = 400

// True when the bucket has enough tokens; each call also refills it by the time
// that has passed. Old buckets are dropped so a long run cannot grow the map.
function spend(bucketKey: string, cost: number, rate: number, burst: number) {
  const now = Date.now()
  if (buckets.size > MAX_BUCKETS) {
    for (const [key, bucket] of buckets) if (now - bucket.at > 60_000) buckets.delete(key)
    if (buckets.size > MAX_BUCKETS) buckets.clear()
  }
  let bucket = buckets.get(bucketKey)
  if (!bucket) {
    bucket = { tokens: burst, at: now }
    buckets.set(bucketKey, bucket)
  }
  bucket.tokens = Math.min(burst, bucket.tokens + ((now - bucket.at) / 1000) * rate)
  bucket.at = now
  if (bucket.tokens < cost) return false
  bucket.tokens -= cost
  return true
}

// One client is one address. A shared address (a school, an office) still gets
// the whole burst, and the room bucket stops many addresses together.
function clientKey(c: Context<{ Bindings: Env }>) {
  const ip = c.req.header('CF-Connecting-IP') || (c.req.header('X-Forwarded-For') || '').split(',')[0].trim()
  return ip || 'unknown'
}

function tooMany(c: Context<{ Bindings: Env }>) {
  c.header('Retry-After', '2')
  c.header('Cache-Control', 'no-store')
  return c.json({ error: 'Too many changes at once. Wait a moment and try again.' }, 429)
}

// The buckets only cover one isolate, and one location runs several, so a
// client can still send a lot by landing on fresh isolates. This counter in D1
// covers all of them. It is charged in blocks of BLOCK: one small row write per
// 20 changes, not one per change, so the guard costs far less than the board
// writes it stops. A key past its limit is refused from memory for the rest of
// the minute, so a loop costs no more D1 work. Loads are not counted: a load
// costs a D1 read and writes nothing, so it cannot fill the database.
const COUNT_WINDOW = 60_000 // counters restart every minute
const BLOCK = 20
const CLIENT_WRITES_PER_MIN = 120
const ROOM_WRITES_PER_MIN = 600

type Tally = { window: number; left: number; over: boolean }
const tallies = new Map<string, Tally>()

async function chargeBlock(db: D1Database, key: string) {
  try {
    const window = Math.floor(Date.now() / COUNT_WINDOW)
    const row = await db
      .prepare(
        'INSERT INTO limits (key, window, count) VALUES (?, ?, ?) ON CONFLICT(key, window) DO UPDATE SET count = count + ? RETURNING count',
      )
      .bind(key, window, BLOCK, BLOCK)
      .first<{ count: number }>()
    if (Math.random() < 0.02) {
      await db.prepare('DELETE FROM limits WHERE window < ?').bind(window - 5).run().catch(() => undefined)
    }
    return Number(row?.count ?? 0)
  } catch {
    // If the counter itself fails, let the change through: a board that cannot
    // be used is worse than a short burst. The buckets above still apply.
    return 0
  }
}

// True while this key may still spend `cost` changes in the current minute.
async function withinLimit(db: D1Database, key: string, cost: number, limit: number) {
  const window = Math.floor(Date.now() / COUNT_WINDOW)
  let tally = tallies.get(key)
  if (!tally || tally.window !== window) {
    if (tallies.size > MAX_BUCKETS) {
      for (const [oldKey, old] of tallies) if (old.window !== window) tallies.delete(oldKey)
      if (tallies.size > MAX_BUCKETS) tallies.clear()
    }
    tally = { window, left: 0, over: false }
    tallies.set(key, tally)
  }
  if (tally.over) return false
  if (tally.left < cost) {
    if ((await chargeBlock(db, key)) > limit) {
      tally.over = true
      return false
    }
    tally.left = BLOCK
  }
  tally.left -= cost
  return true
}

// A delete of many ids is many D1 writes, so it costs more than one token. The
// cost stays bounded so clearing one big drawing is never refused outright.
const opCost = (op: Op) => (op.op === 'delete' ? Math.min(20, Math.ceil(op.ids.length / 20)) : 1)

const isId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value)
const isNum = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= -1e7 && value <= 1e7
const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max

function readItem(value: unknown): Item | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  if (!isId(raw.id) || typeof raw.kind !== 'string' || !KINDS.has(raw.kind)) return null
  const item: Item = { id: raw.id, kind: raw.kind as Kind }
  if (raw.author !== undefined) {
    if (typeof raw.author !== 'string' || !raw.author.trim() || raw.author.length > 32) return null
    item.author = raw.author.trim()
  }
  if (raw.fontSize !== undefined) {
    if (typeof raw.fontSize !== 'number' || !Number.isFinite(raw.fontSize) || raw.fontSize < 8 || raw.fontSize > 96) return null
    item.fontSize = raw.fontSize
  }
  if (raw.scale !== undefined) {
    if (typeof raw.scale !== 'number' || !Number.isFinite(raw.scale) || raw.scale < 1 || raw.scale > 3) return null
    item.scale = raw.scale
  }
  if (raw.pinned !== undefined) {
    if (typeof raw.pinned !== 'boolean') return null
    item.pinned = raw.pinned
  }
  if (raw.kind === 'stroke') {
    if (!Array.isArray(raw.points) || raw.points.length < 4 || raw.points.length > 6000) return null
    if (!raw.points.every(isNum)) return null
    if (!isNum(raw.width) || raw.width < 1 || raw.width > 64) return null
    if (typeof raw.color !== 'string' || raw.color.length > 32) return null
    item.points = raw.points as number[]
    item.width = raw.width
    item.color = raw.color
    return item
  }
  if (!isNum(raw.x) || !isNum(raw.y)) return null
  item.x = raw.x
  item.y = raw.y
  if (raw.kind === 'link') {
    if (typeof raw.url !== 'string' || raw.url.length > 1000) return null
    try {
      const url = new URL(raw.url)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    } catch {
      return null
    }
    item.url = raw.url
    return item
  }
  if (!isText(raw.text, 1000)) return null
  if (typeof raw.color !== 'string' || raw.color.length > 32) return null
  item.text = raw.text
  item.color = raw.color
  return item
}

function readOp(value: unknown): Op | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (raw.op === 'add') {
    const item = readItem(raw.item)
    return item ? { op: 'add', item } : null
  }
  if (raw.op === 'move') {
    return isId(raw.id) && isNum(raw.x) && isNum(raw.y) ? { op: 'move', id: raw.id, x: raw.x, y: raw.y } : null
  }
  if (raw.op === 'pin') {
    return isId(raw.id) && typeof raw.pinned === 'boolean'
      ? { op: 'pin', id: raw.id, pinned: raw.pinned }
      : null
  }
  if (raw.op === 'like') {
    return isId(raw.id) && isText(raw.by, 32) && typeof raw.liked === 'boolean'
      ? { op: 'like', id: raw.id, by: raw.by.trim(), liked: raw.liked }
      : null
  }
  if (raw.op === 'remove') {
    return isId(raw.id) && isText(raw.by, 32) ? { op: 'remove', id: raw.id, by: raw.by.trim() } : null
  }
  if (raw.op === 'delete') {
    if (!Array.isArray(raw.ids) || raw.ids.length === 0 || raw.ids.length > 300) return null
    if (!raw.ids.every(isId)) return null
    return { op: 'delete', ids: raw.ids }
  }
  return null
}

// One CREATE per isolate: every request can rely on the tables existing.
const schema = new WeakMap<D1Database, Promise<void>>()
function ready(db: D1Database) {
  let pending = schema.get(db)
  if (!pending) {
    pending = db
      .batch([
        db.prepare('CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL)'),
        db.prepare('CREATE INDEX IF NOT EXISTS items_updated ON items (updated_at)'),
        db.prepare('CREATE TABLE IF NOT EXISTS limits (key TEXT NOT NULL, window INTEGER NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (key, window))'),
      ])
      .then(() => undefined)
    schema.set(db, pending)
  }
  return pending
}

const app = new Hono<{ Bindings: Env }>()

app.use('/api/*', bodyLimit({ maxSize: MAX_BODY, onError: (c) => c.json({ error: 'Request is too large.' }, 413) }))

app.get('/api/health', (c) => c.json({ ok: true }))

// The whole board. Clients call this on every (re)connect, so a refresh or a
// second device always loads what the server has instead of an empty canvas.
app.get('/api/board', async (c) => {
  if (!spend('read:' + clientKey(c), 1, READ_RATE, READ_BURST)) return tooMany(c)
  if (!c.env.DB) return c.json({ error: 'Storage is not configured.' }, 503)
  await ready(c.env.DB)
  const rows = await c.env.DB.prepare('SELECT data FROM items ORDER BY updated_at, id').all<{ data: string }>()
  const items: Item[] = []
  for (const row of rows.results || []) {
    try {
      const item = JSON.parse(row.data)
      if (item && typeof item === 'object' && typeof item.id === 'string') items.push(item as Item)
    } catch {
      /* skip an unreadable row rather than failing the whole board */
    }
  }
  c.header('Cache-Control', 'no-store')
  return c.json({ items })
})

// Append one change. Writes to D1 first, then broadcasts, so an event never
// announces something that would be lost on the next reload.
app.post('/api/board', async (c) => {
  if (!(c.req.header('Content-Type') || '').includes('application/json')) {
    return c.json({ error: 'Send a JSON body.' }, 415)
  }
  const op = readOp(await c.req.json().catch(() => null))
  if (!op) return c.json({ error: 'Invalid change.' }, 400)
  const cost = opCost(op)
  if (!spend('write:' + clientKey(c), cost, WRITE_RATE, WRITE_BURST)) return tooMany(c)
  if (!spend('write:room', cost, ROOM_WRITE_RATE, ROOM_WRITE_BURST)) return tooMany(c)
  if (!c.env.DB) return c.json({ error: 'Storage is not configured.' }, 503)
  await ready(c.env.DB)
  const key = clientKey(c)
  if (!(await withinLimit(c.env.DB, 'write:' + key, cost, CLIENT_WRITES_PER_MIN))) return tooMany(c)
  if (!(await withinLimit(c.env.DB, 'write:room', cost, ROOM_WRITES_PER_MIN))) return tooMany(c)
  const now = Date.now()
  try {
    if (op.op === 'add') {
      await c.env.DB.prepare('INSERT INTO items (id, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at')
        .bind(op.item.id, JSON.stringify(op.item), now)
        .run()
    } else if (op.op === 'move') {
      await c.env.DB.prepare("UPDATE items SET data = json_set(data, '$.x', ?, '$.y', ?), updated_at = ? WHERE id = ?")
        .bind(op.x, op.y, now, op.id)
        .run()
    } else if (op.op === 'pin') {
      await c.env.DB.prepare("UPDATE items SET data = json_set(data, '$.pinned', json(?)), updated_at = ? WHERE id = ?")
        .bind(op.pinned ? 'true' : 'false', now, op.id)
        .run()
    } else if (op.op === 'like') {
      // Likes live on the note itself, so a note shows one heart with the names
      // of everyone who liked it. Names are compared case-insensitively.
      const row = await c.env.DB.prepare('SELECT data FROM items WHERE id = ?').bind(op.id).first<{ data: string }>()
      if (row) {
        let stored: Item | null = null
        try {
          const parsed = JSON.parse(row.data) as Item
          if (parsed && typeof parsed === 'object') stored = parsed
        } catch {
          /* an unreadable row simply cannot be liked */
        }
        if (stored) {
          const likes = (Array.isArray(stored.likes) ? stored.likes : []).filter(
            (name): name is string => typeof name === 'string' && !!name.trim(),
          )
          const mine = likes.find((name) => name.trim().toLowerCase() === op.by.toLowerCase())
          const next = op.liked ? (mine ? likes : likes.concat(op.by)) : likes.filter((name) => name !== mine)
          stored.likes = next.slice(0, 100)
          await c.env.DB.prepare('UPDATE items SET data = ?, updated_at = ? WHERE id = ?')
            .bind(JSON.stringify(stored), now, op.id)
            .run()
        }
      }
    } else if (op.op === 'remove') {
      // The moderator may delete anything. Everyone else may delete only the
      // item written under their own name.
      const row = await c.env.DB.prepare('SELECT data FROM items WHERE id = ?').bind(op.id).first<{ data: string }>()
      if (row) {
        let author = ''
        try {
          const stored = JSON.parse(row.data) as { author?: unknown }
          if (typeof stored?.author === 'string') author = stored.author
        } catch {
          /* unreadable row: never deletable */
        }
        if (nameKey(op.by) !== ADMIN_NAME && nameKey(author) !== nameKey(op.by)) {
          return c.json({ error: 'Only the person who wrote this can delete it.' }, 403)
        }
        await c.env.DB.prepare('DELETE FROM items WHERE id = ?').bind(op.id).run()
      }
    } else {
      const statement = c.env.DB.prepare('DELETE FROM items WHERE id = ?')
      await c.env.DB.batch(op.ids.map((id) => statement.bind(id)))
    }
  } catch {
    return c.json({ error: 'Could not save that change.' }, 500)
  }
  // Broadcast is best effort: clients also refetch the snapshot on reconnect
  // and periodically, so a dropped event cannot leave anyone permanently stale.
  await publishRealtime(c.env, { room: ROOM, event: 'board', data: op }).catch(() => undefined)
  c.header('Cache-Control', 'no-store')
  return c.json({ ok: true })
})

// Newsletter / waitlist capture. Wire this to your email provider or a D1
// table; it currently just acknowledges the address.
app.post('/api/subscribe', async (c) => {
  const body = await c.req.json<{ email?: unknown }>().catch(() => null)
  const email = typeof body?.email === 'string' ? body.email.trim() : ''
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return c.json({ error: 'Enter a valid email address.' }, 400)
  }
  return c.json({ ok: true, demo: true })
})

// Mint a realtime ticket for the one public board. There is no account system:
// the board is intentionally open, changes are validated server-side, and
// clients have no publish capability (only presence), so a socket cannot
// insert anything the HTTP route would reject.
app.post('/api/realtime/ticket', async (c) => {
  const origin = c.req.header('Origin')
  if (!origin || origin !== new URL(c.req.url).origin) {
    return c.json({ error: 'Origin not allowed.' }, 403)
  }
  if (!(c.req.header('Content-Type') || '').includes('application/json')) {
    return c.json({ error: 'Send a JSON body.' }, 415)
  }
  const body = await c.req.json<{ room?: unknown }>().catch(() => null)
  if (body?.room !== ROOM) return c.json({ error: 'Unknown room.' }, 404)
  const existing = getCookie(c, 'wb_uid')
  const userId = existing && /^anon-[a-f0-9]{32}$/.test(existing) ? existing : 'anon-' + crypto.randomUUID().replace(/-/g, '')
  if (userId !== existing) {
    setCookie(c, 'wb_uid', userId, {
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
      secure: c.req.url.startsWith('https:'),
      maxAge: 60 * 60 * 24 * 365,
    })
  }
  try {
    const ticket = await createRealtimeTicket(c.env, {
      room: ROOM,
      userId,
      origin,
      publish: false,
      presence: true,
    })
    c.header('Cache-Control', 'private, no-store')
    return c.json(ticket)
  } catch {
    return c.json({ error: 'Realtime is unavailable.' }, 503)
  }
})

app.all('/api/*', (c) => c.json({ error: 'Not found.' }, 404))

app.all('*', (c) => c.env.ASSETS.fetch(c.req.raw))

export default app
