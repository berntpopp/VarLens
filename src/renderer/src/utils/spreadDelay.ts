/** Half to all of `ms`, by chance: browsers told of the same change do not all ask at once. */
export const spreadDelay = (ms: number): number => ms * (0.5 + Math.random() / 2)
