// Durable memory denials must never reach a developer's user-data directory.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smartperfetto-jest-memory-'));
const original = process.env.SMARTPERFETTO_BACKEND_DATA_DIR;
process.env.SMARTPERFETTO_BACKEND_DATA_DIR = path.join(root, 'data');
afterAll(() => {
  if (original === undefined) delete process.env.SMARTPERFETTO_BACKEND_DATA_DIR;
  else process.env.SMARTPERFETTO_BACKEND_DATA_DIR = original;
  fs.rmSync(root, {recursive: true, force: true});
});
