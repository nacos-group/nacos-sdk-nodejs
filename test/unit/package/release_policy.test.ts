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
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const root = process.cwd();
const workflow = fs.readFileSync(path.join(root, '.github/workflows/publish.yml'), 'utf8');
const bridges = ['nacos', 'nacos-naming', 'nacos-config'];
const bashAvailable = spawnSync('bash', ['--version'], { timeout: 5000 }).status === 0;

type ReleaseCase = {
  version: unknown;
  event?: string;
  ref?: string;
  refName?: string;
  requestedTag?: string;
  bridgeVersions?: string[];
};

// Execute the checked-in shell, not a second implementation of the release classifier.
function workflowStep(name: string): string {
  const step = workflow.split('      - name: ').find((block) => block.startsWith(`${name}\n`));
  assert.ok(step, `Missing workflow step: ${name}`);
  return step.split('\n      - ')[0];
}

function executeRelease(input: ReleaseCase, mode: 'workflow' | 'cli') {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'nacos-release-policy-'));
  const outputFile = path.join(cwd, 'github-output');
  const contexts: Record<string, string> = {
    'github.event_name': input.event ?? 'workflow_dispatch',
    'github.ref': input.ref ?? 'refs/heads/chore/3x-toolchain-client-package',
    'github.ref_name': input.refName ?? 'chore/3x-toolchain-client-package',
    'inputs.dist-tag': input.requestedTag ?? '',
  };
  const interpolate = (text: string) =>
    text.replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_expression, key: string) => {
      assert.ok(key in contexts, `Unexpected workflow context: ${key}`);
      return contexts[key];
    });

  try {
    for (const [index, name] of ['client', ...bridges].entries()) {
      const dir = path.join(cwd, 'packages', name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({
          version:
            index === 0 ? input.version : (input.bridgeVersions?.[index - 1] ?? input.version),
        }),
      );
    }
    const script = path.join(root, 'scripts/release.js');
    if (fs.existsSync(script)) {
      fs.mkdirSync(path.join(cwd, 'scripts'));
      fs.copyFileSync(script, path.join(cwd, 'scripts/release.js'));
    }

    if (mode === 'cli') {
      const child = spawnSync(process.execPath, [script], {
        cwd,
        env: {
          ...process.env,
          NODE_USE_ENV_PROXY: '0',
          GITHUB_OUTPUT: outputFile,
          RELEASE_EVENT: contexts['github.event_name'],
          RELEASE_REF: contexts['github.ref'],
          RELEASE_REF_NAME: contexts['github.ref_name'],
          RELEASE_TAG: contexts['inputs.dist-tag'],
        },
        encoding: 'utf8',
        timeout: 5000,
      });
      assert.ifError(child.error);
      return {
        status: child.status,
        stdout: child.stdout,
        stderr: child.stderr,
        output: fs.existsSync(outputFile) ? fs.readFileSync(outputFile, 'utf8') : '',
        injected: fs.existsSync(path.join(cwd, 'release-injected')),
      };
    }

    const steps = [workflowStep('Resolve dist-tag')];
    let result = { status: 0 as number | null, stdout: '', stderr: '' };
    for (const step of steps) {
      const run = step.match(/ {8}run: \|\n((?: {10}[^\n]*\n?)+)/);
      assert.ok(run, 'Missing shell block');
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_USE_ENV_PROXY: '0',
        GITHUB_OUTPUT: outputFile,
      };
      for (const match of step.matchAll(/^ {10}([A-Z_]+): (.*)$/gm)) {
        env[match[1]] = interpolate(match[2]);
      }
      const child = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', interpolate(run[1])], {
        cwd,
        env,
        encoding: 'utf8',
        timeout: 5000,
      });
      assert.ifError(child.error);
      result = { status: child.status, stdout: child.stdout, stderr: child.stderr };
      if (result.status !== 0) {
        break;
      }
    }
    return {
      ...result,
      output: fs.existsSync(outputFile) ? fs.readFileSync(outputFile, 'utf8') : '',
      injected: fs.existsSync(path.join(cwd, 'release-injected')),
    };
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

for (const mode of ['workflow', 'cli'] as const) {
  const suite = mode === 'workflow' && !bashAvailable ? describe.skip : describe;
  suite(`PKG: release policy through the actual ${mode}`, () => {
    const runRelease = (input: ReleaseCase) => executeRelease(input, mode);

    for (const version of ['3.0.0-beta.0', '3.0.0-beta.1', '3.1.2-beta.11']) {
      it(`publishes ${version} only on next despite rc bridge versions`, () => {
        const result = runRelease({
          version,
          event: 'push',
          ref: `refs/tags/v${version}`,
          refName: `v${version}`,
          bridgeVersions: bridges.map(() => '3.0.0-rc.1'),
        });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.output, 'tag=next\npublishBridges=false\n');
      });
    }

    for (const [version, tag] of [
      ['3.0.0-rc.1', 'rc'],
      ['3.2.0', 'latest'],
    ]) {
      it(`publishes ${version} and matching bridges on ${tag}`, () => {
        const result = runRelease({ version, requestedTag: tag });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.output, `tag=${tag}\npublishBridges=true\n`);
      });

      for (const [index, name] of bridges.entries()) {
        it(`rejects ${version} when the ${name} bridge version differs`, () => {
          const bridgeVersions = bridges.map(() => version);
          bridgeVersions[index] = '3.0.0-beta.0';
          const result = runRelease({ version, requestedTag: tag, bridgeVersions });
          assert.equal(result.status, 1, result.stderr);
          assert.match(result.stderr, new RegExp(name));
          assert.equal(result.output, '');
        });
      }
    }

    for (const [version, tags] of [
      ['3.0.0-beta.1', ['beta', 'rc', 'latest']],
      ['3.0.0-rc.1', ['beta', 'next', 'latest']],
      ['3.0.0', ['beta', 'next', 'rc']],
    ] as const) {
      for (const requestedTag of tags) {
        it(`rejects manual ${requestedTag} for ${version}`, () => {
          const result = runRelease({ version, requestedTag });
          assert.equal(result.status, 1, result.stderr);
          assert.match(result.stderr, /dist-tag/);
          assert.equal(result.output, '');
        });
      }
    }

    for (const version of [
      '2.6.3',
      '4.0.0',
      '3.0.0-alpha.1',
      '3.0.0-beta',
      '3.0.0-rc',
      '3.0.0-beta.01',
      '3.01.0',
      '3.0.01',
      '3.0',
      'v3.0.0',
      '3.0.0-beta.1.extra',
      '3.0.0+build.1',
      '3.0.0\n',
      '',
      null,
      3,
    ]) {
      it(`rejects unsupported or malformed client version ${JSON.stringify(version)}`, () => {
        const result = runRelease({ version, requestedTag: 'latest' });
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /version/);
        assert.equal(result.output, '');
      });
    }

    for (const event of ['push', 'workflow_dispatch']) {
      it(`rejects a mismatched git tag during ${event}`, () => {
        const result = runRelease({
          version: '3.0.0-beta.1',
          event,
          requestedTag: event === 'workflow_dispatch' ? 'next' : '',
          ref: 'refs/tags/v3.0.0-beta.2',
          refName: 'v3.0.0-beta.2',
        });
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /does not match/);
        assert.equal(result.output, '');
      });
    }

    it('does not execute shell syntax from a git ref', () => {
      const refName = 'v3.0.0-beta.1$(touch release-injected)';
      const result = runRelease({
        version: '3.0.0-beta.1',
        event: 'push',
        ref: `refs/tags/${refName}`,
        refName,
      });
      assert.equal(result.injected, false);
      assert.equal(result.status, 1);
      assert.equal(result.output, '');
    });

    it('accepts a manual beta release only on next', () => {
      const result = runRelease({
        version: '3.0.0-beta.1',
        requestedTag: 'next',
        bridgeVersions: bridges.map(() => '3.0.0-rc.1'),
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.output, 'tag=next\npublishBridges=false\n');
      assert.equal(result.stdout, result.output);
    });

    for (const [version, tag] of [
      ['3.0.0-rc.1', 'rc'],
      ['3.0.0', 'latest'],
    ]) {
      it(`derives ${tag} from the exact pushed ${version} version`, () => {
        const result = runRelease({
          version,
          event: 'push',
          ref: `refs/tags/v${version}`,
          refName: `v${version}`,
        });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.output, `tag=${tag}\npublishBridges=true\n`);
        assert.equal(result.stdout, result.output);
      });
    }

    for (const refName of ['v2.6.3', '3.0.0-beta.1', 'v3.0.0-alpha.1']) {
      it(`rejects the unsupported or mismatched git tag ${refName}`, () => {
        const result = runRelease({
          version: '3.0.0-beta.1',
          event: 'push',
          ref: `refs/tags/${refName}`,
          refName,
        });
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /does not match/);
        assert.equal(result.output, '');
      });
    }

    it('rejects a branch push instead of a release tag', () => {
      const result = runRelease({ version: '3.0.0', event: 'push' });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /tag ref/);
      assert.equal(result.output, '');
    });

    for (const requestedTag of ['', 'next$(touch release-injected)', 'next\npublishBridges=true']) {
      it(`rejects a missing or unsafe manual choice ${JSON.stringify(requestedTag)}`, () => {
        const result = runRelease({ version: '3.0.0-beta.1', requestedTag });
        assert.equal(result.injected, false);
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /dist-tag/);
        assert.equal(result.output, '');
        assert.equal(result.stdout, '');
      });
    }
  });
}

describe('PKG: publish workflow wiring and public manifest', () => {
  it('offers only the supported manual channels', () => {
    assert.match(workflow, /options: \[\s*next, rc, latest\s*\]/);
  });

  it('passes all workflow contexts through env rather than shell interpolation', () => {
    for (const name of [
      'Resolve dist-tag',
      'Publish @nacos-group/client',
      'Publish bridges (rc and later)',
    ]) {
      const step = workflowStep(name);
      const run = step.match(/ {8}run: (?:\|\n((?: {10}[^\n]*\n?)+)|([^\n]+))/);
      assert.ok(run);
      assert.doesNotMatch(run[1] ?? run[2], /\$\{\{/);
    }
    const resolve = workflowStep('Resolve dist-tag');
    assert.match(resolve, /RELEASE_EVENT: \$\{\{ github.event_name \}\}/);
    assert.match(resolve, /RELEASE_REF: \$\{\{ github.ref \}\}/);
    assert.match(resolve, /RELEASE_REF_NAME: \$\{\{ github.ref_name \}\}/);
    assert.match(resolve, /RELEASE_TAG: \$\{\{ inputs.dist-tag \}\}/);
  });

  it('runs the true CLI against the unchanged checkout without GITHUB_OUTPUT', () => {
    const { version } = JSON.parse(
      fs.readFileSync(path.join(root, 'packages/client/package.json'), 'utf8'),
    );
    const tag = version.includes('-beta.') ? 'next' : version.includes('-rc.') ? 'rc' : 'latest';
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_USE_ENV_PROXY: '0',
      RELEASE_EVENT: 'workflow_dispatch',
      RELEASE_REF: 'refs/heads/chore/3x-toolchain-client-package',
      RELEASE_REF_NAME: 'chore/3x-toolchain-client-package',
      RELEASE_TAG: tag,
    };
    delete env.GITHUB_OUTPUT;
    const result = spawnSync(process.execPath, [path.join(root, 'scripts/release.js')], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `tag=${tag}\npublishBridges=${tag !== 'next'}\n`);
    assert.equal(result.stderr, '');
  });

  for (const name of ['Publish @nacos-group/client', 'Publish bridges (rc and later)']) {
    for (const dryRun of ['true', 'false', '']) {
      (bashAvailable ? it : it.skip)(
        `executes ${name} with dry-run=${JSON.stringify(dryRun)} offline`,
        () => {
          const contexts: Record<string, string> = {
            'steps.release.outputs.tag': 'rc',
            'inputs.dry-run': dryRun,
            'secrets.NPM_TOKEN': 'offline-test-token',
          };
          const interpolate = (text: string) =>
            text.replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_expression, key: string) => {
              assert.ok(key in contexts, `Unexpected workflow context: ${key}`);
              return contexts[key];
            });
          const step = workflowStep(name);
          const run = step.match(/ {8}run: \|\n((?: {10}[^\n]*\n?)+)/);
          assert.ok(run);
          const env: NodeJS.ProcessEnv = { ...process.env, NODE_USE_ENV_PROXY: '0' };
          for (const match of step.matchAll(/^ {10}([A-Z_]+): (.*)$/gm)) {
            env[match[1]] = interpolate(match[2]);
          }
          // Replace only the external publishing command, preserving the real argument assembly.
          const shim = `pnpm() { node -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@"; }`;
          const result = spawnSync(
            'bash',
            ['-e', '-o', 'pipefail', '-c', `${shim}\n${interpolate(run[1])}`],
            {
              cwd: root,
              env,
              encoding: 'utf8',
              timeout: 5000,
            },
          );
          assert.ifError(result.error);
          assert.equal(result.status, 0, result.stderr);
          const filters = name.includes('bridges')
            ? ['-r', '--filter', 'nacos', '--filter', 'nacos-naming', '--filter', 'nacos-config']
            : ['--filter', '@nacos-group/client'];
          assert.deepEqual(JSON.parse(result.stdout), [
            ...filters,
            'publish',
            '--tag',
            'rc',
            '--no-git-checks',
            '--provenance',
            ...(dryRun === 'true' ? ['--dry-run'] : []),
          ]);
        },
      );
    }
  }

  it('keeps manual publishing dry-run by default', () => {
    assert.match(workflow, /dry-run:[\s\S]*?type: boolean\n {8}default: true/);
  });

  it('gates bridges using the version-derived policy output', () => {
    assert.match(
      workflowStep('Publish bridges (rc and later)'),
      /if: steps\.release\.outputs\.publishBridges == 'true'/,
    );
  });

  it('makes the scoped client root manifest explicitly public for provenance publishing', () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(root, 'packages/client/package.json'), 'utf8'),
    );
    assert.equal(manifest.exports['./package.json'], './package.json');
    assert.equal(manifest.publishConfig?.access, 'public');
  });
});

describe('PKG: independent type checking', () => {
  it('rejects type errors in source, unit, contract and both integration suites', function () {
    this.timeout(60000);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.equal(
      typeof manifest.scripts.typecheck,
      'string',
      'Missing independent typecheck script',
    );
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'nacos-typecheck-'));
    const files = [
      'packages/client/src/probe.ts',
      'test/unit/probe.test.ts',
      'test/contract/probe.test.ts',
      'test/integration/grpc/probe.test.ts',
      'test/integration/http/probe.test.ts',
    ];
    const valid = 'export const value: number = 1;\n';
    try {
      fs.writeFileSync(
        path.join(cwd, 'package.json'),
        JSON.stringify({ scripts: { typecheck: manifest.scripts.typecheck } }),
      );
      for (const name of ['tsconfig.json', 'tsconfig.base.json']) {
        fs.copyFileSync(path.join(root, name), path.join(cwd, name));
      }
      fs.symlinkSync(path.join(root, 'node_modules'), path.join(cwd, 'node_modules'), 'junction');
      for (const file of files) {
        fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
        fs.writeFileSync(path.join(cwd, file), valid);
      }
      const run = () => {
        const result = spawnSync(manifest.scripts.typecheck, {
          cwd,
          shell: true,
          env: {
            ...process.env,
            PATH: [path.join(root, 'node_modules/.bin'), process.env.PATH].join(path.delimiter),
          },
          encoding: 'utf8',
          timeout: 10000,
        });
        assert.ifError(result.error);
        return result;
      };
      const baseline = run();
      assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
      const invalid = [
        { source: "export const value: number = 'not-a-number';\n", diagnostic: /TS2322/ },
        { source: 'export function value(content) { return content; }\n', diagnostic: /TS7006/ },
        {
          source:
            'export function value(content: string | null) { return content.toUpperCase(); }\n',
          diagnostic: /TS18047/,
        },
      ];
      for (const file of files) {
        for (const fixture of invalid) {
          fs.writeFileSync(path.join(cwd, file), fixture.source);
          const result = run();
          assert.notEqual(result.status, 0, `Type error was ignored in ${file}`);
          assert.match(result.stdout + result.stderr, fixture.diagnostic);
          fs.writeFileSync(path.join(cwd, file), valid);
        }
      }
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});

function executeLegacyTag(args: string[], versions: string[], manifestNames?: string[]) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'nacos-v2-tag-'));
  const names = bridges;
  const callsFile = path.join(cwd, 'npm-calls');
  try {
    for (const [index, name] of names.entries()) {
      const dir = path.join(cwd, 'packages', name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: manifestNames?.[index] ?? name, version: versions[index] }),
      );
    }
    const bin = path.join(cwd, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, 'npm'),
      `#!/usr/bin/env node\nrequire('node:fs').appendFileSync(process.env.NACOS_TAG_CALLS, JSON.stringify(process.argv.slice(2)) + '\\n');\n`,
      { mode: 0o755 },
    );
    const result = spawnSync('bash', [path.join(root, 'scripts/tag.sh'), ...args], {
      cwd,
      env: {
        ...process.env,
        NODE_USE_ENV_PROXY: '0',
        PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
        NACOS_TAG_CALLS: callsFile,
      },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.ifError(result.error);
    return {
      ...result,
      calls: fs.existsSync(callsFile)
        ? fs
            .readFileSync(callsFile, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
        : [],
    };
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

(bashAvailable ? describe : describe.skip)('PKG: isolated v2 maintenance tags', () => {
  const versions = ['2.6.3', '2.6.4', '2.6.5'];

  it('assigns only v2 to the three published legacy packages without requiring nacos-common', () => {
    const result = executeLegacyTag(['v2'], versions);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      result.calls.sort(),
      bridges.map((name, index) => ['dist-tag', 'add', `${name}@${versions[index]}`, 'v2']).sort(),
    );
  });

  for (const tag of ['latest', 'next', 'rc', 'v2$(touch injected)']) {
    it(`rejects the non-maintenance tag ${JSON.stringify(tag)} before any registry command`, () => {
      const result = executeLegacyTag([tag], versions);
      assert.notEqual(result.status, 0);
      assert.deepEqual(result.calls, []);
    });
  }

  for (const [index, name] of bridges.entries()) {
    it(`preflights every package and rejects 3.x ${name} without partial tag writes`, () => {
      const invalid = [...versions];
      invalid[index] = '3.0.0';
      const result = executeLegacyTag(['v2'], invalid);
      assert.notEqual(result.status, 0);
      assert.deepEqual(result.calls, []);
    });
  }

  it('rejects missing or extra tag arguments without registry commands', () => {
    for (const args of [[], ['v2', 'latest']]) {
      const result = executeLegacyTag(args, versions);
      assert.notEqual(result.status, 0);
      assert.deepEqual(result.calls, []);
    }
  });

  it('rejects malformed maintenance versions before any registry command', () => {
    const result = executeLegacyTag(['v2'], ['2.6.03', ...versions.slice(1)]);
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.calls, []);
  });

  it('rejects a renamed package instead of tagging an unintended npm package', () => {
    const result = executeLegacyTag(['v2'], versions, ['@nacos-group/client', ...bridges.slice(1)]);
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.calls, []);
  });
});
