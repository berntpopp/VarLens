import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => vi.restoreAllMocks())

it.each(['uncaughtException', 'unhandledRejection'] as const)(
  '%s: a message for the user, with a file name in it, is not logged',
  async (event) => {
    vi.resetModules()
    const before = process.listeners(event as 'uncaughtException')
    await import('../../../src/main/workers/postgres-import-worker')
    const { ImportFileError } = await import('../../../src/main/ipc/errors')
    const added = process
      .listeners(event as 'uncaughtException')
      .filter((listener) => !before.includes(listener))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      expect(added).toHaveLength(1)
      added[0](new ImportFileError('Genome build mismatch: Mustermann_Erika.vcf'), event as never)
    } finally {
      added.forEach((listener) => process.off(event, listener))
    }

    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(warn.mock.calls)).not.toContain('Mustermann')
  }
)
