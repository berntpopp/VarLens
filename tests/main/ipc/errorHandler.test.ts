import { describe, expect, it } from 'vitest'

import { toSerializableError } from '../../../src/main/ipc/errorHandler'
import { errorForLog } from '../../../src/main/ipc/error-for-log'
import { ImportFileError, InvalidParametersError } from '../../../src/main/ipc/errors'
import { Utf16FileError } from '../../../src/main/import/stream-utils'
import { ColumnFilterValueError } from '../../../src/shared/filters/column-filter-validation'
import { PanelRegionsUnavailableError } from '../../../src/shared/filters/panel-intervals'
import { ErrorCode } from '../../../src/shared/types/errors'

describe('toSerializableError -> InvalidParametersError', () => {
  it('maps the new error class to ErrorCode.INVALID_PARAMETERS', () => {
    const err = new InvalidParametersError('foo is required')
    const result = toSerializableError(err)

    expect(result.code).toBe(ErrorCode.INVALID_PARAMETERS)
    expect(result.message).toBe('foo is required')
    expect(result.userMessage).toBe('The request contained invalid parameters.')
  })

  it('honours a custom userMessage', () => {
    const err = new InvalidParametersError('chunked', 'The file path was not valid.')
    const result = toSerializableError(err)

    expect(result.userMessage).toBe('The file path was not valid.')
  })

  it('maps invalid parameter parse messages before generic parse errors', () => {
    const err = new InvalidParametersError('failed to parse import payload')
    const result = toSerializableError(err)

    expect(result.code).toBe(ErrorCode.INVALID_PARAMETERS)
  })
})

describe('toSerializableError -> unreadable files', () => {
  it.each([
    new SyntaxError('Unexpected token } in JSON at position 4'),
    // What the stream-json tokenizer throws
    new Error("Parser cannot parse input: expected ':'"),
    new Error('Parser has expected a value')
  ])('classifies "$message" as a parse error', (error) => {
    expect(toSerializableError(error).code).toBe(ErrorCode.PARSE_ERROR)
  })

  it.each([
    'VEP response could not be parsed',
    'Unparseable timestamp in audit row',
    'cannot parse input value of cohort filter'
  ])('does not blame the file format for "%s"', (message) => {
    const result = toSerializableError(new Error(message))

    expect(result.code).toBe(ErrorCode.UNKNOWN)
    expect(result.userMessage).not.toMatch(/file/i)
  })
})

describe('toSerializableError -> import files', () => {
  it('keeps the path of a missing file out of the envelope', () => {
    const error = Object.assign(new Error("ENOENT: no such file, open '/srv/Mustermann.vcf'"), {
      code: 'ENOENT'
    })
    const result = toSerializableError(error)

    expect(result.code).toBe(ErrorCode.FILE_NOT_FOUND)
    expect(JSON.stringify(result)).not.toContain('/srv')
  })

  it('says why a file is refused, and that a cut-off archive is damaged', () => {
    expect(toSerializableError(new Utf16FileError())).toMatchObject({
      code: ErrorCode.VALIDATION,
      userMessage: expect.stringContaining('UTF-16')
    })
    const cutOff = Object.assign(new Error('unexpected end of file'), { code: 'Z_BUF_ERROR' })
    expect(toSerializableError(cutOff)).toMatchObject({
      code: ErrorCode.PARSE_ERROR,
      userMessage: expect.stringContaining('damaged or incomplete')
    })
  })

  it('logs an error written for the user by its kind, any other without its paths', () => {
    expect(errorForLog(new ImportFileError('Duplicate flattened basename Mustermann.vcf'))).toBe(
      'ImportFileError (VALIDATION)'
    )
    expect(errorForLog(new Error("EACCES: permission denied, open '/srv/Mustermann.vcf'"))).toBe(
      "EACCES: permission denied, open '[REDACTED:PATH]'"
    )
  })
})

describe('toSerializableError -> refused filters', () => {
  it('reports a panel without regions for the build with its own user message', () => {
    const result = toSerializableError(new PanelRegionsUnavailableError(12, 'GRCh37'))

    expect(result.code).toBe(ErrorCode.VALIDATION)
    expect(result.userMessage).toBe(
      'The active gene panel cannot be applied: none of its 12 gene(s) has coordinates for genome build GRCh37. Deactivate the panel or use one that covers this build.'
    )
  })

  it('reports a non-numeric value on a numeric column as a validation error', () => {
    const result = toSerializableError(new ColumnFilterValueError('cadd', 'abc'))

    expect(result.code).toBe(ErrorCode.VALIDATION)
    expect(result.userMessage).toBe(
      'Invalid numeric value for column filter "cadd": "abc" is not a number'
    )
  })
})
