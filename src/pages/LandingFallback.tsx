import { useEffect, useRef } from 'react'
import LandingPage from './LandingPage'
import { setupLanding } from '../landing'
import '../landing.css'

// Older self-hosted servers route every page to the same index.html.
export default function LandingFallback() {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => setupLanding(ref.current!.querySelector<HTMLElement>('.landing')!), [])
  return <div ref={ref}><LandingPage /></div>
}
