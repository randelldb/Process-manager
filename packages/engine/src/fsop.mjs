// File operations for the agent's file tools. Runs inside the sandbox, as the run's user, with
// the run workspace as working directory. Usage: node fsop.mjs '<json>'; prints JSON.
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const req = JSON.parse(process.argv[2]);
const out = (value) => process.stdout.write(JSON.stringify(value));

try {
  if (req.op === 'read') {
    const st = statSync(req.path);
    if (st.isDirectory()) throw new Error(`${req.path} is a directory`);
    const buf = readFileSync(req.path);
    out({
      content: buf.subarray(0, req.maxBytes).toString('utf8'),
      size: st.size,
      truncated: buf.length > req.maxBytes,
    });
  } else if (req.op === 'write') {
    mkdirSync(dirname(req.path), { recursive: true });
    const content = readFileSync(0, 'utf8');
    writeFileSync(req.path, content);
    out({ bytes: Buffer.byteLength(content) });
  } else if (req.op === 'list') {
    const entries = [];
    const walk = (dir, depth) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name === '.tmp') continue;
        const rel = join(dir, e.name);
        if (entries.length >= req.limit) return;
        if (e.isDirectory()) {
          entries.push({ path: `${rel}/`, type: 'dir' });
          if (depth > 1) walk(rel, depth - 1);
        } else {
          entries.push({
            path: rel,
            type: e.isFile() ? 'file' : 'other',
            size: e.isFile() ? statSync(rel).size : undefined,
          });
        }
      }
    };
    walk(req.path, req.depth);
    out({ entries, truncated: entries.length >= req.limit });
  } else {
    throw new Error(`unknown op ${req.op}`);
  }
} catch (err) {
  out({ error: err.code === 'ENOENT' ? `No such file or directory: ${req.path}` : err.message });
}
