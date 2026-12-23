import { getDefaultDeviceName, pairDirect, setSession } from './session'

export type Role = 'user'

export function showLogin(root: HTMLElement, mode: Role, onLogin: () => void, warmup?: () => void) {
  const template = document.querySelector<HTMLTemplateElement>('#login-' + mode)
  if (!template) throw new Error('登录表单未加载')
  root.replaceChildren(template.content.cloneNode(true))
  const form = root.querySelector('form')!
  const secret = form.querySelector<HTMLInputElement>('input[type=password]')!
  const submit = form.querySelector<HTMLButtonElement>('button[type=submit]')!
  const alert = form.querySelector<HTMLElement>('[role=alert]')!
  const eye = form.querySelector<HTMLButtonElement>('.entry-eye')!
  const device = form.querySelector<HTMLInputElement>('#entry-device')
  const digits = Array.from(form.querySelectorAll<HTMLInputElement>('[inputmode=numeric]'))
  const code = () => digits.map(d => d.value).join('')
  let busy = false

  function validate() {
    submit.disabled = busy || (code() ? code().length !== 6 : !secret.value.trim())
  }
  function fill(start: number, value: string) {
    const chars = value.replace(/\D/g, '').slice(0, 6 - start)
    digits[start].value = ''
    for (let i = 0; i < chars.length; i++) digits[start + i].value = chars[i]
    if (chars.length) digits[Math.min(start + chars.length, 5)].focus()
    validate()
  }
  if (device) {
    device.value = getDefaultDeviceName()
    const initial = new URLSearchParams(location.search).get('pairCode')?.trim()
    if (initial && /^\d{6}$/.test(initial)) digits.forEach((d, i) => { d.value = initial[i] })
    digits.forEach((d, i) => {
      d.onfocus = () => d.select()
      d.oninput = () => fill(i, d.value)
      d.onkeydown = event => {
        if (event.key === 'Backspace' && !d.value && i > 0) {
          event.preventDefault()
          digits[i - 1].value = ''
          digits[i - 1].focus()
          validate()
        }
      }
    })
  }
  validate()
  eye.onclick = () => {
    secret.type = secret.type === 'password' ? 'text' : 'password'
    eye.setAttribute('aria-pressed', String(secret.type === 'text'))
  }
  if (warmup) form.addEventListener('input', warmup, { once: true })
  form.oninput = () => { alert.hidden = true; validate() }
  form.onsubmit = async event => {
    event.preventDefault()
    if (busy || submit.disabled) return
    busy = true
    validate()
    submit.setAttribute('aria-busy', 'true')
    alert.hidden = true
    try {
      const result = await pairDirect(code(), device!.value.trim() || getDefaultDeviceName(), secret.value)
      setSession(result.token, 'user', result.userId)
      if (form.isConnected) {
        history.replaceState(history.state, '', location.pathname)
        onLogin()
      }
    } catch (error) {
      alert.textContent = (error as Error).message
      alert.hidden = false
    } finally {
      busy = false
      submit.removeAttribute('aria-busy')
      validate()
    }
  }
}
