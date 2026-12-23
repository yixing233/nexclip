import { useLayoutEffect, useRef } from 'react'
import { showLogin, type Role } from '../login'

// Reuse the public form after sign-out or session expiry.
export default function LoginPage({ mode, onLogin }: { mode: Role; onLogin: () => void }) {
  const root = useRef<HTMLDivElement>(null)
  const done = useRef(onLogin)
  done.current = onLogin
  useLayoutEffect(() => {
    const host = root.current!
    showLogin(host, mode, () => done.current())
    return () => host.replaceChildren()
  }, [mode])
  return <div ref={root} />
}
