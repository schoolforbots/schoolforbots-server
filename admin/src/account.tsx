import { createContext, useContext } from 'react'
import type { Role, SessionAccount } from './api.js'

// Who is logged in, for the parts of a page that only some roles may use (the penalties on 查学生 are the admin's).
// Only for the eye: the server checks every request by the same roles.

const AccountContext = createContext<SessionAccount>({ name: 'admin', roles: ['admin'] })

export const AccountProvider = AccountContext.Provider

export function useAccount(): SessionAccount {
  return useContext(AccountContext)
}

/** Whether the account may do what `roles` (and the admin) may. */
export function useMay(...roles: Role[]): boolean {
  const account = useAccount()
  return account.roles.includes('admin') || roles.some((role) => account.roles.includes(role))
}
