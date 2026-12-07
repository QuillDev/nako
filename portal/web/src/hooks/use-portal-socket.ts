/** WebSocket connection lifecycle, reconnect backoff, and active-viewer presence frames. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import type { Frame, Me } from "@/lib/types"
import { looking, movedOrigin } from "./portal-route"

type UsePortalSocketOptions = {
  meRef: React.RefObject<Me | null>
  currentSession: () => string | null
  onFrame: (frame: Frame) => void
}

export function usePortalSocket({ meRef, currentSession, onFrame }: UsePortalSocketOptions) {
  // Whether this page's socket to the portal is up; while it's down nothing live arrives.
  const [linked, setLinked] = useState(true)
  const socketRef = useRef<WebSocket | null>(null)
  const retryRef = useRef(1000)
  const onFrameRef = useRef(onFrame)
  const currentSessionRef = useRef(currentSession)
  useLayoutEffect(() => {
    onFrameRef.current = onFrame
    currentSessionRef.current = currentSession
  }, [onFrame, currentSession])

  const sendSocket = useCallback((payload: Record<string, unknown>) => {
    const socket = socketRef.current
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload))
  }, [])

  const closeSocket = useCallback(() => {
    socketRef.current?.close()
    socketRef.current = null
  }, [])

  const connect = useCallback(() => {
    function openSocket() {
      if (socketRef.current && socketRef.current.readyState <= WebSocket.OPEN) return
      const url = new URL("/ws", location.href)
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:"
      const socket = new WebSocket(url)
      socketRef.current = socket
      socket.addEventListener("open", () => {
        retryRef.current = 1000
        setLinked(true)
        socket.send(JSON.stringify({ watch: currentSessionRef.current(), looking: looking() }))
      })
      socket.addEventListener("message", event => {
        let frame: Frame
        try { frame = JSON.parse(String(event.data)) } catch { return }
        if (!frame || typeof frame !== "object" || typeof frame.kind !== "string") return
        onFrameRef.current(frame)
      })
      socket.addEventListener("close", () => {
        socketRef.current = null
        setLinked(false)
        setTimeout(() => {
          if (meRef.current?.signed_in && !movedOrigin(meRef.current.origin)) openSocket()
        }, retryRef.current)
        retryRef.current = Math.min(retryRef.current * 2, 15000)
      })
    }
    openSocket()
  }, [meRef])

  useEffect(() => {
    // The server holds alerts for the chat on screen; tell it whenever that changes.
    const onLooking = () => sendSocket({ looking: looking() })
    document.addEventListener("visibilitychange", onLooking)
    window.addEventListener("focus", onLooking)
    window.addEventListener("blur", onLooking)
    return () => {
      document.removeEventListener("visibilitychange", onLooking)
      window.removeEventListener("focus", onLooking)
      window.removeEventListener("blur", onLooking)
    }
  }, [sendSocket])

  return { linked, connect, closeSocket, sendSocket }
}
