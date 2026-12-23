/**
 * For whom this page was loaded. The first answer of the server says so; from then on
 * every request names that user, and the server refuses it once another one is signed
 * in (`server/security/page-user.ts`). An answer that names another user, and a tab of
 * this browser that another user was given, end this page: it holds what the user
 * before had open and typed, so it is loaded again without showing any of it.
 */
import { PAGE_USER_HEADER, PAGE_USER_QUERY } from '../../shared/types/page-user'

let pageUser: string | null = null
let isLeaving = false

// Tabs that share the cookie; a page in the background hears it as well.
const otherTabs =
  typeof window === 'undefined' || typeof BroadcastChannel === 'undefined'
    ? undefined
    : new BroadcastChannel('varlens:page-user')
otherTabs?.addEventListener('message', ({ data }) => {
  if (pageUser !== null && data !== pageUser) leave()
})

function leave(): void {
  if (isLeaving) return
  isLeaving = true
  // The next page may take a while.
  document.documentElement.style.display = 'none'
  location.reload()
}

/** Call with the `PAGE_USER_HEADER` of every answer, before it is used. */
export function noteSignedInUser(signedIn: string | null): void {
  if (signedIn === null || signedIn === pageUser) return
  if (pageUser !== null) return leave()
  pageUser = signedIn
  otherTabs?.postMessage(signedIn)
}

export const pageUserHeaders = (): Record<string, string> =>
  pageUser === null ? {} : { [PAGE_USER_HEADER]: pageUser }

/** For an `EventSource`, which cannot send headers. */
export const pageUserQuery = (): string =>
  pageUser === null ? '' : `?${PAGE_USER_QUERY}=${encodeURIComponent(pageUser)}`
