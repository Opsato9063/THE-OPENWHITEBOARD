import Konva from 'konva'

import { connectRealtime, type RealtimeMessage, type RealtimeStatus } from './realtime'
import './styles.css'

// Fingers wobble on a touch screen; wait for a real drag before moving a shape
// or panning, so a tap stays a tap.
Konva.dragDistance = 10

type Kind = 'stroke' | 'text' | 'note' | 'link'
type Tool = 'select' | 'draw' | 'text' | 'note' | 'link' | 'erase'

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

// One change to the shared board. Every board edit is sent to the server, which
// stores it in D1 before broadcasting it to the room.
type Op =
  | { op: 'add'; item: Item }
  | { op: 'move'; id: string; x: number; y: number }
  | { op: 'pin'; id: string; pinned: boolean }
  | { op: 'like'; id: string; by: string; liked: boolean }
  | { op: 'remove'; id: string; by: string }
  | { op: 'delete'; ids: string[] }
type Step = { forward: Op[]; undo: Op[] }

const KEY = 'open-whiteboard-local-v1'
const QUEUE_KEY = 'open-whiteboard-queue-v1'
const ROOM = 'board:main'
const NAME_KEY = 'open-whiteboard-name-v1'
const VIEW_KEY = 'open-whiteboard-view-v1'
const SETTINGS_KEY = 'open-whiteboard-tools-v1'
const COLORS = ['#171717', '#2563eb', '#dc6b43', '#16856b', '#8b5cf6']
const MIN_SCALE = 0.08
// One board moderator: this name may delete anything on the board.
const ADMIN_NAME = 'betatester250512'
const nameKey = (value: string | undefined) => (value || '').replace(/\s+/g, '').toLowerCase()
const isAdmin = (value: string | undefined) => nameKey(value) === ADMIN_NAME
const MAX_SCALE = 2.5
const ICONS: Record<string, string> = {
  select: 'M5 3l14 7-6 2-2 6z',
  draw: 'M4 20l1-4L16 5l3 3L8 19z',
  text: 'M5 6V4h14v2M12 4v16M9 20h6',
  note: 'M4 4h16v10l-6 6H4zM14 20v-6h6',
  link: 'M10 14a4 4 0 0 0 5.6 0l3-3a4 4 0 0 0-5.6-5.6l-1 1M14 10a4 4 0 0 0-5.6 0l-3 3a4 4 0 0 0 5.6 5.6l1-1',
  erase: 'M13 5l6 6-8 8H7l-3-3zM9 9l6 6M12 19h8',
}
const TOOLS: [Tool, string][] = [
  ['select', 'Move'],
  ['draw', 'Draw'],
  ['text', 'Text'],
  ['note', 'Note'],
  ['link', 'Link'],
  ['erase', 'Erase'],
]
const TITLES: Record<'text' | 'note' | 'link', string> = {
  text: 'Leave a thought.',
  note: 'Pin a little note.',
  link: 'Share a link.',
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T

let items: Item[] = []
try {
  const stored: unknown = JSON.parse(localStorage.getItem(KEY) || '[]')
  items = Array.isArray(stored) ? (stored as Item[]) : []
} catch {
  items = []
}

let savedName: string | null = null
try {
  savedName = localStorage.getItem(NAME_KEY)
} catch {
  savedName = null
}

let hist: Step[] = []
let redo: Step[] = []
let tool: Tool = 'select'
let color = COLORS[0]
let width = 4
let gesturing = false
let pinch: { dist: number; mid: { x: number; y: number }; scale: number; pos: { x: number; y: number } } | null = null
let dot: Konva.Circle | null = null
let drawing = false
let erasing = false
let pts: number[] = []
let snap: Item[] | null = null
let cur = { x: 0, y: 0 }
let dialog: 'text' | 'note' | 'link' | null = null
let openedAt = 0
let authorPop: HTMLDivElement | null = null
let authorTimer = 0

let textSize = 22
let noteScale = 1
try {
  const stored = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') as { color?: unknown; width?: unknown; textSize?: unknown; noteScale?: unknown }
  if (typeof stored.color === 'string' && stored.color) color = stored.color
  if (typeof stored.width === 'number') width = stored.width
  if (typeof stored.textSize === 'number') textSize = stored.textSize
  if (typeof stored.noteScale === 'number') noteScale = stored.noteScale
} catch {
  /* ignore unreadable settings */
}

let storageWarned = false
function warnStorage() {
  if (storageWarned) return
  storageWarned = true
  const n = document.createElement('div')
  n.className = 'storage-warning'
  n.textContent = 'Your browser is blocking local saving, so this board will not survive a reload.'
  n.onclick = () => n.remove()
  document.body.appendChild(n)
  setTimeout(() => n.remove(), 15000)
}
function flash(message: string) {
  const n = document.createElement('div')
  n.className = 'storage-warning'
  n.textContent = message
  n.onclick = () => n.remove()
  document.body.appendChild(n)
  window.setTimeout(() => n.remove(), 4500)
}
function save() {
  try {
    localStorage.setItem(KEY, JSON.stringify(items))
  } catch {
    warnStorage()
  }
}
function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ color, width, textSize, noteScale }))
  } catch {
    /* storage unavailable (private mode, quota) */
  }
}
function uid() {
  return window.crypto && crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()
}

// ---------- Shared board ----------
// The server owns the board. Local edits are applied immediately for a
// responsive canvas, queued (and kept in localStorage until acknowledged) so a
// refresh or a flaky network cannot lose them, and replayed after every snapshot.
let queue: Op[] = readQueue()
let flushing = false
let syncing = false
let online = 0
let net: ReturnType<typeof connectRealtime> | null = null
let netStatus: RealtimeStatus = 'disconnected'

function readQueue(): Op[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]')
    return Array.isArray(stored) ? (stored as Op[]) : []
  } catch {
    return []
  }
}
function writeQueue() {
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(queue))
  } catch {
    warnStorage()
  }
}
function applyOp(op: Op) {
  if (op.op === 'add') {
    const exists = items.some((i) => i.id === op.item.id)
    items = exists ? items.map((i) => (i.id === op.item.id ? op.item : i)) : items.concat([op.item])
  } else if (op.op === 'move') {
    items = items.map((i) => (i.id === op.id ? { ...i, x: op.x, y: op.y } : i))
  } else if (op.op === 'pin') {
    items = items.map((i) => (i.id === op.id ? { ...i, pinned: op.pinned } : i))
  } else if (op.op === 'like') {
    items = items.map((i) => {
      if (i.id !== op.id) return i
      const likes = (i.likes || []).filter((n) => typeof n === 'string' && n.trim())
      const mine = likes.find((n) => n.trim().toLowerCase() === op.by.trim().toLowerCase())
      const next = op.liked ? (mine ? likes : likes.concat(op.by.trim())) : likes.filter((n) => n !== mine)
      return { ...i, likes: next.slice(0, 100) }
    })
  } else if (op.op === 'remove') {
    items = items.filter((i) => i.id !== op.id)
  } else {
    const gone = new Set(op.ids)
    items = items.filter((i) => !gone.has(i.id))
  }
}
function readOp(value: unknown): Op | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  if (raw.op === 'add') {
    const item = raw.item as Item | undefined
    return item && typeof item === 'object' && typeof item.id === 'string' && typeof item.kind === 'string'
      ? { op: 'add', item }
      : null
  }
  if (raw.op === 'move') {
    return typeof raw.id === 'string' && typeof raw.x === 'number' && typeof raw.y === 'number'
      ? { op: 'move', id: raw.id, x: raw.x, y: raw.y }
      : null
  }
  if (raw.op === 'pin') {
    return typeof raw.id === 'string' && typeof raw.pinned === 'boolean'
      ? { op: 'pin', id: raw.id, pinned: raw.pinned }
      : null
  }
  if (raw.op === 'like') {
    return typeof raw.id === 'string' && typeof raw.by === 'string' && typeof raw.liked === 'boolean'
      ? { op: 'like', id: raw.id, by: raw.by, liked: raw.liked }
      : null
  }
  if (raw.op === 'remove') {
    return typeof raw.id === 'string' && typeof raw.by === 'string'
      ? { op: 'remove', id: raw.id, by: raw.by }
      : null
  }
  if (raw.op === 'delete' && Array.isArray(raw.ids) && raw.ids.every((id) => typeof id === 'string')) {
    return { op: 'delete', ids: raw.ids as string[] }
  }
  return null
}
// Apply, cache, queue and send. Used for every local edit, including undo/redo.
function exec(op: Op) {
  applyOp(op)
  queue.push(op)
  writeQueue()
  save()
  render()
  flush()
}
function record(forward: Op | Op[], undo: Op[]) {
  hist = hist.slice(-39).concat([{ forward: Array.isArray(forward) ? forward : [forward], undo }])
  redo = []
  btns()
}
async function flush() {
  if (flushing || !queue.length) return
  flushing = true
  try {
    while (queue.length) {
      const response = await fetch('/api/board', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(queue[0]),
      })
      if (response.status === 403) {
        // Refused (e.g. deleting someone else's note): drop it instead of
        // retrying forever, then restore the server's board.
        const data = (await response.json().catch(() => null)) as { error?: unknown } | null
        queue.shift()
        writeQueue()
        flash(typeof data?.error === 'string' ? data.error : 'Only the person who wrote this can delete it.')
        void pull()
        continue
      }
      if (!response.ok) throw new Error('Could not save to the shared board.')
      queue.shift()
      writeQueue()
    }
  } catch {
    window.setTimeout(() => {
      flushing = false
      flush()
    }, 2500)
    return
  }
  flushing = false
}
// Server snapshot wins, then anything still queued is replayed on top, so a
// refresh never replaces other people's work with this browser's saved copy.
async function pull() {
  if (syncing) return
  syncing = true
  try {
    const response = await fetch('/api/board', { cache: 'no-store' })
    if (!response.ok) throw new Error('Could not load the shared board.')
    const data = (await response.json()) as { items?: unknown }
    if (!Array.isArray(data.items)) throw new Error('Unexpected board response.')
    const server = data.items.filter(
      (item): item is Item =>
        !!item && typeof item === 'object' && typeof (item as Item).id === 'string' && typeof (item as Item).kind === 'string',
    )
    items = server
    for (const op of queue) applyOp(op)
    save()
    render()
  } catch {
    // Keep the cached board and queued edits; a failed request must never
    // empty the canvas.
  } finally {
    syncing = false
  }
}
function statusLabel(status: RealtimeStatus) {
  netStatus = status
  const label = document.getElementById('netlabel')
  const pill = $('net')
  if (!label || !pill) return
  if (status === 'connected') {
    pill.dataset.state = 'live'
    label.textContent = online > 1 ? 'Live · ' + online + ' online' : 'Live'
  } else if (status === 'connecting') {
    pill.dataset.state = 'connecting'
    label.textContent = 'Connecting…'
  } else {
    pill.dataset.state = 'offline'
    label.textContent = 'Reconnecting…'
  }
}
function presenceName() {
  return $('who').textContent || 'Anonymous'
}
function sendPresence() {
  net?.presence({ name: presenceName() })
}
// Drawings made before the board was shared lived only in this browser. Upload
// them once so the switch to the server can never look like a wiped canvas.
function migrateLocalBoard() {
  const marker = 'open-whiteboard-migrated-v1'
  try {
    if (localStorage.getItem(marker)) return
  } catch {
    return
  }
  try {
    for (const item of items) queue.push({ op: 'add', item })
    writeQueue()
    localStorage.setItem(marker, '1')
  } catch {
    /* storage unavailable: the canvas stays as-is for this visit */
  }
}
function startSync() {
  if (net) return
  migrateLocalBoard()
  net = connectRealtime({
    room: ROOM,
    onStatus: statusLabel,
    onMessage: (message: RealtimeMessage) => {
      if (message.type === 'ready') {
        void pull().then(() => {
          flush()
          sendPresence()
        })
      } else if (message.type === 'broadcast' && message.event === 'board') {
        const op = readOp(message.data)
        if (op) {
          applyOp(op)
          save()
          render()
        }
      } else if (message.type === 'presence') {
        const members = Array.isArray(message.members) ? message.members : []
        online = members.filter((m) => !!m && typeof (m as { connectionId?: unknown }).connectionId === 'string').length
        statusLabel(netStatus)
      }
    },
  })
  sendPresence()
  // Safety net for a dropped broadcast or a save that happened while offline.
  window.setInterval(() => {
    if (netStatus === 'connected') void pull()
  }, 60000)
}

// ---------- Welcome ----------
function enter(name: string) {
  $('who').textContent = name.trim() || 'Anonymous'
  $('welcome').hidden = true
  $('board').hidden = false
  resize()
  render()
  startSync()
}
function remember(name: string) {
  try {
    localStorage.setItem(NAME_KEY, name)
  } catch {
    /* storage unavailable (private mode, quota) */
  }
}
function setName(name: string) {
  const clean = name.trim().slice(0, 32)
  $('who').textContent = clean || 'Anonymous'
  remember(clean)
  sendPresence()
}
$('enter').onclick = () => {
  const name = $<HTMLInputElement>('name').value.trim().slice(0, 32)
  enter(name)
  remember(name)
}

// ---------- Name menu ----------
const menu = $('namemenu')
const rename = $<HTMLInputElement>('rename')
function closeMenu() {
  menu.hidden = true
}
$('who').onclick = () => {
  const open = menu.hidden
  const current = $('who').textContent || ''
  rename.value = current === 'Anonymous' ? '' : current
  menu.hidden = !open
  if (open) rename.focus()
}
$('namesave').onclick = () => {
  setName(rename.value)
  closeMenu()
}
rename.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    setName(rename.value)
    closeMenu()
  } else if (e.key === 'Escape') {
    closeMenu()
  }
})
$('nameanon').onclick = () => {
  setName('')
  closeMenu()
}
function leaveBoard() {
  closeMenu()
  hideAuthor()
  const who = $('who').textContent || ''
  $<HTMLInputElement>('name').value = who === 'Anonymous' ? '' : who
  $('board').hidden = true
  $('welcome').hidden = false
}
$('backhome').onclick = leaveBoard
document.addEventListener('pointerdown', (e) => {
  if (!menu.hidden && !menu.contains(e.target as Node) && e.target !== $('who')) closeMenu()
})

// ---------- Stage ----------
const stage = new Konva.Stage({
  container: 'stage',
  width: window.innerWidth,
  height: window.innerHeight - (document.querySelector('.board-header')?.clientHeight || 70),
  draggable: true,
})
const layer = new Konva.Layer()
const live = new Konva.Line({ stroke: color, strokeWidth: 3, lineCap: 'round', lineJoin: 'round', listening: false })
stage.add(layer)

function resize() {
  const w = $('wrap')
  if (w.clientWidth && w.clientHeight) stage.size({ width: w.clientWidth, height: w.clientHeight })
  const dock = document.querySelector('.bottom-dock') as HTMLElement | null
  if (dock) {
    // Distance from the viewport bottom to the top of the dock, so the hint clears it.
    const top = dock.getBoundingClientRect().top
    document.documentElement.style.setProperty('--dock-h', Math.max(0, Math.round(window.innerHeight - top)) + 'px')
  }
}
window.addEventListener('resize', resize)
window.addEventListener('orientationchange', () => setTimeout(resize, 150))

function world() {
  const p = stage.getPointerPosition() || { x: 0, y: 0 }
  const s = stage.scaleX()
  return { x: (p.x - stage.x()) / s, y: (p.y - stage.y()) / s }
}

function moved(id: string, node: Konva.Node) {
  const before = items.find((i) => i.id === id)
  if (!before || (before.x === node.x() && before.y === node.y())) return
  const op: Op = { op: 'move', id, x: node.x(), y: node.y() }
  record(op, [{ op: 'move', id, x: before.x || 0, y: before.y || 0 }])
  exec(op)
}

function render() {
  layer.destroyChildren()
  const drag = tool === 'select'
  items.forEach((it) => {
    let node: Konva.Node
    if (it.kind === 'stroke') {
      node = new Konva.Line({
        points: it.points || [],
        stroke: it.color,
        strokeWidth: it.width,
        lineCap: 'round',
        lineJoin: 'round',
        tension: 0.35,
        listening: drag,
        // A wide invisible hit area makes thin lines easy to tap with a finger.
        hitStrokeWidth: Math.max(28, (it.width || 0) * 2),
      })
      // A click shows who drew the line, and (for the moderator) a Delete button.
      node.on('click tap', (e) => {
        if (tool !== 'select') return
        e.cancelBubble = true
        showAuthor(it)
      })
    } else if (it.kind === 'text') {
      node = new Konva.Text({
        x: it.x,
        y: it.y,
        text: it.text,
        fontSize: it.fontSize || 22,
        fontFamily: 'DM Sans, sans-serif',
        fill: it.color,
        draggable: drag,
      })
    } else if (it.kind === 'note') {
      const nScale = it.scale || 1
      const group = new Konva.Group({ x: it.x, y: it.y, draggable: drag && !it.pinned })
      group.add(
        new Konva.Rect({
          width: 190 * nScale,
          height: 130 * nScale,
          fill: it.color,
          cornerRadius: 5,
          shadowColor: '#000',
          shadowBlur: 10,
          shadowOpacity: 0.08,
        }),
      )
      group.add(
        new Konva.Text({
          x: 14,
          y: 14,
          width: 162 * nScale,
          height: 104 * nScale,
          text: it.text,
          fontSize: 17 * nScale,
          fill: '#333',
          wrap: 'word',
          fontFamily: 'DM Sans, sans-serif',
        }),
      )
      const noteLikes = (it.likes || []).filter((n) => typeof n === 'string' && !!n.trim())
      if (noteLikes.length) {
        const badge = new Konva.Group({ x: -11, y: -11, listening: drag })
        badge.add(
          new Konva.Circle({
            radius: 14,
            fill: '#fff',
            stroke: '#f1d9de',
            strokeWidth: 1,
            shadowColor: '#000',
            shadowBlur: 6,
            shadowOpacity: 0.12,
          }),
        )
        badge.add(
          new Konva.Text({ x: -8, y: -10, text: '❤️', fontSize: 16, listening: false, fontFamily: 'DM Sans, sans-serif' }),
        )
        if (noteLikes.length > 1) {
          badge.add(
            new Konva.Text({
              x: 12,
              y: -7,
              text: String(noteLikes.length),
              fontSize: 12,
              fontStyle: 'bold',
              fill: '#b42318',
              listening: false,
              fontFamily: 'DM Sans, sans-serif',
            }),
          )
        }
        badge.on('click tap', (e) => {
          e.cancelBubble = true
          showLikes(it)
        })
        group.add(badge)
      }
      if (it.pinned) {
        const w = 190 * nScale
        group.add(new Konva.Circle({ x: w - 17, y: 17, radius: 12, fill: '#171717', opacity: 0.82 }))
        group.add(
          new Konva.Text({ x: w - 25, y: 9, text: '📌', fontSize: 13, listening: false, fontFamily: 'DM Sans, sans-serif' }),
        )
      }
      node = group
    } else {
      const group = new Konva.Group({ x: it.x, y: it.y })
      group.add(new Konva.Rect({ width: 230, height: 46, fill: '#f2f2f0', cornerRadius: 8 }))
      group.add(
        new Konva.Text({
          x: 12,
          y: 15,
          width: 206,
          wrap: 'none',
          ellipsis: true,
          text: it.url,
          fontSize: 14,
          fill: '#2563eb',
          fontFamily: 'DM Sans, sans-serif',
        }),
      )
      node = group
    }
    node.on('click tap', (e) => {
      if (tool !== 'select') return
      e.cancelBubble = true
      showAuthor(it)
      if (it.kind === 'link') window.open(it.url || '', '_blank', 'noopener,noreferrer')
    })
    if (it.kind !== 'stroke') node.on('dragend', () => moved(it.id, node))
    layer.add(node as Konva.Group)
  })
  layer.add(live)
  dot = new Konva.Circle({ visible: false, listening: false })
  layer.add(dot)
  layer.batchDraw()
  updatePreview()
}

function escapeHtml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
function hideAuthor() {
  if (authorPop) authorPop.hidden = true
}
function sameName(a: string | undefined, b: string) {
  const left = (a || '').trim() || 'Anonymous'
  const right = (b || '').trim() || 'Anonymous'
  return left.toLowerCase() === right.toLowerCase()
}
function ensurePop(): HTMLDivElement {
  if (!authorPop) {
    authorPop = document.createElement('div')
    authorPop.className = 'author-pop'
    document.body.appendChild(authorPop)
  }
  return authorPop
}
function placePop(wx: number, wy: number, popW: number) {
  const pop = ensurePop()
  // Show it first so the real width is known: the buttons need to stay on screen.
  pop.hidden = false
  const width = pop.offsetWidth || popW
  const scale = stage.scaleX()
  const sx = wx * scale + stage.x()
  const sy = wy * scale + stage.y()
  const rect = stage.container().getBoundingClientRect()
  let left = rect.left + sx + 12
  let top = rect.top + sy - 44
  if (left + width > window.innerWidth - 8) left = window.innerWidth - width - 8
  if (left < 8) left = 8
  if (top < 8) top = rect.top + sy + 12
  pop.style.left = left + 'px'
  pop.style.top = top + 'px'
}
function noteLikes(it: Item) {
  return (it.likes || []).filter((name): name is string => typeof name === 'string' && !!name.trim())
}
function showLikes(it: Item) {
  const likes = noteLikes(it)
  const pop = ensurePop()
  pop.className = 'author-pop likes-pop has-action'
  pop.innerHTML =
    `<span class="likes-title">❤️ Liked by</span><span class="likes-names">${likes.map(escapeHtml).join(', ')}</span>`
  placePop(it.x ?? 0, it.y ?? 0, 200)
  window.clearTimeout(authorTimer)
}
function showAuthor(it: Item) {
  const pop = ensurePop()
  const name = (it.author || '').trim() || 'Anonymous'
  const initial = name === 'Anonymous' ? 'A' : name.charAt(0).toUpperCase()
  const canPin = it.kind === 'note'
  const canLike = it.kind === 'note'
  const liked = canLike && noteLikes(it).some((n) => sameName(n, presenceName()))
  // The moderator may delete anything. Everyone else may delete only a note or
  // text written under the same name.
  const canDelete =
    isAdmin(presenceName()) || ((it.kind === 'note' || it.kind === 'text') && sameName(it.author, presenceName()))
  pop.className = 'author-pop'
  pop.innerHTML =
    `<span class="author-avatar">${initial}</span><span class="author-name">${escapeHtml(name)}</span>` +
    (canLike
      ? `<button type="button" class="author-like${liked ? ' on' : ''}">${liked ? '♥ Liked' : '♡ Like'}</button>`
      : '') +
    (canPin ? `<button type="button" class="author-pin">📌 ${it.pinned ? 'Unpin' : 'Pin'}</button>` : '') +
    (canDelete ? `<button type="button" class="author-del">Delete</button>` : '')
  const hasActions = canPin || canLike || canDelete
  pop.classList.toggle('has-action', hasActions)
  if (canLike) {
    const btn = pop.querySelector('.author-like') as HTMLButtonElement | null
    if (btn) btn.onclick = () => toggleLike(it)
  }
  if (canPin) {
    const btn = pop.querySelector('.author-pin') as HTMLButtonElement | null
    if (btn) btn.onclick = () => togglePin(it)
  }
  if (canDelete) {
    const btn = pop.querySelector('.author-del') as HTMLButtonElement | null
    if (btn) btn.onclick = () => deleteItem(it)
  }
  let wx = it.x ?? 0
  let wy = it.y ?? 0
  if (it.kind === 'stroke' && Array.isArray(it.points) && it.points.length >= 2) {
    wx = it.points[0]
    wy = it.points[1]
  }
  placePop(wx, wy, 180)
  window.clearTimeout(authorTimer)
  // A note with actions stays until the board is tapped.
  if (!hasActions) authorTimer = window.setTimeout(hideAuthor, 4000)
}
function toggleLike(it: Item) {
  const me = presenceName()
  const liked = noteLikes(it).some((n) => sameName(n, me))
  exec({ op: 'like', id: it.id, by: me, liked: !liked })
  const updated = items.find((i) => i.id === it.id)
  if (updated) showAuthor(updated)
}
function deleteItem(it: Item) {
  const op: Op = { op: 'remove', id: it.id, by: presenceName() }
  record(op, [{ op: 'add', item: it }])
  exec(op)
  hideAuthor()
}
function togglePin(it: Item) {
  const next = !it.pinned
  const op: Op = { op: 'pin', id: it.id, pinned: next }
  record(op, [{ op: 'pin', id: it.id, pinned: !!it.pinned }])
  exec(op)
  const updated = items.find((i) => i.id === it.id)
  if (updated) showAuthor(updated)
}
function brush() {
  return Math.max(width, 1) / 2
}
function eraserRadius() {
  return (8 + width * 2) / stage.scaleX()
}
function updatePreview() {
  if (!dot) return
  const p = stage.getPointerPosition()
  if (!p || gesturing || (tool !== 'draw' && tool !== 'erase')) {
    if (dot.visible()) {
      dot.visible(false)
      layer.batchDraw()
    }
    return
  }
  const erase = tool === 'erase'
  dot.position(world())
  dot.radius(Math.max(erase ? eraserRadius() : brush(), 2 / stage.scaleX()))
  dot.fill(erase ? '#7a7a7a' : color)
  dot.opacity(erase ? 0.18 : 0.3)
  dot.stroke(erase ? '#5f5f5f' : color)
  dot.strokeWidth(erase ? 1 / stage.scaleX() : 0)
  dot.visible(true)
  layer.batchDraw()
}

function showCoords() {
  const p = stage.getPointerPosition()
  if (!p) return
  const s = stage.scaleX()
  $('coords').textContent =
    'x ' + Math.round((p.x - stage.x()) / s) + ' · y ' + Math.round((p.y - stage.y()) / s)
}

function syncGrid() {
  const wrap = $('wrap')
  const s = stage.scaleX()
  wrap.style.backgroundSize = 24 * s + 'px ' + 24 * s + 'px'
  wrap.style.backgroundPosition = stage.x() + 'px ' + stage.y() + 'px'
}

function saveView() {
  window.clearTimeout(viewTimer)
  viewTimer = window.setTimeout(() => {
    try {
      localStorage.setItem(VIEW_KEY, JSON.stringify({ x: stage.x(), y: stage.y(), scale: stage.scaleX() }))
    } catch {
      /* ignore unreadable view */
    }
  }, 120)
}
let viewTimer = 0

// ---------- History ----------
function btns() {
  $<HTMLButtonElement>('undo').disabled = !hist.length
  $<HTMLButtonElement>('redo').disabled = !redo.length
}
$('undo').onclick = () => {
  const step = hist.pop()
  if (!step) return
  for (const op of step.undo) exec(op)
  redo.push(step)
  btns()
}
$('redo').onclick = () => {
  const step = redo.pop()
  if (!step) return
  for (const op of step.forward) exec(op)
  hist.push(step)
  btns()
}

// ---------- Eraser (only the part under the eraser is removed) ----------
function distSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax
  const dy = by - ay
  const l = dx * dx + dy * dy
  const t = l === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l))
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
}
function hit(it: Item, x: number, y: number, r: number) {
  if (it.kind !== 'stroke') return false
  const p = it.points || []
  const reach = r + (it.width || 0) / 2
  for (let i = 0; i + 3 < p.length; i += 2) {
    if (distSeg(x, y, p[i], p[i + 1], p[i + 2], p[i + 3]) <= reach) return true
  }
  return false
}
// Parts of a segment that lie outside the eraser circle, as [start,end]
// fractions along the segment. Splitting at the edge means a stroke is only
// broken where the eraser actually passes, rather than deleted as a whole.
function outsideSpans(cx: number, cy: number, r: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax
  const dy = by - ay
  const len2 = dx * dx + dy * dy
  if (len2 === 0) return Math.hypot(ax - cx, ay - cy) > r ? [[0, 1] as [number, number]] : []
  const fx = ax - cx
  const fy = ay - cy
  const bq = 2 * (fx * dx + fy * dy)
  const cq = fx * fx + fy * fy - r * r
  const disc = bq * bq - 4 * len2 * cq
  if (disc <= 0) {
    const t = Math.max(0, Math.min(1, -bq / (2 * len2)))
    const inside = Math.hypot(ax + dx * t - cx, ay + dy * t - cy) <= r
    return inside ? [] : [[0, 1] as [number, number]]
  }
  const sq = Math.sqrt(disc)
  const t0 = (-bq - sq) / (2 * len2)
  const t1 = (-bq + sq) / (2 * len2)
  const spans: [number, number][] = []
  if (t0 > 0) spans.push([0, Math.min(1, t0)])
  if (t1 < 1) spans.push([Math.max(0, t1), 1])
  return spans
}
function splitStroke(it: Item, cx: number, cy: number, r: number) {
  const p = it.points || []
  const reach = r + (it.width || 0) / 2
  const pieces: number[][] = []
  let run: number[] | null = null
  let continuing = false
  const flush = () => {
    if (run && run.length >= 4) pieces.push(run)
    run = null
    continuing = false
  }
  for (let i = 0; i + 3 < p.length; i += 2) {
    const ax = p[i]
    const ay = p[i + 1]
    const bx = p[i + 2]
    const by = p[i + 3]
    const spans = outsideSpans(cx, cy, reach, ax, ay, bx, by)
    for (const [t0, t1] of spans) {
      const sx = t0 === 0 ? ax : ax + (bx - ax) * t0
      const sy = t0 === 0 ? ay : ay + (by - ay) * t0
      const ex = t1 === 1 ? bx : ax + (bx - ax) * t1
      const ey = t1 === 1 ? by : ay + (by - ay) * t1
      if (continuing && run && t0 === 0) {
        run.push(ex, ey)
      } else {
        flush()
        run = [sx, sy, ex, ey]
      }
      continuing = t1 === 1
      if (!continuing) flush()
    }
    if (!spans.length) flush()
  }
  flush()
  return pieces.map((points) => ({ ...it, id: uid(), points }))
}
function eraseAt(p: { x: number; y: number }) {
  const r = eraserRadius()
  let changed = false
  const next: Item[] = []
  for (const it of items) {
    if (it.kind !== 'stroke' || !hit(it, p.x, p.y, r)) {
      next.push(it)
      continue
    }
    changed = true
    next.push(...splitStroke(it, p.x, p.y, r))
  }
  if (changed) {
    items = next
    render()
  }
}

// ---------- Pointer ----------
stage.on('mousedown touchstart', () => {
  if (tool === 'select') return
  cur = world()
  if (tool === 'draw') {
    drawing = true
    pts = [cur.x, cur.y]
    live.stroke(color)
    live.points(pts)
  } else if (tool === 'erase') {
    erasing = true
    snap = items
    eraseAt(cur)
  } else {
    openDialog(tool)
  }
  updatePreview()
})
stage.on('mousemove touchmove', () => {
  if (drawing) {
    const p = world()
    const n = pts.length
    if (n < 2 || Math.hypot(p.x - pts[n - 2], p.y - pts[n - 1]) >= 1.2) {
      pts.push(p.x, p.y)
      live.points(pts)
      layer.batchDraw()
    }
  } else if (erasing) {
    eraseAt(world())
  }
  showCoords()
  updatePreview()
})
function release() {
  if (erasing) {
    erasing = false
    if (snap) {
      const before = new Set(snap.map((i) => i.id))
      const after = new Set(items.map((i) => i.id))
      const removed = snap.filter((i) => !after.has(i.id))
      const added = items.filter((i) => !before.has(i.id))
      if (removed.length || added.length) {
        const forward: Op[] = []
        if (removed.length) forward.push({ op: 'delete', ids: removed.map((i) => i.id) })
        for (const item of added) forward.push({ op: 'add', item })
        const undo: Op[] = []
        if (added.length) undo.push({ op: 'delete', ids: added.map((i) => i.id) })
        for (const item of removed) undo.push({ op: 'add', item })
        record(forward, undo)
        for (const op of forward) exec(op)
      }
    }
    snap = null
    return
  }
  if (!drawing) return
  drawing = false
  if (pts.length >= 4) {
    const item: Item = { id: uid(), kind: 'stroke', points: pts, color: color, width: width, author: presenceName() }
    record({ op: 'add', item }, [{ op: 'delete', ids: [item.id] }])
    exec({ op: 'add', item })
  }
  pts = []
  live.points([])
  layer.batchDraw()
  updatePreview()
}
stage.on('mouseup touchend mouseleave', release)
stage.on('click tap', (e) => {
  if (e.target === stage) hideAuthor()
})

// ---------- Zoom ----------
function setScale(scale: number, anchor: { x: number; y: number }) {
  const old = stage.scaleX()
  const pt = { x: (anchor.x - stage.x()) / old, y: (anchor.y - stage.y()) / old }
  scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale))
  stage.scale({ x: scale, y: scale })
  stage.position({ x: anchor.x - pt.x * scale, y: anchor.y - pt.y * scale })
  $('zlabel').textContent = Math.round(scale * 100) + '%'
  stage.batchDraw()
  syncGrid()
  saveView()
  showCoords()
}
stage.on('wheel', (e) => {
  e.evt.preventDefault()
  const p = stage.getPointerPosition()
  if (!p) return
  // Trackpad pinch arrives as ctrl+wheel, so it needs a much finer step.
  const dy = e.evt.deltaY * (e.evt.deltaMode === 1 ? 16 : 1)
  setScale(stage.scaleX() * Math.exp(-dy * (e.evt.ctrlKey ? 0.01 : 0.0012)), p)
  updatePreview()
})
stage.on('dragmove dragend', () => {
  syncGrid()
  saveView()
  showCoords()
})
function zoomBy(f: number) {
  setScale(stage.scaleX() * f, { x: stage.width() / 2, y: stage.height() / 2 })
  updatePreview()
}
$('zin').onclick = () => zoomBy(1.25)
$('zout').onclick = () => zoomBy(0.8)
$('zlabel').onclick = () => {
  stage.scale({ x: 1, y: 1 })
  stage.position({ x: 0, y: 0 })
  $('zlabel').textContent = '100%'
  stage.batchDraw()
  syncGrid()
  saveView()
  showCoords()
  updatePreview()
}

// ---------- Pinch (two fingers) ----------
const host = stage.container()

// Stop the long-press menu on the canvas and buttons; keep it on text fields
// so people can still paste.
$('board').addEventListener('contextmenu', (e) => {
  const tag = (e.target as HTMLElement | null)?.tagName
  if (tag !== 'INPUT' && tag !== 'TEXTAREA') e.preventDefault()
})

function localPoint(t: Touch) {
  const r = host.getBoundingClientRect()
  return { x: t.clientX - r.left, y: t.clientY - r.top }
}
function twoFingers(touches: TouchList) {
  const a = localPoint(touches[0])
  const b = localPoint(touches[1])
  return { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } }
}
function cancelGesture() {
  if (drawing) {
    drawing = false
    pts = []
    live.points([])
  }
  if (erasing) {
    erasing = false
    if (snap) {
      items = snap
      render()
    }
    snap = null
  }
  if (dialog && Date.now() - openedAt < 400) closeDialog()
}
host.addEventListener(
  'touchstart',
  (e) => {
    if (e.touches.length < 2) return
    cancelGesture()
    stage.stopDrag()
    stage.draggable(false)
    const { dist, mid } = twoFingers(e.touches)
    pinch = { dist, mid, scale: stage.scaleX(), pos: { x: stage.x(), y: stage.y() } }
    gesturing = true
    updatePreview()
    e.preventDefault()
  },
  { passive: false },
)
host.addEventListener(
  'touchmove',
  (e) => {
    if (e.touches.length !== 2) {
      pinch = null
      return
    }
    if (!pinch) {
      // Two fingers are down but no pinch yet: start one from here.
      cancelGesture()
      stage.stopDrag()
      stage.draggable(false)
      pinch = { ...twoFingers(e.touches), scale: stage.scaleX(), pos: { x: stage.x(), y: stage.y() } }
      gesturing = true
      updatePreview()
      e.preventDefault()
      return
    }
    e.preventDefault()
    const { dist, mid } = twoFingers(e.touches)
    const scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, pinch.scale * (dist / pinch.dist)))
    const fixed = { x: (pinch.mid.x - pinch.pos.x) / pinch.scale, y: (pinch.mid.y - pinch.pos.y) / pinch.scale }
    stage.scale({ x: scale, y: scale })
    stage.position({ x: mid.x - fixed.x * scale, y: mid.y - fixed.y * scale })
    $('zlabel').textContent = Math.round(scale * 100) + '%'
    stage.batchDraw()
    syncGrid()
    saveView()
    showCoords()
  },
  { passive: false },
)
function endPinch() {
  if (!pinch) return
  pinch = null
  gesturing = false
  stage.draggable(tool === 'select')
}
host.addEventListener('touchend', (e) => {
  if (e.touches.length < 2) endPinch()
})
host.addEventListener('touchcancel', endPinch)

// ---------- Toolbar ----------
function setTool(t: Tool) {
  tool = t
  stage.draggable(t === 'select')
  stage.container().style.cursor =
    t === 'select' ? 'grab' : t === 'link' || t === 'text' || t === 'note' ? 'text' : 'crosshair'
  Array.prototype.forEach.call($('tools').children, (b: HTMLElement) => {
    b.classList.toggle('active', b.dataset.tool === t)
  })
  renderSizes()
  render()
  updatePreview()
}
TOOLS.forEach(([id, label]) => {
  const b = document.createElement('button')
  b.className = 'tool-button'
  b.dataset.tool = id
  b.title = label
  b.innerHTML = '<svg viewBox="0 0 24 24"><path d="' + ICONS[id] + '"/></svg><span>' + label + '</span>'
  b.onclick = () => setTool(id)
  $('tools').appendChild(b)
})
function setColor(next: string) {
  color = next
  live.stroke(next)
  Array.prototype.forEach.call($('colors').children, (x: HTMLElement) => {
    x.classList.toggle('chosen', x.dataset.color === next)
  })
  const custom = $<HTMLInputElement>('custom')
  if (/^#[0-9a-f]{6}$/i.test(next)) custom.value = next
  saveSettings()
  updatePreview()
}
COLORS.forEach((c) => {
  const b = document.createElement('button')
  b.className = 'color-dot'
  b.dataset.color = c
  b.style.background = c
  b.setAttribute('aria-label', 'Choose ' + c)
  b.onclick = () => setColor(c)
  $('colors').appendChild(b)
})
$<HTMLInputElement>('custom').addEventListener('input', (e) => {
  setColor((e.target as HTMLInputElement).value)
})

function sizePreset(t: Tool) {
  if (t === 'text') return { values: [18, 26, 36], labels: ['Small', 'Medium', 'Large'] }
  if (t === 'note') return { values: [1, 2, 3], labels: ['1x', '2x', '3x'] }
  return { values: [2, 4, 8], labels: ['Fine', 'Medium', 'Bold'] }
}
function currentSizeValue(t: Tool) {
  if (t === 'text') return textSize
  if (t === 'note') return noteScale
  return width
}
function renderSizes() {
  const group = $('sizes')
  group.innerHTML = ''
  const preset = sizePreset(tool)
  const curVal = currentSizeValue(tool)
  preset.values.forEach((w, idx) => {
    const b = document.createElement('button')
    b.className = 'size-dot' + (w === curVal ? ' chosen' : '')
    b.dataset.value = String(w)
    b.title = preset.labels[idx] + ' size'
    b.setAttribute('aria-label', preset.labels[idx] + ' size')
    const i = document.createElement('i')
    const px = tool === 'note' ? 6 + w * 3 : tool === 'text' ? 8 + (idx + 1) * 3 : Math.min(4 + w, 15)
    i.style.width = px + 'px'
    i.style.height = px + 'px'
    b.appendChild(i)
    b.onclick = () => {
      if (tool === 'text') textSize = w
      else if (tool === 'note') noteScale = w
      else {
        width = w
        live.strokeWidth(w)
      }
      saveSettings()
      updatePreview()
      renderSizes()
    }
    group.appendChild(b)
  })
}
renderSizes()
setColor(color)
$('help').onclick = () => {
  $('hint').hidden = !$('hint').hidden
}

// ---------- Dialog ----------
function openDialog(kind: 'text' | 'note' | 'link') {
  dialog = kind
  const text = $<HTMLTextAreaElement>('mtext')
  const input = $<HTMLInputElement>('minput')
  $('mtitle').textContent = TITLES[kind]
  text.hidden = kind === 'link'
  input.hidden = kind !== 'link'
  text.maxLength = kind === 'text' ? 180 : 240
  text.placeholder = kind === 'text' ? 'Write something…' : 'What’s on your mind?'
  text.value = ''
  input.value = ''
  $('merr').textContent = ''
  openedAt = Date.now()
  $('modal').hidden = false
  setTimeout(() => (kind === 'link' ? input : text).focus(), 50)
}
function closeDialog() {
  $('modal').hidden = true
  dialog = null
}
$('mclose').onclick = closeDialog
$('modal').addEventListener('click', (e) => {
  // ignore the ghost click that follows a touch on the canvas
  if (e.target === $('modal') && Date.now() - openedAt > 450) closeDialog()
})
$<HTMLInputElement>('minput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') addItem()
})
$('madd').onclick = addItem

function addItem() {
  if (!dialog) return
  const p = cur
  let it: Item | null = null
  if (dialog === 'link') {
    const raw = $<HTMLInputElement>('minput').value.trim()
    if (!raw) return
    const url = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : 'https://' + raw
    try {
      const u = new URL(url)
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('unsupported protocol')
      it = { id: uid(), kind: 'link', x: p.x, y: p.y, url: u.href, author: presenceName() }
    } catch {
      $('merr').textContent = 'Enter a valid web link, like example.com.'
      return
    }
  } else {
    const t = $<HTMLTextAreaElement>('mtext').value.trim()
    if (!t) return
    it =
      dialog === 'text'
        ? { id: uid(), kind: 'text', x: p.x, y: p.y, text: t, color: color, fontSize: textSize, author: presenceName() }
        : { id: uid(), kind: 'note', x: p.x, y: p.y, text: t, color: '#fff2b8', scale: noteScale, author: presenceName() }
  }
  closeDialog()
  record({ op: 'add', item: it }, [{ op: 'delete', ids: [it.id] }])
  exec({ op: 'add', item: it })
}

// ---------- Lifecycle ----------
window.addEventListener('pagehide', () => {
  if (drawing && pts.length >= 4) {
    drawing = false
    const item: Item = { id: uid(), kind: 'stroke', points: pts, color: color, width: width, author: presenceName() }
    pts = []
    applyOp({ op: 'add', item })
    queue.push({ op: 'add', item })
    writeQueue()
    save()
    // Keep the op queued as well, so a reload retries it if this send is cut off.
    fetch('/api/board', {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: 'add', item }),
    }).catch(() => undefined)
  }
  try {
    localStorage.setItem(VIEW_KEY, JSON.stringify({ x: stage.x(), y: stage.y(), scale: stage.scaleX() }))
  } catch {
    /* ignore unreadable view */
  }
})

// ---------- Start ----------
try {
  const view = JSON.parse(localStorage.getItem(VIEW_KEY) || 'null') as { x?: unknown; y?: unknown; scale?: unknown } | null
  if (view && typeof view.x === 'number' && typeof view.y === 'number' && typeof view.scale === 'number') {
    const s = Math.max(MIN_SCALE, Math.min(MAX_SCALE, view.scale))
    stage.scale({ x: s, y: s })
    stage.position({ x: view.x, y: view.y })
    $('zlabel').textContent = Math.round(s * 100) + '%'
    syncGrid()
  }
} catch {
  /* ignore unreadable view */
}
if (window.matchMedia('(pointer: coarse)').matches) {
  $('hint').textContent =
    'Pick a tool, then tap the canvas · Pinch with two fingers to zoom · Use Move to drag the board'
}
setTool('select')
btns()
render()
if (savedName !== null) enter(savedName)
// A tab coming back to the foreground catches up on anything drawn while away.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && net) void pull()
})
