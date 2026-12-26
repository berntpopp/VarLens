import type { Duplex } from 'node:stream'

// Node has had stream.compose() since 16.9, but @types/node 24 leaves it out.
declare module 'stream' {
  function compose(
    ...streams: Array<
      NodeJS.ReadableStream | NodeJS.WritableStream | NodeJS.ReadWriteStream | Duplex
    >
  ): Duplex
}
