import { describe, expect, it } from 'vitest'
import { WriteVersionMap } from '@renderer/composables/write-version-map'

const A = 'chr1:100:A:T'
const B = 'chr1:200:A:T'
const C = 'chr1:300:A:T'

describe('WriteVersionMap', () => {
  it('retires every slot of one coordinate and nothing else', () => {
    const versions = new WriteVersionMap(10, () => false)
    versions.set('perCase:star', A, 1)
    versions.set('perCase:1:7:star', A, 2)
    versions.set('global:star', A, 3)
    versions.set('perCase:star', B, 4)

    versions.deleteCoord(A)

    expect(versions.size).toBe(1)
    expect(versions.get('perCase:1:7:star', A)).toBe(0)
    expect(versions.get('perCase:star', B)).toBe(4)
  })

  it('evicts the entry written longest ago, skipping protected coordinates', () => {
    const versions = new WriteVersionMap(3, (coordKey) => coordKey === A)
    versions.set('perCase:star', A, 1)
    versions.set('perCase:star', B, 1)
    versions.set('perCase:star', C, 1)
    versions.set('perCase:star', B, 2) // B is now newer than C
    versions.set('perCase:acmg', B, 1)

    expect(versions.size).toBe(3)
    expect(versions.get('perCase:star', A)).toBe(1)
    expect(versions.get('perCase:star', B)).toBe(2)
    expect(versions.get('perCase:star', C)).toBe(0)
  })

  it('retires a coordinate completely after some of its slots were evicted or deleted', () => {
    const versions = new WriteVersionMap(2, () => false)
    versions.set('perCase:star', A, 1)
    versions.set('perCase:acmg', A, 1)
    versions.set('perCase:comment', A, 1) // evicts star
    versions.delete('perCase:acmg', A)
    versions.set('perCase:star', A, 5)

    versions.deleteCoord(A)

    expect(versions.size).toBe(0)
  })

  it('keeps more than the limit rather than drop a version that is still needed', () => {
    const versions = new WriteVersionMap(1, () => true)
    versions.set('perCase:star', A, 1)
    versions.set('perCase:star', B, 1)

    expect([versions.get('perCase:star', A), versions.get('perCase:star', B)]).toEqual([1, 1])
  })
})
