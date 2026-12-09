import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const migrationRoot = path.join(process.cwd(), "supabase", "migrations");
const sqlFiles = [];

function collect(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) collect(fullPath);
    else if (entry.isFile() && entry.name.endsWith(".sql")) sqlFiles.push(fullPath);
  }
}

collect(migrationRoot);
const seen = new Map();
for (const file of sqlFiles) {
  const match = path.basename(file).match(/^(\d{14})_.+\.sql$/);
  assert.ok(match, `migration filename must begin with a 14-digit version: ${file}`);
  const version = match[1];
  const relative = path.relative(process.cwd(), file).replaceAll(path.sep, "/");
  const existing = seen.get(version) ?? [];
  existing.push(relative);
  seen.set(version, existing);
}

const duplicates = [...seen.entries()].filter(([, files]) => files.length > 1);
assert.deepEqual(duplicates, [], `migration versions must be unique: ${JSON.stringify(duplicates)}`);
console.log(`migration version contract: PASS (${sqlFiles.length} unique migrations)`);
