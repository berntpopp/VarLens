/**
 * Web: tabs share the session cookie, so another user may sign in while a page of the
 * one before is still open. The page therefore says with each request for whom it was
 * loaded, and the server refuses it for anyone else.
 *
 * In a request: id of the user the page was loaded for. In an answer: of the one signed in.
 */
export const PAGE_USER_HEADER = 'x-varlens-user'
/** The same for `/api/events`: an `EventSource` cannot send headers. */
export const PAGE_USER_QUERY = 'user'
/** Code of the refusal (409). */
export const OTHER_USER = 'OTHER_USER'
