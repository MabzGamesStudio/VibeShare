// Release/CI and repository-cleanup contracts. These checks are string-based (no shell
// execution) so they behave the same on the Windows, macOS and Linux CI matrix.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const read = (relative: string): string => readFileSync(resolve(root, relative), 'utf8');
const packageJson = JSON.parse(read('package.json')) as { scripts: Record<string, string> };

describe('test reliability in CI', () => {
  it('caps matrix jobs and gives the test runner a force-exit and per-test timeout', () => {
    const ci = read('.github/workflows/ci.yml');
    assert.match(ci, /timeout-minutes:\s*30/);
    assert.match(ci, /run:\s*npm test/);
    const test = packageJson.scripts.test;
    assert.match(test, /--test-force-exit/);
    assert.match(test, /--test-timeout=180000/);
    assert.match(test, /tsx --test/);
  });
});

describe('release workflow', () => {
  const release = read('.github/workflows/release.yml');

  it('supports tags and manual dispatch with an optional tag input', () => {
    assert.match(release, /tags: \['v\*'\]/);
    assert.match(release, /workflow_dispatch:/);
    assert.match(release, /inputs:[\s\S]*?tag:[\s\S]*?required: false/);
    // Input -> pushed tag ref -> v<package.json version>.
    assert.match(release, /tag="\$\{INPUT_TAG:-\}"/);
    assert.match(release, /\$EVENT_NAME" = "push/);
    assert.match(release, /tag="v\$\(node -p "require\('\.\/package\.json'\)\.version"\)"/);
    assert.match(release, /echo "tag=\$tag" >> "\$GITHUB_OUTPUT"/);
  });

  it('names the release tag/commit explicitly so action-gh-release works without a tag ref', () => {
    assert.match(release, /softprops\/action-gh-release@v2/);
    assert.match(release, /tag_name: \$\{\{ needs\.tag\.outputs\.tag \}\}/);
    assert.match(release, /target_commitish: \$\{\{ github\.sha \}\}/);
    assert.match(release, /needs: \[tag, binaries, desktop, docker\]/);
  });

  it('tags Docker with the effective tag, the semver tag on tag pushes, and latest', () => {
    assert.match(release, /type=semver,pattern=\{\{version\}\}/);
    assert.match(release, /type=raw,value=\$\{\{ needs\.tag\.outputs\.tag \}\}/);
    assert.match(release, /type=raw,value=latest/);
    assert.match(release, /needs: \[tag\]/);
  });

  it('bounds job time so a stuck release does not run for hours', () => {
    assert.match(release, /timeout-minutes:\s*45/);
    assert.match(release, /timeout-minutes:\s*15/);
  });
});

describe('native iOS build removed', () => {
  it('has no iOS workflow, mobile project, out artifact or Xcode build docs', () => {
    assert.equal(existsSync(resolve(root, '.github/workflows/ios.yml')), false);
    assert.equal(existsSync(resolve(root, 'mobile')), false);
    assert.equal(existsSync(resolve(root, 'out')), false);
    assert.equal(existsSync(resolve(root, 'docs/IOS_VVSH.md')), false);
    assert.deepEqual(readdirSync(resolve(root, '.github/workflows')).sort(), ['ci.yml', 'release.yml', 'web.yml']);
  });

  it('does not carry mobile build ignores or links', () => {
    assert.doesNotMatch(read('.dockerignore'), /(^|\n)mobile(\n|$)/);
    assert.doesNotMatch(read('.gitignore'), /(^|\n)mobile(\/)?(\n|$)/);
    for (const file of ['README.md', 'AGENTS.md', 'docs/INDEX.md', 'docs/QUICKSTART.md', 'docs/CLIENT.md', 'docs/ARCHITECTURE.md']) {
      assert.doesNotMatch(
        read(file),
        /\]\((?:\.\.\/)?mobile(?:\/|\))|IOS_VVSH|Capacitor|TestFlight/,
        `${file} must not link the removed iOS app`
      );
    }
  });
});

describe('build documentation', () => {
  it('explains the outputs and admin build/stamp path', () => {
    const building = read('docs/BUILDING.md');
    for (const topic of ['dist/', 'gui/dist/', 'distribution/web/', 'desktop/release/', 'release/', 'admin.html', 'page built', 'VIBESHARE_BUILD_STAMP', 'Dockerfile']) {
      assert.ok(building.includes(topic), `BUILDING.md covers ${topic}`);
    }
  });
});
