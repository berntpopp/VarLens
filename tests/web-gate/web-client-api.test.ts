import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { createApi } from '../../src/web/client/api'
import { webUploadLink } from '../../src/shared/utils/web-upload-link'
import { setCapabilityDocument } from '../../src/web/client/call-policy'
import { computeCapabilityDocument } from '../../src/shared/ipc/capability-document'

interface TestApi {
  cases: {
    list: () => Promise<unknown>
  }
  import: {
    onProgress: (callback: (progress: unknown) => void) => () => void
    selectFile: () => Promise<string | null>
    selectBedFile: () => Promise<string | null>
    enrollDroppedFiles: (files: readonly File[]) => Promise<string[]>
    cancel: () => Promise<void>
    start: (...args: unknown[]) => Promise<unknown>
    startMultiFile: (...args: unknown[]) => Promise<unknown>
  }
  export: {
    revealInFolder: (filePath: string) => Promise<{ success: boolean }>
  }
  batchImport: {
    onProgress: (callback: (progress: unknown) => void) => () => void
    onComplete: (callback: (result: unknown) => void) => () => void
    onFileComplete: (callback: (event: unknown) => void) => () => void
    selectFiles: () => Promise<string[]>
    selectFolder: () => Promise<string[]>
    selectZip: () => Promise<unknown>
  }
  cohort: {
    onSummaryRebuilt: (callback: (status: unknown) => void) => () => void
  }
  variants: {
    onAnnotationChanged: (callback: (event: unknown) => void) => () => void
    query: (...args: unknown[]) => Promise<unknown>
  }
}

class MockEventSource {
  static instances: MockEventSource[] = []

  readonly listeners = new Map<string, Set<EventListener>>()
  readonly url: string
  readonly init?: EventSourceInit
  close = vi.fn()

  constructor(url: string, init?: EventSourceInit) {
    this.url = url
    this.init = init
    MockEventSource.instances.push(this)
  }

  addEventListener(type: string, listener: EventListener): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type)?.add(listener)
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener)
    if (this.listeners.get(type)?.size === 0) this.listeners.delete(type)
  }

  emit(type: string, data: unknown): void {
    this.listeners
      .get(type)
      ?.forEach((listener) => listener({ data: JSON.stringify(data) } as MessageEvent<string>))
  }
}

function mockFetch(response: {
  ok: boolean
  status: number
  statusText: string
  body: string
}): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => ({
    ok: response.ok,
    status: response.status,
    statusText: response.statusText,
    headers: new Headers(),
    text: async () => response.body
  }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function ensureCustomEvent(): void {
  if (typeof globalThis.CustomEvent === 'function') return
  vi.stubGlobal(
    'CustomEvent',
    class TestCustomEvent<T = unknown> extends Event {
      readonly detail: T

      constructor(type: string, init?: CustomEventInit<T>) {
        super(type)
        this.detail = init?.detail as T
      }
    }
  )
}

function createMockWindow(): {
  addEventListener: ReturnType<typeof vi.fn>
  removeEventListener: ReturnType<typeof vi.fn>
  dispatchEvent: ReturnType<typeof vi.fn>
  setTimeout: ReturnType<typeof vi.fn>
  clearTimeout: ReturnType<typeof vi.fn>
  open: ReturnType<typeof vi.fn>
  runPendingTimers: () => void
} {
  const listeners = new Map<string, Set<EventListener>>()
  const pendingTimers: Array<() => void> = []

  return {
    addEventListener: vi.fn((type: string, listener: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)?.add(listener)
    }),
    removeEventListener: vi.fn((type: string, listener: EventListener) => {
      listeners.get(type)?.delete(listener)
    }),
    dispatchEvent: vi.fn((event: Event) => {
      listeners.get(event.type)?.forEach((listener) => listener(event))
      return true
    }),
    setTimeout: vi.fn((callback: () => void) => {
      pendingTimers.push(callback)
      return pendingTimers.length
    }),
    clearTimeout: vi.fn(),
    open: vi.fn(),
    runPendingTimers: () => {
      while (pendingTimers.length > 0) {
        pendingTimers.shift()?.()
      }
    }
  }
}

type MockXhrMode = 'success' | 'http-error' | 'network-error' | 'manual'

class MockXMLHttpRequest {
  static instances: MockXMLHttpRequest[] = []
  static mode: MockXhrMode = 'success'

  upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null
  responseText = ''
  status = 200
  statusText = 'OK'
  withCredentials = false
  method = ''
  url = ''
  body: unknown
  readonly headers = new Map<string, string>()

  constructor() {
    MockXMLHttpRequest.instances.push(this)
  }

  open(method: string, url: string): void {
    this.method = method
    this.url = url
  }

  setRequestHeader(name: string, value: string): void {
    this.headers.set(name, value)
  }

  getResponseHeader(): string | null {
    return null
  }

  send(body: unknown): void {
    this.body = body
    const file = body as File
    if (MockXMLHttpRequest.mode === 'manual') return

    if (MockXMLHttpRequest.mode === 'network-error') {
      this.status = 0
      this.statusText = ''
      this.onerror?.()
      return
    }

    this.upload.onprogress?.({
      loaded: file.size,
      total: file.size,
      lengthComputable: true
    } as ProgressEvent)

    if (MockXMLHttpRequest.mode === 'http-error') {
      this.status = 413
      this.statusText = 'Payload Too Large'
      this.responseText = 'upload exceeds limit'
      this.onload?.()
      return
    }

    this.responseText = JSON.stringify({
      id: `upload-${file.name}`,
      ref: `web-upload:upload-${file.name}/${file.name}`,
      fileName: file.name,
      size: file.size
    })
    this.onload?.()
  }

  abort(): void {
    this.onabort?.()
  }
}

type MockUploadFileInput = Omit<HTMLInputElement, 'files'> & {
  files: FileList | null
  click: ReturnType<typeof vi.fn>
  remove: ReturnType<typeof vi.fn>
  setAttribute: ReturnType<typeof vi.fn>
  runPendingTimers: () => void
}

function createFileList(files: File[]): FileList {
  return Object.assign([...files], {
    item: (index: number) => files[index] ?? null
  }) as unknown as FileList
}

function mockJsonResponse(body: unknown): {
  ok: boolean
  status: number
  statusText: string
  headers: Headers
  text: () => Promise<string>
} {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: new Headers(),
    text: async () => JSON.stringify(body)
  }
}

function stubUploadPicker(
  files: File[],
  options: { cancel?: boolean; focusBeforeChange?: boolean; deferTimers?: boolean } = {}
): MockUploadFileInput {
  let changeListener: EventListener | undefined
  let cancelListener: EventListener | undefined
  let focusListener: EventListener | undefined
  const mockWindow = createMockWindow()
  const input = {
    type: '',
    accept: '',
    multiple: false,
    files: createFileList([]),
    style: {},
    setAttribute: vi.fn(),
    addEventListener: vi.fn((type: string, listener: EventListener) => {
      if (type === 'change') changeListener = listener
      if (type === 'cancel') cancelListener = listener
    }),
    click: vi.fn(() => {
      if (options.cancel === true) {
        cancelListener?.({} as Event)
        return
      }
      if (options.focusBeforeChange === true) focusListener?.({} as Event)
      input.files = createFileList(files)
      changeListener?.({} as Event)
    }),
    remove: vi.fn(),
    runPendingTimers: () => {
      mockWindow.runPendingTimers()
    }
  } as unknown as MockUploadFileInput

  vi.stubGlobal('document', {
    createElement: vi.fn((tagName: string) => {
      expect(tagName).toBe('input')
      return input
    }),
    body: {
      append: vi.fn()
    }
  })
  vi.stubGlobal('window', {
    ...mockWindow,
    setTimeout: vi.fn((callback: () => void) => {
      if (options.deferTimers === true) {
        return mockWindow.setTimeout(callback)
      }
      callback()
      return 0
    }),
    addEventListener: vi.fn((type: string, listener: EventListener) => {
      if (type === 'focus') focusListener = listener
      mockWindow.addEventListener(type, listener)
    }),
    removeEventListener: mockWindow.removeEventListener,
    dispatchEvent: mockWindow.dispatchEvent
  })
  ensureCustomEvent()
  vi.stubGlobal('XMLHttpRequest', MockXMLHttpRequest)
  return input
}

function resetMockXhr(mode: MockXhrMode = 'success'): void {
  MockXMLHttpRequest.instances = []
  MockXMLHttpRequest.mode = mode
}

async function flushPromises(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('web client api', () => {
  beforeEach(() => {
    // The event stream listens there for the network and the tab to come back.
    vi.stubGlobal('window', new EventTarget())
    vi.stubGlobal('document', new EventTarget())
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    MockEventSource.instances = []
    resetMockXhr()
  })

  test('returns parsed JSON for successful RPC responses', async () => {
    const fetchMock = mockFetch({
      ok: true,
      status: 200,
      statusText: 'OK',
      body: JSON.stringify([{ id: 1, name: 'case-a' }])
    })

    const api = createApi() as unknown as TestApi
    await expect(api.cases.list()).resolves.toEqual([{ id: 1, name: 'case-a' }])

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/cases/list',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        body: JSON.stringify({ args: [] })
      })
    )
  })

  test('returns non-2xx SerializableError JSON as the IPC result envelope', async () => {
    mockFetch({
      ok: false,
      status: 404,
      statusText: 'Not Found',
      body: JSON.stringify({
        code: 'NOT_FOUND',
        message: 'unknown method',
        userMessage: 'Unknown API method.',
        details: { domain: 'variants', method: 'query' }
      })
    })

    const api = createApi() as unknown as TestApi
    await expect(api.variants.query(1, {}, 0, 50)).resolves.toEqual({
      code: 'NOT_FOUND',
      message: 'unknown method',
      userMessage: 'Unknown API method.',
      details: { domain: 'variants', method: 'query' }
    })
  })

  test('rejects non-2xx plain-text errors with the raw body', async () => {
    mockFetch({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      body: 'database offline'
    })

    const api = createApi() as unknown as TestApi
    await expect(api.cases.list()).rejects.toThrow(
      'web rpc cases.list: 503 Service Unavailable: database offline'
    )
  })

  test('bridges import progress subscriptions through server-sent events', () => {
    vi.stubGlobal('EventSource', MockEventSource)
    const api = createApi() as unknown as TestApi
    const onProgress = vi.fn()

    const unsubscribe = api.import.onProgress(onProgress)
    MockEventSource.instances[0].emit('import:progress', { phase: 'parsing', count: 5 })
    unsubscribe()

    expect(MockEventSource.instances[0].url).toBe('/api/events')
    expect(MockEventSource.instances[0].init).toEqual({ withCredentials: true })
    expect(onProgress).toHaveBeenCalledWith({ phase: 'parsing', count: 5 })
    expect(MockEventSource.instances[0].close).toHaveBeenCalledOnce()
  })

  test('bridges batch import progress and complete subscriptions through server-sent events', () => {
    vi.stubGlobal('EventSource', MockEventSource)
    const api = createApi() as unknown as TestApi
    const onProgress = vi.fn()
    const onComplete = vi.fn()

    const unsubscribeProgress = api.batchImport.onProgress(onProgress)
    const unsubscribeComplete = api.batchImport.onComplete(onComplete)
    const onFileComplete = vi.fn()
    const unsubscribeFileComplete = api.batchImport.onFileComplete(onFileComplete)
    MockEventSource.instances[0].emit('batch-import:progress', { currentIndex: 0 })
    MockEventSource.instances[0].emit('batch-import:fileComplete', { index: 0, caseId: 3 })
    unsubscribeFileComplete()
    expect(onFileComplete).toHaveBeenCalledWith({ index: 0, caseId: 3 })
    MockEventSource.instances[0].emit('batch-import:complete', { succeeded: 1 })
    unsubscribeProgress()
    expect(MockEventSource.instances[0].close).not.toHaveBeenCalled()
    unsubscribeComplete()

    expect(MockEventSource.instances).toHaveLength(1)
    expect(onProgress).toHaveBeenCalledWith({ currentIndex: 0 })
    expect(onComplete).toHaveBeenCalledWith({ succeeded: 1 })
    expect(MockEventSource.instances[0].close).toHaveBeenCalledOnce()
  })

  test('bridges variant annotation and cohort summary subscriptions through server-sent events', () => {
    vi.stubGlobal('EventSource', MockEventSource)
    const api = createApi() as unknown as TestApi
    const onAnnotationChanged = vi.fn()
    const onSummaryRebuilt = vi.fn()

    const unsubscribeAnnotation = api.variants.onAnnotationChanged(onAnnotationChanged)
    const unsubscribeSummary = api.cohort.onSummaryRebuilt(onSummaryRebuilt)
    expect(MockEventSource.instances).toHaveLength(1)
    MockEventSource.instances[0].emit('variants:annotationChanged', {
      caseId: 1,
      variantId: 2,
      kind: 'star'
    })
    MockEventSource.instances[0].emit('cohort:summaryRebuilt', { is_stale: false })
    unsubscribeAnnotation()
    expect(MockEventSource.instances[0].close).not.toHaveBeenCalled()
    unsubscribeSummary()

    expect(onAnnotationChanged).toHaveBeenCalledWith({
      caseId: 1,
      variantId: 2,
      kind: 'star',
      elsewhere: true
    })
    expect(onSummaryRebuilt).toHaveBeenCalledWith({ is_stale: false })
    expect(MockEventSource.instances[0].close).toHaveBeenCalledOnce()
  })

  test('tells changes made in this tab from those announced for others', async () => {
    vi.stubGlobal('EventSource', MockEventSource)
    const fetchMock = mockFetch({ ok: true, status: 200, statusText: 'OK', body: 'null' })
    setCapabilityDocument(
      computeCapabilityDocument({ runtime: 'web', role: 'analyst', storage: null })
    )
    await createApi().tags.assignVariantTag(1, 2, 3)
    setCapabilityDocument(null)
    const { headers } = (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>)[0][1]
    const origin = (headers as Record<string, string>)['x-varlens-client']
    expect(origin).toMatch(/^[\w-]{16,64}$/)

    const changed = vi.fn()
    const unsubscribe = createApi().variants.onAnnotationChanged(changed)
    const event = { caseId: 1, variantId: 2, kind: 'tag' }
    MockEventSource.instances[0].emit('variants:annotationChanged', { ...event, origin })
    MockEventSource.instances[0].emit('variants:annotationChanged', { ...event, origin: 'other' })
    MockEventSource.instances[0].emit('variants:annotationChanged', event)
    unsubscribe()
    expect(changed.mock.calls.map(([e]) => e)).toEqual([
      { ...event, elsewhere: false },
      { ...event, elsewhere: true },
      { ...event, elsewhere: true }
    ])
  })

  test('import.start and startMultiFile resolve with the result of the run they started', async () => {
    const result = { caseId: 1, variantCount: 2, skipped: 0, errors: [], elapsed: 3 }
    const calls: Array<{ url: string; args: unknown[] }> = []
    vi.stubGlobal('EventSource', MockEventSource)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { body: string }) => {
        const { args } = JSON.parse(init.body) as { args: unknown[] }
        calls.push({ url, args })
        const runId = args.at(-1)
        // Over before the start call is answered.
        MockEventSource.instances.at(-1)?.emit('import:complete', { ...result, runId })
        return new Response(JSON.stringify({ accepted: true, runId }))
      })
    )
    const api = createApi() as unknown as TestApi

    await expect(api.import.start('web-upload:a', 'Case A')).resolves.toEqual(result)
    await expect(api.import.startMultiFile('Case B', [{ filePath: 'x' }])).resolves.toEqual(result)
    expect(calls).toEqual([
      { url: '/api/import/start', args: ['web-upload:a', 'Case A', null, expect.any(String)] },
      {
        url: '/api/import/startMultiFile',
        args: ['Case B', [{ filePath: 'x' }], null, null, expect.any(String)]
      }
    ])
    expect(calls[0].args.at(-1)).not.toBe(calls[1].args.at(-1))
  })

  test('import.selectFile opens a browser picker and returns a desktop-compatible upload ref', async () => {
    const file = new File(['##fileformat=VCFv4.2'], 'case-a.vcf')
    resetMockXhr()
    const input = stubUploadPicker([file])

    const api = createApi() as unknown as TestApi
    await expect(api.import.selectFile()).resolves.toBe('web-upload:upload-case-a.vcf/case-a.vcf')

    expect(input.type).toBe('file')
    expect(input.accept).toBe('.vcf,.vcf.gz,.json,.json.gz,.gz')
    expect(input.multiple).toBe(false)
    expect(input.remove).toHaveBeenCalledOnce()
    expect(MockXMLHttpRequest.instances).toHaveLength(1)
    const xhr = MockXMLHttpRequest.instances[0]
    expect(xhr.method).toBe('POST')
    expect(xhr.url).toBe('/api/import/upload')
    expect(xhr.withCredentials).toBe(true)
    expect(xhr.headers.get('content-type')).toBe('application/octet-stream')
    expect(xhr.headers.get('x-varlens-file-name')).toBe('case-a.vcf')
    expect(xhr.body).toBe(file)
  })

  test('import.selectFile returns null when the picker is cancelled', async () => {
    const input = stubUploadPicker([], { cancel: true })

    const api = createApi() as unknown as TestApi
    await expect(api.import.selectFile()).resolves.toBeNull()

    expect(input.remove).toHaveBeenCalledOnce()
    expect(MockXMLHttpRequest.instances).toHaveLength(0)
  })

  test('import.selectFile keeps early focus from cancelling before file change arrives', async () => {
    const file = new File(['##fileformat=VCFv4.2'], 'manual.vcf')
    resetMockXhr()
    const input = stubUploadPicker([file], { focusBeforeChange: true, deferTimers: true })

    const api = createApi() as unknown as TestApi
    await expect(api.import.selectFile()).resolves.toBe('web-upload:upload-manual.vcf/manual.vcf')

    expect(input.remove).toHaveBeenCalledOnce()
    expect(MockXMLHttpRequest.instances).toHaveLength(1)

    input.runPendingTimers()
    expect(MockXMLHttpRequest.instances).toHaveLength(1)
  })

  test('import.selectBedFile uses the same picker/upload seam for BED files', async () => {
    const file = new File(['chr1\t1\t100'], 'panel.bed')
    const input = stubUploadPicker([file])

    const api = createApi() as unknown as TestApi
    await expect(api.import.selectBedFile()).resolves.toBe('web-upload:upload-panel.bed/panel.bed')

    expect(input.accept).toBe('.bed,.bed.gz,.gz')
    expect(input.multiple).toBe(false)
  })

  test('import.enrollDroppedFiles uploads the exact dropped Files and returns user-scoped refs', async () => {
    const first = new File(['##fileformat=VCFv4.2\n'], 'case-a.vcf')
    const second = new File(['compressed'], 'case-b.vcf.gz')
    resetMockXhr()
    vi.stubGlobal('XMLHttpRequest', MockXMLHttpRequest)

    const api = createApi() as unknown as TestApi
    await expect(api.import.enrollDroppedFiles([first, second])).resolves.toEqual([
      'web-upload:upload-case-a.vcf/case-a.vcf',
      'web-upload:upload-case-b.vcf.gz/case-b.vcf.gz'
    ])

    expect(MockXMLHttpRequest.instances).toHaveLength(2)
  })

  test('export.revealInFolder is desktop-only and refused locally', async () => {
    const fetchMock = mockFetch({ ok: true, status: 200, statusText: 'OK', body: '{}' })
    const api = createApi() as unknown as TestApi

    await expect(api.export.revealInFolder('/server/export.xlsx')).resolves.toMatchObject({
      code: 'UNSUPPORTED_RUNTIME'
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test('batchImport.selectFolder enables directory picking and uploads all selected files', async () => {
    const first = new File(['{}'], 'case-a.json')
    const second = new File(['{}'], 'case-b.json')
    const input = stubUploadPicker([first, second])

    const api = createApi() as unknown as TestApi
    await expect(api.batchImport.selectFolder()).resolves.toEqual([
      'web-upload:upload-case-a.json/case-a.json',
      'web-upload:upload-case-b.json/case-b.json'
    ])

    expect(input.multiple).toBe(true)
    expect(input.setAttribute).toHaveBeenCalledWith('webkitdirectory', '')
    expect(MockXMLHttpRequest.instances).toHaveLength(2)
  })

  test.each([
    { isEncrypted: false, label: 'a plain ZIP is not reported as password-protected (P-08)' },
    { isEncrypted: true, label: 'an encrypted ZIP is reported as password-protected' }
  ])('batchImport.selectZip: $label', async ({ isEncrypted }) => {
    const zip = new File(['PK'], 'batch.zip')
    stubUploadPicker([zip])
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('/api/batch-import/inspectZip')
      expect(init?.body).toBe(JSON.stringify({ args: ['web-upload:upload-batch.zip/batch.zip'] }))
      return mockJsonResponse({ isEncrypted })
    })
    vi.stubGlobal('fetch', fetchMock)

    const api = createApi() as unknown as TestApi
    await expect(api.batchImport.selectZip()).resolves.toEqual({
      filePath: 'web-upload:upload-batch.zip/batch.zip',
      isEncrypted
    })
  })

  test('upload helper emits progress and complete states', async () => {
    const file = new File(['{}'], 'case-progress.json')
    stubUploadPicker([file])
    const uploadEvents: unknown[] = []
    webUploadLink.listen((report) => uploadEvents.push(report))

    const api = createApi() as unknown as TestApi
    await expect(api.import.selectFile()).resolves.toBe(
      'web-upload:upload-case-progress.json/case-progress.json'
    )

    expect(uploadEvents).toEqual([
      expect.objectContaining({
        status: 'started',
        fileName: 'case-progress.json',
        fileIndex: 0,
        totalFiles: 1,
        loadedBytes: 0,
        percent: 0
      }),
      expect.objectContaining({
        status: 'progress',
        fileName: 'case-progress.json',
        loadedBytes: file.size,
        percent: 100
      }),
      expect.objectContaining({
        status: 'complete',
        fileName: 'case-progress.json',
        loadedBytes: file.size,
        percent: 100
      })
    ])
  })

  test('upload helper emits error state for server-side upload rejection', async () => {
    resetMockXhr('http-error')
    const file = new File(['too-large'], 'too-large.vcf')
    stubUploadPicker([file])
    const uploadEvents: unknown[] = []
    webUploadLink.listen((report) => uploadEvents.push(report))

    const api = createApi() as unknown as TestApi
    await expect(api.import.selectFile()).rejects.toThrow('too-large.vcf: upload exceeds limit')

    expect(uploadEvents).toContainEqual(
      expect.objectContaining({
        status: 'error',
        fileName: 'too-large.vcf',
        message: 'too-large.vcf: upload exceeds limit'
      })
    )
  })

  test.each(['quota', 'cancel'])(
    'a batch upload stopped by %s discards the files it already uploaded',
    async (stoppedBy) => {
      resetMockXhr('manual')
      stubUploadPicker([])
      const fetchMock = mockFetch({ ok: true, status: 204, statusText: 'No Content', body: '' })
      const files = [new File(['a'], 'a.vcf'), new File(['b'], 'b.vcf')]

      const api = createApi() as unknown as TestApi
      const upload = api.import.enrollDroppedFiles(files)
      const [first] = MockXMLHttpRequest.instances
      first.responseText = JSON.stringify({ ref: 'web-upload:id-a/a.vcf' })
      first.onload?.()
      await flushPromises()
      const second = MockXMLHttpRequest.instances[1]
      if (stoppedBy === 'quota') {
        second.status = 413
        second.onload?.()
      } else {
        webUploadLink.cancel()
      }

      await expect(upload).rejects.toThrow()
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
        `/api/import/upload?ref=${encodeURIComponent('web-upload:id-a/a.vcf')}`,
        { method: 'DELETE', credentials: 'include', headers: {} }
      )
    }
  )

  test('a discard gives back upload refs, and only upload refs', async () => {
    resetMockXhr()
    stubUploadPicker([new File(['a'], 'a.vcf')])
    const fetchMock = mockFetch({ ok: true, status: 204, statusText: 'No Content', body: '' })
    const api = createApi() as unknown as TestApi
    const ref = await api.import.selectFile()

    webUploadLink.discard([ref, '/desktop/a.vcf'])
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      `/api/import/upload?ref=${encodeURIComponent(ref)}`,
      { method: 'DELETE', credentials: 'include', headers: {} }
    )
  })

  test('upload helper aborts the active upload on cancel', async () => {
    resetMockXhr('manual')
    const file = new File(['pending'], 'pending.vcf')
    stubUploadPicker([file])
    const uploadEvents: unknown[] = []
    webUploadLink.listen((report) => uploadEvents.push(report))

    const api = createApi() as unknown as TestApi
    const selection = api.import.selectFile()
    await flushPromises()
    expect(MockXMLHttpRequest.instances).toHaveLength(1)
    webUploadLink.cancel()

    await expect(selection).rejects.toThrow('Upload cancelled')
    expect(uploadEvents).toContainEqual(
      expect.objectContaining({
        status: 'aborted',
        fileName: 'pending.vcf',
        message: 'Upload cancelled'
      })
    )
  })
})
