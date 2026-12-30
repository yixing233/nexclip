import { getRelease } from './releases'

export function setupLanding(root: HTMLElement) {
  const controller = new AbortController()
  const { signal } = controller
  const header = root.querySelector('header')!
  const toggle = root.querySelector<HTMLButtonElement>('.theme-toggle')!
  const status = root.querySelector<HTMLElement>('[role="status"]')!
  let timer: number | undefined

  const preferred = localStorage.getItem('clipsync_theme')
  const dark = preferred === 'dark' || (preferred === 'system' && matchMedia('(prefers-color-scheme: dark)').matches)
  root.dataset.mode = dark ? 'dark' : 'light'
  toggle.setAttribute('aria-pressed', String(dark))
  toggle.addEventListener('click', () => {
    const nextDark = root.dataset.mode !== 'dark'
    root.dataset.mode = nextDark ? 'dark' : 'light'
    toggle.setAttribute('aria-pressed', String(nextDark))
    localStorage.setItem('clipsync_theme', root.dataset.mode)
  }, { signal })

  function onScroll() {
    header.classList.toggle('scrolled', window.scrollY > 20)
  }
  onScroll()
  window.addEventListener('scroll', onScroll, { signal, passive: true })
  document.addEventListener('click', event => {
    root.querySelectorAll('details[open]').forEach(menu => {
      if (!menu.contains(event.target as Node)) menu.removeAttribute('open')
    })
  }, { signal })
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return
    const menu = root.querySelector('details[open]')
    menu?.removeAttribute('open')
    menu?.querySelector('summary')?.focus()
  }, { signal })

  for (const platform of ['windows', 'android'] as const) {
    const card = root.querySelector<HTMLElement>('[data-platform="' + platform + '"]')!
    const copy = card.querySelector<HTMLButtonElement>('[data-hash]')!
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(copy.dataset.hash!)
        status.textContent = '已复制 SHA256 校验码'
      } catch {
        status.textContent = '复制失败，请检查剪贴板权限'
      }
      window.clearTimeout(timer)
      timer = window.setTimeout(() => { status.textContent = '' }, 2500)
    }, { signal })
    card.querySelector('.download-menu')!.addEventListener('click', () => {
      card.querySelector('details')!.open = false
    }, { signal })

    void getRelease(platform === 'windows' ? 'windowsTauri' : platform, signal).then(release => {
      if (signal.aborted) return
      const download = card.querySelector<HTMLAnchorElement>('.download')!
      const mirror = card.querySelector<HTMLAnchorElement>('.mirror')!
      card.querySelector('.version')!.textContent = release.version
      download.href = release.serverUrl
      download.querySelector('span')!.textContent = '(' + release.size + ')'
      mirror.href = release.mirrorUrl
      mirror.download = release.filename
      mirror.querySelector('small')!.textContent = release.filename + ' · ' + release.size
      card.querySelector<HTMLAnchorElement>('.github')!.href = release.githubUrl
      card.querySelector<HTMLAnchorElement>('.release')!.href = release.releaseUrl
      copy.dataset.hash = release.sha256
    })
  }
  return () => {
    window.clearTimeout(timer)
    controller.abort()
  }
}
