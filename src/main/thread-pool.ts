/**
 * Imported before everything else: Node reads this when it first uses the threads in which
 * it reads and writes files, in all of the process. A read on a drive that does not answer
 * keeps its thread, and with the usual four a few of them would stop every other file.
 */
process.env.UV_THREADPOOL_SIZE ??= '16'
