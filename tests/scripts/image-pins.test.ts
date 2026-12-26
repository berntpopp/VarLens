import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { POSTGRES_IMAGE } from '../../scripts/ci/containers.mjs'

const WORKFLOWS = '.github/workflows'
const read = (path: string): string => readFileSync(path, 'utf8')
const imagesIn = (path: string): string[] =>
  [...read(path).matchAll(/^\s*image:\s*["']?([^\s"'#]+)/gm)].map((match) => match[1])
const basesOf = (dockerfile: string): string[] =>
  [...dockerfile.matchAll(/^FROM\s+(\S+)/gm)].map((match) => match[1])

const COMPOSE_IMAGE = imagesIn('docker-compose.postgres.yml')[0]

describe('container image pins', () => {
  it('pins every base image to a digest, on the Node version of .nvmrc', () => {
    const bases = basesOf(read('Dockerfile'))
    const node = read('.nvmrc').trim().replace(/^v/, '')
    expect(bases.length).toBeGreaterThan(0)
    expect(new Set(bases).size).toBe(1)
    expect(bases[0]).toMatch(new RegExp(`^node:${node}-bookworm-slim@sha256:[0-9a-f]{64}$`))
  })

  it('uses the PostgreSQL image of docker-compose.postgres.yml everywhere', () => {
    expect(COMPOSE_IMAGE).toMatch(/^postgres:16@sha256:[0-9a-f]{64}$/)
    expect(POSTGRES_IMAGE, 'scripts/ci/containers.mjs').toBe(COMPOSE_IMAGE)
    const services = readdirSync(WORKFLOWS).flatMap((file) =>
      imagesIn(join(WORKFLOWS, file)).map((image) => ({ file, image }))
    )
    expect(services.length).toBeGreaterThan(0)
    for (const { file, image } of services) expect(image, file).toBe(COMPOSE_IMAGE)
  })
})
