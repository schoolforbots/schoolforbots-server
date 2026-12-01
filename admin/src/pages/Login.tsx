import { useId, useRef, useState, type FormEvent } from 'react'
import { login, type ApiError, type Session } from '../api.js'
import { Brand } from '../Layout.js'
import { Button, Input, Tip } from '../ui.js'

/** Where the name logged in with last is kept, so the next login on this browser starts with it. */
const LAST_ACCOUNT = 'sfb-admin-account'

function lastAccount(): string {
  try {
    return window.localStorage.getItem(LAST_ACCOUNT) ?? ''
  } catch {
    return ''
  }
}

/**
 * The account's name, its password and the one-time code from the authenticator app. `notice` says why the page is
 * back, if it is. `onLoggedIn` is given the session: the school's time zone and who logged in.
 */
export function Login({ onLoggedIn, notice }: { onLoggedIn: (session: Session) => void; notice?: string }) {
  const ids = { account: useId(), accountProblem: useId(), password: useId(), passwordProblem: useId(), code: useId(), codeProblem: useId() }
  const codeField = useRef<HTMLInputElement>(null)
  const passwordField = useRef<HTMLInputElement>(null)
  const accountField = useRef<HTMLInputElement>(null)
  const [account, setAccount] = useState(lastAccount)
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  // Which empty fields were sent: each says so under itself, in words (the red stays with the review marks).
  const [missing, setMissing] = useState({ account: false, password: false, code: false })
  const [sending, setSending] = useState(false)
  const [refusal, setRefusal] = useState<ApiError>()

  async function send(event: FormEvent) {
    event.preventDefault()
    if (sending) return
    const empty = { account: account.trim() === '', password: password === '', code: code.trim() === '' }
    setMissing(empty)
    if (empty.account || empty.password || empty.code) {
      ;(empty.account ? accountField : empty.password ? passwordField : codeField).current?.focus()
      return
    }
    setSending(true)
    setRefusal(undefined)
    let session
    try {
      session = await login(account.trim(), password, code.trim())
    } catch (error) {
      setRefusal(error as ApiError)
      setSending(false)
      // Only a login that succeeds uses a code up. But the code may be what was wrong, and the one shown changes
      // every 30 seconds anyway: the field is emptied for the one showing now.
      setCode('')
      codeField.current?.focus()
      return
    }
    try {
      window.localStorage.setItem(LAST_ACCOUNT, session.account.name)
    } catch {
      // A browser that keeps nothing asks for the name every time.
    }
    onLoggedIn(session)
  }

  return (
    <div className="flex min-h-screen flex-col items-center px-6 pt-24">
      <Brand />
      <main className="mt-8 w-full max-w-sm">
        <section
          className="rounded-lg border border-gray-200 bg-white p-8 shadow-xs"
          aria-labelledby="login-title"
        >
          <div className="flex items-center gap-2">
            <h1 id="login-title" className="text-xl font-semibold text-gray-900">
              登录
            </h1>
            <Tip about="登录">用账号名、密码和验证器 App 上的数字登录。</Tip>
          </div>
          {notice !== undefined && (
            <p className="mt-4 rounded-md bg-gray-100 px-3 py-2 text-sm text-gray-900">{notice}</p>
          )}
          <form className="mt-6 flex flex-col gap-4" onSubmit={send} noValidate>
            <div>
              <label htmlFor={ids.account} className="block text-sm font-medium text-gray-700">
                账号
              </label>
              <Input
                id={ids.account}
                ref={accountField}
                className="mt-1 aria-invalid:border-red-400"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="例如 ops1"
                autoFocus={account === ''}
                value={account}
                aria-describedby={missing.account ? ids.accountProblem : undefined}
                aria-invalid={missing.account || undefined}
                onChange={(event) => {
                  setAccount(event.target.value)
                  setMissing((now) => ({ ...now, account: false }))
                }}
              />
              {missing.account && (
                <p id={ids.accountProblem} className="mt-1.5 text-xs text-red-700">
                  请输入账号名
                </p>
              )}
            </div>
            <div>
              <label htmlFor={ids.password} className="block text-sm font-medium text-gray-700">
                密码
              </label>
              <Input
                id={ids.password}
                ref={passwordField}
                type="password"
                className="mt-1 aria-invalid:border-red-400"
                autoComplete="current-password"
                autoFocus={account !== ''}
                value={password}
                aria-describedby={missing.password ? ids.passwordProblem : undefined}
                aria-invalid={missing.password || undefined}
                onChange={(event) => {
                  setPassword(event.target.value)
                  setMissing((now) => ({ ...now, password: false }))
                }}
              />
              {missing.password && (
                <p id={ids.passwordProblem} className="mt-1.5 text-xs text-red-700">
                  请输入密码
                </p>
              )}
            </div>
            <div>
              <div className="flex items-center gap-2">
                <label htmlFor={ids.code} className="block text-sm font-medium text-gray-700">
                  动态验证码
                </label>
                <Tip about="动态验证码">验证器 App 里现在显示的 6 位数字。</Tip>
              </div>
              <Input
                id={ids.code}
                ref={codeField}
                inputMode="numeric"
                autoComplete="one-time-code"
                value={code}
                aria-describedby={missing.code ? ids.codeProblem : undefined}
                aria-invalid={missing.code || undefined}
                className="mt-1 tabular-nums tracking-widest aria-invalid:border-red-400"
                onChange={(event) => {
                  setCode(event.target.value)
                  setMissing((now) => ({ ...now, code: false }))
                }}
              />
              {missing.code && (
                <p id={ids.codeProblem} className="mt-1.5 text-xs text-red-700">
                  请输入验证器上的 6 位数字
                </p>
              )}
            </div>
            {refusal !== undefined && (
              <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800" role="alert">
                <p>{refusal.message}</p>
                {refusal.code === 'admin_login_failed' && (
                  <p className="mt-1 text-red-700">每组验证码只能成功登录一次。刚用它登录过的话，等验证器换到下一组再试。</p>
                )}
              </div>
            )}
            {/* No spinner: the label says what is going on. */}
            <Button type="primary" htmlType="submit" disabled={sending} block>
              {sending ? '正在登录' : '登录'}
            </Button>
          </form>
        </section>
      </main>
    </div>
  )
}
