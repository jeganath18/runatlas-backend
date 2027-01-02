'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { verify } = require('./backups')

// Daily backups are closed, standalone snapshots created by VACUUM INTO.
function stageSnapshot(snapshot, parent) {
  const directory = fs.mkdtempSync(path.join(path.resolve(parent), 'atlas-restore-'))
  const database = path.join(directory, 'cloud.sqlite')
  try {
    fs.copyFileSync(snapshot, database, fs.constants.COPYFILE_EXCL)
    fs.chmodSync(database, 0o600)
    return { database, ...verify(database) }
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true })
    throw error
  }
}

if (require.main === module) {
  const args = process.argv.slice(2)
  if (args.length !== 2) {
    console.error('Usage: node cloud/restore-drill.js SNAPSHOT EXISTING_STAGING_DIRECTORY')
    process.exitCode = 2
  } else {
    try {
      console.log(JSON.stringify(stageSnapshot(...args)))
    } catch (error) {
      console.error('Restore drill failed:', error.message)
      process.exitCode = 1
    }
  }
}

module.exports = { stageSnapshot }
