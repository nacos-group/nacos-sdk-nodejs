#!/bin/bash
set -euo pipefail

node - "$@" <<'NODE'
'use strict';

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

try {
  if (process.argv.length !== 3 || process.argv[2] !== 'v2') {
    throw new Error('Usage: bash scripts/tag.sh v2; 2.x releases must not overwrite latest.');
  }
  const packages = ['nacos', 'nacos-naming', 'nacos-config'].map((name) => {
    const manifest = JSON.parse(fs.readFileSync(`packages/${name}/package.json`, 'utf8'));
    if (
      manifest.name !== name ||
      typeof manifest.version !== 'string' ||
      !/^2\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(manifest.version)
    ) {
      throw new Error(`packages/${name} must be the matching legacy package with a stable 2.x version.`);
    }
    return manifest;
  });
  for (const { name, version } of packages) {
    const result = spawnSync('npm', ['dist-tag', 'add', `${name}@${version}`, 'v2'], {
      stdio: 'inherit',
    });
    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0) {
      process.exitCode = result.status === null ? 1 : result.status;
      break;
    }
  }
} catch (error) {
  console.error(`Legacy release tags: ${error.message}`);
  process.exitCode = 1;
}
NODE
