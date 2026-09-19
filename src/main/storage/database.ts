import { host } from '../host'
import * as fs from 'fs'
import * as path from 'path'
import { SqliteDatabase } from './driver'
import { databaseKey, keyPragma } from './key'
import { migrateFromSqlJs } from './migrate'

let db: SqliteDatabase | null = null
let dbPath: string
let encrypted = false

/** Whether what is on disk is encrypted, for Settings to report honestly */
export function databaseIsEncrypted(): boolean {
  return encrypted
}

/**
 * Open the database, migrating and encrypting it if this is the first run.
 *
 * The file is real SQLite now rather than sql.js, which changes three things
 * that mattered: it is encrypted page by page with a key the OS keychain
 * holds; writes reach the disk as they happen instead of the whole database
 * being serialised after every message; and full-text search exists, so
 * message search can stop being a substring scan.
 */
export async function initDatabase(): Promise<void> {
  const userData = host().dataDir()
  dbPath = path.join(userData, 'switchboard.sqlite')
  const legacyPath = path.join(userData, 'switchboard.db')

  const key = databaseKey()
  encrypted = key !== null

  if (!encrypted) {
    // No keyring — common on headless boxes and minimal desktops. Carrying on
    // unencrypted is the right call: refusing to start would lose someone
    // their client over a missing daemon, and the alternative of writing the
    // key out in the clear beside the database it unlocks protects nobody.
    console.warn(
      'No OS keychain available, so the database is not encrypted. ' +
        'Settings → Network reports this.'
    )
  }

  const fresh = !fs.existsSync(dbPath)
  db = new SqliteDatabase(dbPath, key ? keyPragma(key) : null)

  // The one-time move out of sql.js. Only into an empty database, and the old
  // file is left alone until a later run has proved this one opens.
  if (fresh && fs.existsSync(legacyPath)) {
    try {
      const result = await migrateFromSqlJs(legacyPath, db)
      if (result.migrated) {
        console.info(
          `Moved ${result.rows} rows across ${result.tables} tables into the ` +
            (encrypted ? 'encrypted database' : 'new database')
        )
        fs.renameSync(legacyPath, `${legacyPath}.migrated`)
      }
    } catch (err) {
      // Leave the old database exactly where it is and start clean rather than
      // carry on writing into a half-filled one.
      console.error('Could not migrate the old database:', err)
      db.close()
      fs.rmSync(dbPath, { force: true })
      db = new SqliteDatabase(dbPath, key ? keyPragma(key) : null)
    }
  }

  runMigrations()
}

/**
 * Get the database instance. Throws if not initialized.
 */
export function getDb(): SqliteDatabase {
  if (!db) throw new Error('Database not initialized')
  return db
}

/**
 * Close the database.
 *
 * This checkpoints the write-ahead log and removes it, which is the only part
 * of shutdown that still matters — everything written before now is already on
 * disk. There is no save: sql.js held the whole database in memory and had to
 * be serialised out after every message, and that is what has been left behind.
 */
export function closeDatabase(): void {
  if (db) {
    db.close()
    db = null
  }
}

/**
 * Run database migrations.
 */
function runMigrations(): void {
  if (!db) return

  // Create migrations tracking table
  db.run(`
    CREATE TABLE IF NOT EXISTS migrations (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `)

  const applied = new Set<string>()
  const rows = db.exec('SELECT name FROM migrations')
  if (rows.length > 0) {
    for (const row of rows[0].values) {
      applied.add(row[0] as string)
    }
  }

  // Migration 001: Initial schema
  if (!applied.has('001_initial')) {
    db.run(`
      CREATE TABLE servers (
        id            TEXT PRIMARY KEY,
        name          TEXT NOT NULL,
        host          TEXT NOT NULL,
        port          INTEGER NOT NULL DEFAULT 6697,
        tls           INTEGER NOT NULL DEFAULT 1,
        password      TEXT,
        nick          TEXT NOT NULL,
        username      TEXT,
        realname      TEXT,
        sasl_mechanism TEXT,
        sasl_username TEXT,
        sasl_password TEXT,
        auto_connect  INTEGER NOT NULL DEFAULT 0,
        auto_join     TEXT DEFAULT '[]',
        sort_order    INTEGER NOT NULL DEFAULT 0,
        created_at    TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `)

    db.run(`
      CREATE TABLE sts_policies (
        host          TEXT PRIMARY KEY,
        port          INTEGER NOT NULL,
        duration      INTEGER NOT NULL,
        cached_at     TEXT NOT NULL
      )
    `)

    db.run(`
      CREATE TABLE channels (
        id            TEXT PRIMARY KEY,
        server_id     TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        name          TEXT NOT NULL,
        topic         TEXT,
        topic_set_by  TEXT,
        topic_set_at  TEXT,
        modes         TEXT DEFAULT '{}',
        joined        INTEGER NOT NULL DEFAULT 0,
        sort_order    INTEGER NOT NULL DEFAULT 0,
        muted         INTEGER NOT NULL DEFAULT 0,
        category      TEXT,
        UNIQUE(server_id, name)
      )
    `)

    db.run(`
      CREATE TABLE messages (
        id            TEXT PRIMARY KEY,
        server_id     TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        channel       TEXT NOT NULL,
        nick          TEXT NOT NULL,
        user_host     TEXT,
        content       TEXT NOT NULL,
        type          TEXT NOT NULL DEFAULT 'privmsg',
        tags          TEXT DEFAULT '{}',
        reply_to      TEXT,
        timestamp     TEXT NOT NULL,
        created_at    TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `)

    db.run('CREATE INDEX idx_messages_channel ON messages(server_id, channel, timestamp)')
    db.run('CREATE INDEX idx_messages_reply ON messages(reply_to)')

    db.run(`
      CREATE TABLE read_markers (
        server_id     TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        channel       TEXT NOT NULL,
        timestamp     TEXT NOT NULL,
        PRIMARY KEY (server_id, channel)
      )
    `)

    db.run(`
      CREATE TABLE settings (
        key           TEXT PRIMARY KEY,
        value         TEXT NOT NULL
      )
    `)

    db.run("INSERT INTO migrations (name) VALUES ('001_initial')")
  }

  // Migration 002: FTS5 for message search
  if (!applied.has('002_fts_search')) {
    try {
      db.run(`
        CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
          id UNINDEXED,
          server_id UNINDEXED,
          channel UNINDEXED,
          nick,
          content,
          timestamp UNINDEXED,
          content='messages',
          content_rowid='rowid'
        )
      `)

      // Triggers to keep FTS in sync with messages table
      db.run(`
        CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
          INSERT INTO messages_fts(rowid, id, server_id, channel, nick, content, timestamp)
          VALUES (new.rowid, new.id, new.server_id, new.channel, new.nick, new.content, new.timestamp);
        END
      `)

      db.run(`
        CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
          INSERT INTO messages_fts(messages_fts, rowid, id, server_id, channel, nick, content, timestamp)
          VALUES ('delete', old.rowid, old.id, old.server_id, old.channel, old.nick, old.content, old.timestamp);
        END
      `)

      // Populate FTS from existing messages
      db.run(`INSERT INTO messages_fts(rowid, id, server_id, channel, nick, content, timestamp)
              SELECT rowid, id, server_id, channel, nick, content, timestamp FROM messages`)

      db.run("INSERT INTO migrations (name) VALUES ('002_fts_search')")
    } catch {
      // sql.js is built without FTS5. Search falls back to LIKE matching in
      // searchMessages(), so this is not fatal — just note it once per launch.
      console.info('SQLite has no FTS5 module — message search uses substring matching')
    }
  }

  // Migration 003: Add websocket_url column to servers
  if (!applied.has('003_websocket_url')) {
    db.run('ALTER TABLE servers ADD COLUMN websocket_url TEXT DEFAULT NULL')
    db.run("INSERT INTO migrations (name) VALUES ('003_websocket_url')")
  }

  // Migration 004: Add identify_command column to servers
  if (!applied.has('004_identify_command')) {
    db.run('ALTER TABLE servers ADD COLUMN identify_command TEXT DEFAULT NULL')
    db.run("INSERT INTO migrations (name) VALUES ('004_identify_command')")
  }

  // Migration 005: Add avatar_url column to servers
  if (!applied.has('005_avatar_url')) {
    db.run('ALTER TABLE servers ADD COLUMN avatar_url TEXT DEFAULT NULL')
    db.run("INSERT INTO migrations (name) VALUES ('005_avatar_url')")
  }

  // Migration 007: Add pre_away_message column to servers
  if (!applied.has('007_pre_away_message')) {
    db.run('ALTER TABLE servers ADD COLUMN pre_away_message TEXT DEFAULT NULL')
    db.run("INSERT INTO migrations (name) VALUES ('007_pre_away_message')")
  }

  // Migration 006: Monitor (friend) list
  if (!applied.has('006_monitor_list')) {
    db.run(`
      CREATE TABLE monitor_list (
        server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        nick TEXT NOT NULL,
        PRIMARY KEY (server_id, nick)
      )
    `)
    db.run("INSERT INTO migrations (name) VALUES ('006_monitor_list')")
  }

  // Migration 009: Profile metadata (IRCv3 draft/metadata-2) per server
  if (!applied.has('009_profile_metadata')) {
    db.run('ALTER TABLE servers ADD COLUMN profile_metadata TEXT DEFAULT NULL')
    // The avatar used to live in its own column; keep it by moving it in
    db.run(
      `UPDATE servers SET profile_metadata = json_object('avatar', avatar_url)
       WHERE avatar_url IS NOT NULL AND avatar_url != ''`
    )
    db.run("INSERT INTO migrations (name) VALUES ('009_profile_metadata')")
  }

  // Migration 011: Keep reactions
  //
  // They lived in the renderer and nowhere else, so every reaction anyone left
  // was gone at the next restart — including your own, on your own messages.
  if (!applied.has('011_reactions')) {
    db.run(`
      CREATE TABLE reactions (
        server_id TEXT NOT NULL,
        channel   TEXT NOT NULL,
        msgid     TEXT NOT NULL,
        emoji     TEXT NOT NULL,
        nick      TEXT NOT NULL,
        PRIMARY KEY (server_id, channel, msgid, emoji, nick)
      )
    `)
    db.run('CREATE INDEX idx_reactions_message ON reactions(server_id, channel, msgid)')
    db.run("INSERT INTO migrations (name) VALUES ('011_reactions')")
  }

  // Migration 010: Remember that a message was edited
  //
  // draft/message-edit changed the text in the running client and nowhere else,
  // so every edit was undone by the next restart — on the desktop and, through
  // it, on the phone.
  if (!applied.has('010_message_edits')) {
    db.run('ALTER TABLE messages ADD COLUMN edited_at TEXT DEFAULT NULL')
    db.run("INSERT INTO migrations (name) VALUES ('010_message_edits')")
  }

  // Migration 008: Paired devices for the remote link
  if (!applied.has('008_remote_devices')) {
    db.run(`
      CREATE TABLE remote_devices (
        endpoint_id   TEXT PRIMARY KEY,
        name          TEXT NOT NULL,
        paired_at     TEXT NOT NULL DEFAULT (datetime('now')),
        last_seen_at  TEXT
      )
    `)
    db.run("INSERT INTO migrations (name) VALUES ('008_remote_devices')")
  }

  // Migration 012: keep the search index honest when a message is edited.
  //
  // 002 built the index with an insert and a delete trigger, from a time when
  // a message could only ever appear or go away. Edits arrived later, and an
  // external-content FTS5 table does not notice an UPDATE it was not told
  // about: search would go on matching the text that had been replaced, and
  // then show the row as it reads now.
  if (!applied.has('012_fts_edits') && hasFts()) {
    db.run(`
      CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF content ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, id, server_id, channel, nick, content, timestamp)
        VALUES ('delete', old.rowid, old.id, old.server_id, old.channel, old.nick, old.content, old.timestamp);
        INSERT INTO messages_fts(rowid, id, server_id, channel, nick, content, timestamp)
        VALUES (new.rowid, new.id, new.server_id, new.channel, new.nick, new.content, new.timestamp);
      END
    `)
    db.run("INSERT INTO migrations (name) VALUES ('012_fts_edits')")
  }

  // Migration 013: Somewhere to keep a client certificate
  //
  // SASL EXTERNAL was implemented and the server dialog offered it, and there
  // was nowhere to put the certificate it needs — so choosing it presented none
  // and ended in 904. Encrypted like the passwords beside it, because that is
  // what it is.
  if (!applied.has('013_client_cert')) {
    db.run('ALTER TABLE servers ADD COLUMN client_cert TEXT DEFAULT NULL')
    db.run("INSERT INTO migrations (name) VALUES ('013_client_cert')")
  }

  // Lines to send once a network is ready. `identifyCommand` is one such line
  // and has been there all along, but it is exactly one, it is a credential,
  // and it is stripped on the way to a paired device — none of which suits
  // "join these two channels and set +i".
  if (!applied.has('014_perform_on_connect')) {
    db.run('ALTER TABLE servers ADD COLUMN perform_on_connect TEXT DEFAULT NULL')
    db.run("INSERT INTO migrations (name) VALUES ('014_perform_on_connect')")
  }

  // A server certificate the user chose to trust, by its SHA-256 — see
  // `@shared/certificate`. Not a secret: a fingerprint is what the server
  // shows everybody.
  if (!applied.has('015_trusted_cert')) {
    db.run('ALTER TABLE servers ADD COLUMN trusted_cert TEXT DEFAULT NULL')
    db.run("INSERT INTO migrations (name) VALUES ('015_trusted_cert')")
  }

  // Nicks to try when the first is taken, as a JSON list — see `@shared/nicks`
  if (!applied.has('016_alt_nicks')) {
    db.run('ALTER TABLE servers ADD COLUMN alt_nicks TEXT DEFAULT NULL')
    db.run("INSERT INTO migrations (name) VALUES ('016_alt_nicks')")
  }

  // Other addresses the same network answers on, tried in turn when one fails
  if (!applied.has('017_alt_addresses')) {
    db.run('ALTER TABLE servers ADD COLUMN alt_addresses TEXT DEFAULT NULL')
    db.run("INSERT INTO migrations (name) VALUES ('017_alt_addresses')")
  }

  /*
   * Which of a bouncer's networks this row is.
   *
   * A bouncer holds several networks behind one address, and `BOUNCER BIND`
   * during registration is how a client says which one it wants. Until now the
   * only way to say it was to fold the name into the username, which soju
   * accepts and other bouncers do not.
   */
  if (!applied.has('018_bouncer_netid')) {
    db.run('ALTER TABLE servers ADD COLUMN bouncer_netid TEXT DEFAULT NULL')
    db.run("INSERT INTO migrations (name) VALUES ('018_bouncer_netid')")
  }

  /*
   * Migration 019: a message id belongs to the network that issued it.
   *
   * `id` was the primary key on its own, which says a message id is unique
   * everywhere. IRCv3 says it is unique *within a network* and says nothing
   * about any other, because no server can know what another is handing out.
   *
   * What that cost: `INSERT OR IGNORE` silently dropped the second arrival of
   * any id already stored. Two servers that number from one collide on the
   * first message; so, more plainly, does the same network added twice — a
   * bouncer alongside a direct connection, or a second account — where both
   * connections see the *same* ids by design and the second entry therefore
   * showed nothing at all.
   *
   * SQLite cannot alter a primary key, so the table is rebuilt. `rowid` is
   * carried across deliberately: the FTS index is external-content and keyed
   * on it, so preserving it keeps every stored search result pointing at the
   * row it was built from. The triggers go first — they are attached to the
   * table being dropped, and would otherwise fire once per copied row.
   */
  if (!applied.has('019_message_id_per_server')) {
    // All three of them. Dropping the table drops every trigger attached to
    // it, so every one has to come back — `messages_au` is added by migration
    // 012, above this, and leaving it off meant an edited message went on
    // being found by its old text and shown with its new.
    const fts = hasFts()
    if (fts) {
      db.run('DROP TRIGGER IF EXISTS messages_ai')
      db.run('DROP TRIGGER IF EXISTS messages_au')
      db.run('DROP TRIGGER IF EXISTS messages_ad')
    }

    db.run(`
      CREATE TABLE messages_per_server (
        id            TEXT NOT NULL,
        server_id     TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        channel       TEXT NOT NULL,
        nick          TEXT NOT NULL,
        user_host     TEXT,
        content       TEXT NOT NULL,
        type          TEXT NOT NULL DEFAULT 'privmsg',
        tags          TEXT DEFAULT '{}',
        reply_to      TEXT,
        timestamp     TEXT NOT NULL,
        created_at    TEXT NOT NULL DEFAULT (datetime('now')),
        edited_at     TEXT DEFAULT NULL,
        PRIMARY KEY (server_id, id)
      )
    `)

    /*
     * Copied column by column, because the table being read is not always
     * the one above.
     *
     * A database carried over from the sql.js days has a `messages` with no
     * `created_at` and no `edited_at` — those arrived later, and a migration
     * that named them outright failed on exactly the oldest databases this
     * has to work for. So each column is taken if it is there and defaulted
     * if it is not.
     *
     * `server_id` was nullable back then and is part of the key now. A row
     * without one was already unreachable — every query filters on it — so it
     * is kept under an empty network rather than dropped, because a migration
     * that deletes messages is not one to write in a hurry.
     */
    const present = new Set(
      ((db.exec('PRAGMA table_info(messages)')[0]?.values ?? []) as unknown[][]).map((row) =>
        String(row[1])
      )
    )
    const carried: [string, string][] = [
      ['id', "''"],
      ['server_id', "''"],
      ['channel', "''"],
      ['nick', "''"],
      ['user_host', 'NULL'],
      ['content', "''"],
      ['type', "'privmsg'"],
      ['tags', "'{}'"],
      ['reply_to', 'NULL'],
      ['timestamp', "''"],
      ['created_at', "datetime('now')"],
      ['edited_at', 'NULL']
    ]
    const names = carried.map(([name]) => name)
    const sources = carried.map(([name, fallback]) => {
      if (!present.has(name)) return `${fallback} AS ${name}`
      return name === 'server_id' ? "COALESCE(server_id, '') AS server_id" : name
    })

    // Nothing can collide on the way in: the old key was unique across every
    // network, so it is unique within each of them too.
    db.run(`
      INSERT INTO messages_per_server (rowid, ${names.join(', ')})
      SELECT rowid, ${sources.join(', ')} FROM messages
    `)

    db.run('DROP TABLE messages')
    db.run('ALTER TABLE messages_per_server RENAME TO messages')

    db.run('CREATE INDEX idx_messages_channel ON messages(server_id, channel, timestamp)')
    db.run('CREATE INDEX idx_messages_reply ON messages(reply_to)')

    if (fts) {
      db.run(`
        CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
          INSERT INTO messages_fts(rowid, id, server_id, channel, nick, content, timestamp)
          VALUES (new.rowid, new.id, new.server_id, new.channel, new.nick, new.content, new.timestamp);
        END
      `)
      db.run(`
        CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
          INSERT INTO messages_fts(messages_fts, rowid, id, server_id, channel, nick, content, timestamp)
          VALUES ('delete', old.rowid, old.id, old.server_id, old.channel, old.nick, old.content, old.timestamp);
        END
      `)

      db.run(`
        CREATE TRIGGER messages_au AFTER UPDATE OF content ON messages BEGIN
          INSERT INTO messages_fts(messages_fts, rowid, id, server_id, channel, nick, content, timestamp)
          VALUES ('delete', old.rowid, old.id, old.server_id, old.channel, old.nick, old.content, old.timestamp);
          INSERT INTO messages_fts(rowid, id, server_id, channel, nick, content, timestamp)
          VALUES (new.rowid, new.id, new.server_id, new.channel, new.nick, new.content, new.timestamp);
        END
      `)

      // Rebuilt rather than trusted. The rowids were carried across, so in
      // principle the index still points at the right rows — but "in
      // principle" is doing a lot of work for the thing that answers every
      // search, and rebuilding it costs one pass over a table we have just
      // finished copying anyway.
      db.run("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')")
    }

    db.run("INSERT INTO migrations (name) VALUES ('019_message_id_per_server')")
  }
}

/** Whether the search index exists — it does not on a build without FTS5 */
function hasFts(): boolean {
  if (!db) return false
  const rows = db.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'")
  return rows.length > 0 && rows[0].values.length > 0
}
