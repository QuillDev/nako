// The page shown before the app: signing in with a passkey, making one from a setup link, and approving an app's sign-in.
const root = document.querySelector('main')
const b64 = buffer => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const raw = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))

async function post(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}), cache: 'no-store' })
  const got = await r.json().catch(() => ({}))
  if (!r.ok) throw Object.assign(Error(got.error ?? `The server answered ${r.status}.`), { status: r.status })
  return got
}

/** The app that asked for a sign-in, or null when the link isn't one of ours. The code only ever goes to this machine. */
export function appLink(query) {
  const q = new URLSearchParams(query), port = q.get('port') ?? '', state = q.get('state') ?? '', challenge = q.get('challenge') ?? ''
  if (!/^\d{4,5}$/.test(port) || +port < 1024 || +port > 65535 || !/^[\w-]{16,128}$/.test(state) || !/^[\w-]{43}$/.test(challenge)) return null
  return { challenge, back: code => `http://127.0.0.1:${+port}/callback?${new URLSearchParams({ code, state })}` }
}

async function signIn() {
  const { challenge_id, publicKey } = await post('/api/login/options')
  const got = await navigator.credentials.get({ publicKey: { ...publicKey, challenge: raw(publicKey.challenge), allowCredentials: [] } })
  const { clientDataJSON, authenticatorData, signature } = got.response
  await post('/api/login/finish', { challenge_id, credential: { id: b64(got.rawId), clientDataJSON: b64(clientDataJSON), authenticatorData: b64(authenticatorData), signature: b64(signature) } })
}

async function makePasskey(setup) {
  const { challenge_id, publicKey } = await post('/api/register/options', { setup })
  const got = await navigator.credentials.create({ publicKey: { ...publicKey, challenge: raw(publicKey.challenge), user: { ...publicKey.user, id: raw(publicKey.user.id) }, excludeCredentials: publicKey.excludeCredentials.map(c => ({ ...c, id: raw(c.id) })) } })
  const label = navigator.userAgentData?.platform || navigator.platform || 'Browser'
  await post('/api/register/finish', { challenge_id, label, credential: { id: b64(got.rawId), clientDataJSON: b64(got.response.clientDataJSON), attestationObject: b64(got.response.attestationObject) } })
}

/** Shows a page and waits until one of its buttons has done its work. Returns that button's name. */
function ask(title, text, buttons, wrong = '') {
  return new Promise(done => {
    const make = (tag, words, kind) => Object.assign(document.createElement(tag), { textContent: words, className: kind ?? '' })
    const error = make('p', wrong, 'error'), row = make('div', '')
    error.setAttribute('role', 'alert')
    for (const [name, label, work] of buttons) {
      const button = make('button', label, work ? 'main' : '')
      button.onclick = async () => {
        const all = [...row.children]
        all.forEach(b => { b.disabled = true }); error.textContent = ''
        try { await work?.(); done(name) } catch (e) {
          error.textContent = e.name === 'NotAllowedError' ? 'The passkey was cancelled or timed out. Try again.' : e.message
          all.forEach(b => { b.disabled = false })
          if (e.status === 401) done('signed out')
        }
      }
      row.append(button)
    }
    root.replaceChildren(Object.assign(document.createElement('img'), { src: 'nako.png', alt: '' }), make('h1', title), make('p', text), error, row)
    root.hidden = false
  })
}

const isAuth = hash => /^#(\/desktop\?|setup=|signin=failed)/.test(hash)
addEventListener('hashchange', () => { if (isAuth(location.hash)) location.reload() })

/** Settles who is signed in, and any sign-in the address asks for. The app starts once this returns. */
export async function settle() {
  const site = location.search.startsWith('?nako-site=')
  const hash = site ? '' : location.hash, app = hash.startsWith('#/desktop?'), setup = hash.startsWith('#setup=') ? new URLSearchParams(hash.slice(1)).get('setup') : ''
  const clear = () => { if (isAuth(hash)) history.replaceState(null, '', location.pathname + location.search) }
  if (setup) await ask('Set up Nako', 'Make a passkey to sign in with on this device.', [['made', 'Create passkey', () => makePasskey(setup)]])
  let me = setup ? { signed_in: true } : await fetch('/api/me', { cache: 'no-store' }).then(r => r.json())
  for (;;) {
    if (!me.signed_in) await ask('Sign in to Nako', app ? 'Sign in here first, then approve the app.' : 'Use your passkey.', [['in', 'Sign in', signIn]], hash === '#signin=failed' ? "That sign-in didn't work. Try again." : '')
    if (site) {
      location.replace('/api/sites/link' + location.search)
      await new Promise(() => {})
    }
    if (!app) break
    const link = appLink(hash.slice('#/desktop?'.length))
    if (!link) { await ask('This sign-in link is broken', 'Start again from the app.', [['on', 'Open Nako here']]); break }
    let back = ''
    const said = await ask('Sign in to the Nako app?', 'Only approve this if you just asked the app to sign in.', [['no', 'Cancel'], ['yes', 'Approve', async () => { back = link.back((await post('/api/desktop/link', { challenge: link.challenge })).code) }]])
    if (said === 'signed out') { me = { signed_in: false }; continue }
    if (said === 'yes') { clear(); location.assign(back); await new Promise(() => {}) }
    break
  }
  clear()
  root.hidden = true
}
