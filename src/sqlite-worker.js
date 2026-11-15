// Runs one read-only SQLite query for the sqlite_query tool, in its own process: node:sqlite is synchronous and has no
// way to interrupt a query, so a runaway join here would freeze the daemon. The parent kills this process on timeout.
// Input on stdin: { file, query, limit }. Output on stdout: { columns, rows, more } or { error }.
// Read-only opening is not enough on its own: ATTACH still reads any other database file on disk, and a pragma with a
// value changes connection settings. The authorizer allows reads only (fail closed: every other action is denied).
import { DatabaseSync, constants as C } from "node:sqlite";

const SCHEMA = "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name";
const CELL = 500;

const cell = (v) => {
  if (v === null || typeof v === "number" || typeof v === "bigint") return typeof v === "bigint" ? v.toString() : v;
  if (v instanceof Uint8Array) return `<blob ${v.length} bytes>`;
  const s = String(v);
  return s.length > CELL ? `${s.slice(0, CELL)}…(${s.length} chars)` : s;
};

function run({ file, query, limit }) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (query) {
      if (typeof db.setAuthorizer !== "function") return { error: "this Node version cannot restrict SQLite to reads (no setAuthorizer); custom queries are refused" };
      const allowed = new Set([C.SQLITE_SELECT, C.SQLITE_READ, C.SQLITE_FUNCTION, C.SQLITE_RECURSIVE]);
      // A pragma without a value reads; these few take an argument (a table or index name) and still only read.
      const readPragmas = new Set(["table_info", "table_xinfo", "index_list", "index_info", "index_xinfo", "foreign_key_list", "foreign_key_check", "integrity_check", "quick_check"]);
      db.setAuthorizer((action, arg1, arg2) => (allowed.has(action) || (action === C.SQLITE_PRAGMA && (arg2 === null || readPragmas.has(String(arg1).toLowerCase()))) ? C.SQLITE_OK : C.SQLITE_DENY));
    }
    const stmt = db.prepare(query || SCHEMA);
    const rows = [];
    let more = false;
    for (const r of stmt.iterate()) {
      if (rows.length >= limit) { more = true; break; }
      rows.push(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, cell(v)])));
    }
    return { columns: stmt.columns().map((c) => c.name), rows, more };
  } finally { db.close(); }
}

let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  let out;
  try { out = run(JSON.parse(input)); } catch (e) { out = { error: String(e.message || e) }; }
  process.stdout.write(JSON.stringify(out));
});
