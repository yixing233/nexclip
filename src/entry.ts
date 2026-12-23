import { setupLanding } from './landing'
import { showLogin, type Role } from './login'
import { getRole, getThemeMode, getToken } from './session'
import { loadUser } from './routes'

const root = document.getElementById('root')!
const home = root.querySelector<HTMLElement>('.landing')
const title = document.title
let disposeHome: (() => void) | undefined
let revision = 0
const sessionRole = () => getToken() && getRole() || null
const loadApp = () => import('./main')
const loadRole = (_role: Role) => loadUser()

// Preload code on intent. Private requests and hub connections only start after mount.
function warmup(role: Role) {
  if ((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) return
  void Promise.all([loadApp(), loadRole(role)]).catch(() => {})
}

function renderEntry() {
  const path = location.pathname.replace(/\/+$/, '') || '/'
  if (path === '/' && home && root.contains(home)) return
  const current = ++revision
  if (path === '/' && home) {
    document.title = title
    root.replaceChildren(home)
    disposeHome = setupLanding(home)
    return
  }
  disposeHome?.()
  disposeHome = undefined
  const theme = getThemeMode()
  document.documentElement.dataset.theme = theme === 'dark' ||
    (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light'
  const role = sessionRole()
  const user = /^\/index(?:\/login)?$/i.test(path)
  if (!role && user) {
    const mode = 'user'
    const loginPath = '/index/login' + location.search
    history.replaceState(history.state, '', loginPath)
    document.title = 'Web 控制台 · NexClip'
    showLogin(root, mode, renderEntry, () => warmup(mode))
    return
  }
  const status = document.createElement('div')
  status.className = 'entry-loading'
  status.setAttribute('role', 'status')
  status.textContent = '正在打开 NexClip…'
  root.replaceChildren(status)
  Promise.all([loadApp(), role && loadRole(role)]).then(([app]) => {
    if (current !== revision) return
    window.removeEventListener('popstate', renderEntry)
    document.title = title
    app.mountConsole(root)
  }).catch(() => {
    if (current !== revision) return
    const retry = document.createElement('a')
    retry.href = location.href
    retry.textContent = '控制台加载失败，点击重新加载'
    status.replaceChildren(retry)
  })
}

if (home) {
  const links = home.querySelectorAll<HTMLAnchorElement>('a[href="/index"]')
  for (const link of links) {
    const prepare = () => {
      const role = sessionRole()
      if (role) warmup(role)
    }
    link.addEventListener('pointerenter', prepare, { once: true })
    link.addEventListener('focus', prepare, { once: true })
    link.addEventListener('click', event => {
      if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      event.preventDefault()
      history.pushState(null, '', link.href)
      window.scrollTo({ top: 0, behavior: 'instant' })
      renderEntry()
    })
  }
  disposeHome = setupLanding(home)
} else {
  renderEntry()
}
window.addEventListener('popstate', renderEntry)
