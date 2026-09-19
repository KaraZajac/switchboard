import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

/**
 * Migration 019 rebuilds the messages table, which is every message the user
 * has. So it is tested against a table in the old shape with real rows in it,
 * not against an empty one.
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
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-migrate-'))
  vi.resetModules()
})

afterEach(() => {
  fs.rmSync(userData, { recursive: true, force: true })
})

const OLD_ROWS = 40

describe('rebuilding the messages table', () => {
  it('carries every message, its rowid and its search index across', async () => {
    const platform = await import('../../src/main/host')
    platform.setHost(platform.testHost(userData, { keychain: true }))
    const database = await import('../../src/main/storage/database')

    // A database as it stood before this migration: `id` alone as the key.
    await database.initDatabase()
    let db = database.getDb()
    db.run("INSERT INTO servers (id, name, host, port, nick) VALUES ('s1','one','a',6697,'kara')")
    db.run("INSERT INTO servers (id, name, host, port, nick) VALUES ('s2','two','b',6697,'kara')")

    db.run('DROP TRIGGER IF EXISTS messages_ai')
    db.run('DROP TRIGGER IF EXISTS messages_ad')
    db.run('DROP TABLE messages')
    db.run(`
      CREATE TABLE messages (
        id TEXT PRIMARY KEY, server_id TEXT NOT NULL, channel TEXT NOT NULL,
        nick TEXT NOT NULL, user_host TEXT, content TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'privmsg', tags TEXT DEFAULT '{}',
        reply_to TEXT, timestamp TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')), edited_at TEXT DEFAULT NULL
      )
    `)
    for (let i = 0; i < OLD_ROWS; i++) {
      db.run(
        `INSERT INTO messages (id, server_id, channel, nick, user_host, content, type, tags, reply_to, timestamp)
         VALUES (?, ?, '#chat', 'kara', 'u@h', ?, 'privmsg', '{}', NULL, ?)`,
        [
          `old-${i}`,
          i % 2 === 0 ? 's1' : 's2',
          `gooseberry line ${i}`,
          `2026-09-1${i % 9}T10:00:00.000Z`
        ]
      )
    }
    const before = db.exec('SELECT rowid, id, content FROM messages ORDER BY rowid')[0].values
    db.run("DELETE FROM migrations WHERE name = '019_message_id_per_server'")
    database.closeDatabase()

    // The launch after the upgrade
    vi.resetModules()
    const platform2 = await import('../../src/main/host')
    platform2.setHost(platform2.testHost(userData, { keychain: true }))
    const database2 = await import('../../src/main/storage/database')
    await database2.initDatabase()
    db = database2.getDb()

    // Every row, with its rowid — the search index is keyed on it
    const after = db.exec('SELECT rowid, id, content FROM messages ORDER BY rowid')[0].values
    expect(after).toEqual(before)
    expect(after.length).toBe(OLD_ROWS)

    // The key is the pair now, so the same id on two networks is two messages
    const { storeMessage, getMessages } = await import('../../src/main/storage/models/message')
    for (const serverId of ['s1', 's2']) {
      storeMessage({
        id: 'shared',
        serverId,
        channel: '#both',
        nick: 'n',
        userHost: 'u@h',
        content: `said on ${serverId}`,
        type: 'privmsg',
        tags: {},
        replyTo: null,
        timestamp: '2026-09-19T12:00:00.000Z'
      } as never)
    }
    expect(getMessages('s1', '#both').map((m) => m.content)).toEqual(['said on s1'])
    expect(getMessages('s2', '#both').map((m) => m.content)).toEqual(['said on s2'])

    // And search still finds what was there before the rebuild
    const { searchMessages, editStoredMessage, deleteMessage } =
      await import('../../src/main/storage/models/message')
    expect(searchMessages('s1', 'gooseberry').length).toBeGreaterThan(0)

    /*
     * Every trigger, not just the two that are easy to remember.
     *
     * Dropping the table drops all three, and the first draft of this
     * migration put back only the insert and the delete. `messages_au` is the
     * one that keeps the index honest about an edit, so without it a message
     * went on being found by the text it used to say and shown with the text
     * it says now.
     */
    editStoredMessage('s1', 'old-0', 'redcurrant instead', '2026-09-19T13:00:00.000Z')
    expect(searchMessages('s1', 'gooseberry').map((m) => m.id)).not.toContain('old-0')
    expect(searchMessages('s1', 'redcurrant').map((m) => m.id)).toEqual(['old-0'])

    deleteMessage('s1', 'old-2')
    expect(searchMessages('s1', 'gooseberry').map((m) => m.id)).not.toContain('old-2')
  })
})
