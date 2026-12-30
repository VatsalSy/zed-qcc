'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('the recorded qcc-lsp build syncs inside a Git checkout', async t => {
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
    fs.writeFileSync(path.join(out, 'cli.js'), '// standalone CLI\n');
    fs.cpSync(path.join(root, 'scripts'), path.join(dest, 'scripts'), { recursive: true });
    const bundled = path.join(root, 'lsp');
    const live = path.join(dest, 'lsp');
    fs.cpSync(bundled, live, { recursive: true });
    const sync = () => execFileSync('bash', ['scripts/sync-qcc-lsp-server.sh', upstream],
        { cwd: dest, env, stdio: 'pipe' });
    const snapshot = () => Object.fromEntries(fs.readdirSync(live).map(name =>
        [name, fs.readFileSync(path.join(live, name))]
    ));
    const before = snapshot();
    const server = path.join(out, 'server.js');
    const original = fs.readFileSync(server, 'utf8');
    fs.mkdirSync(path.join(out, 'nested'));
    for (const helper of ['helper.js', 'nested/helper.js', 'settings.json', 'binding.node']) {
        fs.writeFileSync(path.join(out, helper), 'module.exports = {};\n');
        fs.writeFileSync(server, `require("./${helper}");\n${original}`);
        assert.throws(sync, { status: 1, message: /Unexpected upstream module/ });
        assert.deepEqual(snapshot(), before, helper);
        fs.unlinkSync(path.join(out, helper));
    }
    fs.writeFileSync(server, original);
    const policy = path.join(live, 'local-policy.js');
    fs.unlinkSync(policy);
    const missingPolicy = snapshot();
    assert.throws(sync, { status: 1, message: /local-policy\.js/ });
    assert.deepEqual(snapshot(), missingPolicy);
    fs.copyFileSync(path.join(bundled, 'local-policy.js'), policy);

    // Force the sync to replace every upstream module. Only Zed supplies the policy.
    for (const name of names) fs.writeFileSync(path.join(live, name), '// old snapshot\n');
    sync();
    assert.deepEqual(fs.readdirSync(live).sort(), Object.keys(before).sort());
    for (const name of [...names, 'local-policy.js']) {
        assert.deepEqual(fs.readFileSync(path.join(live, name)), before[name], name);
    }

    const rejectWithoutChanges = () => {
        fs.writeFileSync(path.join(live, 'basiliskDetect.js'), '// old snapshot\n');
        const previous = snapshot();
        assert.throws(sync, { status: 1, message: /Unexpected destination module/ });
        assert.deepEqual(snapshot(), previous);
    };
    const obsolete = path.join(live, 'obsolete.js');
    fs.writeFileSync(obsolete, '// obsolete module\n');
    await t.test('rejects an obsolete destination module', rejectWithoutChanges);
    fs.unlinkSync(obsolete);

    for (const name of ['server.js', 'UPSTREAM.txt']) {
        await t.test(`rejects a hard-linked destination ${name}`, t => {
            const file = path.join(live, name);
            const backup = path.join(tmp, `${name}.bak`);
            const current = fs.readFileSync(file);
            fs.writeFileSync(file, '// old snapshot\n');
            fs.linkSync(file, backup);
            t.after(() => {
                fs.unlinkSync(backup);
                fs.writeFileSync(file, current);
            });
            rejectWithoutChanges();
            assert.equal(fs.readFileSync(backup, 'utf8'), '// old snapshot\n');
            assert.equal(fs.statSync(file).ino, fs.statSync(backup).ino);
        });
    }

    await t.test('rejects a symlinked destination module', () => {
        const target = path.join(tmp, 'private.js');
        const link = path.join(live, 'server.js');
        fs.writeFileSync(target, '// private target\n');
        fs.unlinkSync(link);
        fs.symlinkSync(target, link);
        rejectWithoutChanges();
        assert.equal(fs.readlinkSync(link), target);
    });
});
