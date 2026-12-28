'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('the recorded qcc-lsp build syncs inside a Git checkout', t => {
    const root = path.join(__dirname, '..');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zed-snapshot-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const env = { ...process.env, TMPDIR: tmp };
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) {
        delete env[key];
    }
    // Simulate a workspace-local TMPDIR. An enclosing repository can cause
    // git apply to skip every lsp/ path and return success.
    execFileSync('git', ['init', '--quiet', '--template='], { cwd: tmp, env });
    const upstream = path.join(tmp, 'upstream');
    const lsp = path.join(upstream, 'lsp');
    const dest = path.join(tmp, 'extension');
    const patch = path.join(root, 'scripts', 'zed-server-hardening.patch');
    fs.cpSync(path.join(root, 'lsp'), lsp, { recursive: true });
    assert.match(fs.readFileSync(path.join(lsp, 'UPSTREAM.txt'), 'utf8'),
        /^source_commit = a7b0edd4751f302ec317213aad0b102c7eeecbbf$/m);
    execFileSync('git', ['apply', '--reverse', patch], {
        cwd: upstream,
        env: { ...env, GIT_CEILING_DIRECTORIES: fs.realpathSync(tmp) },
    });

    // Hash the ten upstream outputs before applying local changes. The
    // reference came from npm ci and npm run compile in server/ at a7b0edd4
    // with TypeScript 5.9.3. local-policy.js belongs to Zed alone.
    const names = fs.readdirSync(lsp).filter(name =>
        name.endsWith('.js') && name !== 'local-policy.js'
    ).sort();
    assert.equal(names.length, 10);
    const hash = createHash('sha256');
    for (const name of names) {
        hash.update(name).update('\0').update(fs.readFileSync(path.join(lsp, name))).update('\0');
    }
    assert.equal(hash.digest('hex'), 'd579abe8da807200571af2bdae94cc864010966af74d9f29531f0cd4f7e8338d');

    const out = path.join(upstream, 'server', 'out');
    fs.mkdirSync(out, { recursive: true });
    for (const name of names) fs.copyFileSync(path.join(lsp, name), path.join(out, name));
    fs.cpSync(path.join(root, 'scripts'), path.join(dest, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(dest, 'lsp'));
    execFileSync('bash', ['scripts/sync-qcc-lsp-server.sh', upstream], { cwd: dest, env });
    for (const name of names) {
        assert.deepEqual(fs.readFileSync(path.join(dest, 'lsp', name)),
            fs.readFileSync(path.join(root, 'lsp', name)), name);
    }
});
