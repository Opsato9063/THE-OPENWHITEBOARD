// Minimal same-origin realtime client: requests a single-use ticket, opens a
// WebSocket, renews before the ticket's session expires, and reconnects with
// backoff. Server messages are treated as untrusted data by the caller.
export type RealtimeStatus = 'connecting' | 'connected' | 'disconnected'

export type RealtimeMessage = { type: string; [key: string]: unknown }

type Options = {
  room: string
  onMessage: (message: RealtimeMessage) => void
  onStatus: (status: RealtimeStatus) => void
}

type PresenceMember = { connectionId: string; userId: string; data: unknown }

const MAX_MESSAGE = 16 * 1024
const MAX_PRESENCE = 1024

export function connectRealtime({ room, onMessage, onStatus }: Options) {
  let socket: WebSocket | undefined
  let timer: number | undefined
  let renewal: number | undefined
  let stopped = false
  let retry = 0
  let pending: AbortController | undefined
  const members = new Map<string, PresenceMember>()
  const encoder = new TextEncoder()

  function send(message: unknown): boolean {
    if (socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > 64 * 1024) return false
    try {
      const payload = JSON.stringify(message)
      if (encoder.encode(payload).length > MAX_MESSAGE) return false
      socket.send(payload)
      return true
    } catch {
      return false
    }
  }

  function retire(connection: WebSocket | undefined) {
    window.clearTimeout(renewal)
    renewal = undefined
    if (!connection) return
    connection.onmessage = connection.onclose = connection.onerror = null
    if (socket === connection) socket = undefined
    try {
      connection.close(1000, 'Authorization renewal')
    } catch {
      /* already closed */
    }
  }

  function schedule() {
    window.clearTimeout(timer)
    if (stopped) return
    const delay = Math.min(30_000, 500 * 2 ** Math.min(retry++, 6)) * (0.5 + Math.random())
    timer = window.setTimeout(() => {
      timer = undefined
      open()
    }, delay)
  }

  async function open() {
    if (stopped || pending) return
    onStatus('connecting')
    const controller = new AbortController()
    pending = controller
    const timeout = window.setTimeout(() => controller.abort(), 20_000)
    try {
      const response = await fetch('/api/realtime/ticket', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room }),
        signal: controller.signal,
      })
      if (stopped) return
      if (response.status === 401 || response.status === 403) {
        stopped = true
        onStatus('disconnected')
        return
      }
      if (!response.ok) throw new Error('Ticket request failed.')
      const ticket = (await response.json()) as { websocketUrl?: unknown }
      if (typeof ticket.websocketUrl !== 'string') throw new Error('Ticket response is missing a socket URL.')
      if (stopped) return
      const connection = new WebSocket(ticket.websocketUrl)
      socket = connection
      connection.onmessage = ({ data }) => {
        if (stopped || socket !== connection) return
        let message: RealtimeMessage
        try {
          message = JSON.parse(data) as RealtimeMessage
        } catch {
          return
        }
        if (message.type === 'ready') {
          retry = 0
          members.clear()
          window.clearTimeout(renewal)
          const expiresInMs = typeof message.expiresInMs === 'number' ? Math.max(1_000, Math.min(300_000, message.expiresInMs)) : 300_000
          renewal = window.setTimeout(() => {
            if (stopped || socket !== connection) return
            retire(connection)
            open()
          }, Math.max(250, expiresInMs - 500 - Math.random() * 500))
          onStatus('connected')
        }
        if (message.type === 'presence') {
          members.clear()
          if (Array.isArray(message.members)) {
            for (const member of message.members as PresenceMember[]) {
              if (member && typeof member.connectionId === 'string') members.set(member.connectionId, member)
            }
          }
        }
        if (message.type === 'presence_update') {
          const member = message.member as PresenceMember | undefined
          if (member && typeof member.connectionId === 'string') {
            members.set(member.connectionId, member)
            onMessage({ type: 'presence', members: [...members.values()] })
            return
          }
        }
        onMessage(message)
      }
      connection.onclose = () => {
        if (stopped || socket !== connection) return
        retire(connection)
        onStatus('disconnected')
        schedule()
      }
      connection.onerror = () => {
        if (stopped || socket !== connection) return
        retire(connection)
        onStatus('disconnected')
        schedule()
      }
    } catch {
      if (!stopped) {
        onStatus('disconnected')
        schedule()
      }
    } finally {
      window.clearTimeout(timeout)
      if (pending === controller) pending = undefined
    }
  }

  open()

  return {
    presence(data: unknown) {
      if (encoder.encode(JSON.stringify(data)).length > MAX_PRESENCE) return false
      return send({ type: 'presence', data })
    },
    close() {
      stopped = true
      window.clearTimeout(timer)
      pending?.abort()
      retire(socket)
      onStatus('disconnected')
    },
  }
}
