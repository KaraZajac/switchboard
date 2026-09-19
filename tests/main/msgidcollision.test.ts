import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

/**
 * A message id belongs to the network that issued it.
 *
 * IRCv3 asks for `msgid` to be unique within a network and says nothing about
 * any other network, because no server can know what another one is handing
 * out. Two networks numbering from one, or both using a short counter, will
 * collide — and so will a server that sets out to.
 */
let userData: string

vi.mock('electron', () => ({
  app: { getPath: () => userData },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(`wrapped:${value}`),
    decryptString: (buffer: Buffer) => buffer.toString().replace(/^wrapped:/, '')
  }
}))

beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-msgid-'))
  vi.resetModules()
})

afterEach(() => {
  fs.rmSync(userData, { recursive: true, force: true })
})

describe('the same message id on two networks', () => {
  it('keeps both messages', async () => {
    const platform = await import('../../src/main/host')
    platform.setHost(platform.testHost(userData, { keychain: true }))
    const database = await import('../../src/main/storage/database')
    await database.initDatabase()
    const db = database.getDb()

    db.run(
      "INSERT INTO servers (id, name, host, port, nick) VALUES ('libera','libera','a',6697,'kara')"
    )
    db.run(
      "INSERT INTO servers (id, name, host, port, nick) VALUES ('netslum','netslum','b',6697,'kara')"
    )

    const { storeMessage, getMessages } = await import('../../src/main/storage/models/message')

    // Both networks hand out the same id. Neither can know about the other.
    storeMessage({
      id: '1',
      serverId: 'libera',
      channel: '#one',
      nick: 'alice',
      userHost: 'a@h',
      content: 'said on libera',
      type: 'privmsg',
      tags: {},
      replyTo: null,
      timestamp: '2026-09-19T10:00:00.000Z'
    } as never)
    storeMessage({
      id: '1',
      serverId: 'netslum',
      channel: '#two',
      nick: 'bob',
      userHost: 'b@h',
      content: 'said on netslum',
      type: 'privmsg',
      tags: {},
      replyTo: null,
      timestamp: '2026-09-19T10:00:01.000Z'
    } as never)

    expect(getMessages('libera', '#one').map((m) => m.content)).toEqual(['said on libera'])
    expect(getMessages('netslum', '#two').map((m) => m.content)).toEqual(['said on netslum'])
  })

  it("will not let one network edit or delete another network's message", async () => {
    const platform = await import('../../src/main/host')
    platform.setHost(platform.testHost(userData, { keychain: true }))
    const database = await import('../../src/main/storage/database')
    await database.initDatabase()
    const db = database.getDb()

    db.run(
      "INSERT INTO servers (id, name, host, port, nick) VALUES ('mine','mine','a',6697,'kara')"
    )
    db.run(
      "INSERT INTO servers (id, name, host, port, nick) VALUES ('theirs','theirs','b',6697,'kara')"
    )

    const { storeMessage, getMessages, editStoredMessage, deleteMessage } =
      await import('../../src/main/storage/models/message')

    const said = (serverId: string, id: string, content: string): void =>
      storeMessage({
        id,
        serverId,
        channel: '#c',
        nick: 'someone',
        userHost: 'u@h',
        content,
        type: 'privmsg',
        tags: {},
        replyTo: null,
        timestamp: '2026-09-19T10:00:00.000Z'
      } as never)

    said('mine', 'abc', 'what I actually saw')
    said('theirs', 'abc', 'theirs, same id')

    /*
     * A message id is not a secret — everyone in the channel is sent it. So a
     * server you are connected to can name one belonging to a network it has
     * nothing to do with, and before this it was obeyed: `draft/edit` rewrote
     * the text and `REDACT` removed the row.
     */
    editStoredMessage('theirs', 'abc', 'rewritten by a stranger', '2026-09-19T11:00:00.000Z')
    expect(getMessages('mine', '#c').map((m) => m.content)).toEqual(['what I actually saw'])

    deleteMessage('theirs', 'abc')
    expect(getMessages('mine', '#c').map((m) => m.content)).toEqual(['what I actually saw'])
    expect(getMessages('theirs', '#c')).toEqual([])
  })

  it('still edits and deletes on the network that asked', async () => {
    const platform = await import('../../src/main/host')
    platform.setHost(platform.testHost(userData, { keychain: true }))
    const database = await import('../../src/main/storage/database')
    await database.initDatabase()
    const db = database.getDb()
    db.run("INSERT INTO servers (id, name, host, port, nick) VALUES ('s','s','a',6697,'kara')")

    const { storeMessage, getMessages, editStoredMessage, deleteMessage } =
      await import('../../src/main/storage/models/message')
    storeMessage({
      id: 'm1',
      serverId: 's',
      channel: '#c',
      nick: 'kara',
      userHost: 'u@h',
      content: 'frist',
      type: 'privmsg',
      tags: {},
      replyTo: null,
      timestamp: '2026-09-19T10:00:00.000Z'
    } as never)

    expect(editStoredMessage('s', 'm1', 'first', '2026-09-19T10:01:00.000Z')).toBe(true)
    expect(getMessages('s', '#c').map((m) => m.content)).toEqual(['first'])

    deleteMessage('s', 'm1')
    expect(getMessages('s', '#c')).toEqual([])
  })
})
