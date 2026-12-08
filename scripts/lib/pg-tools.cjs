// Where the PostgreSQL command-line tools are, and a connection made for them.
// PG_BIN in .env wins; otherwise the newest C:\Program Files\PostgreSQL\<n>\bin.
const fs = require('fs')
const path = require('path')

function pgBin() {
  if (process.env.PG_BIN && fs.existsSync(path.join(process.env.PG_BIN, exe('pg_dump')))) return process.env.PG_BIN
  const root = 'C:\\Program Files\\PostgreSQL'
  const found = fs.existsSync(root) ? fs.readdirSync(root).filter((v) => fs.existsSync(path.join(root, v, 'bin', exe('pg_dump'))))
    .sort((a, b) => Number(b) - Number(a)) : []
  if (!found.length) throw new Error('pg_dump not found: install the PostgreSQL command-line tools, or set PG_BIN in .env')
  return path.join(root, found[0], 'bin')
}
const exe = (name) => (process.platform === 'win32' ? `${name}.exe` : name)
const tool = (name) => path.join(pgBin(), exe(name))

// pg_dump and pg_restore need a DIRECT connection: Neon's "-pooler" endpoint
// runs in transaction mode, which they do not support. The password travels in
// PGPASSWORD (never on the command line, never printed).
function directConnection(url) {
  const u = new URL(url)
  u.hostname = u.hostname.replace('-pooler.', '.')
  const password = decodeURIComponent(u.password)
  u.password = ''
  return { dsn: u.toString(), env: { ...process.env, PGPASSWORD: password } }
}

module.exports = { pgBin, tool, directConnection }
