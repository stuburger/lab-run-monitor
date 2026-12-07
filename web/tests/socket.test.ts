// socket.ts: connection mechanics. A fake WebSocket stands in for the browser's.
import { afterEach, describe, expect, test, vi } from 'vitest'
import { connect } from '../src/lib/socket'

class FakeWebSocket {
  static all: FakeWebSocket[] = []
  onopen: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onclose: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  constructor(public url: string) {
    FakeWebSocket.all.push(this)
  }
  // A browser fires onclose later, once the close handshake completes.
  close() {}
}

function setup() {
  FakeWebSocket.all = []
  vi.stubGlobal('WebSocket', FakeWebSocket)
  const calls: string[] = []
  const handle = connect('r-1', {
    onMessage: () => calls.push('message'),
    onOpen: () => calls.push('open'),
    onClose: () => calls.push('close'),
    resumeFrom: () => 0,
  })
  return { handle, calls, ws: FakeWebSocket.all[0]! }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('closing a connection', () => {
  // Code review #2: after close(), the old socket must not report into the next run.
  test('a closed connection reports nothing afterwards', () => {
    const { handle, calls, ws } = setup()
    handle.close()
    ws.onclose?.({})
    ws.onmessage?.({ data: '{"seq":1}' })
    ws.onopen?.({})
    expect(calls).toEqual([])
  })
})
