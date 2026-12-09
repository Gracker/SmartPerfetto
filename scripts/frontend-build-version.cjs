// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

function stableVersionFromIndex(indexHtml) {
  const match = /data-perfetto_version='([^']+)'/.exec(indexHtml);
  try {
    const version = match && JSON.parse(match[1]).stable;
    return typeof version === 'string' && /^v[0-9A-Za-z._-]+$/.test(version) ? version : null;
  } catch {
    return null;
  }
}

module.exports = {stableVersionFromIndex};

if (require.main === module) {
  const version = stableVersionFromIndex(require('node:fs').readFileSync(process.argv[2], 'utf8'));
  if (!version) throw new Error('index.html does not declare a valid stable Perfetto version');
  console.log(version);
}
