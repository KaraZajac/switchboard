import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  sealVault,
  generateSalt,
  deriveKey,
  usableEnvelope,
  deriveKeyFor,
  VaultLockedError,
  KDF_MAX_ITERATIONS
} from '../../src/main/vault/crypto'

/**
 * An envelope arrives from a paired device, and the locked path stores one
 * without opening it. A device trusted with your messages is not thereby
 * trusted to hand the app a number that stops it running.
 */
const good = (): ReturnType<typeof sealVault> => {
  const salt = generateSalt()
  return sealVault({ hello: 'world' }, deriveKey('passphrase', salt), salt, {
    version: 3,
    updatedAt: '2026-09-19T12:00:00.000Z',
    updatedBy: 'desktop-abc'
  })
}

describe('an envelope we will act on', () => {
  it('accepts one this app sealed', () => {
    expect(usableEnvelope(good())).toBe(true)
  })

  describe('refuses', () => {
    const cases: [string, (e: Record<string, unknown>) => void][] = [
      // Blocks the event loop for as long as the sender likes: 2^31 is
      // fourteen minutes of frozen desktop, MAX_SAFE_INTEGER about a century
      [
        'iterations that would never finish',
        (e) => {
          ;(e.kdf as Record<string, unknown>).iterations = Number.MAX_SAFE_INTEGER
        }
      ],
      [
        'iterations just over the ceiling',
        (e) => {
          ;(e.kdf as Record<string, unknown>).iterations = KDF_MAX_ITERATIONS + 1
        }
      ],
      [
        'iterations that are not a number',
        (e) => {
          ;(e.kdf as Record<string, unknown>).iterations = '600000'
        }
      ],
      [
        'iterations that are infinite',
        (e) => {
          ;(e.kdf as Record<string, unknown>).iterations = Infinity
        }
      ],
      // Wins every comparison it will ever be in, so nothing real is adopted
      // again — on a device that never opened it
      [
        'a version no real vault can beat',
        (e) => {
          e.version = Number.MAX_SAFE_INTEGER
        }
      ],
      [
        'an infinite version',
        (e) => {
          e.version = Infinity
        }
      ],
      [
        'a version that is not a number',
        (e) => {
          e.version = '999'
        }
      ],
      [
        'a negative version',
        (e) => {
          e.version = -1
        }
      ],
      [
        'an unknown kdf',
        (e) => {
          ;(e.kdf as Record<string, unknown>).name = 'rot13'
        }
      ],
      [
        'an unknown format',
        (e) => {
          e.format = 99
        }
      ],
      [
        'a salt of the wrong size',
        (e) => {
          ;(e.kdf as Record<string, unknown>).salt = Buffer.alloc(8).toString('base64')
        }
      ],
      [
        'an iv of the wrong size',
        (e) => {
          e.iv = Buffer.alloc(16).toString('base64')
        }
      ],
      [
        'a tag of the wrong size',
        (e) => {
          e.tag = Buffer.alloc(8).toString('base64')
        }
      ],
      [
        'an empty ciphertext',
        (e) => {
          e.ciphertext = ''
        }
      ],
      [
        'a timestamp that is not one',
        (e) => {
          e.updatedAt = 'whenever'
        }
      ],
      [
        'a device name that is a payload',
        (e) => {
          e.updatedBy = 'x'.repeat(5000)
        }
      ]
    ]

    for (const [name, break_] of cases) {
      it(name, () => {
        const envelope = good() as unknown as Record<string, unknown>
        envelope.kdf = { ...(envelope.kdf as object) }
        break_(envelope)
        expect(usableEnvelope(envelope)).toBe(false)
      })
    }

    it('anything that is not an envelope', () => {
      for (const junk of [null, undefined, 0, '', [], 'envelope']) {
        expect(usableEnvelope(junk)).toBe(false)
      }
    })
  })

  it('will not derive a key from one either', () => {
    const envelope = good() as unknown as Record<string, unknown>
    envelope.kdf = { ...(envelope.kdf as object), iterations: Number.MAX_SAFE_INTEGER }
    // If this ever stops throwing, it starts taking about a century instead
    expect(() => deriveKeyFor(envelope as never, 'passphrase')).toThrow(VaultLockedError)
  })
})

describe('the same rule the phone keeps', () => {
  const corpus = JSON.parse(
    readFileSync(join(__dirname, '../fixtures/vaultenvelope.json'), 'utf8')
  ) as { cases: { name: string; envelope: unknown; usable: boolean }[] }

  for (const c of corpus.cases) {
    it(c.name, () => expect(usableEnvelope(c.envelope)).toBe(c.usable))
  }
})
