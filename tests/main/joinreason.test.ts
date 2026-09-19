import { describe, it, expect } from 'vitest'
import { IRCClient } from '../../src/main/irc/client'

/**
 * Which joins are decisions, and which are only where you happen to be.
 *
 * A `user` join is written into the shared config and sealed into the vault,
 * so it reaches every paired device and outlives the session. That is right
 * for `/join` and for a channel clicked in the list, and wrong for anything
 * that arrives from outside: an `irc://` link is one a web page, a message or
 * a document can put in front of somebody, and one tap should not rewrite the
 * channel list on all of their devices.
 */
function client(): IRCClient {
  return new IRCClient({
    id: 'x',
    name: 'x',
    host: 'example.invalid',
    port: 6697,
    tls: true,
    nick: 'me',
    autoJoin: []
  } as never)
}

describe('why we are in a channel', () => {
  it('counts a plain join as a decision', () => {
    const c = client()
    c.join('#chosen')
    expect(c.takeJoinReason('#chosen')).toBe('user')
  })

  it('does not count a link as one', () => {
    const c = client()
    // What `openIrcLink` does for a network that is already connected
    c.join('#fromalink', undefined, 'dial')
    expect(c.takeJoinReason('#fromalink')).toBe('dial')
  })

  it('still says server for one nobody here sent at all', () => {
    expect(client().takeJoinReason('#default')).toBe('server')
  })

  it('answers once, so the next join of the same channel is judged fresh', () => {
    const c = client()
    c.join('#twice')
    expect(c.takeJoinReason('#twice')).toBe('user')
    expect(c.takeJoinReason('#twice')).toBe('server')
  })
})
