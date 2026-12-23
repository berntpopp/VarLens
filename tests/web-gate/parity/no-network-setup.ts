/**
 * The web server runs in this process: a lookup that misses its fixture must
 * fail here instead of asking an outside service. `apiFetch` calls this fetch.
 */
globalThis.fetch = async (input) => {
  const url = input instanceof Request ? input.url : String(input)
  throw new Error(`Outbound request blocked in the parity tests: ${new URL(url).origin}`)
}
