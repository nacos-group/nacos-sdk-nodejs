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

import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

const root = process.cwd();

function checkProbe(content: string) {
  const name = `.format-probe-${randomUUID()}.js`;
  const file = path.join(root, name);
  fs.writeFileSync(file, content);
  try {
    return {
      name,
      result: spawnSync(process.execPath, ['scripts/format.js'], {
        cwd: root,
        env: { ...process.env, FORCE_COLOR: undefined, NO_COLOR: '1', FORMAT_BASE: 'HEAD' },
        encoding: 'utf8',
        timeout: 20000,
      }),
    };
  } finally {
    fs.unlinkSync(file);
  }
}

describe('incremental format gate', () => {
  it('PKG-04: rejects an unformatted new file without including unchanged legacy files', () => {
    const { name, result } = checkProbe('const value={a:1};\n');
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.ok(result.stderr.includes(`[warn] ${name}`), result.stderr);
    assert.ok(!result.stderr.includes('[warn] example/config.js'), result.stderr);
    assert.ok(!result.stderr.includes('[warn] test-issue-68.ts'), result.stderr);
  });

  it('PKG-04: includes staged files even when unstaged changes cancel the HEAD diff', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'nacos-format-index-'));
    const git = (args: string[]): string => {
      const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 10000 });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      return result.stdout.trim();
    };
    try {
      git(['clone', '--shared', '--no-checkout', root, '.']);
      git(['read-tree', 'HEAD']);
      const name = 'test-issue-68.ts';
      const original = fs.readFileSync(path.join(root, name), 'utf8');
      fs.writeFileSync(path.join(cwd, name), `${original}\n`);
      git(['add', '--', name]);
      fs.writeFileSync(path.join(cwd, name), original);
      assert.equal(git(['diff', '--name-only', 'HEAD', '--', name]), '');
      assert.equal(git(['diff', '--cached', '--name-only', '--', name]), name);
      fs.mkdirSync(path.join(cwd, 'scripts'));
      fs.copyFileSync(path.join(root, 'scripts/format.js'), path.join(cwd, 'scripts/format.js'));
      for (const config of ['.prettierrc.json', '.prettierignore']) {
        fs.copyFileSync(path.join(root, config), path.join(cwd, config));
      }
      const result = spawnSync(process.execPath, ['scripts/format.js'], {
        cwd,
        env: {
          ...process.env,
          FORCE_COLOR: undefined,
          NO_COLOR: '1',
          FORMAT_BASE: 'HEAD',
          NODE_PATH: path.join(root, 'node_modules'),
        },
        encoding: 'utf8',
        timeout: 20000,
      });
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      assert.ok(result.stderr.includes(`[warn] ${name}`), result.stderr);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('PKG-04: accepts a formatted new file when the changed file set is clean', () => {
    const { result } = checkProbe('const value = 1;\n');
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  });
});
