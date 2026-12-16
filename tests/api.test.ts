import { expect, test } from 'bun:test'
import app from '../src/worker/index'

const routes = ['/api/subscribe']

test('malformed public form input is rejected with JSON rather than a server error', async () => {
  for (const route of routes) {
    for (const body of ['null', '[]', '{}', '{', '{"email": {}}']) {
      const response = await app.request(`https://example.test${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      })
      expect(response.status).toBeGreaterThanOrEqual(400)
      expect(response.status).toBeLessThan(500)
      expect((await response.json()).error).toBeString()
    }
  }
})

test('oversized requests and unknown API routes never fall through to HTML', async () => {
  const oversized = await app.request(`https://example.test${routes[0]}`, {
    method: 'POST',
    body: 'x'.repeat(200_000),
  })
  expect(oversized.status).toBe(413)
  const missing = await app.request('https://example.test/api/missing')
  expect(missing.status).toBe(404)
  expect((await missing.json()).error).toBeString()
})

test('board changes are validated before they can reach storage', async () => {
  for (const body of [
    'null',
    '[]',
    '{}',
    '{"op":"add"}',
    '{"op":"add","item":{"id":"../../etc","kind":"stroke"}}',
    '{"op":"add","item":{"id":"abc","kind":"stroke","points":[1,2],"width":4,"color":"#000"}}',
    '{"op":"move","id":"abc","x":"10","y":10}',
    '{"op":"remove","id":"abc","by":""}',
    '{"op":"remove","id":"../etc","by":"opsato"}',
    '{"op":"delete","ids":[]}',
    '{"op":"delete","ids":[{}]}',
  ]) {
    const response = await app.request('https://example.test/api/board', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    })
    expect(response.status).toBe(400)
    expect((await response.json()).error).toBeString()
  }
  const wrongType = await app.request('https://example.test/api/board', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: '{}',
  })
  expect(wrongType.status).toBe(415)
})

test('a loop that keeps posting changes is refused after its burst', async () => {
  const post = () =>
    app.request('https://example.test/api/board', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.7' },
      body: JSON.stringify({ op: 'move', id: 'abc', x: 1, y: 2 }),
    })
  let limited = 0
  for (let i = 0; i < 200; i++) {
    const response = await post()
    if (response.status === 429) limited++
  }
  expect(limited).toBeGreaterThan(0)
  const response = await post()
  expect(response.status).toBe(429)
  expect(response.headers.get('Retry-After')).toBeString()
  expect((await response.json()).error).toBeString()
})

test('realtime tickets require a same-origin request and the public room', async () => {
  const noOrigin = await app.request('https://example.test/api/realtime/ticket', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ room: 'board:main' }),
  })
  expect(noOrigin.status).toBe(403)

  const foreign = await app.request('https://example.test/api/realtime/ticket', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.test' },
    body: JSON.stringify({ room: 'board:main' }),
  })
  expect(foreign.status).toBe(403)

  const unknownRoom = await app.request('https://example.test/api/realtime/ticket', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://example.test' },
    body: JSON.stringify({ room: 'board:secret' }),
  })
  expect(unknownRoom.status).toBe(404)
})
