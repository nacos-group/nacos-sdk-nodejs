/*
 * Copyright 1999-2026 Alibaba Group Holding Ltd.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

'use strict';

const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const prettier = require('prettier');

const root = path.resolve(__dirname, '..');

function git(args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

async function main() {
  const base = process.env.FORMAT_BASE || git(['merge-base', 'HEAD', 'origin/master']);
  const paths = new Set([
    ...git(['diff', '--name-only', '--diff-filter=ACMR', '-z', base, 'HEAD']).split('\0'),
    ...git(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']).split('\0'),
    ...git(['diff', '--name-only', '--diff-filter=ACMR', '-z']).split('\0'),
    ...git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0'),
  ]);
  const files = [];
  for (const file of paths) {
    if (!file || !fs.existsSync(path.join(root, file))) {
      continue;
    }
    const info = await prettier.getFileInfo(path.join(root, file), {
      ignorePath: path.join(root, '.prettierignore'),
    });
    if (!info.ignored && info.inferredParser) {
      files.push(file);
    }
  }
  if (files.length === 0) {
    process.stdout.write('No changed files need formatting.\n');
    return;
  }
  process.stdout.write(`Checking ${files.length} changed files against ${base}.\n`);
  const result = spawnSync(
    process.execPath,
    [
      require.resolve('prettier/bin/prettier.cjs'),
      process.argv.includes('--write') ? '--write' : '--check',
      '--',
      ...files,
    ],
    { cwd: root, stdio: 'inherit' },
  );
  if (result.error) {
    throw result.error;
  }
  process.exitCode = result.status === null ? 1 : result.status;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
