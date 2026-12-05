import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'

/**
 * Versioned, transactional metadata storage for one service instance (SQLite through Node's built-in `node:sqlite`,
 * so there is no native dependency to install and browser only deployments never load it). Collection payloads stay
 * in their own encrypted files; this holds the small records around them: projects, membership and, from the next
 * releases, revisions and policy.
 *
 * The schema version lives in SQLite's `user_version`. Opening a database written by a newer PostScope fails before
 * anything is written, so an old process can never damage records it does not understand. SQLite takes a write lock
 * on the file; running several service instances on one file is not supported and not promised.
 */
export class SchemaError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SchemaError'
  }
}

export interface Tx {
  run(sql: string, ...params: SQLInputValue[]): void
  get<T = Record<string, unknown>>(sql: string, ...params: SQLInputValue[]): T | undefined
  all<T = Record<string, unknown>>(sql: string, ...params: SQLInputValue[]): T[]
}

export interface Migration {
  version: number
  up(tx: Tx): void
}

export interface MetadataStore {
  readonly file: string
  schemaVersion(): number
  /** Runs `work` in one transaction: all of its changes are kept, or none when it throws. */
  transaction<T>(work: (tx: Tx) => T): T
  close(): void
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    up(tx) {
      tx.run('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
      tx.run('CREATE TABLE org_admins (actor_id TEXT PRIMARY KEY, subject TEXT NOT NULL, claimed_at INTEGER NOT NULL)')
      tx.run(
        'CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, created_at INTEGER NOT NULL, created_by TEXT NOT NULL)'
      )
      tx.run(`CREATE TABLE memberships (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        actor_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        grp TEXT,
        role TEXT NOT NULL CHECK (role IN ('viewer', 'contributor', 'reviewer', 'admin')),
        added_at INTEGER NOT NULL,
        added_by TEXT NOT NULL
      )`)
      tx.run('CREATE INDEX memberships_project ON memberships (project_id)')
    },
  },
  {
    version: 2,
    up(tx) {
      // A logical collection (name, owner) and its immutable revisions (what was imported, by whom, from where).
      tx.run(`CREATE TABLE collections (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        created_by TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`)
      tx.run(`CREATE TABLE revisions (
        id TEXT PRIMARY KEY,
        collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        request_count INTEGER NOT NULL,
        saved_at INTEGER NOT NULL,
        imported_by TEXT NOT NULL,
        source TEXT NOT NULL,
        engine_version TEXT NOT NULL,
        environments TEXT NOT NULL,
        redacted_count INTEGER NOT NULL DEFAULT 0,
        UNIQUE (collection_id, seq)
      )`)
      tx.run('CREATE INDEX collections_project ON collections (project_id)')
      tx.run('CREATE INDEX revisions_project ON revisions (project_id, saved_at)')
    },
  },
  {
    version: 3,
    up(tx) {
      tx.run(`CREATE TABLE collection_tags (
        collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
        tag TEXT NOT NULL,
        PRIMARY KEY (collection_id, tag)
      )`)
      tx.run('CREATE INDEX collection_tags_tag ON collection_tags (tag)')
    },
  },
  {
    version: 4,
    up(tx) {
      // Revision token of the logical collection's editable metadata (name, tags); every change adds one.
      tx.run('ALTER TABLE collections ADD COLUMN version INTEGER NOT NULL DEFAULT 1')
    },
  },
  {
    version: 5,
    up(tx) {
      // The published project policy and every earlier version of it (who changed what, and the exact document).
      tx.run(`CREATE TABLE project_policy (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        document TEXT NOT NULL,
        digest TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL
      )`)
      tx.run(`CREATE TABLE policy_history (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        document TEXT NOT NULL,
        digest TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL,
        PRIMARY KEY (project_id, version)
      )`)
    },
  },
  {
    version: 6,
    up(tx) {
      // One row per place a rule fired in a logical collection. Only ids, rule ids and locations are stored, never values.
      tx.run(`CREATE TABLE finding_occurrences (
        workflow_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        collection_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        rule_id TEXT NOT NULL,
        request_id TEXT,
        location TEXT,
        first_revision INTEGER NOT NULL,
        last_revision INTEGER NOT NULL,
        present INTEGER NOT NULL,
        resolved_revision INTEGER,
        alias_of TEXT,
        updated_at INTEGER NOT NULL,
        UNIQUE (project_id, collection_id, fingerprint)
      )`)
      tx.run('CREATE INDEX finding_occurrences_collection ON finding_occurrences (project_id, collection_id)')
    },
  },
  {
    version: 7,
    up(tx) {
      // Human status of an occurrence, separate from scanner presence, and every change to it.
      tx.run("ALTER TABLE finding_occurrences ADD COLUMN status TEXT NOT NULL DEFAULT 'open'")
      tx.run('ALTER TABLE finding_occurrences ADD COLUMN status_updated_at INTEGER')
      tx.run('ALTER TABLE finding_occurrences ADD COLUMN status_updated_by TEXT')
      tx.run(`CREATE TABLE finding_status_history (
        workflow_id TEXT NOT NULL REFERENCES finding_occurrences(workflow_id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        from_status TEXT NOT NULL,
        to_status TEXT NOT NULL,
        changed_at INTEGER NOT NULL,
        changed_by TEXT NOT NULL,
        note TEXT,
        PRIMARY KEY (workflow_id, seq)
      )`)
    },
  },
  {
    version: 8,
    up(tx) {
      // Accountable owner (person or team) and due date of an occurrence, and every reassignment.
      tx.run('ALTER TABLE finding_occurrences ADD COLUMN owner_type TEXT')
      tx.run('ALTER TABLE finding_occurrences ADD COLUMN owner_ref TEXT')
      tx.run('ALTER TABLE finding_occurrences ADD COLUMN due_date TEXT')
      tx.run('CREATE INDEX finding_occurrences_owner ON finding_occurrences (project_id, owner_type, owner_ref)')
      tx.run(`CREATE TABLE finding_assignment_history (
        workflow_id TEXT NOT NULL REFERENCES finding_occurrences(workflow_id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        owner_type TEXT,
        owner_ref TEXT,
        due_date TEXT,
        changed_at INTEGER NOT NULL,
        changed_by TEXT NOT NULL,
        reason TEXT,
        PRIMARY KEY (workflow_id, seq)
      )`)
    },
  },
  {
    version: 9,
    up(tx) {
      // Source path of an occurrence (collection, folders, request names), who set its owner, and the project's ownership rules.
      tx.run('ALTER TABLE finding_occurrences ADD COLUMN source_path TEXT')
      tx.run("ALTER TABLE finding_occurrences ADD COLUMN owner_source TEXT NOT NULL DEFAULT 'manual'")
      tx.run(`CREATE TABLE ownership_rules (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        document TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL
      )`)
    },
  },
  {
    version: 10,
    up(tx) {
      // Saved inbox views: a name and a query, personal or shared with the project.
      tx.run(`CREATE TABLE saved_views (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        query TEXT NOT NULL,
        shared INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`)
      tx.run('CREATE INDEX saved_views_project ON saved_views (project_id)')
    },
  },
  {
    version: 11,
    up(tx) {
      // Short sanitized notes, rationales and tracker links on an occurrence. Removal keeps the row and who removed it.
      tx.run(`CREATE TABLE finding_notes (
        id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL REFERENCES finding_occurrences(workflow_id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        body TEXT,
        url TEXT,
        label TEXT,
        redacted INTEGER NOT NULL DEFAULT 0,
        author TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        removed_at INTEGER,
        removed_by TEXT
      )`)
      tx.run('CREATE INDEX finding_notes_workflow ON finding_notes (workflow_id)')
    },
  },
  {
    version: 12,
    up(tx) {
      // Risk exception requests: a justification, an expiry and the findings they name. A request alone changes nothing.
      tx.run(`CREATE TABLE finding_exceptions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        state TEXT NOT NULL,
        justification TEXT NOT NULL,
        expires TEXT NOT NULL,
        attachments TEXT NOT NULL,
        requested_by TEXT NOT NULL,
        requested_at INTEGER NOT NULL,
        decided_by TEXT,
        decided_at INTEGER,
        decision_note TEXT
      )`)
      tx.run(`CREATE TABLE finding_exception_scope (
        exception_id TEXT NOT NULL REFERENCES finding_exceptions(id) ON DELETE CASCADE,
        workflow_id TEXT NOT NULL REFERENCES finding_occurrences(workflow_id) ON DELETE CASCADE,
        PRIMARY KEY (exception_id, workflow_id)
      )`)
      tx.run('CREATE INDEX finding_exceptions_project ON finding_exceptions (project_id, state)')
    },
  },
  {
    version: 13,
    up(tx) {
      // The approved baseline of a project (occurrence fingerprints only) and the proposals to change it.
      tx.run(`CREATE TABLE project_baselines (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        document TEXT NOT NULL,
        digest TEXT NOT NULL,
        approved_by TEXT NOT NULL,
        approved_at INTEGER NOT NULL
      )`)
      tx.run(`CREATE TABLE baseline_proposals (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        state TEXT NOT NULL,
        base_version INTEGER NOT NULL,
        document TEXT NOT NULL,
        digest TEXT NOT NULL,
        summary TEXT NOT NULL,
        blanket INTEGER NOT NULL,
        proposed_by TEXT NOT NULL,
        proposed_at INTEGER NOT NULL,
        decided_by TEXT,
        decided_at INTEGER,
        note TEXT
      )`)
      tx.run('CREATE TABLE baseline_removed (project_id TEXT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY (project_id, fingerprint))')
    },
  },
  {
    version: 14,
    up(tx) {
      // Policy drafts are kept apart from the active policy; activation records the reviewer and the reviewed summary.
      tx.run(`CREATE TABLE policy_drafts (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        state TEXT NOT NULL,
        base_version INTEGER NOT NULL,
        document TEXT NOT NULL,
        digest TEXT NOT NULL,
        summary TEXT NOT NULL,
        author TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        decided_by TEXT,
        decided_at INTEGER,
        note TEXT
      )`)
      tx.run('ALTER TABLE policy_history ADD COLUMN reviewed_by TEXT')
      tx.run('ALTER TABLE policy_history ADD COLUMN draft_id TEXT')
      tx.run('ALTER TABLE policy_history ADD COLUMN review_summary TEXT')
    },
  },
  {
    version: 15,
    up(tx) {
      // Review decisions are append only: the snapshot they name is what was approved, and it never changes.
      tx.run(`CREATE TABLE review_records (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        collection_id TEXT NOT NULL,
        decision TEXT NOT NULL,
        snapshot TEXT NOT NULL,
        snapshot_digest TEXT NOT NULL,
        reviewer TEXT NOT NULL,
        note TEXT,
        created_at INTEGER NOT NULL
      )`)
      tx.run('CREATE INDEX review_records_collection ON review_records (project_id, collection_id, created_at)')
      tx.run(`CREATE TRIGGER review_records_immutable BEFORE UPDATE ON review_records
        BEGIN SELECT RAISE(ABORT, 'review records are immutable'); END`)
    },
  },
  {
    version: 16,
    up(tx) {
      // Rotation records say a person acknowledged or completed the rotation of an exposed credential. They hold a state, a
      // short note and a reference, never the credential, and they are append only.
      tx.run(`CREATE TABLE rotation_records (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        collection_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        state TEXT NOT NULL,
        note TEXT,
        reference TEXT,
        recorded_by TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`)
      tx.run('CREATE INDEX rotation_records_workflow ON rotation_records (project_id, workflow_id, created_at)')
      tx.run(`CREATE TRIGGER rotation_records_immutable BEFORE UPDATE ON rotation_records
        BEGIN SELECT RAISE(ABORT, 'rotation records are immutable'); END`)
    },
  },
  {
    version: 17,
    up(tx) {
      // Service tokens for CI: only the SHA-256 digest of the secret is stored, never the secret.
      tx.run(`CREATE TABLE service_tokens (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        scopes TEXT NOT NULL,
        secret_digest TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        revoked_by TEXT,
        last_used_at INTEGER,
        use_count INTEGER NOT NULL DEFAULT 0,
        rotated_from TEXT
      )`)
      tx.run('CREATE INDEX service_tokens_project ON service_tokens (project_id, created_at)')
    },
  },
  {
    version: 18,
    up(tx) {
      // Scan summaries reported by CI. No collection content is stored, only what the ingestion schema allows. A retry with
      // the same idempotency key finds the first row instead of adding one.
      tx.run(`CREATE TABLE ci_scans (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        token_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        body_digest TEXT NOT NULL,
        trust TEXT NOT NULL,
        trust_reason TEXT NOT NULL,
        summary TEXT NOT NULL,
        findings TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        UNIQUE (project_id, idempotency_key)
      )`)
      tx.run('CREATE INDEX ci_scans_project ON ci_scans (project_id, received_at)')
    },
  },
  {
    version: 19,
    up(tx) {
      // The source a project trusts for CI results: the repository, branches and workflow a verified result must come from.
      tx.run(`CREATE TABLE ingest_trust (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        repository TEXT NOT NULL,
        refs TEXT NOT NULL,
        workflow TEXT,
        updated_by TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`)
    },
  },
  {
    version: 20,
    up(tx) {
      // Events waiting to be sent to other systems. A row is added in the same transaction as the change it announces, so a
      // crash leaves both or neither. One event for one destination exists once (the unique key), however often it is queued.
      tx.run(`CREATE TABLE outbox (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        destination TEXT NOT NULL,
        event_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'delivering', 'delivered', 'dead')),
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        lease_until INTEGER,
        last_status INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        delivered_at INTEGER,
        requeues INTEGER NOT NULL DEFAULT 0,
        UNIQUE (project_id, destination, event_id)
      )`)
      tx.run('CREATE INDEX outbox_due ON outbox (state, next_attempt_at)')
      tx.run('CREATE INDEX outbox_project ON outbox (project_id, state, created_at)')
    },
  },
  {
    version: 21,
    up(tx) {
      // Where a project sends events. The signing secrets are not here: they live in the operator's environment, and this table
      // only records which key id signs and when it expires.
      tx.run(`CREATE TABLE integration_destinations (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        paused INTEGER NOT NULL DEFAULT 0,
        active_key_id TEXT,
        key_expires_at INTEGER,
        key_rotated_at INTEGER,
        last_test_at INTEGER,
        last_test_ok INTEGER,
        last_test_note TEXT,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, id)
      )`)
    },
  },
  {
    version: 22,
    up(tx) {
      // The issue a tracker holds for an occurrence. One row per project, tracker, repository and occurrence, so publishing
      // again finds the issue it made. What the tracker says (closed, missing) is kept here and never changes the occurrence.
      tx.run(`CREATE TABLE issue_links (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        repo TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        issue_number INTEGER NOT NULL,
        remote_state TEXT NOT NULL,
        body_digest TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        synced_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, provider, repo, workflow_id)
      )`)
    },
  },
  {
    version: 23,
    up(tx) {
      // What each member chose to be told about, what they were already told (so an unchanged scan says nothing twice), what is
      // held for a digest, and which event types a project forwards to its webhook destinations. None of this is evidence:
      // the audit log is separate and does not read these tables.
      tx.run(`CREATE TABLE notification_preferences (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        actor_id TEXT NOT NULL,
        prefs TEXT NOT NULL,
        last_digest_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, actor_id)
      )`)
      tx.run(`CREATE TABLE notification_ledger (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        actor_id TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        category TEXT NOT NULL,
        summary TEXT NOT NULL,
        notice_at INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('shown', 'held', 'digested')),
        created_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, actor_id, dedupe_key)
      )`)
      tx.run('CREATE INDEX notification_ledger_held ON notification_ledger (project_id, actor_id, state)')
      tx.run(`CREATE TABLE notification_project_settings (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        webhook_types TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`)
    },
  },
]

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version

function wrap(db: DatabaseSync): Tx {
  return {
    run: (sql, ...params) => void db.prepare(sql).run(...params),
    get: <T>(sql: string, ...params: SQLInputValue[]) => db.prepare(sql).get(...params) as T | undefined,
    all: <T>(sql: string, ...params: SQLInputValue[]) => db.prepare(sql).all(...params) as T[],
  }
}

export function openMetadataStore(file: string, migrations: Migration[] = MIGRATIONS): MetadataStore {
  const target = migrations.reduce((highest, migration) => Math.max(highest, migration.version), 0)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(file)
  try {
    const current = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
    if (current > target) {
      throw new SchemaError(
        `The metadata database has schema version ${current}, newer than this PostScope supports (${target}). Update PostScope; nothing was changed.`
      )
    }
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('PRAGMA journal_mode = WAL')
    const tx = wrap(db)
    const run = <T>(work: (tx: Tx) => T): T => {
      db.exec('BEGIN IMMEDIATE')
      try {
        const result = work(tx)
        db.exec('COMMIT')
        return result
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }
    // Each migration and its version bump commit together, so an interrupted upgrade resumes at the same step.
    for (const migration of [...migrations].sort((a, b) => a.version - b.version)) {
      if (migration.version <= current) continue
      run((inner) => {
        migration.up(inner)
        db.exec(`PRAGMA user_version = ${migration.version}`)
      })
    }
    try {
      fs.chmodSync(file, 0o600)
    } catch {
      /* not supported on every platform */
    }
    return {
      file,
      schemaVersion: () => Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
      transaction: run,
      close: () => db.close(),
    }
  } catch (error) {
    db.close()
    throw error
  }
}
