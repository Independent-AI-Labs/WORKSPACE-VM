// Saves new elapsed times from the todo timer. OpenCode has no request that updates todos, so
// the router writes them into the database and then announces the new list to its clients.
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const LOCK_WAIT_MS = 5_000
const SET_TIME = readSql('oc_todo_set_time.sql')
const LIST = readSql('oc_todo_list.sql')
const TIMER = /^\s*\u23f3[^\u22c4\n]*\u22c4\s*/

function readSql(name) {
  return readFileSync(new URL(`../sql/${name}`, import.meta.url), 'utf8')
}

/** The same place where OpenCode keeps the database named by OPENCODE_DB. */
export function databaseFile(db, env = process.env) {
  if (path.isAbsolute(db)) return db
  const data = env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share')
  return path.join(data, 'opencode', db)
}

function task(content) {
  return content.replace(TIMER, '').trim().replace(/\.$/, '').trimEnd()
}

/** Only the time may change, so a caller can never rewrite the task itself. */
function isTimeChange(change) {
  const { position, before, after } = change ?? {}
  if (!Number.isInteger(position) || typeof before !== 'string' || typeof after !== 'string') return false
  return TIMER.test(after) && task(before) === task(after)
}

export function readChanges(body) {
  const { changes } = JSON.parse(body.toString('utf8'))
  if (!Array.isArray(changes) || !changes.every(isTimeChange)) {
    throw new Error('changes must be a list of { position, before, after } that differ only in the time')
  }
  return changes
}

/**
 * Updates each row only while it still has the content that the timer read. An agent that
 * wrote a newer list in the meantime therefore always wins.
 */
export async function saveTimes(file, sessionID, changes) {
  if (!existsSync(file)) throw new Error(`database not found: ${file}`)
  const { DatabaseSync } = await import('node:sqlite')
  const database = new DatabaseSync(file)
  try {
    database.exec(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}`)
    const update = database.prepare(SET_TIME)
    let saved = 0
    database.exec('BEGIN IMMEDIATE')
    try {
      for (const { position, before, after } of changes) {
        saved += Number(update.run(after, Date.now(), sessionID, position, before).changes)
      }
      database.exec('COMMIT')
    } catch (error) {
      database.exec('ROLLBACK')
      throw error
    }
    return { saved, todos: database.prepare(LIST).all(sessionID) }
  } finally {
    database.close()
  }
}
