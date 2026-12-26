/** What the user is asked before the app or its window ends, and when it is not asked. */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({
  BrowserWindow: { getAllWindows: vi.fn(() => [] as unknown[]) },
  dialog: { showMessageBox: vi.fn() }
}))
const database = vi.hoisted(() => ({ getDatabaseKeyChange: vi.fn((): object | null => null) }))
vi.mock('electron', () => electron)
vi.mock('../../src/main/database', () => database)

import { jobRunner } from '../../src/main/services/jobs/runner'
import {
  askBeforeClosing,
  closesForUpdate,
  mayQuit,
  staysOpen
} from '../../src/main/unsaved-question'
import type { JobKind } from '../../src/shared/types/jobs'

class FakePage extends EventEmitter {
  ipc = new EventEmitter()
  requests: number[] = []
  isDestroyed = (): boolean => false
  isCrashed = vi.fn(() => false)
  isLoadingMainFrame = vi.fn(() => false)
  send = (_channel: string, request: number): void => void this.requests.push(request)
  isSaved = (request = this.requests.at(-1)): void =>
    void this.ipc.emit('database:savedForQuit', {}, request)
}
class FakeWindow extends EventEmitter {
  webContents = new FakePage()
  isDestroyed = (): boolean => false
  close = vi.fn()
}

describe('the question about unsaved changes', () => {
  let window: FakeWindow
  /** The answer of the user, 0: back, 1: quit. */
  let choose: (response: number) => void
  const pass = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)

  beforeEach(() => {
    vi.useFakeTimers()
    window = new FakeWindow()
    electron.BrowserWindow.getAllWindows.mockReturnValue([window])
    electron.dialog.showMessageBox.mockReset()
    electron.dialog.showMessageBox.mockImplementation(
      (_window: unknown, { signal, cancelId }: { signal: AbortSignal; cancelId: number }) =>
        new Promise((done) => {
          choose = (response) => done({ response })
          signal.addEventListener('abort', () => done({ response: cancelId }))
        })
    )
  })
  afterEach(() => {
    vi.useRealTimers()
    staysOpen()
  })

  it('is not asked when everything is saved, or no page is there', async () => {
    const answer = mayQuit()
    window.webContents.isSaved()
    expect(await answer).toBe(true)
    staysOpen()
    window.webContents.isLoadingMainFrame.mockReturnValue(true)
    expect(await mayQuit()).toBe(true)
    expect(electron.dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it('goes away by itself when the change is saved', async () => {
    const answer = mayQuit()
    await pass(5_000)
    expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce()
    window.webContents.isSaved()
    await pass(300)
    expect(await answer).toBe(true)
  })

  it('lets the user go back, and asks anew the next time', async () => {
    const answer = mayQuit()
    await pass(5_000)
    choose(0)
    expect(await answer).toBe(false)

    const next = mayQuit()
    // The first request is answered late; more may have been typed since.
    window.webContents.isSaved(window.webContents.requests[0])
    await pass(5_000)
    expect(electron.dialog.showMessageBox).toHaveBeenCalledTimes(2)
    choose(1)
    expect(await next).toBe(true)
  })

  it('also keeps the window open until then', async () => {
    askBeforeClosing(window as never)
    const event = { preventDefault: vi.fn() }
    window.emit('close', event)
    window.emit('close', event)
    expect(event.preventDefault).toHaveBeenCalledTimes(2)
    await pass(60_000)
    expect(window.close).not.toHaveBeenCalled()
    expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce()
    window.webContents.isSaved()
    await pass(300)
    expect(window.close).toHaveBeenCalledOnce()

    window.emit('close', event)
    expect(event.preventDefault).toHaveBeenCalledTimes(2)
  })

  it('is not asked a second time by the quit of an update that starts its installer', async () => {
    const answer = mayQuit()
    await pass(5_000)
    choose(1)
    expect(await answer).toBe(true)
    // The installer runs by now: neither another question nor another wait. The mouse only moves.
    window.webContents.emit('input-event', {}, { type: 'mouseMove' })
    expect(await mayQuit()).toBe(true)
    expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce()

    // It could not be installed after all.
    staysOpen()
    const later = mayQuit()
    await pass(5_000)
    expect(electron.dialog.showMessageBox).toHaveBeenCalledTimes(2)
    choose(0)
    expect(await later).toBe(false)
  })

  it('is asked again when the user goes on working after "Quit anyway"', async () => {
    const answer = mayQuit()
    await pass(5_000)
    choose(1)
    expect(await answer).toBe(true)
    // A click that was on its way with the answer is no new work.
    window.webContents.emit('input-event', {}, { type: 'mouseDown' })
    expect(await mayQuit()).toBe(true)
    expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce()
    // On macOS an update may take minutes until it is ready.
    await pass(1_000)
    window.webContents.emit('input-event', {}, { type: 'rawKeyDown' })
    const later = mayQuit()
    await pass(5_000)
    expect(electron.dialog.showMessageBox).toHaveBeenCalledTimes(2)
    choose(0)
    expect(await later).toBe(false)
  })

  it('does not wait for a page that crashed', async () => {
    const answer = mayQuit()
    window.webContents.emit('render-process-gone')
    expect(await answer).toBe(true)
  })

  describe('while something is still running', () => {
    const shown = (): { message: string; detail: string } =>
      electron.dialog.showMessageBox.mock.calls.at(-1)![1]
    let finish: () => void
    const startImport = (): Promise<unknown> =>
      jobRunner.enqueue('import_batch', {}, () => new Promise<void>((done) => (finish = done)))
        .result

    it('says what, and what becomes of it; quits by itself when it is done', async () => {
      const imported = startImport()
      const answer = mayQuit()
      window.webContents.isSaved()
      await pass(0)
      expect(shown().message).toBe('VarLens is not finished with an import')
      expect(shown().detail).toContain('the one it is at is not imported')
      finish()
      await imported
      await pass(300)
      expect(await answer).toBe(true)
      expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce()
    })

    it('names a change of the password with a save that waits for it', async () => {
      database.getDatabaseKeyChange.mockReturnValue({})
      const answer = mayQuit()
      await pass(5_000)
      expect(shown().message).toBe('VarLens is not finished yet')
      expect(shown().detail).toContain('Your last change is not saved yet')
      expect(shown().detail).toContain('completely or not at all')
      // Only the save is left then.
      database.getDatabaseKeyChange.mockReturnValue(null)
      await pass(300)
      expect(shown().message).toBe('Your last change is not saved yet')
      choose(0)
      expect(await answer).toBe(false)
    })

    it.each<[JobKind, string, string]>([
      ['import_single', 'an import', 'files that are done stay'],
      ['export', 'an export', 'its file is not written'],
      ['association', 'an association analysis', 'it ends without a result'],
      ['case_delete', 'a deletion of cases', 'not deleted yet stay in the database']
    ])(
      'names %s and what becomes of it, and quits by itself after it',
      async (kind, name, fate) => {
        let end!: () => void
        const { result } = jobRunner.enqueue(
          kind,
          {},
          () => new Promise<void>((done) => (end = done))
        )
        const answer = mayQuit()
        window.webContents.isSaved()
        await pass(0)
        expect(shown().message).toBe(`VarLens is not finished with ${name}`)
        expect(shown().detail).toContain(`If you quit now, `)
        expect(shown().detail).toContain(fate)
        end()
        await result
        await pass(300)
        expect(await answer).toBe(true)
      }
    )

    describe('on macOS, where the app outlives its window', () => {
      const { platform } = process
      const setPlatform = (value: string): void =>
        void Object.defineProperty(process, 'platform', { value })
      beforeEach(() => {
        setPlatform('darwin')
        askBeforeClosing(window as never)
        window.close.mockImplementation(() => close())
      })
      afterEach(() => setPlatform(platform))
      /** As the system does it: gone unless that is prevented. */
      const close = (): void => {
        const event = { preventDefault: vi.fn() }
        window.emit('close', event)
        if (event.preventDefault.mock.calls.length === 0) {
          electron.BrowserWindow.getAllWindows.mockReturnValue([])
        }
      }
      const isOpen = (): boolean => electron.BrowserWindow.getAllWindows().length > 0

      it('has every change saved and asks about new work when an update is ready much later', async () => {
        const mayInstall = mayQuit()
        window.webContents.isSaved()
        expect(await mayInstall).toBe(true)
        // The user goes on meanwhile.
        const imported = startImport()
        closesForUpdate()
        close()
        expect(isOpen()).toBe(true)
        expect(window.webContents.requests).toHaveLength(2)
        window.webContents.isSaved()
        await pass(0)
        expect(shown().message).toBe('VarLens is not finished with an import')
        finish()
        await imported
        await pass(300)
        expect(isOpen()).toBe(false)
      })

      it('asks again for another import than the one that was given up', async () => {
        const first = startImport()
        const answer = mayQuit()
        window.webContents.isSaved()
        await pass(0)
        choose(1)
        expect(await answer).toBe(true)
        const again = mayQuit()
        window.webContents.isSaved()
        expect(await again).toBe(true)
        expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce()
        finish()
        await first

        const second = startImport()
        const later = mayQuit()
        window.webContents.isSaved()
        await pass(0)
        expect(electron.dialog.showMessageBox).toHaveBeenCalledTimes(2)
        choose(0)
        expect(await later).toBe(false)
        finish()
        await second
      })

      it('asks about the import when the app is quit while the window is being asked about', async () => {
        const imported = startImport()
        close()
        await pass(5_000)
        expect(shown().message).toBe('Your last change is not saved yet')
        const answer = mayQuit()
        await pass(300)
        expect(shown().detail).toContain('VarLens is not finished with an import')
        window.webContents.isSaved()
        await pass(300)
        expect(shown().message).toBe('VarLens is not finished with an import')
        choose(0)
        expect(await answer).toBe(false)
        expect(isOpen()).toBe(true)
        finish()
        await imported
      })

      it('has a window saved that was opened while the user was asked without one', async () => {
        electron.BrowserWindow.getAllWindows.mockReturnValue([])
        electron.dialog.showMessageBox.mockImplementation(
          ({ signal }: { signal: AbortSignal }) =>
            new Promise((done) => signal.addEventListener('abort', () => done({ response: 0 })))
        )
        const imported = startImport()
        const isAllowed = vi.fn()
        const answer = mayQuit().then(isAllowed)
        await pass(0)
        electron.BrowserWindow.getAllWindows.mockReturnValue([window])
        finish()
        await imported
        await pass(300)
        expect(window.webContents.requests).toHaveLength(1)
        expect(isAllowed).not.toHaveBeenCalled()
        window.webContents.isSaved()
        await answer
        expect(isAllowed).toHaveBeenCalledWith(true)
      })
    })

    it('is asked once when closing the window ends the app', async () => {
      const imported = startImport()
      askBeforeClosing(window as never)
      window.emit('close', { preventDefault: vi.fn() })
      window.webContents.isSaved()
      await pass(0)
      choose(1)
      await pass(0)
      expect(window.close).toHaveBeenCalledOnce()
      electron.BrowserWindow.getAllWindows.mockReturnValue([])
      expect(await mayQuit()).toBe(true)
      expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce()
      finish()
      await imported
    })
  })
})
