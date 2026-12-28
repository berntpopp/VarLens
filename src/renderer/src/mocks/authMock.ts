import type { WindowAPI } from '../../../shared/types/api'

/** Mock-mode auth API: single demo admin, desktop platform sign-in inactive. */
export const mockAuthApi: WindowAPI['auth'] = {
  login: async () => ({ success: true, user: { id: 1, username: 'demo', role: 'admin' } }),
  logout: async () => {},
  currentUser: async () => ({ id: 1, username: 'demo', role: 'admin' }),
  isAccountsEnabled: async () => false,
  createUser: async () => {},
  listUsers: async () => [],
  deactivateUser: async () => {},
  reactivateUser: async () => {},
  setRole: async () => {},
  resetPassword: async () => {},
  changePassword: async () => {},
  desktopStatus: async () => ({ mode: 'none' }),
  desktopSignIn: async () => ({ outcome: 'cancelled' }),
  desktopCancelSignIn: async () => {},
  desktopLock: async () => {}
}
