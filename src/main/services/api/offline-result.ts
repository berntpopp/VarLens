/** Answer of a lookup handler that is offline and has nothing stored for the variant. */
export const OFFLINE_WITHOUT_CACHE = {
  success: false,
  error: 'No network connection and no cached data available',
  offline: true
} as const
