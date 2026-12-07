// Provided. Connection mechanics only: open, hand frames over, reconnect with
// backoff. It holds no state and makes no decisions.
//
// The one thing it does not decide is *where to resume from*. It asks, on every
// connection attempt, so the answer comes from your run state rather than from
// here.
import { wsURL } from './api'

export interface SocketHandlers {
  /** Called for every frame off the wire, already JSON-parsed. */
  onMessage: (msg: unknown) => void
  onOpen: () => void
  onClose: () => void
  /** Asked before each connection attempt. Return the last seq you hold. */
  resumeFrom: () => number
}

/** A live connection: close it for good, or drop it so it reopens and resumes. */
export interface SocketHandle {
  close: () => void
  /**
   * Close the current socket so the usual reconnect opens a new one, asking
   * resumeFrom() again. Used to fetch a seq missing on an open socket
   * (decisions.md O5): the buffer replays it, or the server sends a gap frame.
   */
  reconnect: () => void
}

export function connect(runId: string, h: SocketHandlers): SocketHandle {
  let ws: WebSocket | null = null
  let stopped = false
  let backoff = 250
  let timer: ReturnType<typeof setTimeout> | undefined

  const open = () => {
    if (stopped) return
    ws = new WebSocket(wsURL(runId, h.resumeFrom()))
    ws.onopen = () => {
      backoff = 250
      h.onOpen()
    }
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return // text frames only
      try {
        h.onMessage(JSON.parse(ev.data))
      } catch {
        /* a frame we cannot parse is not a frame we can act on */
      }
    }
    ws.onclose = () => {
      h.onClose()
      if (stopped) return
      timer = setTimeout(open, backoff)
      backoff = Math.min(backoff * 2, 4000)
    }
    ws.onerror = () => ws?.close()
  }

  /** Close the current socket so it can no longer report anything. */
  const detach = () => {
    if (!ws) return
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null
    ws.close()
    ws = null
  }

  open()
  return {
    close: () => {
      // Detached, so a close that completes later cannot report into the
      // next run's state (code review #2).
      stopped = true
      if (timer) clearTimeout(timer)
      detach()
    },
    reconnect: () => {
      if (stopped || !ws) return
      // Detach first: the old socket's late frames must not interleave with
      // the new one's backlog, and its close may wait on the server (F5).
      detach()
      if (timer) clearTimeout(timer)
      h.onClose()
      open()
    },
  }
}
