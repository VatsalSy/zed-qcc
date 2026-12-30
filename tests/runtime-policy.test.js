'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createPolicy } = require('../lsp/local-policy');

function fixture(context) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zed-policy-test-'));
    context.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const root = path.join(tmp, 'project');
    const sibling = path.join(tmp, 'project-sibling');
    fs.mkdirSync(root);
    fs.mkdirSync(sibling);
    const document = path.join(root, 'drop.c');
    const other = path.join(sibling, 'other.c');
    fs.writeFileSync(document, 'int main(void) { return 0; }\n');
    fs.writeFileSync(other, 'int other;\n');
    return { tmp, root, sibling, document, other, uri: p => pathToFileURL(p).href };
}

test('native tooling is denied by default', t => {
    const f = fixture(t);
    const policy = createPolicy({});
    assert.equal(policy.allowsWorkspace([f.uri(f.root)]), false);
    assert.equal(policy.allowsDocument(f.uri(f.document), [f.uri(f.root)]), false);
    assert.equal(policy.allowsWorkspace([]), false);
});

test('only exact opted-in roots and contained local documents can use native tools', t => {
    const f = fixture(t);
    const policy = createPolicy({ BASILISK_QCC_TRUSTED_ROOTS: f.root });
    assert.equal(policy.allowsWorkspace([f.uri(f.root)]), true);
    assert.equal(policy.allowsWorkspace([f.uri(f.sibling)]), false);
    assert.equal(policy.allowsWorkspace([f.uri(f.root), f.uri(f.sibling)]), false);
    assert.equal(policy.allowsDocument(f.uri(f.document), [f.uri(f.root)]), true);
    assert.equal(policy.allowsDocument(f.uri(f.other), [f.uri(f.root)]), false);
    assert.equal(policy.allowsDocument('untitled:Untitled-1', [f.uri(f.root)]), false);
    if (process.platform !== 'win32') {
        const linked = path.join(f.root, 'link.c');
        fs.symlinkSync(f.other, linked);
        assert.equal(policy.allowsDocument(f.uri(linked), [f.uri(f.root)]), false);
    }
});

function documentLinks(f) {
    const internal = path.join(f.root, 'internal.c');
    const inward = path.join(f.sibling, 'inward.c');
    const outward = path.join(f.root, 'outward.c');
    const project = path.join(f.tmp, 'project-alias');
    const outside = path.join(f.root, 'outside');
    fs.symlinkSync(f.document, internal);
    fs.symlinkSync(f.document, inward);
    fs.symlinkSync(f.other, outward);
    fs.symlinkSync(f.root, project, 'dir');
    fs.symlinkSync(f.sibling, outside, 'dir');
    return {
        allowed: [internal, path.join(project, 'drop.c')],
        denied: [inward, outward, path.join(outside, 'other.c')]
    };
}

test('file links require both directories while directory links follow their target', t => {
    if (process.platform === 'win32') return t.skip('symlink privileges');
    const f = fixture(t);
    const { allowed, denied } = documentLinks(f);
    const policy = createPolicy({ BASILISK_QCC_TRUSTED_ROOTS: f.root });
    const admitted = file => policy.allowsDocument(f.uri(file), [f.uri(f.root)]);
    assert.deepEqual([...allowed, ...denied].filter(admitted), allowed);
});

test('local executable overrides must be absolute', () => {
    const policy = createPolicy({ BASILISK_QCC_PATH: 'bin/qcc', BASILISK_CLANGD_PATH: './clangd' });
    assert.equal(policy.qccPath, '');
    assert.equal(policy.clangdPath, '');
});

function makeClient(t, env, {
    deferScopedConfiguration = false, deferGlobalConfiguration = false,
    configuration = { clangd: { enabled: true, mode: 'augment' } }, globalConfiguration = configuration
} = {}) {
    const proc = spawn(process.execPath, [path.join(__dirname, '../lsp/server.js'), '--stdio'], {
        env, stdio: ['pipe', 'pipe', 'pipe'],
    });
    t.after(() => { if (proc.exitCode === null) proc.kill(); });
    const received = [];
    let input = Buffer.alloc(0);
    let stderr = '';
    proc.stderr.on('data', chunk => { stderr += chunk; });
    proc.stdout.on('data', chunk => {
        input = Buffer.concat([input, chunk]);
        while (true) {
            const separator = input.indexOf('\r\n\r\n');
            if (separator < 0) break;
            const size = Number(input.subarray(0, separator).toString().match(/Content-Length: (\d+)/i)?.[1]);
            if (!Number.isInteger(size) || input.length < separator + 4 + size) break;
            const message = JSON.parse(input.subarray(separator + 4, separator + 4 + size));
            if (message.method === 'client/registerCapability') send({ id: message.id, result: null });
            if (message.method === 'workspace/configuration' &&
                !message.params.items.some(item => item.scopeUri ? deferScopedConfiguration : deferGlobalConfiguration)) {
                const result = message.params.items.map(item => item.scopeUri ? configuration : globalConfiguration);
                send({ id: message.id, result });
            }
            received.push(message);
            input = input.subarray(separator + 4 + size);
        }
    });
    function send(message) {
        const data = JSON.stringify({ jsonrpc: '2.0', ...message });
        proc.stdin.write(`Content-Length: ${Buffer.byteLength(data)}\r\n\r\n${data}`);
    }
    async function receive(predicate) {
        for (let i = 0; i < 240; i++) {
            const result = received.find(predicate);
            if (result) return result;
            if (proc.exitCode !== null) break;
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        assert.fail(`Expected LSP message not received; stderr: ${stderr}`);
    }
    function deferGlobal() { deferGlobalConfiguration = true; }
    function deferScoped(value) { deferScopedConfiguration = value; }
    return { proc, send, receive, received, deferGlobal, deferScoped };
}

test('stdio server retains local features without starting a native tool', { timeout: 10000 }, async t => {
    const f = fixture(t);
    const { BASILISK_QCC_TRUSTED_ROOTS: ignored, BASILISK: ignoredBasilisk, ...env } = process.env;
    const native = path.join(f.tmp, 'native');
    if (process.platform !== 'win32') {
        fs.writeFileSync(native, '#!/bin/sh\necho called >> "$0.calls"\nexit 1\n', { mode: 0o700 });
        env.BASILISK_QCC_PATH = native;
        env.BASILISK_CLANGD_PATH = native;
    }
    const lsp = makeClient(t, env);
    lsp.send({ id: 1, method: 'initialize', params: {
        rootUri: f.uri(f.root), capabilities: { workspace: { workspaceFolders: true } },
        workspaceFolders: [{ name: 'project', uri: f.uri(f.root) }],
        initializationOptions: { basilisk: { clangd: { mode: 'augment' } } },
    } });
    const init = await lsp.receive(m => m.id === 1);
    assert.equal(init.result.capabilities.definitionProvider, true);
    lsp.send({ method: 'initialized', params: {} });
    lsp.send({ method: 'textDocument/didOpen', params: {
        textDocument: { uri: f.uri(f.document), languageId: 'basilisk', version: 1, text: 'event init (t = 0) {\n}\n' },
    } });
    const diagnostics = await lsp.receive(m => m.method === 'textDocument/publishDiagnostics');
    assert.deepEqual(diagnostics.params.diagnostics, []);
    lsp.send({ id: 2, method: 'textDocument/documentSymbol', params: { textDocument: { uri: f.uri(f.document) } } });
    const symbols = await lsp.receive(m => m.id === 2);
    assert(symbols.result.some(symbol => symbol.name === 'init'));
    lsp.send({ id: 3, method: 'shutdown', params: null });
    await lsp.receive(m => m.id === 3);
    lsp.send({ method: 'exit', params: null });
    assert.deepEqual(await once(lsp.proc, 'exit'), [0, null]);
    assert.equal(fs.existsSync(native + '.calls'), false);
});

for (const scenario of ['no trusted roots', 'unresolved root', 'unapproved root', 'relative qcc', 'relative clangd']) {
    test(`blocked native tools explain ${scenario} once across refreshes`, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const env = { HOME: f.tmp, TMPDIR: f.tmp, PATH: f.tmp, NODE_PATH: process.env.NODE_PATH };
        const tools = ['qcc', 'clangd'];
        for (const name of tools) fs.writeFileSync(path.join(f.tmp, name),
            '#!/bin/sh\necho started >> "$0.calls"\nexit 1\n', { mode: 0o700 });
        const tool = tools.find(name => scenario === 'relative ' + name);
        const key = tool ? `BASILISK_${tool.toUpperCase()}_PATH` : 'BASILISK_QCC_TRUSTED_ROOTS';
        if (scenario === 'unresolved root') env[key] = path.join(f.tmp, 'missing');
        if (scenario === 'unapproved root') env[key] = f.sibling;
        if (tool) {
            env.BASILISK_QCC_TRUSTED_ROOTS = f.root;
            env.BASILISK_QCC_PATH = env.BASILISK_CLANGD_PATH = '';
            env[key] = path.relative(process.cwd(), path.join(f.tmp, tool));
        }
        const client = makeClient(t, env);
        const uri = f.uri(f.document);
        client.send({ id: 1, method: 'initialize', params: { rootUri: f.uri(f.root), capabilities: {} } });
        await client.receive(m => m.id === 1 && !m.method);
        client.send({ method: 'initialized', params: {} });
        const open = { method: 'textDocument/didOpen', params: {
            textDocument: { uri, version: 1, languageId: 'c', text: 'scalar field;\n' }
        } };
        const refresh = { method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri, type: 2 }] } };
        for (const request of [open, refresh, refresh]) {
            const offset = client.received.length;
            client.send(request);
            await client.receive((m, i) => i >= offset && m.method === 'textDocument/publishDiagnostics' &&
                m.params.uri === uri && m.params.diagnostics.some(d => d.source === 'basilisk-lsp'));
        }
        assert.deepEqual(tools.filter(name => fs.existsSync(path.join(f.tmp, name + '.calls'))), []);
        assert.equal(client.received.some(m => m.method?.startsWith('window/showMessage')), false);
        const notices = client.received.filter(m => m.method === 'window/logMessage' && m.params.message.includes(key));
        assert.equal(notices.length, 1, key);
        const notice = notices[0].params.message;
        assert.match(notice.replace(key, ''), tool ? /absolute/i : /trust|approv|allow|opt.in/i);
        assert.ok(!notice.includes(path.basename(f.tmp)) && !notice.includes(process.cwd()));
    });
}

// qcc receives the staged source as its last argument. Keep "$@" intact for include checks.
const qccPreamble = `#!/bin/sh
if [ "$1" = "--version" ]; then exit 0; fi
for input in "$@"; do :; done`;

test('fresh qcc source names avoid shadowing a project input.c', async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const qcc = path.join(f.tmp, 'qcc');
    fs.writeFileSync(path.join(f.root, 'input.c'), 'int sibling;\n');
    fs.writeFileSync(qcc, `${qccPreamble}
echo "$input" >> "$0.inputs"
`, { mode: 0o700 });
    const { runDiagnostics, defaultSettings } = require('../lsp/diagnostics');
    for (let i = 0; i < 2; i++) {
        await runDiagnostics(f.uri(f.document), '#include "input.c"\n', { ...defaultSettings, qccPath: qcc });
    }
    const names = fs.readFileSync(qcc + '.inputs', 'utf8').trim().split('\n');
    assert.equal(names.length, 2);
    for (const name of names) {
        assert.match(name, /^[A-Za-z0-9_]+\.c$/);
        assert.notEqual(name.toLowerCase(), 'input.c');
    }
    assert.notEqual(names[0], names[1]);
});

test('diagnostics stage only a private source copy and remove all scratch files', t => {
    // No native compiler: run the diagnostic function with a benign local fixture.
    if (process.platform === 'win32') return t.skip('POSIX permissions');
    const f = fixture(t);
    const tempAlias = path.join(f.tmp, 'temp-link');
    fs.mkdirSync(path.join(f.tmp, 'temp-root'));
    fs.symlinkSync('temp-root', tempAlias, 'dir');
    t.mock.method(os, 'tmpdir', () => tempAlias);
    const command = path.join(f.tmp, 'compiler-fixture');
    const stamp = path.join(f.tmp, 'record.json');
    const script = path.join(f.tmp, 'compiler fixture.js');
    const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
    fs.writeFileSync(command, `#!/bin/sh
exec ${quote(process.execPath)} ${quote(script)} "$@"
`, { mode: 0o700 });
    fs.writeFileSync(script, `const fs = require('node:fs');
const path = require('node:path');
const root = fs.realpathSync(process.cwd());
const doc = process.argv.at(-1);
fs.writeFileSync('compiler-scratch.c', 'int temp;');
fs.mkdirSync('headers');
fs.writeFileSync(path.join('headers', doc), 'int other;');
fs.writeFileSync(${JSON.stringify(stamp)}, JSON.stringify({
    root, mode: fs.statSync(root).mode & 0o777,
    fileMode: fs.statSync(path.join(root, doc)).mode & 0o777
}));
console.error(path.join(root, 'headers', doc) + ':1:1: warning: unrelated header');
console.error(doc + ':1:1: warning: relative source');
console.error(path.join(root, doc) + ':1:1: warning: physical source');
`);
    const diagnostics = require('../lsp/diagnostics');
    return diagnostics.runDiagnostics(
        f.uri(f.document), 'int main(void) { return 0; }\n',
        { ...diagnostics.defaultSettings, qccPath: command }
    ).then(result => {
        assert.deepEqual(result.map(entry => entry.message), ['relative source', 'physical source']);
        const record = JSON.parse(fs.readFileSync(stamp, 'utf8'));
        assert.equal(path.dirname(record.root), fs.realpathSync(tempAlias));
        assert.equal(record.mode, 0o700);
        assert.equal(record.fileMode, 0o600);
        assert.equal(fs.existsSync(record.root), false);
    });
});

test('a missing compiler override never falls back to the installation', t => {
    if (process.platform === 'win32') return t.skip('POSIX permissions');
    const f = fixture(t);
    const { resolveQccPath } = require('../lsp/diagnostics');
    fs.writeFileSync(path.join(f.root, 'qcc'), '', { mode: 0o700 });
    assert.equal(resolveQccPath({ qccPath: path.join(f.root, 'missing'), basiliskPath: f.root }), null);
    assert.equal(resolveQccPath({ qccPath: '', basiliskPath: f.root }), null);
});

test('an unavailable clangd keeps core providers in augment mode', async t => {
    const f = fixture(t);
    const lsp = makeClient(t, { ...process.env, BASILISK_QCC_TRUSTED_ROOTS: f.root,
        BASILISK_CLANGD_PATH: path.join(f.root, 'unavailable') });
    lsp.send({ id: 1, method: 'initialize', params: {
        rootUri: f.uri(f.root), capabilities: {},
        initializationOptions: { basilisk: { clangd: { mode: 'augment' } } }
    } });
    const { result } = await lsp.receive(m => m.id === 1);
    assert.equal(result.capabilities.definitionProvider, true);
    assert.equal(result.capabilities.documentSymbolProvider, true);
});

test('config and src-local lookup stop at the selected workspace', t => {
    const f = fixture(t);
    const { findSrcLocalDir, loadProjectConfig } = require('../lsp/projectConfig');
    const parent = path.join(f.tmp, '.comphy-basilisk');
    fs.writeFileSync(parent, '{}');
    fs.mkdirSync(path.join(f.tmp, 'src-local'));
    const root = fs.realpathSync(f.root);
    assert.equal(loadProjectConfig(root, '.comphy-basilisk', root).path, null);
    assert.equal(findSrcLocalDir(root, root), null);
    const local = path.join(root, '.comphy-basilisk');
    if (process.platform !== 'win32') {
        fs.symlinkSync(parent, local);
        assert.equal(loadProjectConfig(root, '.comphy-basilisk', root).path, null);
        fs.unlinkSync(local);
    }
    fs.writeFileSync(local, '{}');
    assert.equal(loadProjectConfig(root, '.comphy-basilisk', root).path, local);
});

test('clangd shutdown tolerates exit before the shutdown reply', async () => {
    const { ClangdClient } = require('../lsp/clangdClient');
    const client = new ClangdClient({}, console);
    client.process = { kill() { assert.fail('already exited'); } };
    client.request = async () => { client.process = null; };
    await client.stop();
    assert.equal(client.isReady(), false);
});

test('compiler timeout settles even without a close event', async t => {
    const { EventEmitter } = require('node:events');
    const { PassThrough } = require('node:stream');
    const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(), stderr: new PassThrough(),
        exitCode: 0, signalCode: null,
        kill() { assert.fail('compiler has already exited'); }
    });
    t.mock.method(require('node:child_process'), 'spawn', () => child);
    const { checkQccAvailable } = require('../lsp/diagnostics');
    let expire;
    t.mock.method(global, 'setTimeout', callback => { expire = callback; });
    const available = checkQccAvailable(process.execPath);
    expire();
    assert.equal(await available, false);
    assert.ok(child.stdout.destroyed && child.stderr.destroyed);
});

test('an open document is revalidated after folder access changes', { timeout: 12000 }, async t => {
    const f = fixture(t);
    const lsp = makeClient(t, {
        ...process.env, BASILISK_QCC_TRUSTED_ROOTS: f.root,
        BASILISK_QCC_PATH: '', BASILISK_CLANGD_PATH: ''
    });
    const folder = { name: 'project', uri: f.uri(f.root) };
    const other = { name: 'sibling', uri: f.uri(f.sibling) };
    const uri = f.uri(f.document);
    lsp.send({ id: 1, method: 'initialize', params: {
        rootUri: folder.uri, capabilities: { workspace: { workspaceFolders: true } },
        workspaceFolders: [folder],
    } });
    await lsp.receive(m => m.id === 1);
    lsp.send({ method: 'initialized', params: {} });
    lsp.send({ method: 'textDocument/didOpen', params: {
        textDocument: { uri, languageId: 'basilisk', version: 1, text: 'foreach()\nu.x[] = 0\n' }
    } });
    const diagnostics = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
    const first = await lsp.receive(m => diagnostics(m) && m.params.diagnostics.length);
    lsp.send({ method: 'workspace/didChangeWorkspaceFolders', params: {
        event: { added: [other], removed: [] }
    } });
    await lsp.receive(m => diagnostics(m) && m.params.diagnostics.length === 0);
    const next = await lsp.receive(m => diagnostics(m) && m !== first && m.params.diagnostics.length);
    assert.deepEqual(next.params.diagnostics, first.params.diagnostics);
});

test('configuration links within the authorised root stay usable', t => {
    if (process.platform === 'win32') return t.skip('symlink privileges');
    const f = fixture(t);
    const root = fs.realpathSync(f.root);
    const { findSrcLocalDir, loadProjectConfig } = require('../lsp/projectConfig');
    const config = path.join(root, 'project-settings');
    fs.writeFileSync(config, '{}');
    fs.symlinkSync('project-settings', path.join(root, '.comphy-basilisk'));
    const includes = path.join(root, 'headers');
    fs.mkdirSync(includes);
    fs.symlinkSync('headers', path.join(root, 'src-local'));
    assert.equal(loadProjectConfig(root, '.comphy-basilisk', root).path, config);
    assert.equal(findSrcLocalDir(root, root), includes);
});

test('a missing clangd is a failed start, not a process error', async t => {
    const f = fixture(t);
    const { ClangdClient } = require('../lsp/clangdClient');
    const client = new ClangdClient({ path: path.join(f.root, 'missing'), args: [] },
        { warn() {}, error() {}, info() {} });
    await assert.rejects(client.start({ capabilities: {} }));
    assert.equal(client.isReady(), false);
    assert.equal(client.pending.size, 0);
    await client.stop();
});

test('a saved document can report a result after an edit with on-type checks off', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const qcc = path.join(f.tmp, 'compiler');
    fs.writeFileSync(qcc, `${qccPreamble}
read saved < "$input"
if [ "$saved" = "saved" ]; then
    touch "$FIXTURE_DIR/started"
    for i in 1 2 3 4 5 6 7 8 9 10; do
        [ -f "$FIXTURE_DIR/resume" ] && break
        sleep 0.05
    done
fi
printf '%s:1:1: warning: %s\\n' "$input" "$saved" >&2
`, { mode: 0o700 });
    const lsp = makeClient(t, { ...process.env, BASILISK_QCC_TRUSTED_ROOTS: f.root,
        BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: '', FIXTURE_DIR: f.tmp });
    const uri = f.uri(f.document);
    lsp.send({ id: 1, method: 'initialize', params: {
        rootUri: f.uri(f.root), capabilities: {} } });
    await lsp.receive(m => m.id === 1);
    lsp.send({ method: 'initialized', params: {} });
    lsp.send({ method: 'textDocument/didOpen', params: {
        textDocument: { uri, languageId: 'basilisk', version: 1, text: 'first\n' }
    } });
    const diag = text => m => m.method === 'textDocument/publishDiagnostics' &&
        m.params.diagnostics.some(d => d.message === text);
    await lsp.receive(diag('first'));
    const change = (version, text) => lsp.send({ method: 'textDocument/didChange', params: {
        textDocument: { uri, version }, contentChanges: [{ text }]
    } });
    change(2, 'saved\n');
    lsp.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
    for (let i = 0; i < 100 && !fs.existsSync(path.join(f.tmp, 'started')); i++) {
        await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.ok(fs.existsSync(path.join(f.tmp, 'started')));
    change(3, 'new edit\n');
    fs.writeFileSync(path.join(f.tmp, 'resume'), '');
    await lsp.receive(diag('saved'));
});

test('a config link resolves relative includes beside the link', t => {
    if (process.platform === 'win32') return t.skip('symlink privileges');
    const f = fixture(t);
    const root = fs.realpathSync(f.root);
    const project = path.join(root, 'case1');
    const shared = path.join(root, 'shared');
    fs.mkdirSync(project);
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, 'settings'), JSON.stringify({qcc: { includePaths: ['include'] }}));
    fs.symlinkSync('../shared/settings', path.join(project, '.comphy-basilisk'));
    const config = require('../lsp/projectConfig').loadProjectConfig(project, '.comphy-basilisk', root);
    assert.deepEqual(config.config.qcc.includePaths, [path.join(project, 'include')]);
});

test('equivalent file URI spellings retain the original open document', t => {
    const { openDocument } = require('../lsp/local-policy');
    const f = fixture(t);
    const doc = { uri: f.uri(path.join(f.root, 'drop(1)+x.c')) };
    const other = doc.uri.replace('(1)+', '%281%29%2B');
    const documents = new Map([[doc.uri, doc]]);
    documents.all = () => Array.from(documents.values());
    assert.equal(openDocument(documents, other), doc);
    assert.equal(openDocument(documents, 'untitled:drop(1)+x.c'), null);
    documents.clear();
    assert.equal(openDocument(documents, other), null);
});

function showReport(cache, version, diagnostics, settings) {
    const report = cache.record(version, diagnostics, diagnostics, version);
    return cache.display(settings, version) === report;
}

test('a coalesced clangd report waits for its own version to be saved', () => {
    const { DiagnosticCache } = require('../lsp/local-policy');
    const cache = new DiagnosticCache();
    const settings = { diagnosticsOnSave: true, diagnosticsOnType: false };
    cache.refresh(1);
    assert.equal(showReport(cache, 1, ['original'], settings), true);
    cache.refresh(2);
    assert.deepEqual(cache.visible.all, ['original']);
    assert.equal(showReport(cache, 3, ['updated'], settings), false);
    assert.deepEqual(cache.visible.all, ['original']);
    cache.refresh(3);
    assert.deepEqual(cache.display(settings, 3).all, ['updated']);
    assert.equal(showReport(cache, 4, [], settings), false);
    assert.deepEqual(cache.visible.all, ['updated']);
    cache.refresh(4);
    assert.deepEqual(cache.display(settings, 4).all, []);
    assert.equal(showReport(cache, 4, ['current'], settings), true);
    assert.equal(showReport(cache, 5, [], { ...settings, diagnosticsOnType: true }), true);
    assert.deepEqual(cache.visible.all, []);
});

test('a save keeps the last displayed diagnostics until a matching report arrives', () => {
    const { DiagnosticCache } = require('../lsp/local-policy');
    const cache = new DiagnosticCache();
    const settings = { diagnosticsOnSave: true, diagnosticsOnType: false };
    cache.refresh(1);
    showReport(cache, 1, ['old'], settings);
    assert.equal(showReport(cache, 2, ['unsaved'], settings), false);
    cache.refresh(3);
    assert.deepEqual(cache.visible.all, ['old']);
    assert.equal(showReport(cache, 3, ['new'], settings), true);
    assert.deepEqual(cache.visible.all, ['new']);
});

test('a late report for a saved version cannot displace a newer cached edit', () => {
    const { DiagnosticCache } = require('../lsp/local-policy');
    const cache = new DiagnosticCache();
    const saveOnly = { diagnosticsOnType: false, diagnosticsOnSave: true };
    cache.refresh(2);
    const edit = cache.record(3, ['edit'], [], 3);
    const saved = cache.record(2, ['saved'], [], 3);
    assert.equal(cache.display(saveOnly, 3), saved);
    assert.equal(cache.display({ ...saveOnly, diagnosticsOnType: true }, 3), edit);
    assert.equal(cache.display({ ...saveOnly, diagnosticsOnSave: false }, 3), null);
    cache.refresh(3);
    assert.equal(cache.display(saveOnly, 3), edit);
});

test('a matching report can replace an empty one for the same version', () => {
    const { DiagnosticCache } = require('../lsp/local-policy');
    const cache = new DiagnosticCache();
    const settings = { diagnosticsOnSave: true, diagnosticsOnType: false };
    cache.refresh(1);
    showReport(cache, 1, [], settings);
    assert.equal(showReport(cache, 1, ['current'], settings), true);
    assert.deepEqual(cache.visible.all, ['current']);
});

async function fileClient(t) {
    const f = fixture(t);
    const file = path.join(f.root, 'new.c');
    const uri = f.uri(file);
    const config = { qcc: { includePaths: ['project-headers'] } };
    fs.writeFileSync(path.join(f.root, '.comphy-basilisk'), JSON.stringify(config));
    const clangd = path.join(f.tmp, 'clangd');
    const qcc = path.join(f.tmp, 'qcc');
    const stub = path.join(f.tmp, 'server.cjs');
    const opened = path.join(f.tmp, 'opened.log');
    const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
    fs.writeFileSync(clangd, `#!/bin/sh
exec ${quote(process.execPath)} ${quote(stub)}
`, { mode: 0o700 });
    fs.writeFileSync(stub, `const rpc = require(${JSON.stringify(require.resolve('vscode-jsonrpc/node'))});
const server = rpc.createMessageConnection(new rpc.StreamMessageReader(process.stdin),
    new rpc.StreamMessageWriter(process.stdout));
server.onRequest('initialize', () => ({ capabilities: {}, serverInfo: { name: 'fixture' } }));
function record(name, params) {
    const line = JSON.stringify({ name, params, pid: process.pid });
    require('node:fs').appendFileSync(${JSON.stringify(opened)}, line + '\\n');
    server.sendNotification('window/logMessage', { type: 3, message: 'fixture ' + name });
}
for (const name of ['didOpen', 'didChange', 'didSave', 'didClose']) {
    server.onNotification('textDocument/' + name, params => record(name, params));
}
server.onRequest('textDocument/definition', params => {
    record('definition', params);
    return [];
});
for (const name of ['textDocument/references', 'textDocument/documentSymbol', 'workspace/symbol']) {
    server.onRequest(name, () => []);
}
server.onRequest('shutdown', () => null);
server.onNotification('exit', () => process.exit(0));
server.listen();
`);
    fs.writeFileSync(qcc, `${qccPreamble}
for arg in "$@"; do
    case "$arg" in -I*/project-headers) echo "$input:1:1: warning: includes loaded" >&2;; esac
done
`, { mode: 0o700 });
    const client = makeClient(t, { ...process.env, BASILISK: '', BASILISK_QCC_TRUSTED_ROOTS: f.root,
        BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: clangd });
    client.send({ id: 1, method: 'initialize', params: {
        rootUri: f.uri(f.root), capabilities: { workspace: { configuration: true } }
    } });
    await client.receive(m => m.id === 1);
    client.send({ method: 'initialized', params: {} });
    await client.receive(m => m.params?.message?.includes('clangd initialized (fixture)'));
    const events = () => fs.readFileSync(opened, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    return { f, file, uri, opened, client, events };
}

test('empty native definitions fall back only to the event at the cursor', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { f, file, uri, client, events } = await fileClient(t);
    for (const [target, text] of [
        [f.document, 'static int elsewhere;\nevent init (t = 0) { }\n'],
        [file, 'event init (t = 0) { }\nint copy = elsewhere;\n']
    ]) {
        fs.writeFileSync(target, text);
        client.send({ method: 'textDocument/didOpen', params: {
            textDocument: { uri: f.uri(target), languageId: 'c', version: 1, text }
        } });
    }
    const locations = [];
    for (const [id, line, character] of [[10, 0, 7], [11, 1, 12]]) {
        client.send({ id, method: 'textDocument/definition', params: {
            textDocument: { uri }, position: { line, character }
        } });
        const reply = await client.receive(m => m.id === id && !m.method);
        assert.ok('result' in reply);
        locations.push([reply.result ?? []].flat());
    }
    assert.equal(events().filter(e => e.name === 'definition').length, 2);
    assert.deepEqual(locations, [[{ uri, range: {
        start: { line: 0, character: 6 }, end: { line: 0, character: 10 }
    } }], []]);
});

test('first save opens a new file in clangd and loads local includes', { timeout: 15000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { file, uri, opened, client, events } = await fileClient(t);
    const textDocument = { uri, languageId: 'c', version: 1, text: 'event init (t = 0) {\n} // init\n' };
    client.send({ method: 'textDocument/didOpen', params: { textDocument } });
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
    await client.receive(published);
    assert.equal(fs.existsSync(opened), false);
    fs.writeFileSync(file, textDocument.text);
    client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
    await client.receive(m => published(m) && m.params.diagnostics.some(d => d.message === 'includes loaded'));
    const reported = name => client.receive(m => m.params?.message === 'fixture ' + name);
    await reported('didOpen');
    // An empty clangd result must not mask the bundled Basilisk event.
    const atEvent = { textDocument: { uri }, position: { line: 0, character: 7 } };
    for (const [id, method, params] of [
        [10, 'textDocument/definition', atEvent],
        [11, 'textDocument/references', { ...atEvent, context: { includeDeclaration: true } }],
        [12, 'textDocument/documentSymbol', { textDocument: { uri } }],
        [13, 'workspace/symbol', { query: 'init' }]
    ]) {
        client.send({ id, method, params });
        const reply = await client.receive(m => m.id === id && !m.method);
        assert.ok(Array.isArray(reply.result) ? reply.result.length : reply.result?.uri === uri, method);
        if (method === 'textDocument/references') {
            assert.deepEqual(reply.result, [{ uri, range: {
                start: { line: 0, character: 6 }, end: { line: 0, character: 10 }
            } }]);
        }
    }
    client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
    await reported('didSave');
    const change = (version, text) => client.send({ method: 'textDocument/didChange', params: {
        textDocument: { uri, version }, contentChanges: [{ text }]
    } });
    const afterSave = client.received.length;
    change(2, 'int next;\n');
    await client.receive((m, i) => i >= afterSave && m.params?.message === 'fixture didChange');
    fs.unlinkSync(file);
    change(3, 'int no_longer_allowed;\n');
    await reported('didClose');
    // Restore the path without another editor action. Repeated refreshes must
    // open the current buffer once and keep navigation on the same client.
    fs.writeFileSync(file, 'int disk_copy;\n');
    for (const id of [15, 16]) {
        const offset = client.received.length;
        client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri, type: 1 }] } });
        const config = await client.receive((m, i) => i >= offset && m.method === 'workspace/configuration' &&
            m.params.items[0].scopeUri === uri);
        // The restored path contains different text. A refresh cannot
        // compile the unsaved buffer or revive its previous saved revision.
        const restored = await client.receive((m, i) => i > client.received.indexOf(config) && published(m));
        assert.equal(restored.params.diagnostics.some(d => d.source === 'qcc'), false);
        client.send({ id, method: 'textDocument/definition', params: atEvent });
        const reply = await client.receive(m => m.id === id && !m.method);
        assert.ok('result' in reply);
    }
    fs.writeFileSync(file, 'int no_longer_allowed;\n');
    const rebound = client.received.length;
    client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
    await client.receive((m, i) => i >= rebound && published(m) &&
        m.params.diagnostics.some(d => d.message === 'includes loaded'));
    client.send({ id: 14, method: 'shutdown', params: null });
    await client.receive(m => m.id === 14 && !m.method);
    client.send({ method: 'exit', params: null });
    assert.deepEqual(await once(client.proc, 'exit'), [0, null]);
    const entries = events();
    assert.equal(new Set(entries.map(e => e.pid)).size, 1);
    assert.deepEqual(entries.map(e => e.name), [
        'didOpen', 'definition', 'didChange', 'didSave', 'didChange', 'didClose',
        'didOpen', 'definition', 'definition', 'didChange', 'didSave'
    ]);
    assert.deepEqual(entries[0].params.textDocument, textDocument);
    // This fixture never returns diagnostics. Saving again requests the missing report.
    assert.deepEqual(entries[2].params, {
        textDocument: { uri, version: 1 }, contentChanges: [], wantDiagnostics: true, forceRebuild: true
    });
    assert.deepEqual(entries[4].params.contentChanges, [{ text: 'int next;\n' }]);
    assert.deepEqual(entries[6].params.textDocument, {
        ...textDocument, version: 3, text: 'int no_longer_allowed;\n'
    });
});

test('a configured but missing compiler produces a warning', async t => {
    const f = fixture(t);
    const { defaultSettings, runDiagnostics } = require('../lsp/diagnostics');
    const missing = path.join(f.tmp, 'missing');
    const diagnostics = await runDiagnostics(f.uri(f.document), 'int n;', {
        ...defaultSettings, qccPath: missing
    });
    assert.equal(diagnostics.length, 1);
    assert.match(diagnostics[0].message, /qcc compiler not found/);
    assert.equal(diagnostics[0].severity, 2);
});

test('augment mode keeps fallback providers when native access changes', async t => {
    const f = fixture(t);
    const client = makeClient(t, { ...process.env, BASILISK_QCC_TRUSTED_ROOTS: f.root,
        BASILISK_CLANGD_PATH: process.execPath });
    client.send({ id: 1, method: 'initialize', params: {
        rootUri: f.uri(f.root), capabilities: { workspace: { workspaceFolders: true } },
        initializationOptions: { basilisk: { clangd: { mode: 'augment' } } }
    } });
    const { result } = await client.receive(m => m.id === 1);
    assert.equal(result.capabilities.definitionProvider, true);
    assert.equal(result.capabilities.referencesProvider, true);
    assert.equal(result.capabilities.documentSymbolProvider, true);
    assert.equal(result.capabilities.workspaceSymbolProvider, true);
    assert.equal(result.capabilities.semanticTokensProvider.full, true);
});

test('shutdown removes the active compiler input only', { timeout: 12000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const other = path.join(f.tmp, 'basilisk-qcc-unrelated');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'input.c'), 'untouched');
    const compiler = path.join(f.tmp, 'compiler');
    const started = path.join(f.tmp, 'started');
    fs.writeFileSync(compiler, `${qccPreamble}
{ echo "$$"; pwd -P; echo "$input"; } > "$STAMP.tmp"
mv "$STAMP.tmp" "$STAMP"
exec /bin/sleep 8
`, { mode: 0o700 });
    const client = makeClient(t, { ...process.env, STAMP: started,
        TMPDIR: f.tmp, BASILISK_QCC_TRUSTED_ROOTS: f.root,
        BASILISK_QCC_PATH: compiler, BASILISK_CLANGD_PATH: '' });
    client.send({ id: 1, method: 'initialize', params: { rootUri: f.uri(f.root), capabilities: {} } });
    await client.receive(m => m.id === 1 && !m.method);
    client.send({ method: 'initialized', params: {} });
    client.send({ method: 'textDocument/didOpen', params: {
        textDocument: { uri: f.uri(f.document), version: 1, languageId: 'c', text: 'int sample;\n' }
    } });
    for (let i = 0; i < 200 && !fs.existsSync(started); i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    const [pidText, active, input] = fs.readFileSync(started, 'utf8').trim().split('\n');
    const pid = Number(pidText);
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    const running = () => {
        try {
            return process.kill(pid, 0); // Existence probe only.
        } catch (error) {
            if (error.code === 'ESRCH') return false;
            throw error;
        }
    };
    assert.equal(path.dirname(active), fs.realpathSync(f.tmp));
    assert.equal(fs.readFileSync(path.join(active, input), 'utf8'), 'int sample;\n');
    client.send({ id: 2, method: 'shutdown', params: null });
    await client.receive(m => m.id === 2 && !m.method);
    assert.equal(running(), true);
    const done = once(client.proc, 'exit');
    client.send({ method: 'exit', params: null });
    assert.deepEqual(await done, [0, null]);
    for (let i = 0; i < 100 && running(); i++) {
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(running(), false);
    assert.equal(fs.existsSync(active), false);
    assert.equal(fs.readFileSync(path.join(other, 'input.c'), 'utf8'), 'untouched');
});

test('file and folder changes preserve pushed settings without workspace configuration', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const qcc = path.join(f.tmp, 'qcc');
    const clangd = path.join(f.tmp, 'clangd');
    const log = path.join(f.tmp, 'native.log');
    // The initial probe succeeds. Later probes fail so a reset to proxy mode
    // would also start clangd. Only document checks count as qcc invocations.
    fs.writeFileSync(qcc, `#!/bin/sh
if [ "$1" = "--version" ]; then [ ! -f "$LOG" ]; exit $?; fi
for input in "$@"; do :; done
echo qcc >> "$LOG"
echo "$input:1:1: warning: compiled" >&2
`, { mode: 0o700 });
    fs.writeFileSync(clangd, `#!/bin/sh
echo clangd >> "$LOG"
exit 1
`, { mode: 0o700 });
    const client = makeClient(t, { ...process.env, BASILISK: '', LOG: log,
        BASILISK_QCC_TRUSTED_ROOTS: [f.root, f.sibling].join(path.delimiter),
        BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: clangd });
    const folder = { uri: f.uri(f.root), name: 'project' };
    const uri = f.uri(f.document);
    client.send({ id: 1, method: 'initialize', params: {
        rootUri: folder.uri, workspaceFolders: [folder],
        capabilities: { workspace: { workspaceFolders: true } }
    } });
    await client.receive(m => m.id === 1 && !m.method);
    client.send({ method: 'initialized', params: {} });
    await client.receive(m => m.params?.message?.includes('initialized with qcc support'));
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
    client.send({ method: 'textDocument/didOpen', params: {
        textDocument: { uri, version: 1, languageId: 'c', text: 'scalar field;\n' }
    } });
    const initial = await client.receive(published);
    assert.ok(initial.params.diagnostics.some(d => d.message === 'compiled'));
    client.send({ method: 'workspace/didChangeConfiguration', params: {
        settings: { basilisk: { enableDiagnostics: false, clangd: { enabled: false } } }
    } });
    const disabled = await client.receive(m => published(m) && m !== initial);
    assert.ok(disabled.params.diagnostics.every(d => d.source !== 'qcc'));
    const offset = client.received.length;
    client.send({ method: 'workspace/didChangeWatchedFiles', params: {
        changes: [{ uri: f.uri(path.join(f.root, '.comphy-basilisk')), type: 2 }]
    } });
    const watched = await client.receive((m, i) => i >= offset && published(m));
    const afterWatch = client.received.length;
    client.send({ method: 'workspace/didChangeWorkspaceFolders', params: {
        event: { added: [{ name: 'sibling', uri: f.uri(f.sibling) }], removed: [] }
    } });
    // A folder refresh first clears stale results, then runs local checks.
    const refreshed = await client.receive((m, i) => i >= afterWatch && published(m) && m.params.diagnostics.length);
    assert.equal(fs.readFileSync(log, 'utf8'), 'qcc\n');
    assert.deepEqual(watched.params.diagnostics, disabled.params.diagnostics);
    assert.deepEqual(refreshed.params.diagnostics, disabled.params.diagnostics);
    // Removing the section deliberately resets client preferences.
    fs.unlinkSync(log);
    const reset = client.received.length;
    client.send({ method: 'workspace/didChangeConfiguration', params: { settings: {} } });
    const restored = await client.receive((m, i) => i >= reset && published(m));
    assert.ok(restored.params.diagnostics.some(d => d.message === 'compiled'));
});

for (const diagnosticsOnType of [false, true]) {
    const mode = diagnosticsOnType ? 'on-type' : 'save-only';
    test(`qcc refreshes respect ${mode} diagnostics on an unsaved buffer`, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const qcc = path.join(f.tmp, 'qcc');
        const log = path.join(f.tmp, 'checked');
        fs.writeFileSync(qcc, `#!/bin/sh
if [ "$1" = "--version" ]; then exit 0; fi
for source in "$@"; do :; done
IFS= read -r line < "$source" || exit 1
printf '%s\\n' "$line" >> "$LOG"
printf '%s:1:1: warning: staged %s\\n' "\${source##*/}" "$line" >&2
`, { mode: 0o700 });
        const client = makeClient(t, { ...process.env, BASILISK: '', LOG: log,
            BASILISK_QCC_TRUSTED_ROOTS: [f.root, f.sibling].join(path.delimiter),
            BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: ''
        }, { configuration: { diagnosticsOnSave: true, diagnosticsOnType } });
        const folder = { uri: f.uri(f.root), name: 'project' };
        client.send({ id: 1, method: 'initialize', params: {
            rootUri: folder.uri, workspaceFolders: [folder],
            capabilities: { workspace: { configuration: true, workspaceFolders: true } }
        } });
        await client.receive(m => m.id === 1 && !m.method);
        client.send({ method: 'initialized', params: {} });
        const uri = f.uri(f.document);
        const warning = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri &&
            m.params.diagnostics.find(d => d.source === 'qcc')?.message;
        const check = async (method, params) => {
            const offset = client.received.length;
            client.send({ method, params });
            return warning(await client.receive((m, i) => i >= offset && warning(m)));
        };
        const edit = async (version, text) => {
            const params = { textDocument: { uri, version }, contentChanges: [{ text }] };
            if (diagnosticsOnType) assert.equal(await check('textDocument/didChange', params), 'staged ' + text.trim());
            else client.send({ method: 'textDocument/didChange', params });
        };
        const saved = 'scalar saved_v2;\n';
        const dirty = 'scalar dirty_v3;\n';
        await check('textDocument/didOpen', { textDocument: { uri, version: 1, languageId: 'c', text: 'int v1;\n' } });
        await edit(2, saved);
        fs.writeFileSync(f.document, saved);
        assert.equal(await check('textDocument/didSave', { textDocument: { uri } }), 'staged scalar saved_v2;');
        const offset = client.received.length;
        await edit(3, dirty);
        client.send({ id: 10, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
        await client.receive(m => m.id === 10 && !m.method);
        const config = await check('workspace/didChangeConfiguration', { settings: {} });
        const watched = await check('workspace/didChangeWatchedFiles', { changes: [{ uri, type: 2 }] });
        const folders = await check('workspace/didChangeWorkspaceFolders', {
            event: { added: [{ name: 'sibling', uri: f.uri(f.sibling) }], removed: [] }
        });
        const expected = 'staged ' + (diagnosticsOnType ? dirty : saved).trim();
        const compiledDirty = fs.readFileSync(log, 'utf8').split('\n').includes(dirty.trim());
        const displayedDirty = client.received.slice(offset).some(m => warning(m) === 'staged ' + dirty.trim());
        assert.deepEqual({ config, watched, folders, compiledDirty, displayedDirty }, {
            config: expected, watched: expected, folders: expected,
            compiledDirty: diagnosticsOnType, displayedDirty: diagnosticsOnType
        });
    });
}

for (const [reload, duringProbe, editAgain] of [
    [true], [false], [true, true], [false, true], [true, true, true]
]) {
    const mode = reload ? 'adopts a matching client reload' : 'keeps the prior save for a dirty edit';
    const timing = duringProbe ? (editAgain ? ' (v2 then dirty v3 during probe)' : ' (v2 during probe)') : '';
    test(`a save-only qcc refresh ${mode} after an external rewrite${timing}`, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const qcc = probeCompiler(f);
        const client = makeClient(t, { ...process.env, BASILISK: '', BASILISK_QCC_TRUSTED_ROOTS: f.root,
            BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: ''
        }, { configuration: { diagnosticsOnSave: true, diagnosticsOnType: false } });
        client.send({ id: 1, method: 'initialize', params: {
            rootUri: f.uri(f.root), capabilities: { workspace: { configuration: true } }
        } });
        await client.receive(m => m.id === 1 && !m.method);
        client.send({ method: 'initialized', params: {} });
        await client.receive(m => m.params?.message?.includes('initialized with qcc support'));
        const uri = f.uri(f.document);
        const original = fs.readFileSync(f.document, 'utf8');
        const warning = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri &&
            m.params.diagnostics.find(d => d.source === 'qcc')?.message;
        client.send({ method: 'textDocument/didOpen', params: {
            textDocument: { uri, version: 1, languageId: 'c', text: original }
        } });
        assert.equal(warning(await client.receive(warning)), original.trim());

        const disk = 'int external_v2;\n';
        fs.writeFileSync(f.document, disk);
        const start = client.received.length;
        const watch = () => client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri, type: 2 }] } });
        const change = async (version, name) => {
            client.send({ method: 'textDocument/didChange', params: {
                textDocument: { uri, version }, contentChanges: [{ text: 'int ' + name + ';\n' }]
            } });
            // Confirm the server saw this revision before releasing the probe.
            const id = 10 + version;
            client.send({ id, method: 'textDocument/documentSymbol', params: { textDocument: { uri } } });
            assert.equal((await client.receive(m => m.id === id && !m.method)).result[0].name, name);
        };
        if (duringProbe) {
            fs.writeFileSync(qcc + '.gate', 'probe');
            watch();
        }
        const held = duringProbe && await waitForHeldCheck(qcc, 'probe');
        try {
            await change(2, reload ? 'external_v2' : 'dirty_v2');
            if (editAgain) await change(3, 'dirty_v3');
        } finally {
            if (held) await held.release();
        }
        const refresh = duringProbe ? start : client.received.length;
        if (!duringProbe) watch();
        await client.receive((m, i) => i >= refresh && warning(m));
        const staged = new Set(fs.readFileSync(qcc + '.checked', 'utf8').trim().split('\n').slice(1));
        const shown = new Set(client.received.slice(start).map(warning).filter(Boolean));
        const expected = new Set([(reload ? disk : original).trim()]);
        assert.deepEqual({ staged, shown }, { staged: expected, shown: expected });
    });
}

test('a delayed open configuration cannot replace first-save diagnostics after an edit', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const file = path.join(f.root, 'new.c');
    const uri = f.uri(file);
    const qcc = path.join(f.tmp, 'qcc');
    fs.writeFileSync(qcc, `${qccPreamble}
read line < "$input"
printf '%s:1:1: warning: %s\\n' "$input" "$line" >&2
`, { mode: 0o700 });
    const client = makeClient(t, { ...process.env, BASILISK: '', BASILISK_QCC_TRUSTED_ROOTS: f.root,
        BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: '' }, { deferScopedConfiguration: true });
    client.send({ id: 1, method: 'initialize', params: {
        rootUri: f.uri(f.root), capabilities: { workspace: { configuration: true } }
    } });
    await client.receive(m => m.id === 1 && !m.method);
    client.send({ method: 'initialized', params: {} });
    const scoped = m => m.method === 'workspace/configuration' && m.params.items[0].scopeUri === uri;
    const text = 'saved\n';
    client.send({ method: 'textDocument/didOpen', params: {
        textDocument: { uri, version: 1, languageId: 'c', text }
    } });
    const open = await client.receive(scoped);
    fs.writeFileSync(file, text);
    client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
    const save = await client.receive(m => scoped(m) && m.id !== open.id);
    client.send({ method: 'textDocument/didChange', params: {
        textDocument: { uri, version: 2 }, contentChanges: [{ text: 'edited\n' }]
    } });
    client.send({ id: save.id, result: [{ diagnosticsOnType: false, diagnosticsOnSave: true }] });
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
    await client.receive(published);
    // The stale configuration needs no compiler. A symbol reply after it
    // gives a deterministic boundary for any spurious empty publication.
    client.send({ id: open.id, result: [{ enableDiagnostics: false, diagnosticsOnType: false }] });
    client.send({ id: 10, method: 'textDocument/documentSymbol', params: { textDocument: { uri } } });
    await client.receive(m => m.id === 10 && !m.method);
    const reports = client.received.filter(published).map(m => m.params.diagnostics.map(d => d.message));
    assert.deepEqual(reports, [['saved']]);
});

test('missing and failed document settings keep global diagnostics disabled', { timeout: 12000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const qcc = path.join(f.tmp, 'qcc');
    const log = path.join(f.tmp, 'compiled');
    fs.writeFileSync(qcc, `${qccPreamble}
echo compile >> "$LOG"
echo "$input:1:1: warning: compiled" >&2
`, { mode: 0o700 });
    const client = makeClient(t, { ...process.env, BASILISK: '', LOG: log,
        BASILISK_QCC_TRUSTED_ROOTS: f.root, BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: ''
    }, { deferScopedConfiguration: true, deferGlobalConfiguration: true });
    client.send({ id: 1, method: 'initialize', params: {
        rootUri: f.uri(f.root), capabilities: { workspace: { configuration: true } }
    } });
    await client.receive(m => m.id === 1 && !m.method);
    client.send({ method: 'initialized', params: {} });
    const config = uri => client.receive(m => m.method === 'workspace/configuration' &&
        m.params.items[0].scopeUri === uri);
    const global = await config();
    for (const [name, response] of [
        ['empty', { result: [{}] }], ['null', { result: [null] }],
        ['error', { error: { code: -32603, message: 'fixture error' } }],
        ['explicit', { result: [{ enableDiagnostics: true }] }]
    ]) {
        const file = path.join(f.root, name + '.c');
        const uri = f.uri(file);
        const text = 'int variable;\n';
        fs.writeFileSync(file, text);
        client.send({ method: 'textDocument/didOpen', params: {
            textDocument: { uri, version: 1, languageId: 'c', text }
        } });
        client.send({ id: (await config(uri)).id, ...response });
        // A document can open before the global request finishes.
        if (name === 'empty') client.send({ id: global.id, result: [{ enableDiagnostics: false }] });
        const published = await client.receive(m => m.method === 'textDocument/publishDiagnostics' &&
            m.params.uri === uri);
        const enabled = name === 'explicit';
        assert.deepEqual(published.params.diagnostics.map(d => d.message), enabled ? ['compiled'] : [], name);
        assert.equal(fs.existsSync(log), enabled, name);
    }
});

async function navigationClient(t, {
    holdReferences = false, deferScopedConfiguration = false, immediateHover = false, unversioned = false,
    workspaceSymbols, lateSaved = false, traceOpens = false, gatedReports, omitOpenVersion = false,
    staging = process.env.TMPDIR,
    holdOpenReports = false, qcc = '', f = fixture(t), configuration, pushOnly = false, roots = [f.root]
} = {}) {
    const clangd = path.join(f.tmp, 'clangd');
    const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
    fs.writeFileSync(clangd, `#!/bin/sh
printf '%s\\n' "$@" > "$0.args"
exec ${quote(process.execPath)} "$0.cjs"
`, { mode: 0o700 });
    fs.writeFileSync(clangd + '.cjs', `const rpc = require(${JSON.stringify(require.resolve('vscode-jsonrpc/node'))});
const reader = new rpc.StreamMessageReader(process.stdin);
const writer = new rpc.StreamMessageWriter(process.stdout);
const send = message => writer.write({ jsonrpc: '2.0', ...message });
const log = message => send({ method: 'window/logMessage', params: { type: 3, message } });
const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } };
const location = { uri: ${JSON.stringify(f.uri(path.join(f.root, 'native_only.h')))}, range };
const pending = [];
let token = 0;
reader.listen(async ({ id, method, params }) => {
    if (method === 'initialize') {
        if (${omitOpenVersion}) {
            await log('native versionSupport ' + params.capabilities?.textDocument?.publishDiagnostics?.versionSupport);
        }
        await log('native folders ' + JSON.stringify([params.rootUri, params.workspaceFolders?.map(f => f.uri)]));
        while (require('node:fs').existsSync(__filename + '.hold')) await new Promise(resolve => setTimeout(resolve, 10));
        if (require('node:fs').existsSync(__filename + '.reject')) {
            return send({ id, error: { code: -32603, message: 'fixture rejected initialize' } });
        }
        const capabilities = { completionProvider: { resolveProvider: true } };
        return send({ id, result: { capabilities, serverInfo: { name: 'navigation' } } });
    }
    if (method === 'exit') process.exit(0);
    if (method === 'textDocument/didChange' || method === 'textDocument/didSave' ||
        (${traceOpens} && method === 'textDocument/didOpen')) {
        require('node:fs').appendFileSync(${JSON.stringify(path.join(f.tmp, 'edits.log'))},
            JSON.stringify({ method, params }) + '\\n');
    }
    if (method === 'shutdown' || method === 'textDocument/didSave') {
        // A save releases held requests without restarting the native client.
        for (const reply of pending.splice(0)) await send(reply);
        if (method === 'shutdown') return send({ id, result: null });
        return log('released on save');
    }
    if (${holdOpenReports} && method === 'textDocument/didClose') return log('native close ' + params.textDocument.uri);
    if (method === 'textDocument/didOpen') {
        const { uri } = params.textDocument;
        const version = ${omitOpenVersion} ? undefined : params.textDocument.version;
        await log('native open ' + uri);
        if (${holdOpenReports}) {
            // Deliver the previous open on reopen and the current one on save.
            const previous = pending.shift();
            pending.push({ method: 'textDocument/publishDiagnostics', params: {
                uri, version, diagnostics: [{ range, message: params.textDocument.text.trim() }]
            } });
            if (!previous) return;
            await send(previous);
            return log('previous open report sent');
        }
        if (${unversioned || Boolean(gatedReports)}) {
            const fs = require('node:fs');
            for (const [message, revision] of ${JSON.stringify(gatedReports || [['late v1'], ['fresh v2']])}) {
                const gate = ${JSON.stringify(path.join(f.tmp, 'release-'))} + message;
                fs.watchFile(gate, { interval: 10, persistent: false }, async stat => {
                    if (!stat.nlink) return;
                    fs.unwatchFile(gate);
                    await send({ method: 'textDocument/publishDiagnostics',
                        params: { uri, version: revision, diagnostics: [{ range, message }] } });
                    await log(message + ' sent');
                });
            }
        }
        await send({ method: 'textDocument/publishDiagnostics', params: { uri, version, diagnostics: [
            { range, message: 'unknown type name event' }, { range, message: 'ordinary warning' }
        ] } });
        return log('native diagnostics sent');
    }
    if (${lateSaved} && method === 'textDocument/didChange' && params.textDocument.version === 3) {
        const { uri } = params.textDocument;
        for (const version of [2, 3]) {
            await send({ method: 'textDocument/publishDiagnostics', params: { uri, version, diagnostics: [
                { range, message: 'unknown type name event' }, { range, message: 'report ' + version }
            ] } });
        }
        return log('native v2 then v3 sent');
    }
    if (method === 'textDocument/didChange' && require('node:fs').existsSync(__filename + '.exit')) process.exit(23);
    if (method === 'textDocument/didChange') return log('navigation edit');
    if (id === undefined) return;
    if (method === 'textDocument/completion') {
        return send({ id, result: [{ label: 'native_fixture', data: ++token }] });
    }
    if (method === 'completionItem/resolve') {
        const response = { id, result: { ...params, detail: 'resolved ' + params.data } };
        if (params.data === 2) {
            const fs = require('node:fs');
            const watcher = fs.watch(__dirname, { persistent: false }, async () => {
                if (!fs.existsSync(__filename + '.release')) return;
                watcher.close();
                await send(response);
                await log('released resolve 2');
            });
            return log('resolve 2');
        }
        await log('resolve ' + params.data);
        return send(response);
    }
    if (!${holdReferences} && method === 'textDocument/references' && params.context.includeDeclaration === false) {
        await log('empty native references');
        return send({ id, result: [] });
    }
    const results = {
        'textDocument/definition': location,
        'textDocument/references': [location],
        'textDocument/hover': { contents: 'native_only' },
        'textDocument/documentSymbol': [{ name: 'native_only', kind: 12, range, selectionRange: range }],
        'workspace/symbol': ${JSON.stringify(workspaceSymbols || null)} || [{ name: 'native_only', kind: 12, location }]
    };
    if (${immediateHover} && method === 'textDocument/hover') {
        await log('native hover received');
        return send({ id, result: results[method] });
    }
    if (${immediateHover} && method === 'workspace/symbol') {
        await log('native workspace symbols');
        return send({ id, result: results[method] });
    }
    pending.push({ id, result: results[method] });
    await log('holding ' + method);
});
`);
    const client = makeClient(t, { ...process.env, BASILISK: '', BASILISK_QCC_TRUSTED_ROOTS: roots.join(path.delimiter),
        TMPDIR: staging, BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: clangd }, { deferScopedConfiguration, configuration });
    const folders = roots.map(root => ({ name: path.basename(root), uri: f.uri(root) }));
    client.send({ id: 1, method: 'initialize', params: {
        rootUri: folders[0].uri, workspaceFolders: folders,
        capabilities: { workspace: {
            workspaceFolders: true, configuration: !pushOnly && Boolean(configuration || deferScopedConfiguration || qcc)
        } }
    } });
    await client.receive(m => m.id === 1 && !m.method);
    client.send({ method: 'initialized', params: {} });
    if (pushOnly) client.send({ method: 'workspace/didChangeConfiguration', params: {
        settings: { basilisk: configuration }
    } });
    const ready = fs.existsSync(clangd + '.cjs.hold') ? 'native folders ' : 'clangd initialized (navigation)';
    await client.receive(m => m.params?.message?.includes(ready));
    function open(text, file = f.document) {
        fs.writeFileSync(file, text);
        const uri = f.uri(file);
        client.send({ method: 'textDocument/didOpen', params: {
            textDocument: { uri, languageId: 'c', version: 1, text }
        } });
        return { uri };
    }
    const trace = path.join(f.tmp, 'edits.log');
    const edits = () => fs.existsSync(trace)
        ? fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    return { f, client, open, edits };
}

test('revoking folder access discards pending native navigation replies', { timeout: 12000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { f, client, open } = await navigationClient(t);
    const textDocument = open('event init (t = 0) { }\n');
    const atEvent = { textDocument, position: { line: 0, character: 7 } };
    const requests = [
        [10, 'textDocument/definition', atEvent],
        [11, 'textDocument/references', { ...atEvent, context: { includeDeclaration: true } }],
        [12, 'textDocument/hover', atEvent],
        [13, 'textDocument/documentSymbol', { textDocument }],
        [14, 'workspace/symbol', { query: 'init' }]
    ];
    for (const [id, method, params] of requests) client.send({ id, method, params });
    for (const [, method] of requests) await client.receive(m => m.params?.message === 'holding ' + method);
    client.send({ method: 'workspace/didChangeWorkspaceFolders', params: {
        event: { added: [{ name: 'sibling', uri: f.uri(f.sibling) }], removed: [] }
    } });
    const stale = [];
    for (const [id, method] of requests) {
        const reply = await client.receive(m => m.id === id && !m.method);
        assert.ok('result' in reply, method);
        if (JSON.stringify(reply.result).includes('native_only')) stale.push(method);
    }
    assert.deepEqual(stale, []);
});

for (const trigger of ['edit', 'watched file refresh']) {
    test(`pending navigation ignores text matches after ${trigger}`, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const { LSPErrorCodes } = require('vscode-languageserver/node');
        const { f, client, open } = await navigationClient(t, { holdReferences: true });
        const textDocument = open('int unused; // unused\n');
        const atName = { textDocument, position: { line: 0, character: 7 } };
        const requests = [
            [11, 'textDocument/references', { ...atName, context: { includeDeclaration: false } }]
        ];
        if (trigger === 'edit') requests.push([10, 'textDocument/definition', atName]);
        for (const [id, method, params] of requests) client.send({ id, method, params });
        for (const [, method] of requests) await client.receive(m => m.params?.message === 'holding ' + method);
        if (trigger === 'edit') {
            client.send({ method: 'textDocument/didChange', params: {
                textDocument: { ...textDocument, version: 2 }, contentChanges: [{ text: 'event renamed (t = 0) { }\n' }]
            } });
        } else {
            client.send({ method: 'workspace/didChangeWatchedFiles', params: {
                changes: [{ uri: f.uri(path.join(f.root, '.comphy-basilisk')), type: 2 }]
            } });
        }
        client.send({ method: 'textDocument/didSave', params: { textDocument } });
        await client.receive(m => m.params?.message === 'released on save');
        const replies = await Promise.all(requests.map(([id]) => client.receive(m => m.id === id && !m.method)));
        const unexpected = replies.filter(({ error, result }) => {
            if (error) return error.code !== LSPErrorCodes.ContentModified;
            return result !== null && !(Array.isArray(result) && !result.length);
        });
        assert.deepEqual(unexpected, []);
    });
}

test('empty native references exclude the declaration and same-word comments', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { client, open } = await navigationClient(t);
    const textDocument = open('int unused; // unused\n');
    client.send({ id: 10, method: 'textDocument/references', params: {
        textDocument, position: { line: 0, character: 5 }, context: { includeDeclaration: false }
    } });
    await client.receive(m => m.params?.message === 'empty native references');
    const reply = await client.receive(m => m.id === 10 && !m.method);
    assert.deepEqual(reply.result, []);
});

test('clangd diagnostics respect mode changes on an open document', { timeout: 12000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { client, open } = await navigationClient(t);
    const { uri } = open('event init (t = 0) { }\n');
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
    const warning = 'ordinary warning';
    const all = ['unknown type name event', warning];
    await client.receive(m => published(m) && m.params.diagnostics.some(d => d.message === warning));
    // The fixture sends just one native report. Reapply each display mode to it.
    for (const [diagnosticsMode, expected] of [
        ['all', all], ['filtered', [warning]], ['none', []], ['full', all]
    ]) {
        const offset = client.received.length;
        client.send({ method: 'workspace/didChangeConfiguration', params: {
            settings: { basilisk: { clangd: { diagnosticsMode } } }
        } });
        const report = await client.receive((m, i) => i >= offset && published(m));
        assert.deepEqual(report.params.diagnostics.map(d => d.message), expected, diagnosticsMode);
    }
});

for (const pushOnly of [true, false]) {
    test(`save follows a retargeted directory link within one root (${pushOnly ? 'push' : 'pull'})`, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const text = 'event init (t = 0) { }\n';
        const alias = path.join(f.root, 'current');
        for (const [name, diagnosticsMode] of [['A', 'filtered'], ['B', 'all']]) {
            const dir = path.join(f.root, name);
            fs.mkdirSync(path.join(dir, 'headers'), { recursive: true });
            fs.writeFileSync(path.join(dir, 'headers', 'case.h'), name);
            fs.writeFileSync(path.join(dir, 'drop.c'), text);
            fs.writeFileSync(path.join(dir, '.comphy-basilisk'), JSON.stringify({
                qcc: { includePaths: ['headers'] }, clangd: { diagnosticsMode }
            }));
        }
        const qcc = path.join(f.tmp, 'qcc');
        // Label each check so an earlier qcc result republished by clangd cannot satisfy the save.
        fs.writeFileSync(qcc, `${qccPreamble}
headers=''
for arg in "$@"; do
    dir=\${arg#-I}
    [ -f "$dir/case.h" ] && headers="$headers $(cat "$dir/case.h")"
done
printf '%s:1:1: warning: %s includes%s\\n' "$input" "$(readlink "$BASILISK_QCC_TRUSTED_ROOTS/current")" "$headers" >&2
`, { mode: 0o700 });
        const { client, open } = await navigationClient(t, {
            f, qcc, pushOnly, configuration: { clangd: { mode: 'augment' } }
        });
        fs.symlinkSync('A', alias, 'dir');
        const textDocument = open(text, path.join(alias, 'drop.c'));
        const messages = async name => {
            const report = await client.receive(m => m.method === 'textDocument/publishDiagnostics' &&
                m.params.uri === textDocument.uri && m.params.diagnostics.some(d => d.source === 'clangd') &&
                m.params.diagnostics.some(d => d.source === 'qcc' && d.message.startsWith(name + ' includes')));
            return report.params.diagnostics.map(d => d.message);
        };
        assert.deepEqual(await messages('A'), ['ordinary warning', 'A includes A']);
        assert.equal(client.received.some(m => m.method === 'workspace/configuration' &&
            m.params.items[0].scopeUri === textDocument.uri), !pushOnly);
        fs.unlinkSync(alias);
        fs.symlinkSync('B', alias, 'dir');
        client.send({ method: 'textDocument/didSave', params: { textDocument } });
        assert.deepEqual(await messages('B'), ['unknown type name event', 'ordinary warning', 'B includes B']);
    });
}

test('lifting a clangd opt-out never replays a save through a retargeted directory link', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { f, client, open, edits } = await navigationClient(t, { immediateHover: true, traceOpens: true });
    const alias = path.join(f.root, 'current');
    for (const name of ['A', 'B']) fs.mkdirSync(path.join(f.root, name));
    fs.writeFileSync(path.join(f.root, 'B', 'drop.c'), 'int other;\n');
    fs.symlinkSync('A', alias, 'dir');
    const saved = 'int original;\n';
    const dirty = 'int edited;\n';
    const textDocument = open(saved, path.join(alias, 'drop.c'));
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
    await client.receive(m => published(m) && m.params.diagnostics.some(d => d.source === 'clangd'));
    const change = { method: 'textDocument/didChange', params: {
        textDocument: { ...textDocument, version: 2 }, contentChanges: [{ text: dirty }]
    } };
    client.send(change);
    await client.receive(m => m.params?.message === 'navigation edit');
    const config = path.join(f.root, '.comphy-basilisk');
    const watch = type => client.send({ method: 'workspace/didChangeWatchedFiles', params: {
        changes: [{ uri: f.uri(config), type }]
    } });
    fs.writeFileSync(config, JSON.stringify({ clangd: { enabled: false } }));
    const disabled = client.received.length;
    watch(1);
    await client.receive((m, i) => i >= disabled && published(m) && !m.params.diagnostics.length);
    fs.unlinkSync(alias);
    fs.symlinkSync('B', alias, 'dir');
    fs.unlinkSync(config);
    const restored = client.received.length;
    watch(3);
    await client.receive((m, i) => i >= restored && m.params?.message === 'native open ' + textDocument.uri);
    // The hover reply drains any replayed edits following the new didOpen.
    client.send({ id: 10, method: 'textDocument/hover', params: { textDocument, position: { line: 0, character: 5 } } });
    assert.match(JSON.stringify((await client.receive(m => m.id === 10 && !m.method)).result), /native_only/);
    const opened = (version, text) => ({ method: 'textDocument/didOpen', params: {
        textDocument: { ...textDocument, languageId: 'c', version, text }
    } });
    assert.deepEqual(edits(), [opened(1, saved), change, opened(2, dirty)]);
});

test('a watched-file refresh retains clangd diagnostics awaiting scoped settings', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { client, open } = await navigationClient(t, { deferScopedConfiguration: true });
    const { uri } = open('event init (t = 0) { }\n');
    const scoped = m => m.method === 'workspace/configuration' && m.params.items[0].scopeUri === uri;
    const sent = m => m.params?.message === 'native diagnostics sent';
    const first = await client.receive(scoped);
    // The marker follows the fixture's only report on the same stream.
    await client.receive(sent);
    const offset = client.received.length;
    client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri, type: 2 }] } });
    const next = await client.receive(m => scoped(m) && m.id !== first.id);
    client.send({ id: next.id, result: [{ clangd: { diagnosticsMode: 'filtered' } }] });
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
    await client.receive((m, i) => i >= offset && published(m));
    client.send({ id: first.id, result: [{ clangd: { diagnosticsMode: 'none' } }] });
    // Drain the older reply with a local request that never calls clangd.
    client.send({ id: 10, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
    await client.receive(m => m.id === 10 && !m.method);
    assert.equal(client.received.filter(sent).length, 1);
    const last = client.received.filter(published).at(-1);
    assert.deepEqual(last.params.diagnostics.map(d => [d.source, d.message]), [['clangd', 'ordinary warning']]);
});

test('saved clangd diagnostics stay filtered against the saved text', { timeout: 12000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const qcc = path.join(fixture(t).tmp, 'qcc');
    fs.writeFileSync(qcc, `${qccPreamble}
while [ -f "$0.hold" ]; do sleep 0.02; done
echo "$input:1:1: warning: compiler result" >&2
`, { mode: 0o700 });
    const { client, open } = await navigationClient(t, { qcc });
    const text = 'event init (t = 0) { }\n';
    const { uri } = open(text);
    const report = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri &&
        m.params.diagnostics.some(d => d.message === 'compiler result');
    const native = m => m.params.diagnostics.filter(d => d.source === 'clangd').map(d => d.message);
    const initial = await client.receive(m => report(m) && native(m).length);
    assert.deepEqual(native(initial), ['ordinary warning']);
    // Hold the save check until clangd has received a newer, unsaved first line.
    fs.writeFileSync(qcc + '.hold', '');
    const offset = client.received.length;
    client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
    client.send({ method: 'textDocument/didChange', params: {
        textDocument: { uri, version: 2 }, contentChanges: [{ text: '\n' + text }]
    } });
    await client.receive(m => m.params?.message === 'navigation edit');
    fs.unlinkSync(qcc + '.hold');
    const saved = await client.receive((m, i) => i >= offset && report(m));
    assert.deepEqual(native(saved), ['ordinary warning']);
});

async function openNewDocument(t, { existing = false, trusted = true, globalConfiguration } = {}) {
    const f = fixture(t);
    const file = path.join(f.root, 'first.c');
    const uri = f.uri(file);
    const client = makeClient(t, { ...process.env, BASILISK: '', BASILISK_QCC_TRUSTED_ROOTS: trusted ? f.root : '',
        BASILISK_QCC_PATH: '', BASILISK_CLANGD_PATH: '' }, { deferScopedConfiguration: true, globalConfiguration });
    client.send({ id: 1, method: 'initialize', params: {
        rootUri: f.uri(f.root), capabilities: { workspace: { configuration: true } }
    } });
    await client.receive(m => m.id === 1 && !m.method);
    client.send({ method: 'initialized', params: {} });
    const text = 'scalar field;\n';
    if (existing) fs.writeFileSync(file, text);
    client.send({ method: 'textDocument/didOpen', params: {
        textDocument: { uri, version: 1, languageId: 'c', text }
    } });
    const scoped = m => m.method === 'workspace/configuration' && m.params.items[0].scopeUri === uri;
    const first = await client.receive(scoped);
    return { client, file, uri, text, scoped, first };
}

for (const order of ['file lost after edit', 'save reply first', 'replacement reply first']) {
    test(`save-only retry retains the v1 hint after a failed on-type lookup, ${order}`, { timeout: 10000 }, async t => {
        const { client, file, uri, scoped, first } = await openNewDocument(t, {
            existing: true, globalConfiguration: { diagnosticsOnType: true, diagnosticsOnSave: false }
        });
        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
        const reply = ({ id }) => client.send({ id, result: [{ diagnosticsOnType: false, diagnosticsOnSave: true }] });
        const drain = async id => {
            client.send({ id, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
            assert.equal((await client.receive(m => m.id === id && !m.method)).result.data[0], 1);
        };
        client.send({ id: first.id, error: { code: -32603, message: 'scope unavailable' } });
        const initial = (await client.receive(published)).params.diagnostics;
        assert.match(initial[0].message, /Field 'field'/);
        client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
        const save = await client.receive(m => scoped(m) && m !== first);
        // Earlier file loss lets the edit request replacement settings before the save reply.
        const late = order === 'file lost after edit';
        if (!late) fs.unlinkSync(file);
        client.send({ method: 'textDocument/didChange', params: {
            textDocument: { uri, version: 2 }, contentChanges: [{ text: '\nscalar field[];\n' }]
        } });
        await drain(10);
        if (late) {
            fs.unlinkSync(file);
            reply(save);
        }
        const replacement = await client.receive(m => scoped(m) && m !== first && m !== save);
        const reversed = order === 'replacement reply first';
        if (!late) {
            reply(reversed ? replacement : save);
            await drain(11);
        }
        reply(reversed ? save : replacement);
        await drain(12);
        assert.deepEqual(client.received.filter(published).at(-1).params.diagnostics, initial);
    });
}

for (const [state, save, restored, failed] of [
    ['missing file', true, false, false],
    ['restored file', true, true, false],
    ['failed lookup after save', true, false, true],
    ['failed lookup without save', false, false, true]
]) {
    test(`pending opening hints follow the last save with a ${state}`, { timeout: 10000 }, async t => {
        const { client, file, uri, text, scoped, first } = await openNewDocument(t, { existing: true });
        const textDocument = { uri };
        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
        const edit = (version, text) => client.send({ method: 'textDocument/didChange', params: {
            textDocument: { uri, version }, contentChanges: [{ text }]
        } });
        const corrected = 'scalar field[];\n';
        if (save) {
            edit(2, corrected);
            fs.writeFileSync(file, corrected);
            client.send({ method: 'textDocument/didSave', params: { textDocument } });
            // Confirm the save was received before removing its file.
            client.send({ id: 10, method: 'textDocument/semanticTokens/full', params: { textDocument } });
            await client.receive(m => m.id === 10 && !m.method);
        }
        fs.renameSync(file, file + '.away');
        edit(save ? 3 : 2, corrected + 'scalar draft;\n');
        const missing = await client.receive(m => scoped(m) && m !== first);
        if (restored) fs.renameSync(file + '.away', file);
        client.deferScoped(false);
        const reply = m => client.send({ id: m.id, result: [{ diagnosticsOnSave: true, diagnosticsOnType: false }] });
        if (failed) client.send({ id: missing.id, error: { code: -32603, message: 'settings unavailable' } });
        else reply(missing);
        reply(first);
        await client.receive(published);
        client.send({ id: 11, method: 'textDocument/semanticTokens/full', params: { textDocument } });
        await client.receive(m => m.id === 11 && !m.method);
        const reports = client.received.filter(published).map(m => m.params.diagnostics);
        if (save) assert.deepEqual(reports.flat(), []);
        else assert.deepEqual(reports.at(-1), require('../lsp/diagnostics').quickValidate(text));
    });
}

for (const [removed, failed] of [[false, false], [true, false], [true, true]]) {
    const action = removed ? 'drops the v2 hint after file loss' : 'keeps the v2 hint after a dirty edit';
    test(`a pending watched refresh ${action}${failed ? ' with a failed lookup' : ''}`, { timeout: 10000 }, async t => {
        const { client, file, uri, scoped, first } = await openNewDocument(t, { existing: true });
        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
        const reply = ({ id }) => client.send({ id, result: [{ diagnosticsOnSave: true, diagnosticsOnType: false }] });
        const edit = (version, text) => client.send({ method: 'textDocument/didChange', params: {
            textDocument: { uri, version }, contentChanges: [{ text }]
        } });
        const drain = async id => {
            client.send({ id, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
            await client.receive(m => m.id === id && !m.method);
        };
        reply(first);
        await client.receive(published);
        const start = client.received.length;
        client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri, type: 2 }] } });
        const pending = await client.receive((m, i) => i >= start && scoped(m));
        const second = 'scalar second;\n';
        edit(2, second);
        fs.writeFileSync(file, second);
        client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
        await drain(10);
        if (removed) fs.unlinkSync(file);
        edit(3, 'scalar second[];\n');
        await drain(11);
        // A distinct lookup proves the server observed the gap before either reply.
        if (removed) {
            const missing = await client.receive((m, i) => i >= start && scoped(m) && m !== pending);
            if (failed) client.send({ id: missing.id, error: { code: -32603, message: 'settings unavailable' } });
            else reply(missing);
        }
        reply(pending);
        await client.receive((m, i) => i >= start && published(m));
        await drain(12);
        client.send({ id: 13, method: 'shutdown', params: null });
        await client.receive(m => m.id === 13 && !m.method);
        const stopped = once(client.proc, 'exit');
        client.send({ method: 'exit', params: null });
        assert.deepEqual(await stopped, [0, null]);
        const reports = client.received.slice(start).filter(published).map(m => m.params.diagnostics);
        assert.deepEqual(reports.at(-1), removed ? [] : require('../lsp/diagnostics').quickValidate(second));
        if (removed) assert.deepEqual(reports.flat(), []);
    });
}

test('first save refreshes settings requested before the file existed', { timeout: 10000 }, async t => {
    const { client, file, uri, text, scoped, first } = await openNewDocument(t);
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
    // The lookup starts before file creation and resolves before didSave.
    // A client can supply different values once the file exists.
    fs.writeFileSync(file, text);
    const offset = client.received.length;
    client.send({ id: first.id, result: [{ maxNumberOfProblems: 0 }] });
    const next = await client.receive((m, i) => i >= offset && (scoped(m) || published(m)));
    assert.ok(scoped(next), 'missing-file preferences must not be applied to the created file');
    client.send({ id: next.id, result: [{ maxNumberOfProblems: 1 }] });
    await client.receive(published);
    const start = client.received.length;
    client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
    const report = await client.receive((m, i) => i >= start && published(m));
    assert.deepEqual(report.params.diagnostics.map(d => d.source), ['basilisk-lsp']);
    assert.equal(client.received.filter(scoped).length, 2);
});

async function firstSaveWithPendingSettings(t, diagnosticsOnType) {
    const { client, file, uri, text: original, scoped, first } = await openNewDocument(t);
    let text = original;
    // Semantic tokens read the buffer without waiting for scoped settings.
    const tokens = async id => {
        client.send({ id, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
        return (await client.receive(m => m.id === id && !m.method)).result.data;
    };
    if (diagnosticsOnType) {
        text = '\nscalar edited;\n';
        client.send({ method: 'textDocument/didChange', params: {
            textDocument: { uri, version: 2 }, contentChanges: [{ text }]
        } });
        // The scalar moved to line 1 while the file was still missing.
        assert.equal((await tokens(10))[0], 1);
    }
    fs.writeFileSync(file, text);
    client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
    const next = await client.receive(m => scoped(m) && m.id !== first.id);
    client.send({ id: next.id, result: [{ diagnosticsOnType, diagnosticsOnSave: false }] });
    client.send({ id: first.id, result: [{ maxNumberOfProblems: 0 }] });
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
    await client.receive(published);
    await tokens(11);
    return client.received.filter(published).at(-1);
}

test('first save with checks off still finishes pending open diagnostics', { timeout: 10000 }, async t => {
    const report = await firstSaveWithPendingSettings(t, false);
    assert.deepEqual(report.params.diagnostics.map(d => d.source), ['basilisk-lsp']);
});

test('first save preserves a pending on-type check when save checks are off', { timeout: 10000 }, async t => {
    const report = await firstSaveWithPendingSettings(t, true);
    assert.equal(report.params.diagnostics.length, 1);
    assert.match(report.params.diagnostics[0].message, /Field 'edited'/);
});

test('an early watched-file refresh does not cancel installed documentation', { timeout: 10000 }, async t => {
    const f = fixture(t);
    fs.writeFileSync(path.join(f.sibling, 'fixture.h'), '/** Installed fixture help */\nint fixture_help (int n);\n');
    const client = makeClient(t, { ...process.env, BASILISK: f.sibling, BASILISK_QCC_TRUSTED_ROOTS: '',
        BASILISK_QCC_PATH: '', BASILISK_CLANGD_PATH: '' }, { deferGlobalConfiguration: true });
    const uri = f.uri(f.document);
    client.send({ id: 1, method: 'initialize', params: {
        rootUri: f.uri(f.root), capabilities: { workspace: { configuration: true } }
    } });
    await client.receive(m => m.id === 1 && !m.method);
    client.send({ method: 'initialized', params: {} });
    const global = m => m.method === 'workspace/configuration' && !m.params.items[0].scopeUri;
    const first = await client.receive(global);
    client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri, type: 2 }] } });
    const second = await client.receive(m => global(m) && m.id !== first.id);
    for (const { id } of [second, first]) client.send({ id, result: [{}] });
    client.send({ method: 'textDocument/didOpen', params: {
        textDocument: { uri, version: 1, languageId: 'c', text: 'fixture_help (2);\n' }
    } });
    await client.receive(m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri);
    for (let id = 10; id < 30; id++) {
        client.send({ id, method: 'textDocument/hover', params: {
            textDocument: { uri }, position: { line: 0, character: 2 }
        } });
        const reply = await client.receive(m => m.id === id && !m.method);
        if (reply.result?.contents?.value?.includes('Installed fixture help')) return;
    }
    assert.fail('Installed documentation missing after startup');
});

test('project qcc includes precede the effective client include list', { timeout: 12000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const qcc = path.join(f.tmp, 'qcc');
    const log = path.join(f.tmp, 'argv');
    const config = includePaths => ({ qcc: { includePaths } });
    for (const name of ['project', 'global', 'scoped']) fs.mkdirSync(path.join(f.root, name));
    fs.writeFileSync(path.join(f.root, '.comphy-basilisk'), JSON.stringify(config(['project'])));
    fs.writeFileSync(qcc, `${qccPreamble}
printf '%s\\n' "$@" > "$LOG"
echo "$input:1:1: warning: recorded" >&2
`, { mode: 0o700 });
    const client = makeClient(t, { ...process.env, BASILISK: '', LOG: log,
        BASILISK_QCC_TRUSTED_ROOTS: f.root, BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: ''
    }, { deferScopedConfiguration: true, deferGlobalConfiguration: true });
    client.send({ id: 1, method: 'initialize', params: {
        rootUri: f.uri(f.root), capabilities: { workspace: { configuration: true } }
    } });
    await client.receive(m => m.id === 1 && !m.method);
    client.send({ method: 'initialized', params: {} });
    const reply = async (uri, paths) => {
        const { id } = await client.receive(m => m.method === 'workspace/configuration' &&
            m.params.items[0].scopeUri === uri);
        client.send({ id, result: [config(paths)] });
    };
    await reply(undefined, ['global']);
    const orders = [];
    for (const paths of [['global'], ['scoped'], []]) {
        const file = path.join(f.root, (paths[0] || 'empty') + '.c');
        const uri = f.uri(file);
        const text = 'int value;\n';
        fs.writeFileSync(file, text);
        client.send({ method: 'textDocument/didOpen', params: {
            textDocument: { uri, version: 1, languageId: 'c', text }
        } });
        await reply(uri, paths);
        await client.receive(m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri &&
            m.params.diagnostics.some(d => d.message === 'recorded'));
        const args = fs.readFileSync(log, 'utf8').trim().split('\n');
        orders.push(args.filter(arg => arg.startsWith('-I')).map(arg => arg.slice(2)).map(dir =>
            path.relative(fs.realpathSync(f.root), fs.realpathSync(dir)) || '.'));
    }
    assert.deepEqual(orders, [
        ['.', 'project', 'global'], ['.', 'project', 'scoped'], ['.', 'project']
    ]);
});

async function checkClangdOptOut(t, project, requested) {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const config = path.join(f.root, '.comphy-basilisk');
    const clangd = path.join(f.tmp, 'clangd');
    fs.writeFileSync(config, JSON.stringify({ clangd: project }));
    fs.writeFileSync(clangd, '#!/bin/sh\necho invoked >> "$0.calls"\nexit 1\n', { mode: 0o700 });
    const client = makeClient(t, { ...process.env, BASILISK: '', BASILISK_QCC_TRUSTED_ROOTS: f.root,
        BASILISK_QCC_PATH: '', BASILISK_CLANGD_PATH: clangd
    }, { configuration: { clangd: requested } });
    client.send({ id: 1, method: 'initialize', params: {
        rootUri: f.uri(f.root), capabilities: { workspace: { configuration: true } }
    } });
    await client.receive(m => m.id === 1 && !m.method);
    client.send({ method: 'initialized', params: {} });
    const uri = f.uri(f.document);
    client.send({ method: 'textDocument/didOpen', params: {
        textDocument: { uri, version: 1, languageId: 'c', text: 'int sample;\n' }
    } });
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
    await client.receive(published);
    // Diagnostics can arrive while clangd is still starting.
    async function refresh(type) {
        const start = client.received.length;
        client.send({ method: 'workspace/didChangeWatchedFiles', params: {
            changes: [{ uri: f.uri(config), type }]
        } });
        await client.receive((m, i) => i >= start && published(m));
    }
    await refresh(2);
    // A truncated or malformed file must not turn an opt-out into a launch.
    for (const value of ['', '{"clangd":']) {
        fs.writeFileSync(config, value);
        await refresh(2);
    }
    const ranWhileDisabled = fs.existsSync(clangd + '.calls');
    fs.unlinkSync(config);
    const removed = client.received.length;
    await refresh(3);
    await client.receive((m, i) => i >= removed && m.method === 'window/logMessage' &&
        m.params.message.startsWith('clangd exited'));
    assert.equal(ranWhileDisabled, false);
    assert.equal(fs.readFileSync(clangd + '.calls', 'utf8'), 'invoked\n',
        'only removing the restriction enables the fixture');
}

test('a project can disable clangd when the client only specifies proxy mode', { timeout: 10000 },
    t => checkClangdOptOut(t, { enabled: false }, { mode: 'proxy' }));

const explicitAugment = { enabled: true, mode: 'augment' };
test('project enabled:false prevents an explicit clangd launch', { timeout: 10000 },
    t => checkClangdOptOut(t, { enabled: false }, explicitAugment));
test('project mode:disabled prevents an explicit clangd launch', { timeout: 10000 },
    t => checkClangdOptOut(t, { mode: 'disabled' }, explicitAugment));

test('project diagnostics mode applies without accepting project launch options', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const other = path.join(f.root, 'other-clangd');
    fs.writeFileSync(other, '#!/bin/sh\necho invoked > "$0.called"\nexit 1\n', { mode: 0o700 });
    const config = path.join(f.root, '.comphy-basilisk');
    fs.writeFileSync(config, JSON.stringify({ clangd: {
        diagnosticsMode: 'all', path: other, args: ['--project-argument']
    } }));
    const { client, open } = await navigationClient(t, { f, configuration: { clangd: { mode: 'proxy' } } });
    const { uri } = open('event init (t = 0) { }\n');
    const reported = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri &&
        m.params.diagnostics.some(d => d.message === 'ordinary warning');
    const expected = ['unknown type name event', 'ordinary warning'];
    assert.deepEqual((await client.receive(reported)).params.diagnostics.map(d => d.message), expected);
    const start = client.received.length;
    client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri: f.uri(config), type: 2 }] } });
    const scoped = await client.receive((m, i) => i >= start && m.method === 'workspace/configuration' &&
        m.params.items[0].scopeUri === uri);
    const refreshed = await client.receive((m, i) => i > client.received.indexOf(scoped) && reported(m));
    assert.deepEqual(refreshed.params.diagnostics.map(d => d.message), expected);
    assert.equal(fs.existsSync(other + '.called'), false);
    assert.doesNotMatch(fs.readFileSync(path.join(f.tmp, 'clangd.args'), 'utf8'), /--project-argument/);
    const logs = client.received.filter(m => m.method === 'window/logMessage').map(m => m.params.message);
    assert.ok(!logs.some(line => /other-clangd|--project-argument/.test(line)));
    const ignored = logs.filter(line => /ignor/i.test(line) && /project|\.comphy-basilisk/i.test(line));
    assert.equal(ignored.length, 1);
    assert.ok(!ignored[0].includes(path.basename(f.tmp)));
    assert.match(ignored[0], /BASILISK_CLANGD_PATH/);
    assert.match(ignored[0], /include ?paths|diagnostics? ?mode|opt.out|disable/i);
});

test('the server explains ignored client launch settings without echoing their values', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const override = path.join(f.root, 'client-override');
    const configuration = {
        qccPath: override, basiliskPath: override,
        clangd: { mode: 'augment', path: override, args: [override], compileCommandsDir: override, fallbackFlags: [override] }
    };
    const { client, open } = await navigationClient(t, { f, configuration });
    const { uri } = open('int field;\n');
    await client.receive(m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri &&
        m.params.diagnostics.some(d => d.source === 'clangd'));
    assert.ok(!fs.readFileSync(path.join(f.tmp, 'clangd.args'), 'utf8').includes(override));
    const logs = client.received.filter(m => m.method === 'window/logMessage').map(m => m.params.message);
    assert.equal(logs.some(line => line.includes(override)), false);
    const ignored = logs.filter(line => /ignor/i.test(line) && line.includes('compileCommandsDir'));
    assert.equal(ignored.length, 1);
    assert.match(ignored[0], /BASILISK_QCC_PATH/);
    assert.match(ignored[0], /BASILISK_CLANGD_PATH/);
});

async function checkPendingHover(t, restored) {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { LSPErrorCodes } = require('vscode-languageserver/node');
    const { f, client } = await navigationClient(t, { deferScopedConfiguration: true, immediateHover: true });
    const file = path.join(f.root, 'new.c');
    const textDocument = { uri: f.uri(file) };
    const text = 'event init (t = 0) { }\n';
    if (restored) fs.writeFileSync(file, text);
    client.send({ method: 'textDocument/didOpen', params: {
        textDocument: { ...textDocument, languageId: 'c', version: 1, text }
    } });
    const scoped = m => m.method === 'workspace/configuration' && m.params.items[0].scopeUri === textDocument.uri;
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
    const first = await client.receive(scoped);
    if (restored) {
        client.send({ id: first.id, result: [{ clangd: { enabled: true } }] });
        await client.receive(m => published(m) && m.params.diagnostics.some(d => d.source === 'clangd'));
        // Remove the file silently so clangd still has the original open version.
        fs.unlinkSync(file);
    }
    client.send({ id: 10, method: 'textDocument/hover', params: { textDocument, position: { line: 0, character: 2 } } });
    // An admitted document requests fresh settings while its path is missing.
    const pending = restored ? await client.receive(m => scoped(m) && m.id !== first.id) : first;
    client.send({ id: 11, method: 'textDocument/semanticTokens/full', params: { textDocument } });
    await client.receive(m => m.id === 11 && !m.method);
    const offset = client.received.length;
    fs.writeFileSync(file, text);
    client.send({ method: 'textDocument/didSave', params: { textDocument } });
    const saved = await client.receive((m, i) => i >= offset && scoped(m));
    client.send({ id: saved.id, result: [{ clangd: { enabled: false } }] });
    await client.receive((m, i) => i >= offset && published(m));
    client.send({ id: pending.id, result: [{ clangd: { enabled: true } }] });
    const reply = await client.receive(m => m.id === 10 && !m.method);
    if (reply.error) assert.equal(reply.error.code, LSPErrorCodes.ContentModified);
    assert.deepEqual({
        sent: client.received.some(m => m.params?.message === 'native hover received'),
        returned: JSON.stringify(reply).includes('native_only')
    }, { sent: false, returned: false });
}

test('first save invalidates pending hover settings without a version change', { timeout: 10000 },
    t => checkPendingHover(t, false));

test('restoring an open file invalidates pending hover settings without a version change', { timeout: 10000 },
    t => checkPendingHover(t, true));

test('pushed qcc includes follow the open document in a multi-root workspace', { timeout: 12000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const qcc = path.join(f.tmp, 'qcc');
    const log = path.join(f.tmp, 'argv');
    const roots = [f.root, f.sibling];
    const folders = roots.map(root => ({ name: path.basename(root), uri: f.uri(root) }));
    const project = (root, headers) => {
        const file = path.join(root, '.comphy-basilisk');
        fs.mkdirSync(path.join(root, headers));
        fs.writeFileSync(file, JSON.stringify({ qcc: { includePaths: [headers] } }));
        return f.uri(file);
    };
    project(f.root, 'first');
    project(f.sibling, 'second');
    for (const root of roots) fs.mkdirSync(path.join(root, 'client'));
    fs.writeFileSync(qcc, `${qccPreamble}
printf '%s\\n' "$@" > "$LOG"
echo "$input:1:1: warning: recorded" >&2
`, { mode: 0o700 });
    const client = makeClient(t, { ...process.env, BASILISK: '', LOG: log,
        BASILISK_QCC_TRUSTED_ROOTS: roots.join(path.delimiter), BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: '' });
    client.send({ id: 1, method: 'initialize', params: {
        rootUri: folders[0].uri, workspaceFolders: folders, capabilities: { workspace: { workspaceFolders: true } }
    } });
    await client.receive(m => m.id === 1 && !m.method);
    client.send({ method: 'initialized', params: {} });
    const ready = m => m.params?.message?.includes('initialized with qcc support');
    const initial = await client.receive(ready);
    client.send({ method: 'workspace/didChangeConfiguration', params: {
        settings: { basilisk: { qcc: { includePaths: ['client'] } } }
    } });
    await client.receive(m => ready(m) && m !== initial);
    const uri = f.uri(f.other);
    const check = async (method, params) => {
        const offset = client.received.length;
        client.send({ method, params });
        await client.receive((m, i) => i >= offset && m.method === 'textDocument/publishDiagnostics' &&
            m.params.uri === uri && m.params.diagnostics.some(d => d.message === 'recorded'));
        const args = fs.readFileSync(log, 'utf8').trim().split('\n');
        return args.filter(arg => arg.startsWith('-I')).map(arg => arg.slice(2)).map(dir =>
            path.relative(fs.realpathSync(f.sibling), fs.realpathSync(dir)) || '.');
    };
    const opened = await check('textDocument/didOpen', {
        textDocument: { uri, version: 1, languageId: 'c', text: fs.readFileSync(f.other, 'utf8') }
    });
    const watched = await check('workspace/didChangeWatchedFiles', {
        changes: [{ uri: project(f.sibling, 'changed'), type: 2 }]
    });
    const removed = await check('workspace/didChangeWorkspaceFolders', {
        event: { added: [], removed: [folders[0]] }
    });
    assert.equal(client.received.some(m => m.method === 'workspace/configuration'), false);
    assert.deepEqual([opened, watched, removed], [
        ['.', 'second', 'client'], ['.', 'changed', 'client'], ['.', 'changed', 'client']
    ]);
});

for (const [disabledFirst, explicit] of [[true, false], [false, false], [true, true], [false, true]]) {
    const order = disabledFirst ? 'first' : 'last';
    const requested = explicit ? explicitAugment : { mode: 'proxy' };
    test(`per-root clangd opt-out with the disabled folder ${order} in ${requested.mode} mode`, { timeout: 8000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const config = path.join(f.root, '.comphy-basilisk');
        fs.writeFileSync(config, JSON.stringify({ clangd: { enabled: false } }));
        const roots = disabledFirst ? [f.root, f.sibling] : [f.sibling, f.root];
        const { client, open } = await navigationClient(t, {
            f, roots, immediateHover: true, configuration: { clangd: requested }
        });
        const docs = [f.document, f.other].map(file => open('event init (t = 0) { }\n', file));
        for (const { uri } of docs) {
            await client.receive(m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri);
        }
        // Check both roots again after reloading the same project opt-out.
        const offset = client.received.length;
        client.send({ method: 'workspace/didChangeWatchedFiles', params: {
            changes: [{ uri: f.uri(config), type: 2 }]
        } });
        const native = [];
        for (const [i, textDocument] of docs.entries()) {
            await client.receive((m, n) => n >= offset && m.method === 'workspace/configuration' &&
                m.params.items[0].scopeUri === textDocument.uri);
            const id = 10 + i;
            client.send({ id, method: 'textDocument/hover', params: {
                textDocument, position: { line: 0, character: 7 }
            } });
            const reply = await client.receive(m => m.id === id && !m.method);
            assert.ok('result' in reply);
            native.push(JSON.stringify(reply.result).includes('native_only'));
        }
        assert.deepEqual(native, [false, true]);
        const list = prefix => client.received.map(m => m.params?.message)
            .filter(value => value?.startsWith(prefix)).map(value => value.slice(prefix.length));
        const enabled = f.uri(f.sibling);
        assert.deepEqual(list('native folders ').map(value => JSON.parse(value)), [[enabled, [enabled]]]);
        assert.deepEqual(list('native open '), [docs[1].uri]);
        client.send({ id: 12, method: 'workspace/symbol', params: { query: 'init' } });
        const symbols = (await client.receive(m => m.id === 12 && !m.method)).result;
        assert.deepEqual(symbols.map(s => s.location.uri).sort(), docs.map(d => d.uri).sort());
    });
}

for (const [diagnosticsMode, openFirst, onRestore, rejectMissing] of [
    ['none', false], ['all', false], ['none', true], ['all', true],
    ['none', true, 'two hovers'], ['all', true, 'two hovers'], ['none', true, 'edit'],
    ['none', true, 'save checks off'], ['none', true, 'save checks off', true]
]) {
    const order = rejectMissing ? 'save checks off, obsolete lookup fails' :
        onRestore ?? (openFirst ? 'open settings first' : 'hover settings first');
    const secondHover = onRestore === 'two hovers';
    test(`silent file restoration honours project diagnostics mode ${diagnosticsMode}, ${order}`, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        fs.writeFileSync(path.join(f.root, '.comphy-basilisk'), JSON.stringify({ clangd: { diagnosticsMode } }));
        const { client, open } = await navigationClient(t, { f, deferScopedConfiguration: true, immediateHover: true });
        const text = 'event init (t = 0) { }\nscalar field;\n';
        const textDocument = open(text);
        const scoped = m => m.method === 'workspace/configuration' && m.params.items[0].scopeUri === textDocument.uri;
        const initial = await client.receive(scoped);
        await client.receive(m => m.params?.message === 'native diagnostics sent');
        // While the native report waits for settings, a hover sees the missing file.
        fs.unlinkSync(f.document);
        const sendHover = id => client.send({ id, method: 'textDocument/hover', params: {
            textDocument, position: { line: 0, character: 2 }
        } });
        sendHover(10);
        const missing = await client.receive(m => scoped(m) && m.id !== initial.id);
        const settings = { diagnosticsOnType: false, diagnosticsOnSave: onRestore !== 'save checks off' };
        const reply = m => client.send({ id: m.id, result: [settings] });
        // Semantic tokens drain earlier local work without changing the document or its settings.
        const barrier = async id => {
            client.send({ id, method: 'textDocument/semanticTokens/full', params: { textDocument } });
            await client.receive(m => m.id === id && !m.method);
        };
        if (openFirst) {
            reply(initial);
            await barrier(11);
        }
        fs.writeFileSync(f.document, text);
        if (secondHover) {
            // The restored hover can share the pending lookup or start another.
            sendHover(14);
        } else if (onRestore === 'save checks off') {
            client.send({ method: 'textDocument/didSave', params: { textDocument } });
        } else if (onRestore === 'edit') {
            // Correct the field in v2. With on-type checks off, v1's warning must survive.
            client.send({ method: 'textDocument/didChange', params: {
                textDocument: { ...textDocument, version: 2 }, contentChanges: [{ text: 'scalar field[];\n' }]
            } });
        }
        if (onRestore) await barrier(15);
        if (rejectMissing) client.send({ id: missing.id, error: { code: -32603, message: 'fixture error' } });
        else reply(missing);
        const hover = await client.receive(m => m.id === 10 && !m.method);
        if (!openFirst) reply(initial);
        await barrier(12);
        const fresh = client.received.find(m => scoped(m) && m !== initial && m !== missing);
        if (fresh) {
            reply(fresh);
            await barrier(13);
        }
        if (secondHover) {
            const restored = await client.receive(m => m.id === 14 && !m.method);
            assert.ok('result' in restored);
        } else {
            assert.equal(client.received.some(m => m.params?.message === 'native hover received'), false);
        }
        assert.equal(JSON.stringify(hover).includes('native_only'), false);
        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
        const reports = client.received.filter(published).map(m => m.params.diagnostics);
        const native = d => d.source === 'clangd';
        if (diagnosticsMode === 'none') assert.deepEqual(reports.flat().filter(native), []);
        const last = reports.at(-1);
        assert.ok(last?.some(d => d.source === 'basilisk-lsp' && d.message.includes("Field 'field'")),
            'missing local diagnostic for the open document');
        if (diagnosticsMode === 'all') {
            assert.deepEqual(last.filter(native).map(d => d.message), ['unknown type name event', 'ordinary warning']);
        }
    });
}

async function checkNestedOptOut(t, viaLink) {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const dir = path.join(f.root, 'case');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, '.comphy-basilisk'), JSON.stringify({ clangd: { enabled: false } }));
    const { client, open } = await navigationClient(t, {
        f, immediateHover: true, configuration: { clangd: explicitAugment }
    });
    const file = path.join(dir, 'nested.c');
    const alias = path.join(f.root, 'linked.c');
    if (viaLink) fs.symlinkSync(file, alias);
    const nested = open('event before (t = 0) { }\n', viaLink ? alias : file);
    const sibling = open('event sibling (t = 0) { }\n');
    for (const { uri } of [nested, sibling]) {
        await client.receive(m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri);
    }
    client.send({ method: 'textDocument/didChange', params: {
        textDocument: { ...nested, version: 2 }, contentChanges: [{ text: 'event edited (t = 0) { }\n' }]
    } });
    // The sibling's native reply also drains the fixture's earlier notifications.
    const nativeHover = [];
    for (const [id, textDocument] of [[10, nested], [11, sibling]]) {
        client.send({ id, method: 'textDocument/hover', params: {
            textDocument, position: { line: 0, character: 7 }
        } });
        const reply = await client.receive(m => m.id === id && !m.method);
        assert.ok('result' in reply);
        nativeHover.push(JSON.stringify(reply.result).includes('native_only'));
    }
    client.send({ id: 12, method: 'workspace/symbol', params: { query: '' } });
    const symbols = (await client.receive(m => m.id === 12 && !m.method)).result;
    const logs = client.received.map(m => m.params?.message);
    assert.deepEqual({
        opened: logs.filter(s => s?.startsWith('native open ')),
        edited: fs.existsSync(path.join(f.tmp, 'edits.log')),
        nativeHover, nativeSearch: logs.includes('native workspace symbols'),
        symbols: symbols.map(s => [s.name, s.location.uri]).sort()
    }, {
        opened: ['native open ' + sibling.uri], edited: false,
        nativeHover: [false, true], nativeSearch: false,
        symbols: [['edited', nested.uri], ['sibling', sibling.uri]]
    });
}

test('a nested clangd opt-out keeps its buffer local and its sibling native', { timeout: 10000 },
    t => checkNestedOptOut(t, false));

test('a nested opt-out during startup withdraws the previous clangd warning', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const dir = path.join(f.root, 'nested');
    fs.mkdirSync(dir);
    const { client, open, edits } = await navigationClient(t, {
        f, roots: [f.root, f.sibling], traceOpens: true, immediateHover: true,
        configuration: { diagnosticsOnSave: true, diagnosticsOnType: false }
    });
    const doc = open('event init (t = 0) { }\n', path.join(dir, 'drop.c'));
    const peer = open('int peer;\n');
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === doc.uri;
    const native = m => m.params.diagnostics.filter(d => d.source === 'clangd').map(d => d.message);
    const warning = m => published(m) && native(m).includes('ordinary warning');
    await client.receive(warning);
    await client.receive(m => m.params?.message === 'native open ' + peer.uri);
    const gate = path.join(f.tmp, 'clangd.cjs.hold');
    fs.writeFileSync(gate, '');
    const start = client.received.length;
    client.send({ method: 'workspace/didChangeWorkspaceFolders', params: { event: {
        added: [], removed: [{ name: path.basename(f.sibling), uri: f.uri(f.sibling) }]
    } } });
    const lookup = await client.receive((m, i) => i >= start && m.method === 'workspace/configuration' &&
        m.params.items[0].scopeUri === doc.uri);
    await client.receive((m, i) => i > client.received.indexOf(lookup) && warning(m));
    await client.receive((m, i) => i >= start && m.params?.message?.startsWith('native folders '));
    // Change the project after the warning returns, without a second notification.
    fs.writeFileSync(path.join(dir, '.comphy-basilisk'), JSON.stringify({ clangd: { enabled: false } }));
    const sent = edits().length;
    fs.unlinkSync(gate);
    await client.receive((m, i) => i >= start && m.params?.message === 'native open ' + peer.uri);
    client.send({ id: 10, method: 'textDocument/hover', params: {
        textDocument: peer, position: { line: 0, character: 5 }
    } });
    assert.match(JSON.stringify((await client.receive(m => m.id === 10 && !m.method)).result), /native_only/);
    assert.deepEqual(edits().slice(sent).map(e => e.params.textDocument.uri), [peer.uri]);
    assert.deepEqual(native(client.received.filter(published).at(-1)), []);
});

test('a scoped clangd opt-out blocks edits, saves, workspace search and restart replay', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const { client, open, edits } = await navigationClient(t, {
        f, roots: [f.root, f.sibling], deferScopedConfiguration: true, immediateHover: true, traceOpens: true
    });
    const doc = open('event initial (t = 0) { }\n');
    const peer = open('int peer;\n', path.join(f.root, 'peer.c'));
    const configure = (start, enabled) => Promise.all([doc, peer].map(async ({ uri }) => {
        const request = await client.receive((m, i) => i >= start && m.method === 'workspace/configuration' &&
            m.params.items[0].scopeUri === uri);
        const offset = client.received.length;
        client.send({ id: request.id, result: [{ clangd: { enabled: uri === peer.uri || enabled } }] });
        await client.receive((m, i) => i >= offset && m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri);
    }));
    const response = id => client.receive(m => m.id === id && !m.method);
    const hover = async (id, textDocument) => {
        client.send({ id, method: 'textDocument/hover', params: { textDocument, position: { line: 0, character: 4 } } });
        return JSON.stringify((await response(id)).result).includes('native_only');
    };
    await configure(0, false);
    // A native peer reply drains any opens sent before the scoped response.
    assert.equal(await hover(10, peer), true);
    const baseline = edits().length;
    const text = 'event edited (t = 0) { }\n';
    client.send({ method: 'textDocument/didChange', params: {
        textDocument: { ...doc, version: 2 }, contentChanges: [{ text }]
    } });
    fs.writeFileSync(f.document, text);
    client.send({ method: 'textDocument/didSave', params: { textDocument: doc } });
    client.send({ id: 11, method: 'workspace/symbol', params: { query: 'edited' } });
    const symbols = (await response(11)).result.map(s => s.name);
    assert.equal(await hover(12, doc), false);
    assert.equal(await hover(13, peer), true);

    // Remove an empty folder to force a restart. Resolve both scopes before replay.
    const gate = path.join(f.tmp, 'clangd.cjs.hold');
    fs.writeFileSync(gate, '');
    const start = client.received.length;
    client.send({ method: 'workspace/didChangeWorkspaceFolders', params: { event: {
        added: [], removed: [{ name: path.basename(f.sibling), uri: f.uri(f.sibling) }]
    } } });
    await configure(start, false);
    await client.receive((m, i) => i >= start && m.params?.message?.startsWith('native folders '));
    fs.unlinkSync(gate);
    await client.receive((m, i) => i >= start && m.params?.message === 'native open ' + peer.uri);
    assert.equal(await hover(14, peer), true);
    assert.equal(client.received.filter(m => m.params?.message === 'native hover received').length, 3);
    const traffic = edits().slice(baseline).filter(e => e.params.textDocument.uri === doc.uri).map(e => e.method);
    const nativeSearch = client.received.some(m => m.params?.message === 'native workspace symbols');

    const refresh = client.received.length;
    client.send({ method: 'workspace/didChangeConfiguration', params: { settings: {} } });
    await configure(refresh, true);
    assert.equal(await hover(15, doc), true);
    assert.deepEqual({ traffic, nativeSearch, symbols }, { traffic: [], nativeSearch: false, symbols: ['edited'] });
});

test('a file link cannot bypass a nested clangd opt-out', { timeout: 10000 },
    t => checkNestedOptOut(t, true));

test('rejected config links cannot hide a nested clangd opt-out', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const root = fs.realpathSync(f.root);
    const project = path.join(root, 'case');
    const outside = path.join(fs.realpathSync(f.sibling), 'settings');
    const enabled = JSON.stringify({ clangd: explicitAugment });
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(root, '.comphy-basilisk'), enabled);
    fs.writeFileSync(path.join(project, '.comphy-basilisk'), JSON.stringify({ clangd: { enabled: false } }));
    fs.writeFileSync(outside, enabled);
    const { loadProjectConfig } = require('../lsp/projectConfig');
    const { client, open, edits } = await navigationClient(t, { f, traceOpens: true });
    for (const [name, target] of [['external', outside], ['dangling', outside + '.missing']]) {
        const dir = path.join(project, name);
        const link = path.join(dir, '.comphy-basilisk');
        fs.mkdirSync(dir);
        fs.symlinkSync(target, link);
        // Check the loader's reads directly as the server runs in a separate process.
        const read = t.mock.method(fs, 'readFileSync');
        loadProjectConfig(dir, '.comphy-basilisk', root);
        const files = read.mock.calls.map(call => call.arguments[0]);
        read.mock.restore();
        assert.ok(!files.includes(link) && !files.includes(target));
        const { uri } = open('int nested;\n', path.join(dir, 'nested.c'));
        await client.receive(m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri);
    }
    // The enabled sibling drains earlier opens from the native stream.
    const sibling = open('int sibling;\n');
    await client.receive(m => m.params?.message === 'native open ' + sibling.uri);
    assert.deepEqual(edits().map(e => e.params.textDocument.uri), [sibling.uri]);
});

test('ending a nested opt-out replays the save before the unsaved edit', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const dir = path.join(f.root, 'case');
    fs.mkdirSync(dir);
    const file = path.join(dir, 'nested.c');
    const config = path.join(dir, '.comphy-basilisk');
    const enable = enabled => fs.writeFileSync(config, JSON.stringify({ clangd: { enabled } }));
    enable(false);
    const { client, open, edits } = await navigationClient(t, {
        f, traceOpens: true, immediateHover: true, configuration: { diagnosticsOnSave: true, diagnosticsOnType: false }
    });
    const textDocument = open('int initial;\n', file);
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
    await client.receive(published);
    const change = (version, text) => client.send({ method: 'textDocument/didChange', params: {
        textDocument: { ...textDocument, version }, contentChanges: [{ text }]
    } });
    const saved = 'event saved (t = 0) { }\n';
    change(2, saved);
    fs.writeFileSync(file, saved);
    client.send({ method: 'textDocument/didSave', params: { textDocument } });
    change(3, 'int dirty;\n');
    const nativeHover = async id => {
        client.send({ id, method: 'textDocument/hover', params: { textDocument, position: { line: 0, character: 5 } } });
        return JSON.stringify(await client.receive(m => m.id === id && !m.method)).includes('native_only');
    };
    assert.equal(await nativeHover(10), false);
    assert.equal(client.received.some(m => m.params?.message === 'native hover received'), false);
    assert.deepEqual(edits(), []);
    enable(true);
    client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri: f.uri(config), type: 2 }] } });
    await client.receive(m => m.params?.message === 'native diagnostics sent');
    assert.equal(await nativeHover(11), true);
    const replay = edits().map(({ method, params }) => [method, params.textDocument.version,
        params.textDocument.text ?? params.contentChanges?.[0]?.text]);
    const warnings = client.received.filter(published).at(-1).params.diagnostics.map(d => d.message);
    assert.deepEqual({ replay, warnings }, {
        replay: [['textDocument/didOpen', 2, saved], ['textDocument/didChange', 3, 'int dirty;\n']],
        warnings: ['ordinary warning']
    });
});

test('clangd receives only links admitted by both file and directory checks', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { f, client } = await navigationClient(t);
    const { allowed, denied } = documentLinks(f);
    for (const file of [...denied, ...allowed]) {
        const uri = f.uri(file);
        client.send({ method: 'textDocument/didOpen', params: {
            textDocument: { uri, version: 1, languageId: 'c', text: fs.readFileSync(file, 'utf8') }
        } });
        await client.receive(m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri);
    }
    // The final allowed open drains earlier notifications on the native stream.
    await client.receive(m => m.params?.message === 'native open ' + f.uri(allowed.at(-1)));
    const opened = client.received.map(m => m.params?.message).filter(s => s?.startsWith('native open '));
    assert.deepEqual(opened, allowed.map(file => 'native open ' + f.uri(file)));
});

test('a late clangd report cannot cross a close and reopen at editor version 1', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { client, open } = await navigationClient(t, { holdOpenReports: true });
    const textDocument = open('int old;\n');
    await client.receive(m => m.params?.message === 'native open ' + textDocument.uri);
    client.send({ method: 'textDocument/didClose', params: { textDocument } });
    await client.receive(m => m.params?.message === 'native close ' + textDocument.uri);
    open('int current;\n');
    await client.receive(m => m.params?.message === 'previous open report sent');
    client.send({ method: 'textDocument/didSave', params: { textDocument } });
    const contains = message => m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri &&
        m.params.diagnostics.some(d => d.source === 'clangd' && d.message === message);
    await client.receive(contains('int current;'));
    assert.equal(client.received.some(contains('int old;')), false, 'the closed document supplied a warning');
});

test('a scoped clangd opt-out survives reopening the same URI until a new reply', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { f, client, open, edits } = await navigationClient(t, {
        deferScopedConfiguration: true, immediateHover: true, traceOpens: true
    });
    const doc = open('int initial;\n');
    const peer = open('int peer;\n', path.join(f.root, 'peer.c'));
    const scoped = ({ uri }, start = 0) => client.receive((m, i) => i >= start &&
        m.method === 'workspace/configuration' && m.params.items[0].scopeUri === uri);
    const answer = ({ id }, enabled) => client.send({ id, result: [{ clangd: { enabled } }] });
    const search = async id => {
        client.send({ id, method: 'workspace/symbol', params: { query: 'edited' } });
        return (await client.receive(m => m.id === id && !m.method)).result.map(s => s.name);
    };
    const hover = async (id, textDocument) => {
        client.send({ id, method: 'textDocument/hover', params: { textDocument, position: { line: 0, character: 4 } } });
        return JSON.stringify((await client.receive(m => m.id === id && !m.method)).result).includes('native_only');
    };
    answer(await scoped(doc), false);
    answer(await scoped(peer), true);
    assert.equal(await hover(10, doc), false);
    assert.equal(await hover(11, peer), true);
    const trace = () => edits().filter(e => e.params.textDocument.uri === doc.uri);
    const baseline = trace().length;
    const start = client.received.length;
    client.send({ method: 'textDocument/didClose', params: { textDocument: doc } });
    open('int reopened;\n');
    const pending = await scoped(doc, start);
    const text = 'event edited (t = 0) { }\n';
    client.send({ method: 'textDocument/didChange', params: {
        textDocument: { ...doc, version: 2 }, contentChanges: [{ text }]
    } });
    const symbols = await search(12);
    // Drain the native stream with the peer while the reopened tab still awaits settings.
    assert.equal(await hover(13, peer), true);
    const traffic = trace().slice(baseline).map(e => e.method);
    const nativeSearch = client.received.some(m => m.params?.message === 'native workspace symbols');
    answer(pending, true);
    assert.equal(await hover(14, doc), true);
    assert.deepEqual(await search(15), ['native_only']);
    const last = trace().at(-1).params;
    assert.equal(last.contentChanges?.[0]?.text ?? last.textDocument.text, text);
    assert.deepEqual({ traffic, nativeSearch, symbols }, { traffic: [], nativeSearch: false, symbols: ['edited'] });
});

for (const retarget of [false, true]) {
    const reason = retarget ? 'a link leaves the workspace' : 'a file disappears';
    test(`a save-only edit withdraws the clangd warning when ${reason}`, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const { f, client, open, edits } = await navigationClient(t, {
            immediateHover: true, traceOpens: true, pushOnly: true,
            configuration: { diagnosticsOnSave: true, diagnosticsOnType: false }
        });
        const file = retarget ? path.join(f.root, 'linked.c') : f.document;
        if (retarget) fs.symlinkSync(f.document, file);
        const text = 'event init (t = 0) { }\n' + (retarget ? 'scalar prior;\n' : '');
        const doc = open(text, file);
        const sibling = open('event keep (t = 0) { }\n', path.join(f.root, 'sibling.c'));
        const published = (m, item) => m.method === 'textDocument/publishDiagnostics' && m.params.uri === item.uri;
        const visible = item => client.received.filter(m => published(m, item)).at(-1).params.diagnostics;
        for (const item of [doc, sibling]) {
            await client.receive(m => published(m, item) && m.params.diagnostics.some(d => d.source === 'clangd'));
        }
        const local = visible(doc).filter(d => d.source === 'basilisk-lsp');
        assert.equal(local.length, retarget ? 1 : 0);
        const control = visible(sibling);
        const sent = edits();
        fs.unlinkSync(file);
        if (retarget) fs.symlinkSync(f.other, file);
        client.send({ method: 'textDocument/didChange', params: {
            textDocument: { ...doc, version: 2 }, contentChanges: [{ text: text + '// edit\n' }]
        } });
        // Drain local processing and the native stream without a save or watched-file event.
        client.send({ id: 10, method: 'textDocument/semanticTokens/full', params: { textDocument: doc } });
        await client.receive(m => m.id === 10 && !m.method);
        client.send({ id: 11, method: 'textDocument/hover', params: {
            textDocument: sibling, position: { line: 0, character: 6 }
        } });
        assert.match(JSON.stringify((await client.receive(m => m.id === 11 && !m.method)).result), /native_only/);
        assert.deepEqual(edits(), sent);
        assert.deepEqual(visible(sibling), control);
        assert.deepEqual(visible(doc), local);
    });
}

test('a clangd report received while the file is missing forces one rebuild on save', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { f, client, open, edits } = await navigationClient(t, {
        gatedReports: [['absent v2', 2], ['restored v2', 2]]
    });
    const textDocument = open('int before;\n');
    const contains = message => m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri &&
        m.params.diagnostics.some(d => d.source === 'clangd' && d.message === message);
    await client.receive(contains('ordinary warning'));
    const text = 'int after;\n';
    const revision = { ...textDocument, version: 2 };
    const change = { method: 'textDocument/didChange', params: { textDocument: revision, contentChanges: [{ text }] } };
    const save = { method: 'textDocument/didSave', params: { textDocument } };
    const saveAndDrain = async () => {
        const start = client.received.length;
        client.send(save);
        await client.receive((m, i) => i >= start && m.params?.message === 'released on save');
    };
    client.send(change);
    await client.receive(m => m.params?.message === 'navigation edit');
    fs.unlinkSync(f.document);
    fs.writeFileSync(path.join(f.tmp, 'release-absent v2'), '');
    // The marker follows the discarded report on the same native stream.
    await client.receive(m => m.params?.message === 'absent v2 sent');
    fs.writeFileSync(f.document, text);
    await saveAndDrain();
    fs.writeFileSync(path.join(f.tmp, 'release-restored v2'), '');
    await client.receive(contains('restored v2'));
    await saveAndDrain();
    assert.equal(client.received.some(contains('absent v2')), false);
    assert.deepEqual(edits(), [change, { method: 'textDocument/didChange', params: {
        textDocument: revision, contentChanges: [], wantDiagnostics: true, forceRebuild: true
    } }, save, save]);
});

test('a hover cannot cache client defaults for a file that vanished before settings arrived', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { f, client, open } = await navigationClient(t, {
        deferScopedConfiguration: true, immediateHover: true, configuration: { clangd: { mode: 'proxy' } }
    });
    const file = f.document;
    const text = 'event init (t = 0) { }\n';
    const textDocument = open(text, file);
    const scoped = m => m.method === 'workspace/configuration' && m.params.items[0].scopeUri === textDocument.uri;
    const answer = (request, settings = {}) => client.send({ id: request.id, result: [settings] });
    const initial = await client.receive(scoped);
    await client.receive(m => m.params?.message === 'native diagnostics sent');
    answer(initial);
    await client.receive(m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri &&
        m.params.diagnostics.some(d => d.source === 'clangd'));

    // No save, edit or refresh. Only hover is waiting on each new lookup.
    const hover = id => client.send({ id, method: 'textDocument/hover', params: {
        textDocument, position: { line: 0, character: 7 }
    } });
    fs.unlinkSync(file);
    hover(10);
    const missing = await client.receive(m => scoped(m) && m.id !== initial.id);
    answer(missing);
    await client.receive(m => m.id === 10 && !m.method);
    fs.writeFileSync(file, text);
    hover(11);
    const pending = await client.receive(m => scoped(m) && m.id !== initial.id && m.id !== missing.id);
    fs.unlinkSync(file);
    answer(pending);
    await client.receive(m => m.id === 11 && !m.method);
    const nativeHover = m => m.params?.message === 'native hover received';
    assert.equal(client.received.some(nativeHover), false);

    fs.writeFileSync(file, text);
    const offset = client.received.length;
    hover(12);
    const done = m => m.id === 12 && !m.method;
    const next = await client.receive((m, i) => i >= offset && (scoped(m) || done(m)));
    // Only a fresh request can learn the restored document's scoped opt-out.
    if (scoped(next)) answer(next, { clangd: { enabled: false } });
    const reply = await client.receive(done);
    assert.match(JSON.stringify(reply.result), /event/);
    assert.deepEqual({
        refreshed: scoped(next),
        sent: client.received.some(nativeHover),
        returned: JSON.stringify(reply.result).includes('native_only')
    }, { refreshed: true, sent: false, returned: false });
});

function savedCompiler(f, severity = 'warning') {
    const qcc = path.join(f.tmp, 'qcc');
    fs.writeFileSync(qcc, `${qccPreamble}
read line < "$input"
printf '%s\\n' "$line" >> "$0.checked"
# Gate the first saved check only. A repeat must finish so the test can detect it.
if [ "$line" = 'scalar saved;' ] && [ ! -f "$0.pass" ] && [ ! -L "$0.input" ]; then
    touch "$0.gate" || exit 1
    ln -s "$PWD/$input" "$0.input"
    while [ -f "$0.gate" ]; do sleep 0.02; done
fi
if [ -f "$0.message" ]; then read line < "$0.message"; fi
printf '%s:1:1: ${severity}: %s\\n' "$input" "$line" >&2
`, { mode: 0o700 });
    return qcc;
}

test('hover during a scoped clangd opt-out preserves the saved qcc warning', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const qcc = savedCompiler(f);
    const { client, open } = await navigationClient(t, {
        f, qcc, immediateHover: true, deferScopedConfiguration: true,
        configuration: { clangd: { mode: 'augment' }, diagnosticsOnSave: true, diagnosticsOnType: false }
    });
    const text = 'event saved (t = 0) { }\n';
    const doc = open(text);
    const peer = open('int peer;\n', path.join(f.root, 'peer.c'));
    const configure = async (uri, start) => {
        const request = await client.receive((m, i) => i >= start && m.method === 'workspace/configuration' &&
            m.params.items[0].scopeUri === uri);
        client.send({ id: request.id, result: [{
            enableDiagnostics: uri === doc.uri, clangd: { enabled: uri === peer.uri }
        }] });
    };
    await configure(doc.uri, 0);
    await configure(peer.uri, 0);
    const published = (m, uri) => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
    const warnings = m => m.params.diagnostics.filter(d => d.source === 'qcc').map(d => d.message);
    const first = await client.receive(m => published(m, doc.uri) && warnings(m).includes(text.trim()));
    await client.receive(m => published(m, peer.uri) && m.params.diagnostics.some(d => d.source === 'clangd'));
    const hover = async id => {
        const start = client.received.length;
        client.send({ id, method: 'textDocument/hover', params: { textDocument: doc, position: { line: 0, character: 2 } } });
        await configure(doc.uri, start);
        const reply = await client.receive(m => m.id === id && !m.method);
        assert.match(JSON.stringify(reply.result), /event/);
    };
    // Only hovers observe the gap and the return of the very same file.
    fs.renameSync(f.document, f.document + '.away');
    await hover(10);
    fs.renameSync(f.document + '.away', f.document);
    await hover(11);
    assert.equal(client.received.some(m => m.params?.message === 'native hover received'), false);
    assert.deepEqual(fs.readFileSync(qcc + '.checked', 'utf8').trim().split('\n'), [text.trim()]);
    const reports = client.received.slice(client.received.indexOf(first)).filter(m => published(m, doc.uri));
    assert.deepEqual(reports.map(warnings), reports.map(() => [text.trim()]));
});

async function checkFailedHover(t, {
    diagnosticsOnType = false, dirty = false, failSave = false, priorCheck
} = {}) {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const qcc = savedCompiler(f);
    const { client, open } = await navigationClient(t, {
        f, qcc, immediateHover: true, deferScopedConfiguration: true,
        configuration: { clangd: { mode: 'augment' }, diagnosticsOnSave: !diagnosticsOnType, diagnosticsOnType }
    });
    const saved = priorCheck ? 'scalar old;\n' : 'event saved (t = 0) { }\n';
    const textDocument = open(saved);
    const configure = async (start, response) => {
        const request = await client.receive((m, i) => i >= start && m.method === 'workspace/configuration' &&
            m.params.items[0].scopeUri === textDocument.uri);
        client.send({ id: request.id, ...response });
    };
    const enabled = { result: [{ clangd: { enabled: true } }] };
    await configure(0, enabled);
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
    const warnings = (m, source) => m.params.diagnostics.filter(d => d.source === source).map(d => d.message);
    let first = await client.receive(m => published(m) && warnings(m, 'clangd').includes('ordinary warning') &&
        warnings(m, 'qcc').includes(saved.trim()));
    const current = dirty ? 'event dirty (t = 0) { }\n' : saved;
    if (dirty) {
        client.send({ method: 'textDocument/didChange', params: {
            textDocument: { ...textDocument, version: 2 }, contentChanges: [{ text: current }]
        } });
        first = await client.receive(m => published(m) && warnings(m, 'qcc').includes(current.trim()));
    }
    const hover = async (id, response) => {
        const start = client.received.length;
        client.send({ id, method: 'textDocument/hover', params: { textDocument, position: { line: 0, character: 2 } } });
        await configure(start, response);
        return JSON.stringify((await client.receive(m => m.id === id && !m.method)).result);
    };
    const drain = async id => {
        client.send({ id, method: 'textDocument/semanticTokens/full', params: { textDocument } });
        return (await client.receive(m => m.id === id && !m.method)).result.data;
    };
    const changed = '\nscalar updated;\n';
    const held = priorCheck && await holdSavedCheck(f, client, qcc);
    if (held) {
        if (priorCheck === 'completed') {
            await held.release();
            await client.receive(m => published(m) && warnings(m, 'qcc').includes(held.text.trim()));
        }
        client.send({ method: 'textDocument/didChange', params: {
            textDocument: { ...textDocument, version: 3 }, contentChanges: [{ text: changed }]
        } });
        assert.equal((await drain(9))[0], 1); // The new field is on the second line.
    }
    fs.renameSync(f.document, f.document + '.away');
    assert.doesNotMatch(await hover(10, { error: { code: -32603, message: 'missing scope' } }), /native_only/);
    assert.deepEqual(warnings(client.received.filter(published).at(-1), 'clangd'), []);
    if (failSave || held) {
        fs.writeFileSync(f.document, held ? changed : saved);
        const offset = client.received.length;
        client.send({ method: 'textDocument/didSave', params: { textDocument } });
        if (priorCheck === 'overtaken') {
            // The reply still describes the save even if an edit overtakes it.
            client.send({ method: 'textDocument/didChange', params: {
                textDocument: { ...textDocument, version: 4 }, contentChanges: [{ text: 'scalar draft;\n' }]
            } });
            await drain(15);
        }
        await configure(offset, { error: { code: -32603, message: 'save scope failed' } });
        // Drain the failure without another lookup or save.
        await drain(12);
        if (held) {
            const reported = client.received.slice(offset).some(published);
            if (priorCheck !== 'completed') {
                await held.release();
                await drain(13);
            }
            assert.equal(fs.readFileSync(qcc + '.checked', 'utf8'), saved + held.text);
            const quick = [['basilisk-lsp', "Field 'updated' should be declared with [], e.g., 'scalar updated[]'"]];
            assert.ok(reported, 'missing quick check on the failed save');
            const reports = client.received.slice(offset).filter(published)
                .map(m => m.params.diagnostics.map(d => [d.source, d.message]));
            assert.deepEqual(reports, reports.map(() => quick));
            return;
        }
        assert.equal(fs.readFileSync(qcc + '.checked', 'utf8'), saved);
        const reports = client.received.slice(client.received.indexOf(first)).filter(published);
        assert.deepEqual(reports.map(m => warnings(m, 'qcc')), reports.map(() => [saved.trim()]));
        return;
    }
    fs.renameSync(f.document + '.away', f.document);
    const restored = client.received.length;
    assert.match(await hover(11, enabled), /native_only/);
    if (diagnosticsOnType) {
        await client.receive((m, i) => i >= restored && published(m) && warnings(m, 'clangd').includes('ordinary warning'));
    }
    assert.equal(client.received.filter(m => m.params?.message === 'native hover received').length, 1);
    assert.deepEqual(fs.readFileSync(qcc + '.checked', 'utf8').trim().split('\n'),
        (dirty ? [saved, current] : [saved]).map(text => text.trim()));
    const reports = client.received.slice(client.received.indexOf(first)).filter(published);

    const text = 'int recovered;\n';
    client.send({ method: 'textDocument/didChange', params: {
        textDocument: { ...textDocument, version: dirty ? 3 : 2 }, contentChanges: [{ text }]
    } });
    fs.writeFileSync(f.document, text);
    client.send({ method: 'textDocument/didSave', params: { textDocument } });
    await client.receive(m => m.params?.message === 'released on save');
    await client.receive(m => published(m) && warnings(m, 'qcc').includes(text.trim()));
    assert.deepEqual(reports.map(m => warnings(m, 'qcc')), reports.map(() => [current.trim()]));
}

test('a failed hover lookup withdraws clangd but keeps the saved qcc warning', { timeout: 10000 },
    t => checkFailedHover(t));
test('failed hover and save lookups preserve the displayed qcc warning for unchanged text', { timeout: 10000 },
    t => checkFailedHover(t, { failSave: true }));
for (const dirty of [false, true]) {
    test(`failed hover lookup retains on-type qcc for a ${dirty ? 'dirty' : 'clean'} buffer`, { timeout: 10000 },
        t => checkFailedHover(t, { diagnosticsOnType: true, dirty }));
}

for (const priorCheck of ['completed', 'pending', 'overtaken']) {
    test(`a failed save lookup replaces ${priorCheck} diagnostics after the text changes`, { timeout: 10000 },
        t => checkFailedHover(t, { priorCheck }));
}

for (const [scenario, dirty, interrupted] of [
    ['same file'], ['failed lookup'], ['pending check'], ['different target'], ['external target'],
    ['same file', true], ['failed lookup', true], ['replaced bytes', true],
    ['same file', true, true], ['replaced bytes', true, true]
]) {
    const edit = dirty ? ' with a newer draft' : '';
    const suffix = interrupted ? ' after qcc finished during removal' : '';
    test(`a repeated save across two file gaps respects the saved qcc report: ${scenario}${edit}${suffix}`, { timeout: 12000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const qcc = savedCompiler(f);
        const settings = { diagnosticsOnType: false, diagnosticsOnSave: true, clangd: { mode: 'augment' } };
        const { client, open } = await navigationClient(t, {
            f, qcc, deferScopedConfiguration: true, immediateHover: true, configuration: settings
        });
        const text = interrupted ? 'scalar saved;\n' : 'int saved;\n';
        const textDocument = open(text);
        const hover = id => client.send({ id, method: 'textDocument/hover', params: {
            textDocument, position: { line: 0, character: 1 }
        } });
        const response = id => client.receive(m => m.id === id && !m.method);
        const lookup = start => client.receive((m, i) => i >= start && m.method === 'workspace/configuration' &&
            m.params.items[0].scopeUri === textDocument.uri);
        const answer = request => client.send({ id: request.id, result: [settings] });
        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
        const warnings = m => m.params.diagnostics.filter(d => d.source === 'qcc').map(d => d.message);
        answer(await lookup(0));
        const delayed = interrupted && await waitForHeldCheck(qcc, text);
        const first = await client.receive(m => published(m) && (interrupted || warnings(m).includes(text.trim())) &&
            m.params.diagnostics.some(d => d.source === 'clangd'));

        const held = scenario === 'pending check' && await holdSavedCheck(f, client, qcc);
        try {
            // Force a fresh settings lookup on a save of the same revision.
            const away = f.document + '.away';
            fs.renameSync(f.document, away);
            const start = client.received.length;
            hover(10);
            const gap = await lookup(start);
            if (scenario === 'same file' || scenario === 'replaced bytes') answer(gap);
            else client.send({ id: gap.id, error: { code: -32603, message: 'missing scope' } });
            await response(10);
            if (delayed) {
                await delayed.release();
                await client.receive(m => published(m) && warnings(m).includes(text.trim()));
            }

            fs.renameSync(away, f.document);
            const save = client.received.length;
            client.send({ method: 'textDocument/didSave', params: { textDocument } });
            const pending = await lookup(save);
            if (dirty) {
                client.send({ method: 'textDocument/didChange', params: {
                    textDocument: { ...textDocument, version: 2 }, contentChanges: [{ text: '\nscalar draft;\n' }]
                } });
                client.send({ id: 13, method: 'textDocument/semanticTokens/full', params: { textDocument } });
                assert.equal((await response(13)).result.data[0], 1);
            }
            fs.renameSync(f.document, away);
            const second = client.received.length;
            hover(11);
            const missing = await lookup(second);
            const external = scenario === 'external target';
            const moved = external || scenario === 'different target';
            if (moved) {
                const replacement = path.join(external ? f.sibling : f.root, 'replacement.c');
                fs.writeFileSync(replacement, text);
                fs.symlinkSync(replacement, f.document);
            } else if (scenario === 'replaced bytes') {
                fs.writeFileSync(f.document, text.replace('saved', 'other'));
            } else fs.renameSync(away, f.document);
            const restored = client.received.length;
            answer(pending);
            // An external target, like the absent file, has no admitted location.
            if (!external) answer(await lookup(restored));
            answer(missing);
            await response(11);
            client.send({ id: 12, method: 'textDocument/semanticTokens/full', params: { textDocument } });
            await response(12);

            const reports = client.received.slice(moved || dirty ? restored : client.received.indexOf(first)).filter(published);
            assert.ok(reports.length);
            const expected = moved || scenario === 'replaced bytes' ? [] : [text.trim()];
            assert.deepEqual(reports.map(warnings), reports.map(() => expected));
        } finally {
            if (delayed && fs.existsSync(qcc + '.gate')) await delayed.release();
            if (held) await held.release();
        }
        if (held) await client.receive(m => published(m) && warnings(m).includes(held.text.trim()));
        assert.equal(fs.readFileSync(qcc + '.checked', 'utf8'), held ? text + held.text : text);
    });
}

for (const mode of ['save only', 'on type and save', 'live edit']) {
    for (const pending of [false, true]) {
        const diagnosticsOnType = mode !== 'save only';
        test(`a repeated save while still missing keeps a ${pending ? 'pending' : 'confirmed'} qcc check (${mode})`,
            { timeout: 10000 }, async t => {
            if (process.platform === 'win32') return t.skip('POSIX fixture');
            const f = fixture(t);
            const qcc = savedCompiler(f);
            const settings = { diagnosticsOnType, diagnosticsOnSave: true, clangd: { mode: 'augment' } };
            const { client, open } = await navigationClient(t, {
                f, qcc, deferScopedConfiguration: true, immediateHover: true, configuration: settings
            });
            const text = 'scalar saved;\n';
            const initial = mode === 'live edit' ? 'int initial;\n' : '';
            const textDocument = open(initial || text);
            const reply = async start => {
                const request = await client.receive((m, i) => i >= start && m.method === 'workspace/configuration' &&
                    m.params.items[0].scopeUri === textDocument.uri);
                client.send({ id: request.id, result: [settings] });
            };
            const reported = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
            const warning = m => m.params.diagnostics.some(d => d.source === 'qcc' && d.message === text.trim());
            await reply(0);
            if (initial) {
                await client.receive(m => reported(m) && m.params.diagnostics.some(d => d.source === 'qcc'));
                client.send({ method: 'textDocument/didChange', params: {
                    textDocument: { ...textDocument, version: 2 }, contentChanges: [{ text }]
                } });
                fs.writeFileSync(f.document, text);
            }
            const check = await waitForHeldCheck(qcc, text);
            try {
                await client.receive(m => m.params?.message === 'native diagnostics sent');
                if (!pending) {
                    await check.release();
                    await client.receive(m => reported(m) && warning(m));
                }
                fs.renameSync(f.document, f.document + '.away');
                const start = client.received.length;
                client.send({ id: 10, method: 'textDocument/hover', params: {
                    textDocument, position: { line: 0, character: 1 }
                } });
                await reply(start);
                await client.receive(m => m.id === 10 && !m.method);
                fs.renameSync(f.document + '.away', f.document);
                const save = client.received.length;
                client.send({ method: 'textDocument/didSave', params: { textDocument } });
                await client.receive((m, i) => i >= save && m.method === 'workspace/configuration');
                fs.unlinkSync(f.document);
                const retry = client.received.length;
                await reply(save);
                await reply(retry);
                client.send({ id: 11, method: 'textDocument/semanticTokens/full', params: { textDocument } });
                await client.receive(m => m.id === 11 && !m.method);
                assert.equal(warning(client.received.filter(reported).at(-1)), !pending);
            } finally {
                if (fs.existsSync(qcc + '.gate')) await check.release();
            }
            if (pending) await client.receive(m => reported(m) && warning(m));
            assert.equal(fs.readFileSync(qcc + '.checked', 'utf8'), initial + text);
        });
    }
}

for (const timing of ['before removal', 'after removal', 'after the edit']) {
    for (const changed of [false, true]) {
        const bytes = changed ? 'different' : 'matching';
        test(`qcc completed ${timing} when an edit observes ${bytes} bytes after a gap`, { timeout: 10000 }, async t => {
            if (process.platform === 'win32') return t.skip('POSIX fixture');
            const f = fixture(t);
            const qcc = savedCompiler(f);
            const configuration = { diagnosticsOnType: false, diagnosticsOnSave: true };
            const client = makeClient(t, { ...process.env, BASILISK: '', BASILISK_QCC_TRUSTED_ROOTS: f.root,
                BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: '', TMPDIR: f.tmp }, { configuration });
            const uri = f.uri(f.document);
            const text = 'scalar saved;\n';
            const reported = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
            const warnings = m => m.params.diagnostics.filter(d => d.source === 'qcc').map(d => d.message);
            const visible = () => warnings(client.received.filter(reported).at(-1));
            const edit = async version => {
                client.send({ method: 'textDocument/didChange', params: {
                    textDocument: { uri, version }, contentChanges: [{ text: '\n'.repeat(version - 1) + 'scalar draft;\n' }]
                } });
                const id = 10 + version;
                client.send({ id, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
                assert.equal((await client.receive(m => m.id === id && !m.method)).result.data[0], version - 1);
            };
            client.send({ id: 1, method: 'initialize', params: {
                rootUri: f.uri(f.root), capabilities: { workspace: { configuration: true } }
            } });
            await client.receive(m => m.id === 1 && !m.method);
            client.send({ method: 'initialized', params: {} });
            fs.writeFileSync(f.document, text);
            client.send({ method: 'textDocument/didOpen', params: {
                textDocument: { uri, languageId: 'c', version: 1, text }
            } });
            const held = await waitForHeldCheck(qcc, text);
            const finish = async () => {
                await held.release();
                await client.receive(m => reported(m) && warnings(m).includes(text.trim()));
            };
            try {
                if (timing === 'before removal') await finish();
                if (timing === 'after removal') await edit(2);
                fs.unlinkSync(f.document);
                if (timing !== 'after removal') await edit(2);
                if (timing !== 'before removal') await finish();
                assert.deepEqual(visible(), [text.trim()]);
            } finally {
                if (fs.existsSync(qcc + '.gate')) await held.release();
            }
            const recovery = client.received.length;
            fs.writeFileSync(f.document, changed ? 'scalar other;\n' : text);
            await edit(3);
            const report = await client.receive((m, i) => i >= recovery && reported(m));
            const expected = changed ? [] : [text.trim()];
            assert.deepEqual(warnings(report), expected);
            assert.deepEqual(visible(), expected);
            assert.equal(fs.readFileSync(qcc + '.checked', 'utf8'), text);
        });
    }
}

for (const revision of ['the open revision', 'the current draft', 'an explicit save']) {
    const edited = revision === 'the current draft';
    const save = revision === 'an explicit save';
    test(`a folder refresh after file loss keeps the on-type warning for ${revision}`, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const qcc = savedCompiler(f);
        fs.writeFileSync(qcc + '.pass', '');
        const configuration = { diagnosticsOnType: true, diagnosticsOnSave: save, clangd: { mode: 'augment' } };
        const { client, open } = await navigationClient(t, {
            f, qcc, configuration, roots: [f.root, f.sibling], immediateHover: true
        });
        const text = 'scalar saved;\n';
        const original = edited ? 'int initial;\n' : text;
        const textDocument = open(original);
        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
        const warnings = m => m.params.diagnostics.filter(d => d.source === 'qcc').map(d => d.message);
        await client.receive(m => published(m) && warnings(m).includes(original.trim()) &&
            m.params.diagnostics.some(d => d.source === 'clangd'));
        if (edited) {
            client.send({ method: 'textDocument/didChange', params: {
                textDocument: { ...textDocument, version: 2 }, contentChanges: [{ text }]
            } });
            await client.receive(m => published(m) && warnings(m).includes(text.trim()));
        }
        const expected = save ? 'saved revision' : text.trim();
        if (save) {
            // Mark the save result so a late report from opening cannot satisfy the check.
            fs.writeFileSync(qcc + '.message', expected + '\n');
            client.send({ method: 'textDocument/didSave', params: { textDocument } });
            await client.receive(m => published(m) && warnings(m).includes(expected));
        }
        fs.renameSync(f.document, f.document + '.away');
        client.send({ id: 10, method: 'textDocument/hover', params: { textDocument, position: { line: 0, character: 1 } } });
        await client.receive(m => m.id === 10 && !m.method);
        fs.renameSync(f.document + '.away', f.document);
        fs.unlinkSync(qcc + '.pass');
        const start = client.received.length;
        client.send({ method: 'workspace/didChangeWorkspaceFolders', params: {
            event: { added: [], removed: [{ name: path.basename(f.sibling), uri: f.uri(f.sibling) }] }
        } });
        const check = await waitForHeldCheck(qcc, text);
        try {
            await client.receive((m, i) => i >= start && published(m) && m.params.diagnostics.some(d => d.source === 'clangd'));
            const reports = client.received.slice(start).filter(published);
            assert.deepEqual(reports.map(warnings), reports.map(() => [expected]));
        } finally {
            await check.release();
        }
    });
}

async function holdSavedCheck(f, client, qcc) {
    const uri = f.uri(f.document);
    const text = 'scalar saved;\n';
    client.send({ method: 'textDocument/didChange', params: {
        textDocument: { uri, version: 2 }, contentChanges: [{ text }]
    } });
    fs.writeFileSync(f.document, text);
    client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
    return waitForHeldCheck(qcc, text);
}

async function waitForHeldCheck(qcc, text) {
    const staged = qcc + '.input';
    const waitForInput = present => new Promise(resolve => {
        const check = () => {
            if (fs.existsSync(staged) !== present) return;
            fs.unwatchFile(staged, check);
            resolve();
        };
        fs.watchFile(staged, { interval: 10, persistent: false }, check);
        check();
    });
    await waitForInput(true);
    assert.equal(fs.readFileSync(staged, 'utf8'), text);
    const release = async () => {
        fs.unlinkSync(qcc + '.gate');
        // The server removes the staged input after the compiler exits.
        await waitForInput(false);
    };
    return { text, release };
}

for (const [failFirst, save] of [[true, false], [false, false], [true, true]]) {
    const timing = failFirst ? 'before' : 'after';
    const title = save ? 'a pending save cannot overwrite a corrected edit when on-type checks are enabled'
        : `a lookup failing ${timing} on-type qcc exits cannot publish a superseded edit`;
    test(title, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const qcc = savedCompiler(f);
        const configuration = { diagnosticsOnType: true, diagnosticsOnSave: save };
        const client = makeClient(t, { ...process.env, BASILISK: '', BASILISK_QCC_TRUSTED_ROOTS: f.root,
            BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: '' }, { configuration });
        client.send({ id: 1, method: 'initialize', params: {
            rootUri: f.uri(f.root), capabilities: { workspace: { configuration: true } }
        } });
        await client.receive(m => m.id === 1 && !m.method);
        client.send({ method: 'initialized', params: {} });
        const uri = f.uri(f.document);
        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
        const compiled = text => client.receive(m => published(m) &&
            m.params.diagnostics.some(d => d.source === 'qcc' && d.message === text.trim()));
        const edit = (version, text) => client.send({ method: 'textDocument/didChange', params: {
            textDocument: { uri, version }, contentChanges: [{ text }]
        } });
        const original = fs.readFileSync(f.document, 'utf8');
        client.send({ method: 'textDocument/didOpen', params: {
            textDocument: { uri, version: 1, languageId: 'c', text: original }
        } });
        await compiled(original);
        const draft = 'scalar saved;\n';
        if (save) fs.writeFileSync(qcc + '.pass', '');
        edit(2, draft);
        let prior = original;
        if (save) {
            // Finish v2's on-type check first, so only didSave can start the held check.
            await compiled(draft);
            prior = fs.readFileSync(qcc + '.checked', 'utf8');
            fs.unlinkSync(qcc + '.pass');
            fs.writeFileSync(f.document, draft);
            client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
        }
        const { release } = await waitForHeldCheck(qcc, draft);
        fs.renameSync(f.document, f.document + '.away');
        client.deferScoped(true);
        const start = client.received.length;
        edit(3, 'int current;\n');
        const scoped = m => m.method === 'workspace/configuration' && m.params.items[0].scopeUri === uri;
        const request = await client.receive((m, i) => i >= start && scoped(m));
        let released;
        for (const [id, fail] of [[10, failFirst], [11, !failFirst]]) {
            if (fail) client.send({ id: request.id, error: { code: -32603, message: 'scope unavailable' } });
            else {
                if (save) fs.renameSync(f.document + '.away', f.document);
                released = client.received.length;
                await release();
            }
            client.send({ id, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
            await client.receive(m => m.id === id && !m.method);
        }
        const gap = client.received.slice(start);
        assert.equal(gap.filter(scoped).length, 1);
        assert.equal(fs.readFileSync(qcc + '.checked', 'utf8'), prior + draft);
        if (save) assert.ok(gap.some(published), 'the superseded v2 diagnostics must be withdrawn');
        else fs.renameSync(f.document + '.away', f.document);
        client.deferScoped(false);
        const retry = client.received.length;
        edit(4, 'int retry;\n');
        await compiled('int retry;');
        assert.equal(client.received.slice(retry).filter(scoped).length, 1);
        const messages = (from, to) => client.received.slice(from, to).filter(published)
            .flatMap(m => m.params.diagnostics.map(d => d.message));
        assert.deepEqual({ before: messages(start, released), after: messages(released, retry) },
            { before: [], after: [] });
    });
}

async function checkSavedRemoval(t, editWhileMissing, { failLookup = false, globalOnType = false } = {}) {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const qcc = savedCompiler(f);
    const configuration = { clangd: { enabled: false }, diagnosticsOnType: false, diagnosticsOnSave: true };
    const client = makeClient(t, { ...process.env, BASILISK: '', BASILISK_QCC_TRUSTED_ROOTS: f.root,
        BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: '', TMPDIR: f.tmp },
    { configuration, globalConfiguration: { ...configuration, diagnosticsOnType: globalOnType } });
    const uri = f.uri(f.document);
    client.send({ id: 1, method: 'initialize', params: { rootUri: f.uri(f.root), capabilities: { workspace: { configuration: editWhileMissing } } } });
    await client.receive(m => m.id === 1 && !m.method);
    client.send({ method: 'initialized', params: {} });
    client.send({ method: 'textDocument/didOpen', params: {
        textDocument: { uri, version: 1, languageId: 'c', text: 'scalar old;\n' }
    } });
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
    await client.receive(m => published(m) && m.params.diagnostics.some(d => d.message === 'scalar old;'));
    const { release } = await holdSavedCheck(f, client, qcc);
    fs.writeFileSync(qcc + '.checked', '');
    fs.unlinkSync(f.document);
    const start = client.received.length;
    const scoped = m => m.method === 'workspace/configuration' && m.params.items[0].scopeUri === uri;
    if (editWhileMissing) {
        if (failLookup) client.deferScoped(true);
        client.send({ method: 'textDocument/didChange', params: {
            textDocument: { uri, version: 3 }, contentChanges: [{ text: '\nscalar dirty;\n' }]
        } });
        if (failLookup) {
            const request = await client.receive((m, i) => i >= start && scoped(m));
            client.send({ id: request.id, error: { code: -32603, message: 'missing document settings' } });
        }
        // The scalar moved to line 1 before the held save check could finish.
        client.send({ id: 10, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
        const tokens = await client.receive(m => m.id === 10 && !m.method);
        assert.equal(tokens.result.data[0], 1);
    }
    await release();
    assert.equal(fs.existsSync(f.document), false);
    client.send({ id: 2, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
    await client.receive(m => m.id === 2 && !m.method);
    const last = client.received.filter(published).at(-1);
    const pending = client.received.slice(start).filter(published);
    if (failLookup) {
        assert.equal(client.received.slice(start).filter(scoped).length, 1);
        client.deferScoped(false);
    }
    // The first file notification arrives only after replacement.
    fs.writeFileSync(f.document, 'int replacement;\n');
    const offset = client.received.length;
    client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri, type: 1 }] } });
    await client.receive((m, i) => i >= offset && published(m));
    client.send({ id: 3, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
    await client.receive(m => m.id === 3 && !m.method);
    const restored = client.received.slice(offset).filter(published)
        .flatMap(m => m.params.diagnostics.filter(d => d.source === 'qcc').map(d => d.message));

    const text = 'int recovered;\n';
    client.send({ method: 'textDocument/didChange', params: {
        textDocument: { uri, version: editWhileMissing ? 4 : 3 }, contentChanges: [{ text }]
    } });
    fs.writeFileSync(f.document, text);
    client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
    await client.receive(m => published(m) &&
        m.params.diagnostics.some(d => d.source === 'qcc' && d.message === text.trim()));
    const staged = fs.readFileSync(qcc + '.checked', 'utf8').trim().split('\n');
    assert.deepEqual({ staged, restored }, { staged: [text.trim()], restored: [] });
    assert.deepEqual(last.params.diagnostics.map(d => [d.source, d.message]), [
        ['basilisk-lsp', "Field 'saved' should be declared with [], e.g., 'scalar saved[]'"],
        ['qcc', 'scalar saved;']
    ]);
    if (globalOnType) {
        const invalid = pending.map(m => m.params.diagnostics.map(d => d.message))
            .filter(messages => !messages.length || messages.some(message => message.includes("Field 'dirty'")));
        assert.deepEqual(invalid, []);
    }
}

test('a saved check survives removal of the original file but not its replacement', { timeout: 10000 },
    t => checkSavedRemoval(t, false));

test('an edit while the file is missing does not hide an in-flight saved qcc result', { timeout: 10000 },
    t => checkSavedRemoval(t, true));

test('a failed settings lookup during an edit preserves the pending saved qcc result', { timeout: 10000 },
    t => checkSavedRemoval(t, true, { failLookup: true }));
test('a failed dirty lookup cannot apply global on-type settings over a pending scoped save', { timeout: 10000 },
    t => checkSavedRemoval(t, true, { failLookup: true, globalOnType: true }));

for (const [timing, failed, draftTiming] of [
    ['before', false], ['after', false], ['before', true], ['after', true],
    ['before', true, 'before'], ['before', true, 'after']
]) {
    const title = draftTiming ? `restored v2 keeps its qcc warning when v3 arrives ${draftTiming} the failed save reply`
        : failed ? `a failed hover lookup ${timing} qcc exits keeps the saved warning while absent`
        : `silent restoration retains clangd when hover settings arrive ${timing} qcc exits`;
    test(title, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const qcc = savedCompiler(f);
        fs.writeFileSync(path.join(f.root, '.comphy-basilisk'), JSON.stringify({ clangd: { diagnosticsMode: 'all' } }));
        const { client, open } = await navigationClient(t, { f, qcc, deferScopedConfiguration: true, immediateHover: true });
        const textDocument = open('scalar old;\n');
        const scoped = m => m.method === 'workspace/configuration' && m.params.items[0].scopeUri === textDocument.uri;
        const answer = m => client.send({ id: m.id, result: [{}] });
        const initial = await client.receive(scoped);
        const sent = m => m.params?.message === 'native diagnostics sent';
        await client.receive(sent);
        answer(initial);
        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
        const native = m => m.params.diagnostics.filter(d => d.source === 'clangd').map(d => d.message);
        const compiler = m => m.params.diagnostics.filter(d => d.source === 'qcc').map(d => d.message);
        const warnings = ['unknown type name event', 'ordinary warning'];
        const first = await client.receive(m => published(m) && native(m).length &&
            m.params.diagnostics.some(d => d.message === 'scalar old;'));
        assert.deepEqual(native(first), warnings);
        const { text, release } = await holdSavedCheck(f, client, qcc);
        await client.receive(m => m.params?.message === 'released on save');
        fs.unlinkSync(f.document);
        client.send({ id: 10, method: 'textDocument/hover', params: { textDocument, position: { line: 0, character: 2 } } });
        const missing = await client.receive(m => scoped(m) && m !== initial);
        const answerHover = async () => {
            if (failed) client.send({ id: missing.id, error: { code: -32603, message: 'missing scope' } });
            else answer(missing);
            await client.receive(m => m.id === 10 && !m.method);
            if (failed) assert.deepEqual(native(client.received.filter(published).at(-1)), []);
        };
        if (timing === 'before') await answerHover();
        if (!failed) fs.writeFileSync(f.document, text);
        const pending = client.received.filter(published).at(-1);
        const released = client.received.length;
        await release();
        const barrier = async id => {
            client.send({ id, method: 'textDocument/semanticTokens/full', params: { textDocument } });
            return (await client.receive(m => m.id === id && !m.method)).result.data[0];
        };
        await barrier(11);
        if (failed) {
            // The compiler finished while the path was missing, before any later hover reply.
            const completed = client.received.slice(released).filter(published).at(-1);
            assert.ok(completed?.params.diagnostics.some(d => d.source === 'qcc' && d.message === text.trim()));
        }
        if (timing === 'after') {
            await answerHover();
            await barrier(12);
        }
        const fresh = client.received.find(m => scoped(m) && m !== initial && m !== missing);
        if (failed) {
            assert.equal(fresh, undefined);
            assert.equal(fs.existsSync(f.document), false);
            assert.deepEqual(fs.readFileSync(qcc + '.checked', 'utf8').trim().split('\n'), ['scalar old;', text.trim()]);
        } else if (fresh) {
            answer(fresh);
            await barrier(13);
        }
        assert.equal(client.received.filter(sent).length, 1);
        assert.equal(client.received.some(m => m.params?.message === 'native hover received'), false);
        if (failed) {
            const reports = client.received.slice(released).filter(published);
            assert.deepEqual(reports.map(compiler), reports.map(() => [text.trim()]));
        }
        const last = client.received.filter(published).at(-1);
        assert.deepEqual(last.params.diagnostics.filter(d => d.source !== 'clangd').map(d => [d.source, d.message]), [
            ['basilisk-lsp', "Field 'saved' should be declared with [], e.g., 'scalar saved[]'"],
            ['qcc', 'scalar saved;']
        ]);
        assert.deepEqual(native(last), failed ? [] : warnings);
        if (failed && timing === 'before') {
            assert.deepEqual(compiler(pending), ['scalar old;'], 'keep v1 while the v2 save check is pending');
        }
        if (!draftTiming) return;

        const edit = (version, value) => client.send({ method: 'textDocument/didChange', params: {
            textDocument: { ...textDocument, version }, contentChanges: [{ text: value }]
        } });
        const save = async value => {
            fs.writeFileSync(f.document, value);
            const offset = client.received.length;
            client.send({ method: 'textDocument/didSave', params: { textDocument } });
            return client.receive((m, i) => i >= offset && scoped(m));
        };
        // Restore the exact v2 text checked while the path was missing.
        const retry = await save(text);
        const draft = () => edit(3, '\nscalar draft;\n');
        if (draftTiming === 'before') draft();
        assert.equal(await barrier(20), draftTiming === 'before' ? 1 : 0);
        client.send({ id: retry.id, error: { code: -32603, message: 'save scope unavailable' } });
        await barrier(21);
        if (draftTiming === 'after') draft();
        assert.equal(await barrier(22), 1);
        const views = client.received.slice(client.received.indexOf(last)).filter(published);

        const recovered = 'int recovered;\n';
        edit(4, recovered);
        answer(await save(recovered));
        await client.receive(m => published(m) && m.params.diagnostics.some(d =>
            d.source === 'qcc' && d.message === recovered.trim()));
        assert.equal(fs.readFileSync(qcc + '.checked', 'utf8'), 'scalar old;\n' + text + recovered);
        assert.deepEqual(views.map(m => m.params.diagnostics), views.map(() => last.params.diagnostics));
    });
}

test('a failed document lookup retries once per save and recovers qcc', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const qcc = path.join(f.tmp, 'qcc');
    const log = path.join(f.tmp, 'compiled');
    fs.writeFileSync(qcc, `${qccPreamble}
echo compile >> "$LOG"
echo "$input:1:1: warning: compiled" >&2
`, { mode: 0o700 });
    const client = makeClient(t, { ...process.env, BASILISK: '', LOG: log,
        BASILISK_QCC_TRUSTED_ROOTS: f.root, BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: ''
    }, { deferScopedConfiguration: true });
    client.send({ id: 1, method: 'initialize', params: {
        rootUri: f.uri(f.root), capabilities: { workspace: { configuration: true } }
    } });
    await client.receive(m => m.id === 1 && !m.method);
    client.send({ method: 'initialized', params: {} });
    const file = path.join(f.root, 'new.c');
    const uri = f.uri(file);
    const text = 'scalar field;\n';
    const scoped = m => m.method === 'workspace/configuration' && m.params.items[0].scopeUri === uri;
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
    client.send({ method: 'textDocument/didOpen', params: {
        textDocument: { uri, version: 1, languageId: 'c', text }
    } });
    client.send({ id: (await client.receive(scoped)).id, result: [{}] });
    await client.receive(published);
    fs.writeFileSync(file, text);
    for (const [index, failed] of [true, true, false].entries()) {
        const offset = client.received.length;
        client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
        const request = await client.receive((m, i) => i >= offset && (scoped(m) || published(m)));
        assert.ok(scoped(request), 'missing settings request on save ' + (index + 1));
        if (failed) client.send({ id: request.id, error: { code: -32603, message: 'fixture error' } });
        else client.send({ id: request.id, result: [{ enableDiagnostics: true }] });
        const report = await client.receive((m, i) => i >= offset && published(m));
        assert.deepEqual(report.params.diagnostics.map(d => d.source),
            failed ? ['basilisk-lsp'] : ['basilisk-lsp', 'qcc']);
        assert.equal(client.received.filter(scoped).length, index + 2);
        assert.equal(fs.existsSync(log), !failed);
    }
    assert.equal(fs.readFileSync(log, 'utf8'), 'compile\n');
});

test('a watched project opt-out takes effect before global settings return', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const configuration = { clangd: { mode: 'proxy' } };
    const { f, client, open, edits } = await navigationClient(t, { configuration, immediateHover: true });
    const config = path.join(f.root, '.comphy-basilisk');
    const textDocument = open('event init (t = 0) { }\n');
    const edit = (version, text) => client.send({ method: 'textDocument/didChange', params: {
        textDocument: { ...textDocument, version }, contentChanges: [{ text }]
    } });
    const forwarded = m => m.params?.message === 'navigation edit';
    const symbols = id => client.send({ id, method: 'workspace/symbol', params: { query: '' } });
    const response = id => client.receive(m => m.id === id && !m.method);
    await client.receive(m => m.params?.message === 'native diagnostics sent');
    edit(2, 'event before (t = 0) { }\n');
    await client.receive(forwarded);
    symbols(10);
    assert.equal((await response(10)).result[0].name, 'native_only');

    client.deferGlobal();
    const watch = type => {
        const offset = client.received.length;
        client.send({ method: 'workspace/didChangeWatchedFiles', params: {
            changes: [{ uri: f.uri(config), type }]
        } });
        return client.receive((m, i) => i >= offset && m.method === 'workspace/configuration' &&
            !m.params.items[0].scopeUri);
    };
    fs.writeFileSync(config, JSON.stringify({ clangd: { enabled: false } }));
    const pending = await watch(1);
    edit(3, 'scalar blocked;\n');
    client.send({ method: 'textDocument/didSave', params: { textDocument } });
    symbols(11);
    // Drain local handling without requiring the symbol request to finish yet.
    client.send({ id: 12, method: 'textDocument/semanticTokens/full', params: { textDocument } });
    await response(12);
    client.send({ id: pending.id, result: [configuration] });
    const reply = await response(11);
    await client.receive(m => m.method === 'textDocument/publishDiagnostics' &&
        m.params.diagnostics.some(d => d.message.includes("Field 'blocked'")));
    if (reply.error) assert.equal(reply.error.code, require('vscode-languageserver/node').LSPErrorCodes.ContentModified);

    fs.unlinkSync(config);
    const restore = await watch(3);
    const offset = client.received.length;
    client.send({ id: restore.id, result: [configuration] });
    await client.receive((m, i) => i >= offset && m.params?.message === 'native open ' + textDocument.uri);
    edit(4, 'int restored;\n');
    await client.receive((m, i) => i >= offset && forwarded(m));
    assert.deepEqual(edits().map(e => e.params.textDocument.version), [2, 4]);
    assert.equal(JSON.stringify(reply).includes('native_only'), false);
    assert.equal(client.received.some(m => m.params?.message === 'released on save'), false);
});

for (const version of [1, 2]) for (const [firstReply, onType] of [
    [null, true], ['open', true], ['save', true], ['open', false], ['save', false]
]) {
    const title = onType ? `qcc keeps the v${version} warning after a file gap during initial clangd startup`
        : `save-only checks never recompile revoked v${version} during initial startup`;
    const order = firstReply ? ` (new file, ${firstReply} settings first)` : '';
    test(title + order, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const qcc = savedCompiler(f);
        const staging = fs.mkdtempSync(path.join(f.tmp, 'checks-'));
        const gate = path.join(f.tmp, 'clangd.cjs.hold');
        fs.writeFileSync(gate, '');
        const configuration = { diagnosticsOnType: onType, diagnosticsOnSave: true, clangd: { mode: 'augment' } };
        const { client, open } = await navigationClient(t, {
            f, qcc, staging, configuration, deferScopedConfiguration: true
        });
        const textDocument = firstReply ? { uri: f.uri(f.document) } : open('int v1;\n');
        if (firstReply) {
            fs.unlinkSync(f.document);
            client.send({ method: 'textDocument/didOpen', params: {
                textDocument: { ...textDocument, languageId: 'c', version: 1, text: 'int v1;\n' }
            } });
        }
        const scoped = (doc, prior) => client.receive(m => m !== prior && m.method === 'workspace/configuration' &&
            m.params.items[0].scopeUri === doc.uri);
        const initial = await scoped(textDocument);
        const text = 'int v' + version + ';\n';
        if (version === 2) {
            client.send({ method: 'textDocument/didChange', params: {
                textDocument: { ...textDocument, version }, contentChanges: [{ text }]
            } });
        }
        if (firstReply) {
            // Confirm the active revision while the file is still missing.
            client.send({ id: 7, method: 'textDocument/documentSymbol', params: { textDocument } });
            assert.equal((await client.receive(m => m.id === 7 && !m.method)).result[0].name, 'v' + version);
        }
        if (firstReply || version === 2) fs.writeFileSync(f.document, text);
        client.send({ method: 'textDocument/didSave', params: { textDocument } });
        const replies = [initial];
        if (firstReply) replies.push(await scoped(textDocument, initial));
        if (firstReply === 'save') replies.reverse();
        // The peer's lookup follows the save. Its native open follows the missing file check.
        const peer = open('int peer;\n', path.join(f.root, 'peer.c'));
        client.send({ id: (await scoped(peer)).id, result: [{ enableDiagnostics: false }] });
        fs.renameSync(f.document, f.document + '.away');
        fs.unlinkSync(gate);
        await client.receive(m => m.params?.message === 'native open ' + peer.uri);
        assert.equal(client.received.some(m => m.params?.message === 'native open ' + textDocument.uri), false);
        fs.renameSync(f.document + '.away', f.document);
        client.deferScoped(false);
        for (const [i, request] of replies.entries()) {
            client.send({ id: request.id, result: [configuration] });
            client.send({ id: 8 + i, method: 'textDocument/semanticTokens/full', params: { textDocument } });
            await client.receive(m => m.id === 8 + i && !m.method);
        }

        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
        await client.receive(m => published(m) && !fs.readdirSync(staging).length);
        client.send({ id: 10, method: 'shutdown', params: null });
        await client.receive(m => m.id === 10 && !m.method);
        const stopped = once(client.proc, 'exit');
        client.send({ method: 'exit', params: null });
        assert.deepEqual(await stopped, [0, null]);
        const checked = fs.existsSync(qcc + '.checked') ? fs.readFileSync(qcc + '.checked', 'utf8').trim().split('\n') : [];
        const shown = client.received.filter(published).at(-1).params.diagnostics.filter(d => d.source === 'qcc');
        assert.deepEqual(checked, onType ? [text.trim()] : []);
        assert.deepEqual(shown.map(d => [d.severity, d.message]), onType ? [[2, text.trim()]] : []);
    });
}

async function checkDelayedStartup(t, save) {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const clangd = path.join(f.tmp, 'clangd');
    const gate = clangd + '.hold';
    const trace = clangd + '.trace';
    fs.writeFileSync(gate, '');
    fs.writeFileSync(clangd, '#!/bin/sh\nexec "$FIXTURE_NODE" "$0.cjs"\n', { mode: 0o700 });
    fs.writeFileSync(clangd + '.cjs', `const fs = require('node:fs');
const rpc = require(${JSON.stringify(require.resolve('vscode-jsonrpc/node'))});
const server = rpc.createMessageConnection(new rpc.StreamMessageReader(process.stdin),
    new rpc.StreamMessageWriter(process.stdout));
let roots;
function record(event) {
    const message = roots + ' ' + event;
    fs.appendFileSync(process.env.TRACE, message + '\\n');
    return server.sendNotification('window/logMessage', { type: 3, message });
}
server.onRequest('initialize', async params => {
    roots = params.workspaceFolders.map(folder => folder.name).join('');
    await record('initialize');
    while (fs.existsSync(process.env.GATE)) await new Promise(resolve => setTimeout(resolve, 10));
    return { capabilities: {}, serverInfo: { name: roots } };
});
for (const method of ['didOpen', 'didChange']) {
    server.onNotification('textDocument/' + method, ({ textDocument, contentChanges }) =>
        record(method + ' ' + (textDocument.text ?? contentChanges[0].text) + ' v' + textDocument.version));
}
server.onNotification('textDocument/didSave', () => record('didSave'));
server.onRequest('textDocument/hover', () => ({ contents: 'ready' }));
server.onRequest('shutdown', () => null);
server.onNotification('exit', () => process.exit(0));
server.listen();
`);
    const configuration = { clangd: { mode: 'proxy' } };
    const client = makeClient(t, { ...process.env, BASILISK: '', BASILISK_QCC_PATH: '', BASILISK_CLANGD_PATH: clangd,
        BASILISK_QCC_TRUSTED_ROOTS: [f.root, f.sibling].join(path.delimiter),
        FIXTURE_NODE: process.execPath, TRACE: trace, GATE: gate
    }, { configuration, deferGlobalConfiguration: true });
    const folders = [{ name: 'A', uri: f.uri(f.root) }, { name: 'B', uri: f.uri(f.sibling) }];
    client.send({ id: 1, method: 'initialize', params: {
        rootUri: folders[0].uri, workspaceFolders: folders, capabilities: { workspace: { configuration: true } }
    } });
    await client.receive(m => m.id === 1 && !m.method);
    client.send({ method: 'initialized', params: {} });
    const global = m => m.method === 'workspace/configuration' && !m.params.items[0].scopeUri;
    const first = await client.receive(global);
    client.send({ id: first.id, result: [configuration] });
    await client.receive(m => m.params?.message === 'AB initialize');
    fs.writeFileSync(f.other, 'B1');
    const docs = [f.uri(f.document), f.uri(f.other)];
    for (const [i, uri] of docs.entries()) {
        client.send({ method: 'textDocument/didOpen', params: {
            textDocument: { uri, languageId: 'c', version: 1, text: folders[i].name + '1' }
        } });
        await client.receive(m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri);
    }
    const config = path.join(f.root, '.comphy-basilisk');
    fs.writeFileSync(config, JSON.stringify({ clangd: { enabled: false } }));
    client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri: f.uri(config), type: 1 }] } });
    const refresh = await client.receive(m => global(m) && m !== first);
    fs.unlinkSync(gate);
    await client.receive(m => m.params?.message?.includes('clangd initialized (AB)'));
    for (const [i, uri] of docs.entries()) {
        client.send({ method: 'textDocument/didChange', params: {
            textDocument: { uri, version: 2 }, contentChanges: [{ text: folders[i].name + '2' }]
        } });
    }
    if (save) {
        fs.writeFileSync(f.other, 'B2');
        client.send({ method: 'textDocument/didSave', params: { textDocument: { uri: docs[1] } } });
        client.send({ method: 'textDocument/didChange', params: {
            textDocument: { uri: docs[1], version: 3 }, contentChanges: [{ text: 'B3' }]
        } });
    }
    // The edit notifications have been handled before the replacement settings arrive.
    client.send({ id: 10, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri: docs[1] } } });
    await client.receive(m => m.id === 10 && !m.method);
    client.send({ id: refresh.id, result: [configuration] });
    await client.receive(m => m.params?.message?.startsWith('B didOpen '));
    // The native reply follows all replayed notifications on the same stream.
    client.send({ id: 11, method: 'textDocument/hover', params: {
        textDocument: { uri: docs[1] }, position: { line: 0, character: 1 }
    } });
    assert.equal((await client.receive(m => m.id === 11 && !m.method)).result.contents, 'ready');
    const events = fs.readFileSync(trace, 'utf8').trim().split('\n');
    t.diagnostic(JSON.stringify(events));
    // B's original text was permitted throughout. Only the new client may see the edits.
    assert.deepEqual(events.filter(event => event !== 'AB didOpen B1 v1'), [
        'AB initialize', 'B initialize', ...(save
            ? ['B didOpen B2 v2', 'B didChange B3 v3']
            : ['B didOpen B1 v1', 'B didChange B2 v2'])
    ]);
}

test('late clangd startup cannot replay a project that opted out during refresh', { timeout: 12000 },
    t => checkDelayedStartup(t, false));
test('late clangd startup opens the saved revision before replaying a later edit', { timeout: 12000 },
    t => checkDelayedStartup(t, true));

for (const [deferred, editAgain] of [[true, false], [true, true], [false, true]]) {
    const sequence = editAgain ? 'edit, save, edit' : 'edit, save';
    const title = deferred ? `refresh with unchanged access replays ${sequence} in order`
        : 'an immediate save requests diagnostics without resending the edit';
    test(title, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const configuration = { clangd: { mode: 'augment' } };
        const { f, client, open, edits } = await navigationClient(t, { configuration, immediateHover: true });
        const textDocument = open('int old;\n');
        await client.receive(m => m.params?.message === 'native diagnostics sent');
        const before = client.received.length;
        let reload;
        if (deferred) {
            client.deferGlobal();
            client.send({ method: 'workspace/didChangeWatchedFiles', params: {
                changes: [{ uri: textDocument.uri, type: 2 }]
            } });
            reload = await client.receive((m, n) => n >= before && m.method === 'workspace/configuration' &&
                !m.params.items[0].scopeUri);
        }
        const change = version => ({ method: 'textDocument/didChange', params: {
            textDocument: { ...textDocument, version }, contentChanges: [{ text: 'int n' + version + ';\n' }]
        } });
        const saved = change(2);
        const save = { method: 'textDocument/didSave', params: { textDocument } };
        client.send(saved);
        fs.writeFileSync(f.document, saved.params.contentChanges[0].text);
        client.send(save);
        if (editAgain) client.send(change(3));
        if (deferred) {
            client.send({ id: 30, method: 'textDocument/semanticTokens/full', params: { textDocument } });
            await client.receive(m => m.id === 30 && !m.method);
            assert.deepEqual(edits(), []);
            client.send({ id: reload.id, result: [configuration] });
        }
        await client.receive((m, n) => n >= before && m.params?.message ===
            (editAgain ? 'navigation edit' : 'released on save'));
        // A reply from the same native process follows any deferred notifications.
        client.send({ id: 40, method: 'workspace/symbol', params: { query: '' } });
        const result = await client.receive(m => m.id === 40 && !m.method);
        assert.equal(result.result[0].name, 'native_only');
        assert.equal(client.received.filter(m => m.params?.message === 'native open ' + textDocument.uri).length, 1);
        // Request only the saved revision, even when a newer edit immediately follows.
        const request = { method: saved.method, params: {
            textDocument: saved.params.textDocument,
            contentChanges: deferred ? saved.params.contentChanges : [], wantDiagnostics: true, forceRebuild: true
        } };
        const expected = deferred ? [request, save] : [saved, request, save];
        if (editAgain) expected.push(change(3));
        assert.deepEqual(edits(), expected);
    });
}

test('completion resolution respects replaced settings on the same document version', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { f, client, open } = await navigationClient(t, { deferScopedConfiguration: true, immediateHover: true });
    const text = 'event init (t = 0) { }\n';
    const textDocument = open(text);
    const params = { textDocument, position: { line: 0, character: 7 } };
    const request = (id, method, params) => {
        client.send({ id, method, params });
        return client.receive(m => m.id === id && !m.method);
    };
    const configure = async (offset, enabled) => {
        const scoped = await client.receive((m, i) => i >= offset && m.method === 'workspace/configuration' &&
            m.params.items[0].scopeUri === textDocument.uri);
        client.send({ id: scoped.id, result: [{ clangd: { enabled } }] });
    };
    const complete = async id => {
        const reply = await request(id, 'textDocument/completion', params);
        const item = reply.result.items.find(item => item.label === 'native_fixture');
        assert.ok(item?.data?._basiliskCompletion);
        return item;
    };
    const resolve = (id, item) => request(id, 'completionItem/resolve', item);
    // Only hovers replace the scope. No save, edit, close or workspace refresh.
    const restore = async (id, enabled) => {
        for (const present of [false, true]) {
            if (present) fs.writeFileSync(f.document, text);
            else fs.unlinkSync(f.document);
            const offset = client.received.length;
            const hover = request(id++, 'textDocument/hover', params);
            await configure(offset, present && enabled);
            assert.equal(JSON.stringify((await hover).result).includes('native_only'), present && enabled);
        }
    };
    await configure(0, true);
    assert.equal((await resolve(11, await complete(10))).result.detail, 'resolved 1');
    const pending = resolve(13, await complete(12));
    await client.receive(m => m.params?.message === 'resolve 2');
    const old = await complete(14);
    await restore(15, false);
    fs.writeFileSync(path.join(f.tmp, 'clangd.cjs.release'), '');
    await client.receive(m => m.params?.message === 'released resolve 2');
    const delayed = await pending;
    const disabled = await resolve(17, old);
    await restore(18, true);
    const replay = await resolve(20, old);
    assert.equal((await resolve(22, await complete(21))).result.detail, 'resolved 4');
    const calls = client.received.map(m => m.params?.message).filter(s => s?.startsWith('resolve '));
    const stale = [delayed, disabled, replay].map(m => {
        if (m.error) assert.equal(m.error.code, require('vscode-languageserver/node').LSPErrorCodes.ContentModified);
        return m.result?.detail ?? null;
    });
    assert.deepEqual({ calls, stale }, { calls: ['resolve 1', 'resolve 2', 'resolve 4'], stale: [null, null, null] });
});

test('changing diagnostic triggers reuses the latest unsaved clangd report', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { f, client, open } = await navigationClient(t, { unversioned: true });
    const textDocument = open('event init (t = 0) { }\n');
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
    // Drain preceding work with a local request that cannot trigger another clangd report.
    let nextId = 10;
    const visible = async () => {
        const id = nextId++;
        client.send({ id, method: 'textDocument/semanticTokens/full', params: { textDocument } });
        await client.receive(m => m.id === id && !m.method);
        return client.received.filter(published).at(-1).params.diagnostics.map(d => d.message);
    };
    await client.receive(m => published(m) && m.params.diagnostics.some(d => d.message === 'ordinary warning'));
    client.send({ method: 'textDocument/didChange', params: {
        textDocument: { ...textDocument, version: 2 }, contentChanges: [{ text: 'int edited;\n' }]
    } });
    await client.receive(m => m.params?.message === 'navigation edit');
    fs.writeFileSync(path.join(f.tmp, 'release-fresh v2'), '');
    await client.receive(m => m.params?.message === 'fresh v2 sent');
    assert.deepEqual(await visible(), ['ordinary warning']); // Save-only mode still shows v1.
    const refresh = async (method, params) => {
        const offset = client.received.length;
        client.send({ method, params });
        await client.receive((m, i) => i >= offset && published(m));
        return visible();
    };
    const onType = diagnosticsOnType => refresh('workspace/didChangeConfiguration', {
        settings: { basilisk: { diagnosticsOnType, diagnosticsOnSave: false } }
    });
    const enabled = await onType(true);
    const disabled = await onType(false);
    const reloaded = await refresh('workspace/didChangeWatchedFiles', { changes: [{ uri: textDocument.uri, type: 2 }] });
    assert.equal(client.received.filter(m => m.params?.message === 'native diagnostics sent').length, 1);
    assert.equal(client.received.filter(m => m.params?.message === 'fresh v2 sent').length, 1);
    assert.deepEqual({ enabled, disabled, reloaded }, { enabled: ['fresh v2'], disabled: [], reloaded: [] });
});

test('save-only mode restores the last displayed save while the next report is pending', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { f, client, open } = await navigationClient(t, { gatedReports: [['saved v2', 2], ['draft v3', 3]] });
    const textDocument = open('event init (t = 0) { }\n');
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
    const edit = (version, text) => client.send({ method: 'textDocument/didChange', params: {
        textDocument: { ...textDocument, version }, contentChanges: [{ text }]
    } });
    let nextId = 10;
    const capture = async action => {
        const offset = client.received.length;
        action();
        await client.receive((m, i) => i >= offset && published(m));
        // Drain earlier publications without requesting another native result.
        const id = nextId++;
        client.send({ id, method: 'textDocument/semanticTokens/full', params: { textDocument } });
        await client.receive(m => m.id === id && !m.method);
        return client.received.slice(offset).filter(published).map(m => m.params.diagnostics.map(d => d.message));
    };
    const report = message => capture(() => fs.writeFileSync(path.join(f.tmp, 'release-' + message), ''));
    const onType = enabled => capture(() => client.send({ method: 'workspace/didChangeConfiguration', params: {
        settings: { basilisk: { diagnosticsOnType: enabled, diagnosticsOnSave: !enabled } }
    } }));
    await client.receive(m => published(m) && m.params.diagnostics.some(d => d.message === 'ordinary warning'));
    edit(2, 'int saved;\n');
    fs.writeFileSync(f.document, 'int saved;\n');
    const saved = await capture(() => client.send({ method: 'textDocument/didSave', params: { textDocument } }));
    await client.receive(m => m.params?.message === 'released on save');
    const offset = client.received.length;
    edit(3, 'int draft;\n');
    await client.receive((m, i) => i >= offset && m.params?.message === 'navigation edit');
    await onType(true);
    const typed = await report('draft v3');
    const pending = await onType(false);
    const recovered = await report('saved v2');
    assert.deepEqual({ saved, typed, pending, recovered }, {
        saved: [['ordinary warning']], typed: [['draft v3']], pending: [['ordinary warning']], recovered: [['saved v2']]
    });
});

test('save-only mode warns once when clangd never versions diagnostics', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { f, client, open } = await navigationClient(t, {
        omitOpenVersion: true, gatedReports: [['draft'], ['after save']]
    });
    const textDocument = open('int old;\n');
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
    const release = async message => {
        fs.writeFileSync(path.join(f.tmp, 'release-' + message), '');
        await client.receive(m => m.params?.message === message + ' sent');
    };
    await client.receive(m => m.params?.message === 'native diagnostics sent');
    const text = 'int edited;\n';
    client.send({ method: 'textDocument/didChange', params: {
        textDocument: { ...textDocument, version: 2 }, contentChanges: [{ text }]
    } });
    await client.receive(m => m.params?.message === 'navigation edit');
    await release('draft');
    fs.writeFileSync(f.document, text);
    const offset = client.received.length;
    client.send({ method: 'textDocument/didSave', params: { textDocument } });
    await client.receive(m => m.params?.message === 'released on save');
    await client.receive((m, i) => i >= offset && published(m));
    await release('after save');
    client.send({ id: 10, method: 'textDocument/semanticTokens/full', params: { textDocument } });
    await client.receive(m => m.id === 10 && !m.method);

    const native = client.received.filter(published).flatMap(m => m.params.diagnostics).filter(d => d.source === 'clangd');
    const warnings = client.received.filter(m => m.method === 'window/logMessage' && m.params.type === 2 &&
        /unversioned|versioned diagnostics/i.test(m.params.message));
    const versionSupport = client.received.some(m => m.params?.message === 'native versionSupport true');
    assert.deepEqual({ versionSupport, native, warnings: warnings.length }, {
        versionSupport: true, native: [], warnings: 1
    });
});

test('an unversioned clangd report after edit delivery cannot satisfy a save', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { f, client, open, edits } = await navigationClient(t, {
        gatedReports: [['late v1'], ['fresh v2', 2]]
    });
    const textDocument = open('event init (t = 0) { }\n');
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
    const native = m => m.params.diagnostics.filter(d => d.source === 'clangd').map(d => d.message);
    await client.receive(m => published(m) && native(m).includes('ordinary warning'));
    const revision = { ...textDocument, version: 2 };
    const text = 'int edited;\n';
    const change = { method: 'textDocument/didChange', params: { textDocument: revision, contentChanges: [{ text }] } };
    client.send(change);
    await client.receive(m => m.params?.message === 'navigation edit');
    fs.writeFileSync(path.join(f.tmp, 'release-late v1'), '');
    await client.receive(m => m.params?.message === 'late v1 sent');

    const save = { method: 'textDocument/didSave', params: { textDocument } };
    fs.writeFileSync(f.document, text);
    const offset = client.received.length;
    client.send(save);
    await client.receive(m => m.params?.message === 'released on save');
    await client.receive((m, i) => i >= offset && published(m));
    const pending = native(client.received.filter(published).at(-1));
    fs.writeFileSync(path.join(f.tmp, 'release-fresh v2'), '');
    const recovered = await client.receive(m => published(m) && native(m).includes('fresh v2'));
    assert.deepEqual(native(recovered), ['fresh v2']);
    const request = { method: 'textDocument/didChange', params: {
        textDocument: revision, contentChanges: [], wantDiagnostics: true, forceRebuild: true
    } };
    assert.deepEqual({ pending, edits: edits() }, { pending: ['ordinary warning'], edits: [change, request, save] });
    assert.equal(client.received.some(m => published(m) && native(m).includes('late v1')), false);
});

test('unversioned clangd reports cannot cross a withheld edit', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const configuration = { clangd: { mode: 'augment' } };
    const { f, client, open, edits } = await navigationClient(t, {
        configuration, gatedReports: [['late v1'], ['fresh v2', 2]]
    });
    const { uri } = open('int old;\n');
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
    const contains = message => m => published(m) && m.params.diagnostics.some(d => d.message === message);
    await client.receive(contains('ordinary warning'));
    client.deferGlobal();
    const before = client.received.length;
    client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri, type: 2 }] } });
    const reload = await client.receive((m, i) => i >= before && m.method === 'workspace/configuration' &&
        !m.params.items[0].scopeUri);
    client.send({ method: 'textDocument/didChange', params: {
        textDocument: { uri, version: 2 }, contentChanges: [{ text: 'scalar edited;\n' }]
    } });
    // The editor has processed v2, but the native process still sees only v1.
    client.send({ id: 10, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
    await client.receive(m => m.id === 10 && !m.method);
    fs.writeFileSync(path.join(f.tmp, 'release-late v1'), '');
    await client.receive(m => m.params?.message === 'late v1 sent');
    assert.deepEqual(edits(), []);
    client.send({ id: reload.id, result: [configuration] });
    await client.receive(m => m.params?.message === 'navigation edit');
    await client.receive(m => published(m) && m.params.diagnostics.some(d => d.message.includes("Field 'edited'")));
    assert.deepEqual(edits().map(e => e.params.textDocument.version), [2]);
    fs.writeFileSync(path.join(f.tmp, 'release-fresh v2'), '');
    await client.receive(m => m.params?.message === 'fresh v2 sent');
    client.send({ id: 11, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
    await client.receive(m => m.id === 11 && !m.method);
    // Only the correctly versioned report can satisfy the next save.
    assert.equal(client.received.some(contains('fresh v2')), false);
    const saved = client.received.length;
    client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
    await client.receive((m, i) => i >= saved && contains('fresh v2')(m));
    assert.deepEqual(client.received.filter(contains('late v1')).map(m =>
        m.params.diagnostics.map(d => d.message)), []);
});

for (const [restart, reload] of [[false, false], [false, true], [true, false], [true, true]]) {
    const action = reload ? 'a disk reload' : 'an unsaved edit';
    const mode = restart ? 'with' : 'without';
    const check = async (t, during) => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const configuration = { diagnosticsOnSave: true, diagnosticsOnType: false };
        const { client, open, edits } = await navigationClient(t, {
            f, roots: [f.root, f.sibling], immediateHover: true, traceOpens: true, gatedReports: [['confirmed v2', 2]],
            configuration
        });
        const textDocument = open('event init (t = 0) { }\n');
        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
        const native = m => m.params.diagnostics.filter(d => d.source === 'clangd').map(d => d.message);
        await client.receive(m => published(m) && native(m).includes('ordinary warning'));
        await client.receive(m => m.params?.message === 'native diagnostics sent');
        // For a pending refresh even the dirty control has a disk change, one byte off.
        const text = 'int current_disk_copy;\n';
        if (reload) fs.writeFileSync(f.document, text);
        else if (during) fs.writeFileSync(f.document, 'int current_disk_copY;\n');
        const edit = () => client.send({ method: 'textDocument/didChange', params: {
            textDocument: { ...textDocument, version: 2 }, contentChanges: [{ text }]
        } });
        if (during) client.deferGlobal();
        else {
            edit();
            await client.receive(m => m.params?.message === 'navigation edit');
        }
        const changes = [{ uri: textDocument.uri, type: 2 }];
        if (restart) {
            const config = path.join(f.sibling, '.comphy-basilisk');
            fs.writeFileSync(config, JSON.stringify({ clangd: { enabled: false } }));
            changes.push({ uri: f.uri(config), type: 1 });
        }
        const offset = client.received.length;
        client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes } });
        if (during) {
            const pending = await client.receive((m, i) => i >= offset && m.method === 'workspace/configuration' &&
                !m.params.items[0].scopeUri);
            edit();
            // The editor has lost v1's event token while clangd still has v1.
            client.send({ id: 9, method: 'textDocument/semanticTokens/full', params: { textDocument } });
            assert.deepEqual((await client.receive(m => m.id === 9 && !m.method)).result.data, []);
            assert.deepEqual(edits().map(e => e.params.textDocument.version), [1]);
            client.send({ id: pending.id, result: [configuration] });
        }
        const ready = restart ? 'native diagnostics sent' : during ? 'navigation edit' : null;
        await client.receive((m, i) => i >= offset && (ready ? m.params?.message === ready : published(m)));
        fs.writeFileSync(path.join(f.tmp, 'release-confirmed v2'), '');
        await client.receive(m => m.params?.message === 'confirmed v2 sent');
        client.send({ id: 10, method: 'textDocument/hover', params: { textDocument, position: { line: 0, character: 4 } } });
        assert.match(JSON.stringify((await client.receive(m => m.id === 10 && !m.method)).result), /native_only/);
        const reports = client.received.filter(published).map(native);
        const frames = edits();
        const starts = client.received.slice(offset).filter(m => m.params?.message?.startsWith('native folders '));
        assert.equal(starts.length, restart ? 1 : 0);
        if (during && restart) {
            const updated = frames.find(e => e.params.textDocument.version === 2).params;
            assert.equal(updated.textDocument.text ?? updated.contentChanges[0].text, text);
        } else assert.equal(frames[1].params.contentChanges[0].text, text);
        if (restart && reload) {
            const first = frames.slice(1).find(e => e.method === 'textDocument/didOpen');
            assert.equal(first.params.textDocument.text, text);
        }
        if (reload) assert.deepEqual(reports.at(-1), ['confirmed v2']);
        else {
            assert.deepEqual(reports.flat().filter(s => s !== 'ordinary warning'), []);
            assert.deepEqual(reports.at(-1), ['ordinary warning']);
        }
    };
    test(`save-only clangd refresh after ${action} ${mode} a restart`, { timeout: 10000 }, t => check(t, false));
    test(`save-only clangd handles ${action} during global settings refresh ${mode} a restart`,
        { timeout: 10000 }, t => check(t, true));
}

async function checkSiblingRestart(t, {
    refreshDuringStart, saveDuringStart, switchTriggers, revealSaved, editDuringStart
} = {}) {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const configuration = { diagnosticsOnSave: true, diagnosticsOnType: false };
    if (revealSaved) configuration.clangd = { diagnosticsMode: 'none' };
    const { client, open, edits } = await navigationClient(t, {
        f, roots: [f.root, f.sibling], immediateHover: true, configuration, traceOpens: Boolean(editDuringStart)
    });
    // The fixture's type warning is filtered only on the saved event line.
    const textDocument = open('event init (t = 0) { }\n');
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
    const messages = m => m.params.diagnostics.map(d => d.message);
    const drain = async id => {
        client.send({ id, method: 'textDocument/hover', params: { textDocument, position: { line: 0, character: 4 } } });
        assert.match(JSON.stringify((await client.receive(m => m.id === id && !m.method)).result), /native_only/);
    };
    const initial = await client.receive(m => revealSaved
        ? m.params?.message === 'native diagnostics sent' : published(m) && messages(m).includes('ordinary warning'));
    if (revealSaved || editDuringStart) await drain(9);
    const text = 'int plain;\n';
    const edit = () => client.send({ method: 'textDocument/didChange', params: {
        textDocument: { ...textDocument, version: 2 }, contentChanges: [{ text }]
    } });
    if (!editDuringStart) {
        edit();
        await client.receive(m => m.params?.message === 'navigation edit');
    }
    const config = path.join(f.sibling, '.comphy-basilisk');
    fs.writeFileSync(config, JSON.stringify({ clangd: { enabled: false } }));
    const gate = path.join(f.tmp, 'clangd.cjs.hold');
    const hold = refreshDuringStart || saveDuringStart || editDuringStart;
    if (hold) fs.writeFileSync(gate, '');
    const save = () => {
        fs.writeFileSync(f.document, text);
        client.send({ method: 'textDocument/didSave', params: { textDocument } });
    };
    const refresh = type => client.send({ method: 'workspace/didChangeWatchedFiles', params: {
        changes: [{ uri: f.uri(config), type }]
    } });
    const offset = client.received.length;
    if (revealSaved) {
        assert.deepEqual(client.received.filter(published).flatMap(messages), []);
        configuration.clangd.diagnosticsMode = 'filtered';
    }
    refresh(1);
    let released;
    if (hold) {
        await client.receive((m, i) => i >= offset && m.params?.message?.startsWith('native folders '));
        const second = client.received.length;
        if (editDuringStart) {
            // Let the refresh finish local validation of v1 before the editor receives v2.
            const scoped = await client.receive((m, i) => i >= offset && m.method === 'workspace/configuration' &&
                m.params.items[0].scopeUri === textDocument.uri);
            const local = await client.receive((m, i) => i > client.received.indexOf(scoped) && published(m));
            assert.deepEqual(messages(local), ['ordinary warning']);
            fs.writeFileSync(f.document, editDuringStart === 'reload' ? text : 'int plaiN;\n');
            edit();
            client.send({ id: 11, method: 'textDocument/semanticTokens/full', params: { textDocument } });
            assert.deepEqual((await client.receive(m => m.id === 11 && !m.method)).result.data, []);
            assert.deepEqual(edits().map(e => e.params.textDocument.version), [1]);
        } else if (saveDuringStart) {
            save();
            // A refresh can already have cached the scoped preference. Wait
            // for the save's local publication, independently of the lookup.
            const during = await client.receive((m, i) => i >= second && published(m));
            assert.deepEqual(messages(during), ['ordinary warning']);
            client.send({ id: 11, method: 'textDocument/semanticTokens/full', params: { textDocument } });
            await client.receive(m => m.id === 11 && !m.method);
        } else {
            refresh(2);
            await client.receive((m, i) => i >= second && m.method === 'workspace/configuration' &&
                !m.params.items[0].scopeUri);
        }
        released = client.received.length;
        fs.unlinkSync(gate);
    }
    await client.receive((m, i) => i >= offset && m.params?.message === 'native diagnostics sent');
    await drain(10);
    const saveOnly = client.received.slice(revealSaved ? offset : client.received.indexOf(initial)).filter(published);
    const edited = ['unknown type name event', 'ordinary warning'];
    if (editDuringStart) {
        if (editDuringStart === 'reload') {
            const first = edits().slice(1).find(e => e.method === 'textDocument/didOpen');
            assert.deepEqual(first?.params.textDocument, { ...textDocument, languageId: 'c', version: 2, text });
            assert.deepEqual(messages(saveOnly.at(-1)), edited);
        } else {
            for (const report of saveOnly) assert.deepEqual(messages(report), ['ordinary warning']);
        }
        return;
    }
    if (saveDuringStart) {
        const first = saveOnly.findIndex(m => messages(m).includes(edited[0]));
        assert.ok(first > 0 && client.received.indexOf(saveOnly[first]) >= released);
        for (const [i, report] of saveOnly.entries()) {
            assert.deepEqual(messages(report), i < first ? ['ordinary warning'] : edited,
                client.received.indexOf(report) < released ? 'before releasing clangd' : 'after releasing clangd');
        }
        return;
    }
    if (switchTriggers) {
        const onType = async enabled => {
            configuration.diagnosticsOnType = enabled;
            const start = client.received.length;
            client.send({ method: 'workspace/didChangeConfiguration', params: { settings: {} } });
            return client.receive((m, i) => i >= start && published(m));
        };
        assert.deepEqual(messages(await onType(true)), edited);
        saveOnly.push(await onType(false));
    }
    const saved = client.received.length;
    save();
    const next = await client.receive((m, i) => i >= saved && published(m));
    assert.deepEqual(messages(next), edited);
    if (revealSaved) {
        assert.equal(saveOnly.flatMap(messages).includes(edited[0]), false);
        assert.deepEqual(saveOnly.map(messages).at(-1), ['ordinary warning']);
        return;
    }
    for (const report of saveOnly) assert.deepEqual(messages(report), ['ordinary warning']);
}

for (const [order, during, draft, failed, saveSecond] of [
    ['before draft v3', false, true],
    ['while v2 arrives', true, false],
    ['while v2 and draft v3 arrive', true, true],
    ['with a failed lookup after v2 and draft v3', true, true, true],
    ['while v2 is saved before v3 arrives', true, true, false, true]
]) for (const state of saveSecond ? ['reload', 'dirty', 'replacement'] : ['reload', 'dirty']) {
    const matches = state !== 'dirty';
    const replaced = state === 'replacement';
    const expected = replaced ? 'only the v4 save after replacement'
        : saveSecond ? (matches ? 'reloaded v3' : 'saved v2 when v3 is dirty')
        : (matches ? 'reloaded v2' : 'saved v1 when v2 is dirty');
    test(`a save-only refresh ${order} uses ${expected}`, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const qcc = savedCompiler(f, 'error');
        const configuration = { diagnosticsOnSave: true, diagnosticsOnType: false };
        const env = { ...process.env, BASILISK: '', BASILISK_QCC_TRUSTED_ROOTS: f.root,
            BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: '' };
        if (replaced) env.TMPDIR = fs.mkdtempSync(path.join(f.tmp, 'checks-'));
        const client = makeClient(t, env, { configuration });
        client.send({ id: 1, method: 'initialize', params: {
            rootUri: f.uri(f.root), capabilities: { workspace: { configuration: true } }
        } });
        await client.receive(m => m.id === 1 && !m.method);
        client.send({ method: 'initialized', params: {} });
        const uri = f.uri(f.document);
        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
        const checked = () => fs.readFileSync(qcc + '.checked', 'utf8').trim().split('\n');
        const initial = 'int original;\n', second = 'scalar second;\n';
        fs.writeFileSync(f.document, initial);
        client.send({ method: 'textDocument/didOpen', params: {
            textDocument: { uri, version: 1, languageId: 'c', text: initial }
        } });
        await client.receive(published);
        // Local token requests drain edits and saves without resolving scoped settings.
        const tokenLine = async id => {
            client.send({ id, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
            return (await client.receive(m => m.id === id && !m.method)).result.data[0];
        };
        const edit = (version, text) => {
            client.send({ method: 'textDocument/didChange', params: {
                textDocument: { uri, version }, contentChanges: [{ text }]
            } });
            return tokenLine(version);
        };
        const third = 'int latest;\n';
        const disk = saveSecond ? (matches ? third : second) : (matches ? second : initial);
        if (!saveSecond) fs.writeFileSync(f.document, disk);
        if (!during) assert.equal(await edit(2, second), 0);
        client.deferScoped(true);
        const start = client.received.length;
        client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri, type: 2 }] } });
        const scoped = (m, i) => i >= start && m.method === 'workspace/configuration' && m.params.items[0].scopeUri === uri;
        const pending = await client.receive(scoped);
        const fourth = 'scalar recovered[];\n';
        let missing;
        try {
            if (during) assert.equal(await edit(2, second), 0);
            if (saveSecond) {
                fs.writeFileSync(f.document, second);
                client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
                assert.equal(await tokenLine(5), 0);
                if (matches) fs.writeFileSync(f.document, third);
                assert.equal(await edit(3, third), undefined);
                if (replaced) {
                    fs.unlinkSync(f.document);
                    assert.equal(await edit(4, fourth), 0);
                    // The new scope proves the server saw the gap before either reply.
                    missing = await client.receive((m, i) => scoped(m, i) && m.id !== pending.id);
                    fs.writeFileSync(f.document, 'int replacement;\n');
                }
            } else if (draft) assert.equal(await edit(3, 'int dirty;\nscalar draft[];\n'), 1);
            assert.deepEqual(checked(), [initial.trim()]);
        } finally {
            client.deferScoped(false);
            if (failed) client.send({ id: pending.id, error: { code: -32603, message: 'lookup failed' } });
            else client.send({ id: pending.id, result: [configuration] });
            if (missing) client.send({ id: missing.id, result: [configuration] });
        }
        let reportStart = client.received.length;
        if (replaced) {
            await client.receive((m, i) => i >= reportStart && scoped(m, i));
            // Drain the restored scope and its compiler work before saving v4.
            await tokenLine(6);
            await client.receive(m => m.id === 6 && !m.method && !fs.readdirSync(env.TMPDIR).length);
            await tokenLine(7);
            fs.writeFileSync(f.document, fourth);
            reportStart = client.received.length;
            client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
        }
        await client.receive((m, i) => i >= reportStart && published(m) && (!replaced ||
            m.params.diagnostics.some(d => d.source === 'qcc' && d.message === fourth.trim())));
        client.send({ id: 9, method: 'shutdown', params: null });
        await client.receive(m => m.id === 9 && !m.method);
        const stopped = once(client.proc, 'exit');
        client.send({ method: 'exit', params: null });
        assert.deepEqual(await stopped, [0, null]);
        const report = client.received.slice(reportStart).filter(published).at(-1);
        const shown = report.params.diagnostics.filter(d => d.source === 'qcc').map(d => [d.severity, d.message]);
        const staged = checked().slice(1);
        if (replaced) {
            const stale = client.received.slice(start).filter(published).flatMap(m =>
                m.params.diagnostics.map(d => d.message).filter(s => s.includes('second')));
            assert.deepEqual({ staged, stale, shown }, { staged: [fourth.trim()], stale: [], shown: [[1, fourth.trim()]] });
            return;
        }
        // While settings are held, only the latest confirmed revision is eligible.
        const actual = { staged: saveSecond ? [...new Set(staged)] : staged, shown };
        const wanted = failed ? { staged: [], shown: [] } : { staged: [disk.trim()], shown: [[1, disk.trim()]] };
        if (failed || !draft) {
            actual.quick = report.params.diagnostics.filter(d => d.source === 'basilisk-lsp').map(d => d.message);
            wanted.quick = failed && !matches ? [] : ["Field 'second' should be declared with [], e.g., 'scalar second[]'"];
        }
        assert.deepEqual(actual, wanted);
    });
}

for (const state of ['clean', 'dirty', 'mismatched']) {
    const dirty = state === 'dirty';
    test(`file creation refreshes a ${state} buffer before its first save`, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const qcc = savedCompiler(f);
        const configuration = { diagnosticsOnSave: true, diagnosticsOnType: false, clangd: { mode: 'augment' } };
        // Keep clangd's report pending so only the local check can publish the refresh.
        const { client } = await navigationClient(t, { f, qcc, configuration, holdOpenReports: true });
        const file = path.join(f.root, 'new.c');
        const uri = f.uri(file);
        const text = 'scalar original;\n';
        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
        const messages = (m, source) => m.params.diagnostics.filter(d => d.source === source).map(d => d.message);
        client.send({ method: 'textDocument/didOpen', params: {
            textDocument: { uri, version: 1, languageId: 'c', text }
        } });
        assert.match(messages(await client.receive(published), 'basilisk-lsp')[0], /Field 'original'/);
        if (dirty) {
            client.send({ method: 'textDocument/didChange', params: {
                textDocument: { uri, version: 2 }, contentChanges: [{ text: 'scalar draft;\n' }]
            } });
            client.send({ id: 10, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
            await client.receive(m => m.id === 10 && !m.method);
        }
        assert.equal(fs.existsSync(qcc + '.checked'), false);
        fs.writeFileSync(file, state === 'mismatched' ? 'scalar external;\n' : text);
        const start = client.received.length;
        client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri, type: 1 }] } });
        await client.receive((m, i) => i >= start && m.params?.message === 'native open ' + uri);
        const refreshed = await client.receive((m, i) => i >= start && published(m));
        assert.match(messages(refreshed, 'basilisk-lsp')[0], dirty ? /Field 'draft'/ : /Field 'original'/);
        const checked = fs.existsSync(qcc + '.checked') ? fs.readFileSync(qcc + '.checked', 'utf8') : '';
        assert.deepEqual({ checked, warnings: messages(refreshed, 'qcc') },
            state === 'clean' ? { checked: text, warnings: [text.trim()] } : { checked: '', warnings: [] });
    });
}

for (const [matches, dirty] of [[true, false], [true, true], [false, true]]) {
    const input = matches ? 'a matching reload' : 'a mismatched edit';
    test(`save-only qcc sees ${input}${dirty ? ' then dirty v3' : ''} late in clangd startup`, { timeout: 12000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const qcc = savedCompiler(f);
        const staging = fs.mkdtempSync(path.join(f.tmp, 'checks-'));
        const configuration = { diagnosticsOnSave: true, diagnosticsOnType: false, clangd: { mode: 'augment' } };
        const { client, open } = await navigationClient(t, {
            f, qcc, staging, configuration, roots: [f.root, f.sibling], immediateHover: true
        });
        const initial = 'int original;', reload = 'int reloaded;';
        const textDocument = open(initial + '\n');
        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
        const warning = m => published(m) && m.params.diagnostics.find(d => d.source === 'qcc')?.message;
        const staged = () => fs.readFileSync(qcc + '.checked', 'utf8').trim().split('\n');
        await client.receive(m => warning(m) === initial && m.params.diagnostics.some(d => d.source === 'clangd'));
        const gate = path.join(f.tmp, 'clangd.cjs.hold');
        const config = path.join(f.sibling, '.comphy-basilisk');
        const start = client.received.length;
        try {
            fs.writeFileSync(gate, '');
            fs.writeFileSync(config, JSON.stringify({ clangd: { enabled: false } }));
            client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri: f.uri(config), type: 1 }] } });
            await client.receive((m, i) => i >= start && m.params?.message?.startsWith('native folders '));
            await client.receive((m, i) => i >= start && warning(m) === initial);
            assert.deepEqual(staged(), [initial, initial]);
            // Local symbols confirm each edit while the replacement process is still blocked.
            const edit = async (version, name) => {
                client.send({ method: 'textDocument/didChange', params: {
                    textDocument: { ...textDocument, version }, contentChanges: [{ text: 'int ' + name + ';\n' }]
                } });
                client.send({ id: version, method: 'textDocument/documentSymbol', params: { textDocument } });
                assert.equal((await client.receive(m => m.id === version && !m.method)).result[0].name, name);
            };
            fs.writeFileSync(f.document, matches ? reload + '\n' : 'int reloadeD;\n');
            await edit(2, 'reloaded');
            if (dirty) await edit(3, 'draft');
        } finally {
            fs.rmSync(gate, { force: true });
        }
        await client.receive((m, i) => i >= start && m.params?.message === 'native diagnostics sent');
        client.send({ id: 10, method: 'textDocument/hover', params: { textDocument, position: { line: 0, character: 5 } } });
        assert.match(JSON.stringify((await client.receive(m => m.id === 10 && !m.method)).result), /native_only/);
        // The native reply can precede qcc. Drain staged checks and their publications.
        if (matches) await client.receive(m => warning(m) === reload);
        for (const id of [11, 12]) {
            client.send({ id, method: 'textDocument/semanticTokens/full', params: { textDocument } });
            await client.receive(m => m.id === id && !m.method && !fs.readdirSync(staging).length);
        }
        const shown = warning(client.received.filter(published).at(-1));
        const checks = [...new Set(staged().slice(2))];
        assert.deepEqual({ checks, shown }, matches ? { checks: [reload], shown: reload } : { checks: [], shown: initial });
    });
}

test('a watched refresh publishes saved qcc and quick checks while clangd starts', { timeout: 15000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const qcc = savedCompiler(f);
    const configuration = { diagnosticsOnSave: true, diagnosticsOnType: false, clangd: { mode: 'augment' } };
    const { client, open } = await navigationClient(t, { f, qcc, configuration, roots: [f.root, f.sibling] });
    const textDocument = open('scalar old;\n');
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
    const local = m => m.params.diagnostics.filter(d => d.source !== 'clangd').map(d => [d.source, d.message]);
    const checked = (m, text) => published(m) && m.params.diagnostics.some(d => d.source === 'qcc' && d.message === text);
    await client.receive(m => checked(m, 'scalar old;') && m.params.diagnostics.some(d => d.source === 'clangd'));
    const { text, release } = await holdSavedCheck(f, client, qcc);
    const current = m => checked(m, text.trim());
    const gate = path.join(f.tmp, 'clangd.cjs.hold');
    const config = path.join(f.sibling, '.comphy-basilisk');
    const start = client.received.length;
    let pending;
    try {
        fs.writeFileSync(gate, '');
        fs.writeFileSync(config, JSON.stringify({ clangd: { enabled: false } }));
        client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri: f.uri(config), type: 1 }] } });
        await client.receive((m, i) => i >= start && m.params?.message?.startsWith('native folders '));
        await release();
        // Drain the original save. If a replacement check started, let it finish too.
        client.send({ id: 10, method: 'textDocument/semanticTokens/full', params: { textDocument } });
        await client.receive(m => m.id === 10 && !m.method);
        if (client.received.slice(start).some(m => m.method === 'workspace/configuration' &&
            m.params.items[0].scopeUri === textDocument.uri)) await client.receive(current);
        pending = local(client.received.filter(published).at(-1));
    } finally {
        fs.rmSync(gate, { force: true });
        fs.rmSync(qcc + '.gate', { force: true });
    }
    await client.receive((m, i) => i >= start && m.params?.message === 'native diagnostics sent');
    const saved = await client.receive(current);
    client.send({ id: 11, method: 'shutdown', params: null });
    await client.receive(m => m.id === 11 && !m.method);
    const stopped = once(client.proc, 'exit');
    client.send({ method: 'exit', params: null });
    assert.deepEqual(await stopped, [0, null]);
    assert.deepEqual(local(saved), [
        ['basilisk-lsp', "Field 'saved' should be declared with [], e.g., 'scalar saved[]'"],
        ['qcc', text.trim()]
    ]);
    assert.deepEqual(pending, local(saved), 'saved feedback must precede the clangd initialize reply');
});

test('a sibling opt-out preserves saved warnings across a clangd restart', { timeout: 10000 },
    t => checkSiblingRestart(t));
test('enabling filtered clangd diagnostics during restart reveals the hidden save', { timeout: 10000 },
    t => checkSiblingRestart(t, { revealSaved: true }));
test('a second refresh during clangd restart preserves saved warnings', { timeout: 10000 },
    t => checkSiblingRestart(t, { refreshDuringStart: true }));
test('a save during clangd restart keeps the previous warning until its replacement', { timeout: 10000 },
    t => checkSiblingRestart(t, { saveDuringStart: true }));
test('a disk reload while clangd initialises displays the new saved warning', { timeout: 10000 },
    t => checkSiblingRestart(t, { editDuringStart: 'reload' }));
test('an unsaved edit while clangd initialises retains the previous warning', { timeout: 10000 },
    t => checkSiblingRestart(t, { editDuringStart: 'dirty' }));
test('switching back to save-only after a restart restores the saved warning', { timeout: 10000 },
    t => checkSiblingRestart(t, { switchTriggers: true }));

for (const restart of [false, true]) {
    const failure = restart ? 'a failed restart' : 'an unexpected exit';
    test(`saving after ${failure} cannot revive a stale clangd warning`, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const { client, open } = await navigationClient(t, { f, roots: [f.root, f.sibling] });
        const textDocument = open('event init (t = 0) { }\n');
        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
        await client.receive(m => published(m) && m.params.diagnostics.some(d => d.message === 'ordinary warning'));
        if (restart) {
            fs.writeFileSync(path.join(f.tmp, 'clangd.cjs.reject'), '');
            const config = path.join(f.sibling, '.comphy-basilisk');
            fs.writeFileSync(config, JSON.stringify({ clangd: { enabled: false } }));
            client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri: f.uri(config), type: 1 }] } });
            await client.receive(m => m.params?.message === 'clangd error: fixture rejected initialize');
        } else {
            fs.writeFileSync(path.join(f.tmp, 'clangd.cjs.exit'), '');
        }
        const text = 'scalar fresh;\n';
        client.send({ method: 'textDocument/didChange', params: {
            textDocument: { ...textDocument, version: 2 }, contentChanges: [{ text }]
        } });
        if (!restart) await client.receive(m => m.params?.message === 'clangd exited (code 23)');
        fs.writeFileSync(f.document, text);
        const offset = client.received.length;
        client.send({ method: 'textDocument/didSave', params: { textDocument } });
        // Only the new revision has this local warning.
        await client.receive((m, i) => i >= offset && published(m) &&
            m.params.diagnostics.some(d => d.source === 'basilisk-lsp' && d.message.includes("Field 'fresh'")));
        const saved = client.received.slice(offset).filter(published).flatMap(m => m.params.diagnostics);
        assert.deepEqual(saved.filter(d => d.source === 'clangd').map(d => d.message), []);
    });
}

test('workspace search includes an unsaved event until its buffer closes', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { f, client, open } = await navigationClient(t, { immediateHover: true });
    const saved = open('event saved (t = 0) { }\n');
    await client.receive(m => m.params?.message === 'native open ' + saved.uri);
    const search = async id => {
        client.send({ id, method: 'workspace/symbol', params: { query: '' } });
        return (await client.receive(m => m.id === id && !m.method)).result;
    };
    const file = path.join(f.root, 'draft.c');
    const uri = f.uri(file);
    client.send({ method: 'textDocument/didOpen', params: {
        textDocument: { uri, languageId: 'c', version: 1, text: 'event draft (t = 0) { }\n' }
    } });
    await client.receive(m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri);
    const mixed = await search(10);
    client.send({ method: 'textDocument/didClose', params: { textDocument: { uri } } });
    const afterClose = await search(11);
    assert.equal(fs.existsSync(file), false);
    assert.equal(client.received.some(m => m.params?.message === 'native open ' + uri), false);
    assert.deepEqual(afterClose.map(s => s.name), ['native_only']);
    assert.ok(mixed.some(s => s.name === 'draft' && s.location.uri === uri),
        'missing draft from ' + JSON.stringify(mixed.map(s => s.name)));
});

test('an include-only config cannot opt a file link back into clangd across trusted roots', { timeout: 12000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const traces = [];
    const cases = [
        ['both enabled', 'link'], ['disabled first', 'link'], ['disabled last', 'link'],
        ['disabled first', 'target'], ['disabled last', 'target']
    ];
    for (const [order, nested] of cases) {
        const f = fixture(t);
        if (order !== 'both enabled') {
            fs.writeFileSync(path.join(f.root, '.comphy-basilisk'), JSON.stringify({ clangd: { enabled: false } }));
        }
        const dir = path.join(f.root, 'case');
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, '.comphy-basilisk'), JSON.stringify({ qcc: { includePaths: ['headers'] } }));
        const alias = path.join(nested === 'link' ? dir : f.sibling, 'linked.c');
        fs.symlinkSync(nested === 'target' ? path.join(dir, 'target.c') : f.other, alias);
        const roots = order === 'disabled last' ? [f.sibling, f.root] : [f.root, f.sibling];
        const { client, open, edits } = await navigationClient(t, {
            f, roots, immediateHover: true, configuration: { clangd: explicitAugment }
        });
        const text = 'event original (t = 0) { }\n';
        const link = open(text, alias);
        const control = open(text, f.other);
        for (const { uri } of [link, control]) {
            await client.receive(m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri);
        }
        client.send({ method: 'textDocument/didChange', params: {
            textDocument: { ...link, version: 2 }, contentChanges: [{ text: 'event edited (t = 0) { }\n' }]
        } });
        const hover = [];
        // The enabled sibling's native reply drains any earlier forwarded edits.
        for (const [id, textDocument] of [[10, link], [11, control]]) {
            client.send({ id, method: 'textDocument/hover', params: {
                textDocument, position: { line: 0, character: 7 }
            } });
            const reply = await client.receive(m => m.id === id && !m.method);
            assert.ok('result' in reply);
            hover.push(JSON.stringify(reply.result).includes('native_only'));
        }
        client.send({ id: 12, method: 'workspace/symbol', params: { query: 'edited' } });
        const symbols = (await client.receive(m => m.id === 12 && !m.method)).result;
        const logs = client.received.map(m => m.params?.message);
        if (order !== 'both enabled') assert.deepEqual(symbols.map(s => s.location.uri), [link.uri]);
        traces.push({
            order, nested, opened: [link, control].map(doc => logs.includes('native open ' + doc.uri)),
            edits: edits().map(e => e.params.textDocument.uri === link.uri ? 'link' : 'other'),
            hoversSent: logs.filter(s => s === 'native hover received').length, hover, symbols: symbols.map(s => s.name)
        });
    }
    const enabled = { opened: [true, true], edits: ['link'], hoversSent: 2, hover: [true, true], symbols: ['native_only'] };
    const denied = { opened: [false, true], edits: [], hoversSent: 1, hover: [false, true], symbols: ['edited'] };
    assert.deepEqual(traces, cases.map(([order, nested]) => ({
        order, nested, ...(order === 'both enabled' ? enabled : denied)
    })));
});

test('only live event names supplement empty native locations', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { file, uri, client } = await fileClient(t);
    const text = '/* example\nevent hidden (t = 0) { }\n*/\n/* label */ event live (t = 0) { }\n';
    fs.writeFileSync(file, text);
    client.send({ method: 'textDocument/didOpen', params: {
        textDocument: { uri, version: 1, languageId: 'c', text }
    } });
    const locations = [];
    for (const [line, character] of [[1, 8], [3, 20]]) {
        for (const method of ['definition', 'references']) {
            const id = 20 + locations.length;
            const params = { textDocument: { uri }, position: { line, character } };
            if (method === 'references') params.context = { includeDeclaration: true };
            client.send({ id, method: 'textDocument/' + method, params });
            const reply = await client.receive(m => m.id === id && !m.method);
            assert.ok('result' in reply);
            locations.push([reply.result ?? []].flat());
        }
    }
    const declaration = { uri, range: { start: { line: 3, character: 18 }, end: { line: 3, character: 22 } } };
    assert.deepEqual(locations, [[], [], [declaration], [declaration]]);
});

test('compiler checks require both sides of a file link', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const { allowed, denied } = documentLinks(f);
    const qcc = path.join(f.tmp, 'qcc');
    const output = path.join(f.tmp, 'compiler-inputs');
    fs.writeFileSync(qcc, `${qccPreamble}
cat "$input" >> "$LOG"
`, { mode: 0o700 });
    const client = makeClient(t, { ...process.env, BASILISK: '', LOG: output,
        BASILISK_QCC_TRUSTED_ROOTS: f.root, BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: '' });
    client.send({ id: 1, method: 'initialize', params: { rootUri: f.uri(f.root), capabilities: {} } });
    await client.receive(m => m.id === 1 && !m.method);
    client.send({ method: 'initialized', params: {} });
    for (const [i, file] of [...allowed, ...denied].entries()) {
        const uri = f.uri(file);
        client.send({ method: 'textDocument/didOpen', params: {
            textDocument: { uri, version: 1, languageId: 'c', text: 'int x' + i + ';\n' }
        } });
        await client.receive(m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri);
    }
    assert.deepEqual(fs.readFileSync(output, 'utf8').trim().split('\n'), ['int x0;', 'int x1;']);
});

test('an external file leaves native workspace search available', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { f, client, open } = await navigationClient(t, { immediateHover: true });
    const project = open('event saved (t = 0) { }\n');
    await client.receive(m => m.params?.message === 'native open ' + project.uri);
    const search = async id => {
        client.send({ id, method: 'workspace/symbol', params: { query: '' } });
        return (await client.receive(m => m.id === id && !m.method)).result.map(s => s.name);
    };
    assert.ok((await search(10)).includes('native_only'));
    const uri = f.uri(f.other);
    client.send({ method: 'textDocument/didOpen', params: {
        textDocument: { uri, languageId: 'c', version: 1, text: fs.readFileSync(f.other, 'utf8') }
    } });
    await client.receive(m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri);
    const names = await search(11);
    // A project hover drains earlier notifications on the native connection.
    client.send({ id: 12, method: 'textDocument/hover', params: {
        textDocument: project, position: { line: 0, character: 7 }
    } });
    const hover = await client.receive(m => m.id === 12 && !m.method);
    assert.match(JSON.stringify(hover.result), /native_only/);
    assert.equal(client.received.some(m => m.params?.message === 'native open ' + uri), false);
    assert.ok(names.includes('other'), 'missing open external symbol');
    assert.ok(names.includes('native_only'), 'missing native symbol from ' + JSON.stringify(names));
});

async function externalHeaderClient(t) {
    const { f, client, open, edits } = await navigationClient(t, {
        deferScopedConfiguration: true, immediateHover: true, traceOpens: true
    });
    const project = open('int active;\n');
    const header = open('int outside;\n', path.join(f.sibling, 'outside.h'));
    const scoped = ({ uri }) => m => m.method === 'workspace/configuration' && m.params.items[0].scopeUri === uri;
    const configure = async ({ uri }, enabled, start = 0) => {
        const match = scoped({ uri });
        const { id } = await client.receive((m, i) => i >= start && match(m));
        const offset = client.received.length;
        if (enabled === 'error') client.send({ id, error: { code: -32603, message: 'fixture error' } });
        else client.send({ id, result: [{ clangd: { enabled } }] });
        await client.receive((m, i) => i >= offset && m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri);
    };
    const search = async id => {
        const offset = client.received.length;
        client.send({ id, method: 'workspace/symbol', params: { query: '' } });
        const reply = await client.receive(m => m.id === id && !m.method);
        const native = client.received.slice(offset).some(m => m.params?.message === 'native workspace symbols');
        return { native, names: reply.result.map(s => s.name).sort() };
    };
    return { f, client, edits, project, header, configure, scoped, search };
}

test('failed external header settings keep search local until a successful refresh', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { client, edits, project, header, configure, scoped, search } = await externalHeaderClient(t);
    const local = { native: false, names: ['active', 'outside'] };
    const native = { native: true, names: ['native_only', 'outside'] };
    const lookup = scoped(header);
    const replies = ['error', true, false, 'error', true];
    let version = 1;
    for (const [i, reply] of replies.entries()) {
        const start = i ? client.received.length : 0;
        if (i) client.send({ method: 'workspace/didChangeConfiguration', params: { settings: {} } });
        await configure(project, true, start);
        await client.receive((m, index) => index >= start && lookup(m));
        // Hold the header response across a search after a failure or an explicit veto.
        if (i && replies[i - 1] !== true) assert.deepEqual(await search(10 + i), local);
        await configure(header, reply, start);
        if (reply === 'error') {
            client.send({ method: 'textDocument/didChange', params: {
                textDocument: { ...header, version: ++version }, contentChanges: [{ text: 'int outside; // edit ' + i + '\n' }]
            } });
        }
        assert.deepEqual(await search(20 + i), reply === true ? native : local);
        assert.equal(client.received.filter(lookup).length, i + 1);
    }
    assert.equal(edits().some(e => e.params.textDocument.uri === header.uri), false);
});

test('lifting an external header opt-out restores native search without forwarding the header', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { f, client, edits, project, header, configure, search } = await externalHeaderClient(t);
    await Promise.all([configure(project, true), configure(header, false)]);
    assert.deepEqual(await search(10), { native: false, names: ['active', 'outside'] });
    const start = client.received.length;
    client.send({ method: 'workspace/didChangeConfiguration', params: { settings: {} } });
    await Promise.all([configure(project, true, start), configure(header, true, start)]);
    client.send({ method: 'textDocument/didChange', params: {
        textDocument: { ...header, version: 2 }, contentChanges: [{ text: 'int edited;\n' }]
    } });
    const restored = await search(11);
    // Isolate the missing-file check from the header's earlier opt-out.
    client.send({ method: 'textDocument/didClose', params: { textDocument: header } });
    assert.deepEqual(await search(12), { native: true, names: ['native_only'] });
    const missing = { uri: f.uri(path.join(f.root, 'draft.c')) };
    client.send({ method: 'textDocument/didOpen', params: {
        textDocument: { ...missing, languageId: 'c', version: 1, text: 'int draft;\n' }
    } });
    await configure(missing, true);
    assert.deepEqual(await search(13), { native: false, names: ['active', 'draft'] });
    // Drain any forwarded opens and edits with a native request for the project file.
    client.send({ id: 14, method: 'textDocument/hover', params: {
        textDocument: project, position: { line: 0, character: 4 }
    } });
    assert.match(JSON.stringify((await client.receive(m => m.id === 14 && !m.method)).result), /native_only/);
    assert.deepEqual(edits().map(e => e.params.textDocument.uri), [project.uri]);
    assert.deepEqual(restored, { native: true, names: ['edited', 'native_only'] });
});

test('commented events cannot reappear as functions in the outline or workspace', { timeout: 10000 }, async t => {
    const f = fixture(t);
    const uri = f.uri(f.document);
    const client = makeClient(t, { ...process.env, BASILISK: '', BASILISK_QCC_TRUSTED_ROOTS: '',
        BASILISK_QCC_PATH: '', BASILISK_CLANGD_PATH: '' });
    client.send({ id: 1, method: 'initialize', params: { rootUri: f.uri(f.root), capabilities: {} } });
    await client.receive(m => m.id === 1 && !m.method);
    client.send({ method: 'initialized', params: {} });
    const text = [
        '/*', 'event hidden (t = 0) {', 'scalar fake[];', '}', '#define EXAMPLE 1', '*/',
        '/* note */ event real (t = 0) {', '}', ''
    ].join('\n');
    client.send({ method: 'textDocument/didOpen', params: {
        textDocument: { uri, version: 1, languageId: 'c', text }
    } });
    client.send({ id: 2, method: 'textDocument/documentSymbol', params: { textDocument: { uri } } });
    client.send({ id: 3, method: 'workspace/symbol', params: { query: '' } });
    const outline = (await client.receive(m => m.id === 2 && !m.method)).result;
    const workspace = (await client.receive(m => m.id === 3 && !m.method)).result;
    assert.deepEqual(outline.map(s => s.name), ['real']);
    assert.deepEqual(workspace.map(s => s.name), ['real']);
    assert.deepEqual(outline[0].selectionRange.start, { line: 6, character: 17 });
});

test('workspace search identifies external header aliases without losing distinct matches', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX directory link');
    const f = fixture(t);
    const alias = path.join(f.tmp, 'headers');
    fs.symlinkSync(f.sibling, alias, 'dir');
    const filename = 'drop(1)+x.h';
    const line = n => ({ start: { line: n, character: 4 }, end: { line: n, character: 9 } });
    const nativeUri = f.uri(path.join(fs.realpathSync(f.sibling), filename)).replace('(1)+', '%281%29%2B');
    const workspaceSymbols = [0, 4].map(n => ({
        name: 'value', kind: 13, location: { uri: nativeUri, range: line(n) }
    }));
    const { client, open } = await navigationClient(t, { f, immediateHover: true, workspaceSymbols });
    const active = open('int active;\n');
    await client.receive(m => m.params?.message === 'native open ' + active.uri);
    const linked = open('int value;\nint other;\n', path.join(alias, filename));
    const separate = open('int value;\n', f.other);
    client.send({ id: 10, method: 'workspace/symbol', params: { query: '' } });
    const reply = await client.receive(m => m.id === 10 && !m.method);
    assert.deepEqual(reply.result.map(s => [s.name, s.location.uri, s.location.range.start.line]), [
        ['value', nativeUri, 0], ['value', nativeUri, 4], ['other', linked.uri, 1], ['value', separate.uri, 0]
    ]);
    const opened = client.received.map(m => m.params?.message).filter(msg => msg?.startsWith('native open '));
    assert.deepEqual(opened, ['native open ' + active.uri]);
});

test('parameter comments keep their original spacing in live symbol details', () => {
    const { SymbolIndex } = require('../lsp/symbols');
    const index = new SymbolIndex();
    const body = [
        'double area (double r /* radius */, double h) {',
        '}',
        '/* (example) */ event collect (t += 1 /* cadence */) {',
        '}'
    ].join('\n');
    const symbols = index.indexDocument({ uri: 'untitled:example', getText: () => body });
    assert.deepEqual(symbols.map(s => s.detail), [
        'double area(double r /* radius */, double h)', 'event (t += 1 /* cadence */)'
    ]);
    assert.equal(symbols[1].selectionRange.start.character, body.split('\n')[2].indexOf('collect'));
});

test('a linked header and a multiline typedef keep their native name locations', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX links');
    const f = fixture(t);
    const headers = path.join(f.tmp, 'headers');
    const alias = path.join(f.tmp, 'alias');
    fs.mkdirSync(headers);
    fs.symlinkSync(headers, alias, 'dir');
    const link = path.join(headers, 'linked.h');
    fs.symlinkSync(f.other, link);
    const canonical = f.uri(path.join(fs.realpathSync(headers), 'linked.h'));
    const editorPath = path.join(alias, 'linked.h');
    const range = (line, start, length) => ({
        start: { line, character: start }, end: { line, character: start + length }
    });
    const workspaceSymbols = [
        { name: 'flag', kind: 13, location: { uri: canonical, range: range(0, 4, 4) } },
        { name: 'Pair', kind: 23, location: { uri: canonical, range: range(4, 4, 4) } }
    ];
    const { client, open } = await navigationClient(t, { f, immediateHover: true, workspaceSymbols });
    const active = open('int main(void);\n');
    await client.receive(m => m.params?.message === 'native open ' + active.uri);
    const textDocument = open('int flag;\ntypedef struct {\n    int a;\n    int b;\n}   Pair;\n', editorPath);
    client.send({ id: 10, method: 'workspace/symbol', params: { query: '' } });
    client.send({ id: 11, method: 'textDocument/documentSymbol', params: { textDocument } });
    const search = (await client.receive(m => m.id === 10 && !m.method)).result;
    const outline = (await client.receive(m => m.id === 11 && !m.method)).result;
    const pair = outline.find(s => s.name === 'Pair');
    assert.deepEqual({ names: search.map(s => s.name), selection: pair.selectionRange }, {
        names: ['flag', 'Pair'], selection: range(4, 4, 4)
    });
    assert.deepEqual(search, workspaceSymbols);
    assert.deepEqual(pair.range, { start: { line: 1, character: 0 }, end: { line: 4, character: 9 } });
    assert.equal(client.received.some(m => m.params?.message === 'native open ' + textDocument.uri), false);
});

for (const trusted of [true, false]) {
    const status = trusted ? 'trusted' : 'untrusted';
    test(`removing the ${status} folder also removes its trailing-slash rootUri`, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const roots = [f.root, f.sibling];
        const folders = roots.map(root => ({ name: path.basename(root), uri: f.uri(root) }));
        const qcc = path.join(f.tmp, 'qcc');
        fs.writeFileSync(qcc, `${qccPreamble}
echo "$input:1:1: warning: compiled" >&2
`, { mode: 0o700 });
        const client = makeClient(t, { ...process.env, BASILISK: '', BASILISK_QCC_PATH: qcc,
            BASILISK_CLANGD_PATH: '', BASILISK_QCC_TRUSTED_ROOTS: trusted ? roots.join(path.delimiter) : f.sibling });
        client.send({ id: 1, method: 'initialize', params: {
            rootUri: folders[0].uri + '/', workspaceFolders: folders, capabilities: { workspace: { workspaceFolders: true } }
        } });
        await client.receive(m => m.id === 1 && !m.method);
        client.send({ method: 'initialized', params: {} });
        const uris = [f.uri(f.document), f.uri(f.other)];
        for (const uri of uris) client.send({ method: 'textDocument/didOpen', params: {
            textDocument: { uri, version: 1, languageId: 'c', text: 'scalar field;\n' }
        } });
        // The local warning distinguishes revalidation from the initial clear.
        const compiled = offset => Promise.all(uris.map(async uri => {
            const report = await client.receive((m, i) => i >= offset && m.method === 'textDocument/publishDiagnostics' &&
                m.params.uri === uri && m.params.diagnostics.some(d => d.source === 'basilisk-lsp'));
            return report.params.diagnostics.some(d => d.message === 'compiled');
        }));
        assert.deepEqual(await compiled(0), [trusted, trusted]);
        const offset = client.received.length;
        client.send({ method: 'workspace/didChangeWorkspaceFolders', params: {
            event: { removed: [folders[0]], added: [] }
        } });
        assert.deepEqual(await compiled(offset), [false, true]);
    });
}

for (const deferred of [false, true]) {
    const timing = deferred ? 'pending' : 'ready';
    test(`late saved clangd diagnostics use the saved text with settings ${timing}`, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const { client, open } = await navigationClient(t, { lateSaved: true, deferScopedConfiguration: deferred });
        const textDocument = open('int original;\n');
        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
        const messages = m => m.params.diagnostics.filter(d => d.source === 'clangd').map(d => d.message);
        await client.receive(m => m.params?.message === 'native diagnostics sent');
        if (!deferred) await client.receive(m => published(m) && messages(m).includes('ordinary warning'));
        const edit = (version, text) => client.send({ method: 'textDocument/didChange', params: {
            textDocument: { ...textDocument, version }, contentChanges: [{ text }]
        } });
        const save = () => client.send({ method: 'textDocument/didSave', params: { textDocument } });
        edit(2, 'event init (t = 0) { }\n');
        save();
        edit(3, 'int edited;\n');
        await client.receive(m => m.params?.message === 'native v2 then v3 sent');
        if (deferred) {
            const request = await client.receive(m => m.method === 'workspace/configuration' &&
                m.params.items[0].scopeUri === textDocument.uri);
            client.send({ id: request.id, result: [{}] });
        }
        // Drain the reports and settings without requesting more diagnostics.
        client.send({ id: 10, method: 'textDocument/semanticTokens/full', params: { textDocument } });
        await client.receive(m => m.id === 10 && !m.method);
        const before = client.received.filter(published).map(messages);
        save();
        const current = await client.receive(m => published(m) && messages(m).includes('report 3'));
        assert.deepEqual(messages(current), ['unknown type name event', 'report 3']);
        assert.equal(before.flat().includes('report 3'), false);
        assert.deepEqual(before.at(-1), ['report 2']);
    });
}

test('first save keeps the opening warning alongside clangd when save checks are off', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { f, client } = await navigationClient(t, {
        configuration: { diagnosticsOnType: true, diagnosticsOnSave: false }
    });
    const file = path.join(f.root, 'new.c');
    const uri = f.uri(file);
    const text = 'scalar field;\n';
    client.send({ method: 'textDocument/didOpen', params: {
        textDocument: { uri, version: 1, languageId: 'c', text }
    } });
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
    const initial = await client.receive(published);
    assert.match(initial.params.diagnostics[0].message, /Field 'field'/);
    const offset = client.received.length;
    fs.writeFileSync(file, text);
    client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
    await client.receive((m, i) => i >= offset && m.params?.message === 'native open ' + uri);
    const saved = await client.receive((m, i) => i >= offset && published(m) &&
        m.params.diagnostics.some(d => d.source === 'clangd'));
    assert.deepEqual(saved.params.diagnostics.filter(d => d.source === 'basilisk-lsp'), initial.params.diagnostics);
});

for (const trigger of ['removing a sibling folder', 'toggling clangd', 'a nested opt-out', 're-adding its folder']) {
    test(`dirty buffer reopens at its saved revision after ${trigger}`, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const configuration = { diagnosticsOnSave: true, diagnosticsOnType: false };
        const { client, open, edits } = await navigationClient(t, {
            f, roots: [f.root, f.sibling], configuration, pushOnly: true, immediateHover: true, traceOpens: true
        });
        const saved = 'event init (t = 0) { }\n';
        const nested = trigger === 'a nested opt-out';
        const dir = path.join(f.root, 'case');
        if (nested) fs.mkdirSync(dir);
        const textDocument = open(saved, nested ? path.join(dir, 'nested.c') : f.document);
        const trace = () => edits().filter(e => e.params.textDocument.uri === textDocument.uri);
        const hover = async (id, doc) => {
            client.send({ id, method: 'textDocument/hover', params: { textDocument: doc, position: { line: 0, character: 5 } } });
            return JSON.stringify((await client.receive(m => m.id === id && !m.method)).result).includes('native_only');
        };
        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
        const warnings = m => m.params.diagnostics.filter(d => d.source === 'clangd').map(d => d.message);
        const initial = await client.receive(m => published(m) && warnings(m).length);
        assert.deepEqual(warnings(initial), ['ordinary warning']);
        const change = { method: 'textDocument/didChange', params: {
            textDocument: { ...textDocument, version: 2 }, contentChanges: [{ text: 'int dirty;\n' }]
        } };
        client.send(change);
        await client.receive(m => m.params?.message === 'navigation edit');
        const expected = [{ method: 'textDocument/didOpen', params: {
            textDocument: { ...textDocument, languageId: 'c', version: 1, text: saved }
        } }, change];
        assert.deepEqual(edits(), expected);
        let offset = client.received.length;
        if (trigger === 'toggling clangd') {
            const enable = enabled => client.send({ method: 'workspace/didChangeConfiguration', params: {
                settings: { basilisk: { ...configuration, clangd: { enabled } } }
            } });
            enable(false);
            await client.receive((m, i) => i >= offset && published(m) && !warnings(m).length);
            enable(true);
        } else if (nested || trigger === 're-adding its folder') {
            const sibling = open('int sibling;\n', f.other);
            const peerOpen = m => m.params?.message === 'native open ' + sibling.uri;
            await client.receive(peerOpen);
            const access = allowed => {
                if (nested) {
                    const config = path.join(dir, '.comphy-basilisk');
                    if (allowed) fs.unlinkSync(config);
                    else fs.writeFileSync(config, JSON.stringify({ clangd: { enabled: false } }));
                    client.send({ method: 'workspace/didChangeWatchedFiles', params: {
                        changes: [{ uri: f.uri(config), type: allowed ? 3 : 1 }]
                    } });
                } else {
                    const folder = { name: path.basename(f.root), uri: f.uri(f.root) };
                    client.send({ method: 'workspace/didChangeWorkspaceFolders', params: {
                        event: { added: allowed ? [folder] : [], removed: allowed ? [] : [folder] }
                    } });
                }
            };
            offset = client.received.length;
            access(false);
            await client.receive((m, i) => i >= offset && published(m) && !warnings(m).length);
            if (!nested) await client.receive((m, i) => i >= offset && peerOpen(m));
            assert.equal(await hover(11, textDocument), false);
            assert.equal(await hover(12, sibling), true);
            assert.equal(client.received.slice(offset).filter(m => m.params?.message === 'native hover received').length, 1);
            assert.deepEqual(trace(), expected);
            offset = client.received.length;
            access(true);
        } else {
            client.send({ method: 'workspace/didChangeWorkspaceFolders', params: {
                event: { added: [], removed: [{ name: path.basename(f.sibling), uri: f.uri(f.sibling) }] }
            } });
        }
        if (!nested) await client.receive((m, i) => i >= offset && m.params?.message?.startsWith('native folders '));
        await client.receive((m, i) => i >= offset && m.params?.message === 'native open ' + textDocument.uri);
        await client.receive((m, i) => i >= offset && m.params?.message === 'native diagnostics sent');
        // A native reply drains the replay without saving the dirty revision.
        assert.equal(await hover(10, textDocument), true);
        const last = client.received.slice(offset).filter(published).at(-1);
        // A nested opt-out reuses the same client. Its old wire versions
        // cannot be reused for the saved text and the following edit.
        const replay = structuredClone(expected);
        if (nested) {
            replay[0].params.textDocument.version = 3;
            replay[1].params.textDocument.version = 4;
        }
        assert.deepEqual({ replay: trace().slice(expected.length), warnings: last ? warnings(last) : [] },
            { replay, warnings: ['ordinary warning'] });
    });
}

test('a saved clangd report survives a refresh that holds back the next edit', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const configuration = { clangd: { mode: 'augment' } };
    const { f, client, open, edits } = await navigationClient(t, {
        configuration, gatedReports: [['saved v2', 2], ['unsaved v3', 3]]
    });
    const textDocument = open('int old;\n');
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
    const native = m => m.params.diagnostics.filter(d => d.source === 'clangd').map(d => d.message);
    const edit = (version, text) => client.send({ method: 'textDocument/didChange', params: {
        textDocument: { ...textDocument, version }, contentChanges: [{ text }]
    } });
    const barrier = async id => {
        client.send({ id, method: 'textDocument/semanticTokens/full', params: { textDocument } });
        await client.receive(m => m.id === id && !m.method);
    };
    const release = async message => {
        fs.writeFileSync(path.join(f.tmp, 'release-' + message), '');
        await client.receive(m => m.params?.message === message + ' sent');
    };
    await client.receive(m => published(m) && native(m).includes('ordinary warning'));
    edit(2, 'int saved;\n');
    await client.receive(m => m.params?.message === 'navigation edit');
    client.deferGlobal();
    const offset = client.received.length;
    client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri: textDocument.uri, type: 2 }] } });
    const pending = await client.receive((m, i) => i >= offset && m.method === 'workspace/configuration' &&
        !m.params.items[0].scopeUri);
    fs.writeFileSync(f.document, 'int saved;\n');
    client.send({ method: 'textDocument/didSave', params: { textDocument } });
    edit(3, 'scalar edited;\n');
    await barrier(10);
    await release('saved v2');
    assert.deepEqual(edits().map(e => e.params.textDocument.version), [2]);
    client.send({ id: pending.id, result: [configuration] });
    await client.receive(m => published(m) && m.params.diagnostics.some(d => d.message.includes("Field 'edited'")));
    await client.receive((m, i) => i >= offset && m.params?.message === 'navigation edit' &&
        edits().at(-1).params.textDocument.version === 3);
    await release('unsaved v3');
    await barrier(11);
    const reports = client.received.filter(published).map(native);
    assert.equal(reports.flat().includes('unsaved v3'), false);
    assert.deepEqual(reports.at(-1), ['saved v2']);
});

for (const delayed of [false, true]) {
    const timing = delayed ? 'after' : 'before';
    test(`saving after undo retries a missing result when v2 arrives ${timing} saving v4`, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const { f, client, open, edits } = await navigationClient(t, { gatedReports: [['clean v2', 2]] });
        const textDocument = open('int before;\n');
        await client.receive(m => m.params?.message === 'native diagnostics sent');
        const release = async () => {
            fs.writeFileSync(path.join(f.tmp, 'release-clean v2'), '');
            await client.receive(m => m.params?.message === 'clean v2 sent');
        };
        const change = (version, text) => ({ method: 'textDocument/didChange', params: {
            textDocument: { ...textDocument, version }, contentChanges: [{ text }]
        } });
        const fixed = 'int after;\n';
        const typing = [change(2, fixed), change(3, fixed + ' '), change(4, fixed)];
        client.send(typing[0]);
        await client.receive(m => m.params?.message === 'navigation edit');
        if (!delayed) await release();
        client.send(typing[1]);
        client.send(typing[2]);
        await client.receive(m => m.params?.message === 'navigation edit' && edits().length >= 3);
        assert.deepEqual(edits(), typing);
        fs.writeFileSync(f.document, fixed);
        const save = { method: 'textDocument/didSave', params: { textDocument } };
        const request = { method: 'textDocument/didChange', params: {
            textDocument: { ...textDocument, version: 4 }, contentChanges: [], wantDiagnostics: true, forceRebuild: true
        } };
        // The stub never reports v4. Wait for each actual save before continuing.
        for (let i = 0; i < 2; i++) {
            const offset = client.received.length;
            client.send(save);
            await client.receive((m, n) => n >= offset && m.params?.message === 'released on save');
            if (delayed && i === 0) await release();
        }
        assert.deepEqual(edits(), [...typing, request, save, request, save]);
    });
}

test('a clean directory alias retarget cannot turn A into a saved revision of B', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { f, client, open, edits } = await navigationClient(t, {
        traceOpens: true, immediateHover: true, gatedReports: [['saved B', 2]]
    });
    const alias = path.join(f.root, 'current');
    const file = path.join(alias, 'drop.c');
    for (const name of ['A', 'B']) fs.mkdirSync(path.join(f.root, name));
    fs.writeFileSync(path.join(f.root, 'B', 'drop.c'), 'int existing_b;\n');
    fs.symlinkSync('A', alias, 'dir');
    const saved = 'event from_a (t = 0) { }\n';
    const textDocument = open(saved, file);
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
    const warning = message => m => published(m) &&
        m.params.diagnostics.some(d => d.source === 'clangd' && d.message === message);
    await client.receive(warning('ordinary warning'));

    // The editor still has clean v1 when its path starts pointing to B.
    fs.unlinkSync(alias);
    fs.symlinkSync('B', alias, 'dir');
    const watch = client.received.length;
    client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri: textDocument.uri, type: 2 }] } });
    await client.receive((m, i) => i >= watch && published(m));
    const dirty = 'int edited_b;\n';
    client.send({ method: 'textDocument/didChange', params: {
        textDocument: { ...textDocument, version: 2 }, contentChanges: [{ text: dirty }]
    } });
    const enable = enabled => client.send({ method: 'workspace/didChangeConfiguration', params: {
        settings: { basilisk: { clangd: { enabled } } }
    } });
    const disable = client.received.length;
    enable(false);
    await client.receive((m, i) => i >= disable && published(m) && !m.params.diagnostics.length);
    const start = edits().length;
    const restart = client.received.length;
    enable(true);
    await client.receive((m, i) => i >= restart && m.params?.message?.includes('clangd initialized (navigation)'));
    client.send({ id: 10, method: 'textDocument/semanticTokens/full', params: { textDocument } });
    await client.receive(m => m.id === 10 && !m.method);

    assert.equal(fs.readFileSync(file, 'utf8'), 'int existing_b;\n');
    fs.writeFileSync(file, dirty);
    client.send({ method: 'textDocument/didSave', params: { textDocument } });
    client.send({ id: 11, method: 'textDocument/hover', params: { textDocument, position: { line: 0, character: 5 } } });
    assert.match(JSON.stringify((await client.receive(m => m.id === 11 && !m.method)).result), /native_only/);
    fs.writeFileSync(path.join(f.tmp, 'release-saved B'), '');
    await client.receive(warning('saved B'));
    const opens = edits().slice(start).filter(e => e.method === 'textDocument/didOpen');
    assert.deepEqual(opens.map(e => e.params.textDocument), [{ ...textDocument, languageId: 'c', version: 2, text: dirty }]);
});

for (const retarget of [false, true]) {
    const event = retarget ? 'link retarget and return' : 'deletion and replacement';
    test(`qcc forgets a saved buffer after observed ${event}`, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const qcc = path.join(f.tmp, 'qcc');
        const log = qcc + '.checked';
        fs.writeFileSync(qcc, `${qccPreamble}
IFS= read -r line < "$input"
printf '%s\\n' "$line" >> "$0.checked"
printf '%s:1:1: warning: checked %s\\n' "$input" "$line" >&2
`, { mode: 0o700 });
        const client = makeClient(t, { ...process.env, BASILISK: '', BASILISK_QCC_TRUSTED_ROOTS: f.root,
            BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: ''
        }, { configuration: { diagnosticsOnSave: true, diagnosticsOnType: false } });
        client.send({ id: 1, method: 'initialize', params: {
            rootUri: f.uri(f.root), capabilities: { workspace: { configuration: true } }
        } });
        await client.receive(m => m.id === 1 && !m.method);
        client.send({ method: 'initialized', params: {} });
        const file = retarget ? path.join(f.root, 'current.c') : f.document;
        if (retarget) fs.symlinkSync(f.document, file);
        const sibling = path.join(f.root, 'sibling.c');
        const uri = f.uri(file);
        const warnings = async (resource, start) => {
            const report = await client.receive((m, i) => i >= start && m.method === 'textDocument/publishDiagnostics' &&
                m.params.uri === resource);
            return report.params.diagnostics.filter(d => d.source === 'qcc').map(d => d.message);
        };
        const reports = start => Promise.all([warnings(uri, start), warnings(f.uri(sibling), start)]);
        for (const [source, text] of [[file, 'scalar prior;\n'], [sibling, 'int sibling;\n']]) {
            fs.writeFileSync(source, text);
            client.send({ method: 'textDocument/didOpen', params: {
                textDocument: { uri: f.uri(source), version: 1, languageId: 'c', text }
            } });
        }
        const control = ['checked int sibling;'];
        assert.deepEqual(await reports(0), [['checked scalar prior;'], control]);
        fs.writeFileSync(log, '');
        const reused = () => fs.readFileSync(log, 'utf8').includes('scalar prior;');
        const watch = type => {
            const start = client.received.length;
            client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri, type }] } });
            return reports(start);
        };
        // The editor does not change or save the buffer between the two observations.
        fs.unlinkSync(file);
        if (retarget) fs.symlinkSync(sibling, file);
        assert.deepEqual(await watch(retarget ? 2 : 3), [[], control]);
        assert.equal(reused(), false);
        if (retarget) {
            fs.unlinkSync(file);
            fs.symlinkSync(f.document, file);
        } else fs.writeFileSync(file, 'int replacement;\n');
        const restored = await watch(retarget ? 2 : 1);
        const staged = reused();

        const text = 'int recovered;\n';
        client.send({ method: 'textDocument/didChange', params: {
            textDocument: { uri, version: 2 }, contentChanges: [{ text }]
        } });
        fs.writeFileSync(file, text);
        const start = client.received.length;
        client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
        assert.deepEqual(await warnings(uri, start), ['checked int recovered;']);
        assert.deepEqual({ staged, restored }, { staged: false, restored: [[], control] });
    });
}

test('restoring a file during scoped refresh preserves clangd warnings and hover', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const configuration = { diagnosticsOnSave: true, diagnosticsOnType: false };
    const { f, client, open } = await navigationClient(t, { configuration, immediateHover: true });
    const textDocument = open('event init (t = 0) { }\n');
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
    const native = m => m.params.diagnostics.filter(d => d.source === 'clangd').map(d => d.message);
    await client.receive(m => published(m) && native(m).includes('ordinary warning'));

    client.deferScoped(true);
    const offset = client.received.length;
    const scoped = (m, i) => i >= offset && m.method === 'workspace/configuration' &&
        m.params.items[0].scopeUri === textDocument.uri;
    client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri: textDocument.uri, type: 2 }] } });
    const pending = await client.receive(scoped);
    // Workspace search confirms the unchanged native client is ready before the gap.
    client.send({ id: 10, method: 'workspace/symbol', params: { query: '' } });
    assert.equal((await client.receive(m => m.id === 10 && !m.method)).result[0].name, 'native_only');
    fs.renameSync(f.document, f.document + '.away');
    client.send({ id: pending.id, result: [configuration] });
    const missing = await client.receive((m, i) => scoped(m, i) && m !== pending);
    fs.renameSync(f.document + '.away', f.document);
    client.deferScoped(false);
    const restored = client.received.length;
    client.send({ id: missing.id, result: [configuration] });
    await client.receive((m, i) => i >= restored && scoped(m, i));
    await client.receive((m, i) => i >= restored && published(m));
    client.send({ id: 11, method: 'textDocument/hover', params: { textDocument, position: { line: 0, character: 7 } } });
    const hover = await client.receive(m => m.id === 11 && !m.method);
    const warnings = native(client.received.filter(published).at(-1));
    assert.deepEqual({ warnings, nativeHover: JSON.stringify(hover.result).includes('native_only') },
        { warnings: ['ordinary warning'], nativeHover: true });
});

test('on-type diagnostics survive a file restored during a watched refresh', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const configuration = { diagnosticsOnType: true, diagnosticsOnSave: false, clangd: { mode: 'augment' } };
    const { f, client, open } = await navigationClient(t, { configuration, immediateHover: true });
    const textDocument = open('event init (t = 0) { }\n');
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
    const native = m => m.params.diagnostics.filter(d => d.source === 'clangd').map(d => d.message);
    await client.receive(m => published(m) && native(m).includes('ordinary warning'));
    client.deferGlobal();
    const offset = client.received.length;
    const request = uri => client.receive((m, i) => i >= offset && m.method === 'workspace/configuration' &&
        m.params.items[0].scopeUri === uri);
    // Restore the identical file only after the server has observed its absence.
    fs.renameSync(f.document, f.document + '.away');
    client.send({ method: 'workspace/didChangeWatchedFiles', params: {
        changes: [{ uri: textDocument.uri, type: 3 }]
    } });
    const pending = await request();
    fs.renameSync(f.document + '.away', f.document);
    client.send({ id: pending.id, result: [configuration] });
    await request(textDocument.uri);
    // Drain a possible native reopen without editing or saving the document.
    client.send({ id: 10, method: 'workspace/symbol', params: { query: '' } });
    const symbols = await client.receive(m => m.id === 10 && !m.method);
    assert.equal(symbols.result[0].name, 'native_only');
    if (client.received.slice(offset).some(m => m.params?.message === 'native open ' + textDocument.uri)) {
        await client.receive((m, i) => i >= offset && m.params?.message === 'native diagnostics sent');
    }
    client.send({ id: 11, method: 'textDocument/semanticTokens/full', params: { textDocument } });
    await client.receive(m => m.id === 11 && !m.method);
    assert.deepEqual(native(client.received.filter(published).at(-1)), ['ordinary warning']);
});

test('hover alone observes a missing file and invalidates its saved text', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const configuration = { diagnosticsOnSave: true, diagnosticsOnType: false };
    const { f, client, open, edits } = await navigationClient(t, {
        configuration, pushOnly: true, traceOpens: true, immediateHover: true, gatedReports: [['saved v2', 2]]
    });
    const textDocument = open('event prior (t = 0) { }\n');
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
    const native = m => m.params.diagnostics.filter(d => d.source === 'clangd').map(d => d.message);
    await client.receive(m => published(m) && native(m).includes('ordinary warning'));
    const dirty = 'int dirty;\n';
    client.send({ method: 'textDocument/didChange', params: {
        textDocument: { ...textDocument, version: 2 }, contentChanges: [{ text: dirty }]
    } });
    await client.receive(m => m.params?.message === 'navigation edit');
    const hover = async id => {
        client.send({ id, method: 'textDocument/hover', params: { textDocument, position: { line: 0, character: 5 } } });
        return JSON.stringify((await client.receive(m => m.id === id && !m.method)).result).includes('native_only');
    };
    fs.unlinkSync(f.document);
    assert.equal(await hover(10), false);
    assert.equal(client.received.some(m => m.params?.message === 'native hover received'), false);
    fs.writeFileSync(f.document, 'int replacement;\n');

    // Only restart after the path is back. The live editor still has unsaved v2.
    const enable = enabled => client.send({ method: 'workspace/didChangeConfiguration', params: {
        settings: { basilisk: { ...configuration, clangd: { enabled } } }
    } });
    const offset = client.received.length;
    enable(false);
    await client.receive((m, i) => i >= offset && published(m) && !native(m).length);
    const restart = client.received.length;
    const start = edits().length;
    enable(true);
    await client.receive((m, i) => i >= restart && m.params?.message === 'native diagnostics sent');
    assert.equal(await hover(11), true);
    const replay = edits().slice(start).map(({ method, params }) => [method, params.textDocument.version,
        params.textDocument.text ?? params.contentChanges?.[0]?.text]);
    const beforeSave = client.received.slice(restart).filter(published).flatMap(native);

    fs.writeFileSync(f.document, dirty);
    client.send({ method: 'textDocument/didSave', params: { textDocument } });
    await client.receive(m => m.params?.message === 'released on save');
    fs.writeFileSync(path.join(f.tmp, 'release-saved v2'), '');
    const recovered = await client.receive(m => published(m) && native(m).includes('saved v2'));
    assert.deepEqual(native(recovered), ['saved v2']);
    assert.deepEqual({ replay, beforeSave }, { replay: [['textDocument/didOpen', 2, dirty]], beforeSave: [] });
});

test('retiring clangd never republishes on-type qcc warnings in save-only mode', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const configuration = { diagnosticsOnType: true, diagnosticsOnSave: true, clangd: { mode: 'augment' } };
    const { client, open } = await navigationClient(t, { f, qcc: savedCompiler(f), pushOnly: true, configuration });
    const textDocument = open('int clean;\n');
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
    const compiled = (m, text) => published(m) && m.params.diagnostics.some(d => d.source === 'qcc' && d.message === text);
    await client.receive(m => compiled(m, 'int clean;') && m.params.diagnostics.some(d => d.source === 'clangd'));
    const edit = (version, text) => client.send({ method: 'textDocument/didChange', params: {
        textDocument: { ...textDocument, version }, contentChanges: [{ text }]
    } });
    edit(2, 'int dirty;\n');
    await client.receive(m => compiled(m, 'int dirty;'));
    const offset = client.received.length;
    client.send({ method: 'workspace/didChangeConfiguration', params: { settings: {
        basilisk: { diagnosticsOnType: false, diagnosticsOnSave: true, clangd: { enabled: false } }
    } } });
    await client.receive((m, i) => i >= offset && compiled(m, 'int clean;'));
    const next = client.received.length;
    edit(3, 'int final;\n');
    fs.writeFileSync(f.document, 'int final;\n');
    client.send({ method: 'textDocument/didSave', params: { textDocument } });
    await client.receive((m, i) => i >= next && compiled(m, 'int final;'));
    client.send({ id: 10, method: 'textDocument/semanticTokens/full', params: { textDocument } });
    await client.receive(m => m.id === 10 && !m.method);
    // Check intermediate withdrawals too. A correct last publication can mask a stale warning.
    for (const [i, m] of client.received.entries()) {
        if (i < offset || !published(m)) continue;
        for (const d of m.params.diagnostics) {
            assert.deepEqual([d.source, d.message], ['qcc', i < next ? 'int clean;' : 'int final;']);
        }
    }
});

test('retiring only clangd keeps current quick and qcc warnings during revalidation', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const qcc = savedCompiler(f);
    fs.writeFileSync(qcc + '.pass', '');
    const configuration = { diagnosticsOnType: true, diagnosticsOnSave: true, clangd: { mode: 'augment' } };
    const { client, open } = await navigationClient(t, { f, qcc, pushOnly: true, configuration });
    const text = 'scalar saved;\n';
    const textDocument = open(text);
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
    const warnings = m => m.params.diagnostics.map(d => [d.source, d.message]);
    const initial = await client.receive(m => published(m) && ['clangd', 'qcc', 'basilisk-lsp'].every(source =>
        m.params.diagnostics.some(d => d.source === source)));
    const local = warnings(initial).filter(([source]) => source !== 'clangd');

    // Keep the replacement compiler check pending until the withdrawal is observable.
    fs.unlinkSync(qcc + '.pass');
    const offset = client.received.length;
    client.send({ method: 'workspace/didChangeConfiguration', params: { settings: {
        basilisk: { ...configuration, clangd: { ...configuration.clangd, enabled: false } }
    } } });
    const { release } = await waitForHeldCheck(qcc, text);
    client.send({ id: 10, method: 'textDocument/semanticTokens/full', params: { textDocument } });
    await client.receive(m => m.id === 10 && !m.method);
    const pending = client.received.slice(offset).filter(published);
    const next = client.received.length;
    await release();
    const final = await client.receive((m, i) => i >= next && published(m));
    assert.deepEqual(warnings(final), local);
    assert.ok(pending.length);
    for (const report of pending) assert.deepEqual(warnings(report), local);
});

test('clangd updates keep the last saved qcc warning until its replacement arrives', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const qcc = savedCompiler(f);
    const { client, open } = await navigationClient(t, {
        f, qcc, gatedReports: [['native v2', 2]],
        configuration: { diagnosticsOnType: false, diagnosticsOnSave: true, clangd: { mode: 'augment' } }
    });
    const { uri } = open('int original;\n');
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
    const has = (m, source, message) => m.params.diagnostics.some(d => d.source === source && d.message === message);
    await client.receive(m => published(m) && has(m, 'clangd', 'ordinary warning') && has(m, 'qcc', 'int original;'));
    const { release } = await holdSavedCheck(f, client, qcc);
    let pending;
    try {
        await client.receive(m => m.params?.message === 'released on save');
        fs.writeFileSync(path.join(f.tmp, 'release-native v2'), '');
        pending = await client.receive(m => published(m) && has(m, 'clangd', 'native v2'));
    } finally {
        await release();
    }
    const final = await client.receive(m => published(m) && has(m, 'qcc', 'scalar saved;'));
    const warnings = m => m.params.diagnostics.filter(d => d.source === 'clangd' || d.source === 'qcc')
        .map(d => [d.source, d.message]);
    assert.deepEqual([warnings(pending), warnings(final)], [
        [['clangd', 'native v2'], ['qcc', 'int original;']],
        [['clangd', 'native v2'], ['qcc', 'scalar saved;']]
    ]);
});

async function checkDirtyReplacement(t, matchesDraft) {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const qcc = savedCompiler(f);
    const configuration = { diagnosticsOnSave: true, diagnosticsOnType: false, clangd: { mode: 'augment' } };
    const { client, open } = await navigationClient(t, { f, qcc, configuration, immediateHover: true });
    const saved = 'event prior (t = 0) { }\n';
    const dirty = 'int dirty;\n';
    const textDocument = open(saved);
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
    const warnings = (m, source) => m.params.diagnostics.filter(d => d.source === source).map(d => d.message);
    const both = (start, text) => client.receive((m, i) => i >= start && published(m) &&
        warnings(m, 'clangd').includes('ordinary warning') && warnings(m, 'qcc').includes(text.trim()));
    await both(0, saved);
    client.send({ method: 'textDocument/didChange', params: {
        textDocument: { ...textDocument, version: 2 }, contentChanges: [{ text: dirty }]
    } });
    await client.receive(m => m.params?.message === 'navigation edit');
    // The editor is at v2 but this settings refresh compiles saved v1.
    const refresh = client.received.length;
    client.send({ method: 'workspace/didChangeConfiguration', params: { settings: { basilisk: configuration } } });
    await both(refresh, saved);
    const checks = () => fs.readFileSync(qcc + '.checked', 'utf8').trim().split('\n');
    assert.deepEqual(checks(), [saved.trim(), saved.trim()]);

    const hover = async id => {
        client.send({ id, method: 'textDocument/hover', params: { textDocument, position: { line: 0, character: 5 } } });
        return JSON.stringify((await client.receive(m => m.id === id && !m.method)).result).includes('native_only');
    };
    fs.unlinkSync(f.document);
    assert.equal(await hover(10), false);
    fs.writeFileSync(f.document, matchesDraft ? dirty : 'int replacement;\n');
    const start = client.received.length;
    client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri: textDocument.uri, type: 1 }] } });
    await client.receive((m, i) => i >= start && m.params?.message === 'native diagnostics sent');
    assert.equal(await hover(11), true);
    if (matchesDraft) {
        // Seeing the same bytes twice cannot substitute for a save after an observed deletion.
        const reload = client.received.length;
        client.send({ method: 'workspace/didChangeConfiguration', params: { settings: {} } });
        await client.receive((m, i) => i >= reload && published(m));
        assert.deepEqual(checks(), [saved.trim(), saved.trim()]);
    }
    const reports = client.received.slice(start).filter(published);
    assert.ok(reports.length);

    if (!matchesDraft) fs.writeFileSync(f.document, dirty);
    const save = client.received.length;
    client.send({ method: 'textDocument/didSave', params: { textDocument } });
    await both(save, dirty);
    assert.deepEqual(checks(), [saved.trim(), saved.trim(), dirty.trim()]);
    // Include the intermediate publication that withdraws clangd's old view.
    assert.deepEqual(reports.map(m => warnings(m, 'qcc')), reports.map(() => []));
}

test('a late refresh never republishes a saved qcc warning for a replaced dirty buffer', { timeout: 10000 },
    t => checkDirtyReplacement(t, false));
test('a replacement matching the draft still needs an explicit save before qcc runs', { timeout: 10000 },
    t => checkDirtyReplacement(t, true));

for (const timing of ['before', 'during']) {
    test(`retargeting during a scoped lookup keeps the edit made ${timing} refresh unsaved`, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const qcc = savedCompiler(f);
        const configuration = { diagnosticsOnSave: true, diagnosticsOnType: false, clangd: { mode: 'augment' } };
        const { client, open } = await navigationClient(t, { f, qcc, configuration });
        const link = path.join(f.root, 'current.c');
        const other = path.join(f.root, 'other.c');
        const saved = 'event prior (t = 0) { }\n';
        const draft = 'int edited;\nscalar draft;\n';
        fs.symlinkSync(f.document, link);
        fs.writeFileSync(other, draft);
        const textDocument = open(saved, link);
        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
        const messages = (m, source) => m.params.diagnostics.filter(d => d.source === source).map(d => d.message);
        const both = (start, line) => client.receive((m, i) => i >= start && published(m) &&
            messages(m, 'qcc').includes(line) && messages(m, 'clangd').includes('ordinary warning'));
        await both(0, saved.trim());
        const edit = async () => {
            client.send({ method: 'textDocument/didChange', params: {
                textDocument: { ...textDocument, version: 2 }, contentChanges: [{ text: draft }]
            } });
            client.send({ id: 10, method: 'textDocument/semanticTokens/full', params: { textDocument } });
            assert.equal((await client.receive(m => m.id === 10 && !m.method)).result.data[0], 1);
        };
        if (timing === 'before') await edit();
        client.deferScoped(true);
        const start = client.received.length;
        const scoped = (m, i) => i >= start && m.method === 'workspace/configuration' &&
            m.params.items[0].scopeUri === textDocument.uri;
        client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri: textDocument.uri, type: 2 }] } });
        const obsolete = await client.receive(scoped);
        fs.unlinkSync(link);
        fs.symlinkSync(other, link);
        if (timing === 'during') await edit();
        client.send({ id: obsolete.id, result: [configuration] });
        const current = await client.receive((m, i) => scoped(m, i) && m.id !== obsolete.id);
        client.deferScoped(false);
        const retry = client.received.length;
        client.send({ id: current.id, result: [configuration] });
        await client.receive((m, i) => i >= retry && published(m));
        client.send({ id: 11, method: 'textDocument/semanticTokens/full', params: { textDocument } });
        await client.receive(m => m.id === 11 && !m.method);
        const reports = client.received.slice(start).filter(published);
        const checked = () => fs.readFileSync(qcc + '.checked', 'utf8');
        assert.equal(checked(), saved);
        // Only didSave changes the status of the draft. The new target already contains its bytes.
        const save = client.received.length;
        client.send({ method: 'textDocument/didSave', params: { textDocument } });
        const recovered = await both(save, 'int edited;');
        assert.deepEqual(messages(recovered, 'clangd'), ['unknown type name event', 'ordinary warning']);
        assert.equal(checked(), saved + 'int edited;\n');
        assert.deepEqual(reports.flatMap(m => [...messages(m, 'qcc'), ...messages(m, 'clangd')]), []);
        assert.deepEqual(messages(reports.at(-1), 'basilisk-lsp'), [
            "Field 'draft' should be declared with [], e.g., 'scalar draft[]'"
        ]);
    });
}

for (const corrected of [false, true]) {
    const expected = corrected ? 'drops outdated hints and compiler warnings' : 'keeps the current quick hint';
    test(`native recovery on save ${expected}`, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const configuration = { diagnosticsOnType: true, diagnosticsOnSave: false, clangd: { mode: 'augment' } };
        const { client, open } = await navigationClient(t, {
            f, qcc: savedCompiler(f), configuration, deferScopedConfiguration: true
        });
        const field = 'scalar field;\n';
        const textDocument = open(corrected ? 'int original;\n' : field);
        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
        const messages = (m, source) => m.params.diagnostics.filter(d => d.source === source).map(d => d.message);
        const edit = (version, text) => client.send({ method: 'textDocument/didChange', params: {
            textDocument: { ...textDocument, version }, contentChanges: [{ text }]
        } });
        const reply = async (offset, response) => {
            const { id } = await client.receive((m, i) => i >= offset && m.method === 'workspace/configuration' &&
                m.params.items[0].scopeUri === textDocument.uri);
            client.send({ id, ...response });
        };
        const sent = m => m.params?.message === 'native diagnostics sent';
        await client.receive(sent);
        let start = 0;
        if (corrected) {
            await reply(0, { result: [configuration] });
            await client.receive(m => published(m) && messages(m, 'qcc').includes('int original;'));
            edit(2, field);
            await client.receive(m => published(m) && messages(m, 'qcc').includes(field.trim()) &&
                messages(m, 'basilisk-lsp').some(s => s.includes("Field 'field'")));
            start = client.received.length;
            client.send({ method: 'workspace/didChangeWatchedFiles', params: {
                changes: [{ uri: textDocument.uri, type: 2 }]
            } });
        }
        await reply(start, { error: { code: -32603, message: 'scope unavailable' } });
        const local = await client.receive((m, i) => i >= start && published(m) &&
            messages(m, 'basilisk-lsp').some(s => s.includes("Field 'field'")) && !messages(m, 'qcc').length);
        const text = corrected ? 'scalar field[];\n' : field;
        if (corrected) edit(3, text);
        fs.writeFileSync(f.document, text);
        const retry = client.received.length;
        client.send({ method: 'textDocument/didSave', params: { textDocument } });
        await reply(retry, { result: [configuration] });
        await client.receive((m, i) => i >= retry && sent(m));
        const recovered = await client.receive((m, i) => i >= retry && published(m) &&
            messages(m, 'clangd').includes('ordinary warning'));
        assert.deepEqual({ quick: messages(recovered, 'basilisk-lsp'), qcc: messages(recovered, 'qcc') }, {
            quick: corrected ? [] : messages(local, 'basilisk-lsp'), qcc: []
        });
    });
}

test('a save after a failed hover cannot revive diagnostics for the previous edit', { timeout: 10000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const configuration = { diagnosticsOnType: true, diagnosticsOnSave: false, clangd: { mode: 'augment' } };
    const { client, open } = await navigationClient(t, { f, qcc: savedCompiler(f), configuration, immediateHover: true });
    const textDocument = open('int original;\n');
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
    const messages = (m, source) => m.params.diagnostics.filter(d => d.source === source).map(d => d.message);
    const edit = (version, text) => client.send({ method: 'textDocument/didChange', params: {
        textDocument: { ...textDocument, version }, contentChanges: [{ text }]
    } });
    await client.receive(m => published(m) && messages(m, 'qcc').includes('int original;'));
    edit(2, 'scalar dirty;\n');
    await client.receive(m => published(m) && messages(m, 'qcc').includes('scalar dirty;') &&
        messages(m, 'basilisk-lsp').some(s => s.includes("Field 'dirty'")));
    fs.unlinkSync(f.document);
    client.deferScoped(true);
    const start = client.received.length;
    const scoped = m => m.method === 'workspace/configuration' && m.params.items[0].scopeUri === textDocument.uri;
    client.send({ id: 10, method: 'textDocument/hover', params: { textDocument, position: { line: 0, character: 2 } } });
    const missing = await client.receive((m, i) => i >= start && scoped(m));
    client.send({ id: missing.id, error: { code: -32603, message: 'missing scope' } });
    assert.doesNotMatch(JSON.stringify((await client.receive(m => m.id === 10 && !m.method)).result), /native_only/);
    const corrected = 'scalar dirty[];\n';
    edit(3, corrected);
    // Drain the edit while the path is still missing. Only the save retries the lookup.
    client.send({ id: 11, method: 'textDocument/semanticTokens/full', params: { textDocument } });
    await client.receive(m => m.id === 11 && !m.method);
    assert.equal(client.received.slice(start).filter(scoped).length, 1);
    fs.writeFileSync(f.document, corrected);
    const retry = client.received.length;
    client.send({ method: 'textDocument/didSave', params: { textDocument } });
    const restored = await client.receive((m, i) => i >= retry && scoped(m));
    client.send({ id: restored.id, result: [configuration] });
    await client.receive((m, i) => i >= retry && m.params?.message === 'native diagnostics sent');
    const recovered = await client.receive((m, i) => i >= retry && published(m) &&
        messages(m, 'clangd').includes('ordinary warning'));
    assert.deepEqual({ quick: messages(recovered, 'basilisk-lsp'), qcc: messages(recovered, 'qcc') }, { quick: [], qcc: [] });
});

test('a failed settings retry cannot turn on disabled save checks', { timeout: 10000 }, async t => {
    const f = fixture(t);
    const client = makeClient(t, { ...process.env, BASILISK: '', BASILISK_QCC_TRUSTED_ROOTS: f.root,
        BASILISK_QCC_PATH: '', BASILISK_CLANGD_PATH: ''
    }, { deferScopedConfiguration: true, globalConfiguration: { diagnosticsOnType: false, diagnosticsOnSave: false } });
    client.send({ id: 1, method: 'initialize', params: {
        rootUri: f.uri(f.root), capabilities: { workspace: { configuration: true } }
    } });
    await client.receive(m => m.id === 1 && !m.method);
    client.send({ method: 'initialized', params: {} });
    const uri = f.uri(f.document);
    const scoped = m => m.method === 'workspace/configuration' && m.params.items[0].scopeUri === uri;
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
    const error = { code: -32603, message: 'settings unavailable' };
    const original = 'scalar original;\n';
    fs.writeFileSync(f.document, original);
    client.send({ method: 'textDocument/didOpen', params: {
        textDocument: { uri, version: 1, languageId: 'c', text: original }
    } });
    client.send({ id: (await client.receive(scoped)).id, error });
    assert.match((await client.receive(published)).params.diagnostics[0].message, /Field 'original'/);

    const save = async response => {
        const start = client.received.length;
        client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
        const retry = await client.receive((m, i) => i >= start && scoped(m));
        client.send({ id: retry.id, ...response });
    };
    // A local token request drains pending work without triggering checks.
    const drain = async id => {
        client.send({ id, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
        await client.receive(m => m.id === id && !m.method);
    };
    const text = 'scalar edited;\n';
    client.send({ method: 'textDocument/didChange', params: {
        textDocument: { uri, version: 2 }, contentChanges: [{ text }]
    } });
    await drain(10);
    assert.equal(client.received.filter(published).length, 1);
    fs.writeFileSync(f.document, text);
    const start = client.received.length;
    await save({ error });
    await drain(11);
    const disabled = client.received.slice(start).filter(published).flatMap(m => m.params.diagnostics);
    const enabled = client.received.length;
    await save({ result: [{ diagnosticsOnSave: true }] });
    const report = await client.receive((m, i) => i >= enabled && published(m));
    assert.match(report.params.diagnostics[0].message, /Field 'edited'/);
    assert.deepEqual(disabled, []);
});

for (const [action, failed, extra = ''] of [
    ['withdraws a stale hint after a failed lookup', true],
    ['does not check a new field after a failed lookup', true, 'scalar unchecked;\n'],
    ['respects a scoped save-only setting', false]
]) {
    test(`correcting a field ${action} with global on-type checks`, { timeout: 10000 }, async t => {
        const f = fixture(t);
        const globalConfiguration = { diagnosticsOnType: true, diagnosticsOnSave: false };
        const client = makeClient(t, { ...process.env, BASILISK: '', BASILISK_QCC_TRUSTED_ROOTS: '',
            BASILISK_QCC_PATH: '', BASILISK_CLANGD_PATH: ''
        }, { deferScopedConfiguration: true, globalConfiguration });
        client.send({ id: 1, method: 'initialize', params: {
            rootUri: f.uri(f.root), capabilities: { workspace: { configuration: true } }
        } });
        await client.receive(m => m.id === 1 && !m.method);
        client.send({ method: 'initialized', params: {} });
        const uri = f.uri(f.document);
        const scoped = m => m.method === 'workspace/configuration' && m.params.items[0].scopeUri === uri;
        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
        const hints = m => m.params.diagnostics.map(d => d.message);
        const visible = async id => {
            client.send({ id, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
            await client.receive(m => m.id === id && !m.method);
            return hints(client.received.filter(published).at(-1));
        };
        const text = 'scalar field;\n';
        fs.writeFileSync(f.document, text);
        client.send({ method: 'textDocument/didOpen', params: { textDocument: { uri, version: 1, languageId: 'c', text } } });
        const first = await client.receive(scoped);
        if (failed) client.send({ id: first.id, error: { code: -32603, message: 'scope unavailable' } });
        else client.send({ id: first.id, result: [{ diagnosticsOnType: false, diagnosticsOnSave: true }] });
        const original = hints(await client.receive(published));
        assert.match(original[0], /Field 'field'/);
        const corrected = 'scalar field[];\n' + extra;
        client.send({ method: 'textDocument/didChange', params: {
            textDocument: { uri, version: 2 }, contentChanges: [{ text: corrected }]
        } });
        const edited = await visible(10);
        assert.equal(client.received.filter(scoped).length, 1);
        fs.writeFileSync(f.document, corrected);
        client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
        if (failed) {
            const retry = await client.receive(m => scoped(m) && m.id !== first.id);
            client.send({ id: retry.id, result: [globalConfiguration] });
        }
        const saved = await visible(11);
        assert.deepEqual({ edited, saved }, { edited: failed ? [] : original, saved: [] });
    });
}

for (const phase of ['open', 'save retry', 'watched refresh']) {
    test(`a failed ${phase} lookup retains the saved hint after a newer edit`, { timeout: 10000 }, async t => {
        const { client, file, uri, text, scoped, first } = await openNewDocument(t, { existing: true });
        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
        const error = { code: -32603, message: 'settings unavailable' };
        let pending = first;
        if (phase !== 'open') {
            const retry = phase === 'save retry';
            client.send({ id: first.id, ...(retry ? { error } : { result: [{}] }) });
            await client.receive(published);
            if (retry) {
                fs.writeFileSync(file, text);
                client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
            } else {
                client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri, type: 2 }] } });
            }
            pending = await client.receive(m => scoped(m) && m.id !== first.id);
        }
        const tokens = async id => {
            client.send({ id, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
            return (await client.receive(m => m.id === id && !m.method)).result.data;
        };
        client.send({ method: 'textDocument/didChange', params: {
            textDocument: { uri, version: 2 }, contentChanges: [{ text: '\nscalar draft;\n' }]
        } });
        // The live token has moved to line 1 before the v1 lookup fails.
        assert.equal((await tokens(10))[0], 1);
        client.send({ id: pending.id, error });
        await tokens(11);
        const reports = client.received.filter(published).map(m => m.params.diagnostics);
        assert.ok(reports.length);
        const saved = require('../lsp/diagnostics').quickValidate(text);
        assert.match(saved[0].message, /Field 'field'/);
        assert.deepEqual(reports, reports.map(() => saved));
    });
}

for (const timing of ['before', 'after']) {
    test(`the saved v2 warning survives a v3 edit ${timing} the failed settings retry`, { timeout: 10000 }, async t => {
        const { client, file, uri, text, scoped, first } = await openNewDocument(t, { existing: true });
        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
        const error = { code: -32603, message: 'settings unavailable' };
        const edit = (version, text) => client.send({ method: 'textDocument/didChange', params: {
            textDocument: { uri, version }, contentChanges: [{ text }]
        } });
        const save = async value => {
            fs.writeFileSync(file, value);
            const start = client.received.length;
            client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
            return client.receive((m, i) => i >= start && scoped(m));
        };
        const tokenLine = async id => {
            client.send({ id, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
            return (await client.receive(m => m.id === id && !m.method)).result.data[0];
        };
        client.send({ id: first.id, result: [{}] });
        await client.receive(published);
        const v2 = '\n' + text;
        edit(2, v2);
        assert.equal(await tokenLine(10), 1);
        const start = client.received.length;
        client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri, type: 2 }] } });
        const refresh = await client.receive((m, i) => i >= start && scoped(m));
        client.send({ id: refresh.id, error });
        const hint = await client.receive((m, i) => i >= start && published(m));
        assert.match(hint.params.diagnostics[0].message, /Field 'field'/);
        // Until v2 is saved, failure must retain v1's location.
        assert.equal(hint.params.diagnostics[0].range.start.line, 0);
        const retry = await save(v2);
        const draft = () => edit(3, '\n\nscalar draft;\n');
        if (timing === 'before') draft();
        assert.equal(await tokenLine(11), timing === 'before' ? 2 : 1);
        const resaved = client.received.length;
        client.send({ id: retry.id, error });
        const saved = await client.receive((m, i) => i >= resaved && published(m));
        assert.match(saved.params.diagnostics[0].message, /Field 'field'/);
        assert.equal(saved.params.diagnostics[0].range.start.line, 1);
        await tokenLine(12);
        if (timing === 'after') draft();
        assert.equal(await tokenLine(13), 2);
        const reports = client.received.slice(resaved).filter(published).map(m => m.params.diagnostics);
        for (const m of client.received.slice(start, resaved).filter(published)) {
            assert.deepEqual(m.params.diagnostics, hint.params.diagnostics);
        }

        const corrected = 'scalar field[];\n';
        edit(4, corrected);
        const recovery = await save(corrected);
        const offset = client.received.length;
        client.send({ id: recovery.id, result: [{}] });
        const final = await client.receive((m, i) => i >= offset && published(m));
        assert.deepEqual(final.params.diagnostics, []);
        assert.deepEqual(reports, reports.map(() => saved.params.diagnostics));
    });
}

for (const trigger of ['watched file', 'settings', 'workspace folder']) {
    test(`an on-type-only qcc error survives an unrelated ${trigger} refresh`, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const qcc = path.join(f.tmp, 'qcc');
        fs.writeFileSync(qcc, `${qccPreamble}
IFS= read -r line < "$input"
case "$line" in
    'int broken = ;') echo "$input:1:14: error: expected expression" >&2 ;;
    'int saved;') echo "$input:1:1: warning: saved text" >&2 ;;
esac
`, { mode: 0o700 });
        const client = makeClient(t, { ...process.env, BASILISK: '', BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: '',
            BASILISK_QCC_TRUSTED_ROOTS: [f.root, f.sibling].join(path.delimiter)
        }, { configuration: { enableDiagnostics: true, diagnosticsOnType: true, diagnosticsOnSave: false } });
        const folder = { uri: f.uri(f.root), name: 'project' };
        client.send({ id: 1, method: 'initialize', params: {
            rootUri: folder.uri, workspaceFolders: [folder],
            capabilities: { workspace: { configuration: true, workspaceFolders: true } }
        } });
        await client.receive(m => m.id === 1 && !m.method);
        client.send({ method: 'initialized', params: {} });
        const uri = f.uri(f.document);
        const check = async (method, params, ready = () => true) => {
            const offset = client.received.length;
            client.send({ method, params });
            const report = await client.receive((m, i) => i >= offset && m.method === 'textDocument/publishDiagnostics' &&
                m.params.uri === uri && ready(m.params.diagnostics));
            return report.params.diagnostics;
        };
        const edit = (version, text) => check('textDocument/didChange', {
            textDocument: { uri, version }, contentChanges: [{ text }]
        });
        fs.writeFileSync(f.document, 'int saved;\n');
        await check('textDocument/didOpen', { textDocument: { uri, version: 1, languageId: 'c', text: 'int saved;\n' } });
        const dirty = client.received.length;
        const shown = await edit(2, 'int broken = ;\nscalar marker;\n');
        const compiler = diagnostics => diagnostics.filter(d => d.source === 'qcc').map(d => [d.severity, d.message]);
        assert.deepEqual(compiler(shown), [[1, 'expected expression']]);
        const [method, params] = {
            'watched file': ['workspace/didChangeWatchedFiles', { changes: [{ uri: f.uri(path.join(f.root, 'other.h')), type: 2 }] }],
            'settings': ['workspace/didChangeConfiguration', { settings: {} }],
            'workspace folder': ['workspace/didChangeWorkspaceFolders', {
                event: { added: [{ name: 'sibling', uri: f.uri(f.sibling) }], removed: [] }
            }]
        }[trigger];
        // The quick hint distinguishes completed revalidation from any initial clear.
        const refreshed = await check(method, params, hints => hints.some(d => d.source === 'basilisk-lsp'));
        assert.equal(client.received.slice(dirty).some(m => m.method === 'textDocument/publishDiagnostics' &&
            m.params.diagnostics.some(d => d.message === 'saved text')), false);
        assert.deepEqual(await edit(3, 'int fixed = 1;\n'), []);
        assert.deepEqual(compiler(refreshed), compiler(shown));
    });
}

function probeCompiler(f) {
    const qcc = path.join(f.tmp, 'qcc');
    fs.writeFileSync(qcc, `#!/bin/sh
if [ "$1" = "--version" ]; then
    if [ -f "$0.gate" ]; then
        ln -s "$0.gate" "$0.input"
        while [ -f "$0.gate" ]; do sleep 0.01; done
    fi
    exit 0
fi
for input in "$@"; do :; done
read line < "$input"
echo "$line" >> "$0.checked"
echo "$input:1:1: warning: $line" >&2
`, { mode: 0o700 });
    return qcc;
}

for (const event of ['didOpen', 'didChange']) {
    test(`a watched refresh checks the revision from ${event} during the qcc probe only once`, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const qcc = probeCompiler(f);
        const staging = fs.mkdtempSync(path.join(f.tmp, 'checks-'));
        const client = makeClient(t, { ...process.env, TMPDIR: staging, BASILISK: '', BASILISK_QCC_TRUSTED_ROOTS: f.root,
            BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: ''
        }, { configuration: { diagnosticsOnType: true, diagnosticsOnSave: false } });
        client.send({ id: 1, method: 'initialize', params: {
            rootUri: f.uri(f.root), capabilities: { workspace: { configuration: true } }
        } });
        await client.receive(m => m.id === 1 && !m.method);
        client.send({ method: 'initialized', params: {} });
        const ready = m => m.params?.message?.includes('initialized with qcc support');
        await client.receive(ready);
        const uri = f.uri(f.document);
        const check = async (method, text) => {
            const params = method === 'didOpen' ? { textDocument: { uri, languageId: 'c', version: 1, text } }
                : { textDocument: { uri, version: 2 }, contentChanges: [{ text }] };
            client.send({ method: 'textDocument/' + method, params });
            await client.receive(m => m.method === 'textDocument/publishDiagnostics' &&
                m.params.diagnostics.some(d => d.source === 'qcc' && d.message === text.trim()));
        };
        if (event === 'didChange') await check('didOpen', 'int initial;\n');
        const refresh = () => client.send({ method: 'workspace/didChangeWatchedFiles', params: {
            changes: [{ uri: f.uri(path.join(f.root, 'settings.h')), type: 2 }]
        } });
        const checked = () => fs.readFileSync(qcc + '.checked', 'utf8').trim().split('\n').filter(s => s === 'int live;').length;
        const drain = async (offset, id) => {
            await client.receive((m, i) => i >= offset && ready(m));
            // Drain scheduling, then wait for all inputs staged by this server to be removed.
            client.send({ id, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
            await client.receive(m => m.id === id && !m.method && !fs.readdirSync(staging).length);
        };
        fs.writeFileSync(qcc + '.gate', 'probe');
        const start = client.received.length;
        refresh();
        const { release } = await waitForHeldCheck(qcc, 'probe');
        try {
            await check(event, 'int live;\n');
            assert.equal(checked(), 1);
        } finally {
            await release();
        }
        await drain(start, 10);
        const first = checked();
        const next = client.received.length;
        refresh();
        await drain(next, 11);
        assert.deepEqual({ first, additional: checked() - first }, { first: 1, additional: 1 });
    });
}

for (const scenario of ['matching v2', 'matching v2 then dirty v3', 'dirty v2 only']) {
    test(`save-only qcc selects the last disk match when a running refresh sees ${scenario}`, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const qcc = savedCompiler(f);
        const staging = fs.mkdtempSync(path.join(f.tmp, 'checks-'));
        const client = makeClient(t, { ...process.env, TMPDIR: staging, BASILISK: '', BASILISK_QCC_TRUSTED_ROOTS: f.root,
            BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: ''
        }, { configuration: { diagnosticsOnSave: true, diagnosticsOnType: false } });
        client.send({ id: 1, method: 'initialize', params: {
            rootUri: f.uri(f.root), capabilities: { workspace: { configuration: true } }
        } });
        await client.receive(m => m.id === 1 && !m.method);
        client.send({ method: 'initialized', params: {} });
        const uri = f.uri(f.document);
        const saved = 'scalar saved;\n';
        const disk = 'int external_v2;\n';
        fs.writeFileSync(f.document, saved);
        fs.writeFileSync(qcc + '.pass', '');
        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
        const warnings = m => m.params.diagnostics.filter(d => d.source === 'qcc').map(d => d.message);
        client.send({ method: 'textDocument/didOpen', params: {
            textDocument: { uri, version: 1, languageId: 'c', text: saved }
        } });
        await client.receive(m => published(m) && warnings(m).includes(saved.trim()));
        fs.unlinkSync(qcc + '.pass');
        client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri, type: 2 }] } });
        const { release } = await waitForHeldCheck(qcc, saved);
        const edit = async (version, name) => {
            client.send({ method: 'textDocument/didChange', params: {
                textDocument: { uri, version }, contentChanges: [{ text: 'int ' + name + ';\n' }]
            } });
            const id = 10 + version;
            client.send({ id, method: 'textDocument/documentSymbol', params: { textDocument: { uri } } });
            assert.equal((await client.receive(m => m.id === id && !m.method)).result[0].name, name);
        };
        const matches = scenario !== 'dirty v2 only';
        try {
            // The refresh has already staged v1. The reload sends no didSave.
            fs.writeFileSync(f.document, disk);
            await edit(2, matches ? 'external_v2' : 'dirty_v2');
            if (scenario === 'matching v2 then dirty v3') await edit(3, 'dirty_v3');
        } finally {
            await release();
        }
        // Drain scheduled checks and then any publication from their completion.
        for (const id of [20, 21]) {
            client.send({ id, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
            await client.receive(m => m.id === id && !m.method && !fs.readdirSync(staging).length);
        }
        const staged = fs.readFileSync(qcc + '.checked', 'utf8').trim().split('\n');
        const shown = warnings(client.received.filter(published).at(-1));
        assert.deepEqual({ staged, shown }, {
            staged: [saved.trim(), saved.trim(), ...(matches ? [disk.trim()] : [])],
            shown: [(matches ? disk : saved).trim()]
        });
    });
}

for (const [gap, save] of [[false, true], [true, false], [true, true]]) {
    const scenario = !gap ? 'a stable save' : save ? 'a save across a file gap' : 'an edit across a file gap';
    test(`a pending lookup retains live qcc feedback for ${scenario}`, { timeout: 10000 }, async t => {
        if (process.platform === 'win32') return t.skip('POSIX fixture');
        const f = fixture(t);
        const qcc = savedCompiler(f);
        const staging = fs.mkdtempSync(path.join(f.tmp, 'checks-'));
        const configuration = { diagnosticsOnType: true, diagnosticsOnSave: true };
        const client = makeClient(t, { ...process.env, TMPDIR: staging, BASILISK: '', BASILISK_QCC_TRUSTED_ROOTS: f.root,
            BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: ''
        }, { deferScopedConfiguration: true, configuration });
        client.send({ id: 1, method: 'initialize', params: {
            rootUri: f.uri(f.root), capabilities: { workspace: { configuration: true } }
        } });
        await client.receive(m => m.id === 1 && !m.method);
        client.send({ method: 'initialized', params: {} });
        const uri = f.uri(f.document);
        const scoped = m => m.method === 'workspace/configuration' && m.params.items[0].scopeUri === uri;
        const reply = m => client.send({ id: m.id, result: [configuration] });
        const drain = async id => {
            client.send({ id, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
            await client.receive(m => m.id === id && !m.method && !fs.readdirSync(staging).length);
        };
        client.send({ method: 'textDocument/didOpen', params: {
            textDocument: { uri, version: 1, languageId: 'c', text: fs.readFileSync(f.document, 'utf8') }
        } });
        const first = await client.receive(scoped);
        const text = 'scalar second;\n';
        client.send({ method: 'textDocument/didChange', params: {
            textDocument: { uri, version: 2 }, contentChanges: [{ text }]
        } });
        fs.writeFileSync(f.document, text);
        if (save) client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
        await drain(10);
        if (gap) {
            // The first reply observes loss. Only the lookup after restoration can start a check.
            fs.renameSync(f.document, f.document + '.away');
            reply(first);
            const missing = await client.receive(m => scoped(m) && m !== first);
            fs.renameSync(f.document + '.away', f.document);
            reply(missing);
            reply(await client.receive(m => scoped(m) && m !== first && m !== missing));
        } else reply(first);
        await drain(11);
        client.send({ id: 12, method: 'shutdown', params: null });
        await client.receive(m => m.id === 12 && !m.method);
        const stopped = once(client.proc, 'exit');
        client.send({ method: 'exit', params: null });
        assert.deepEqual(await stopped, [0, null]);
        const reports = client.received.filter(m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri)
            .map(m => m.params.diagnostics.map(d => [d.source, d.message]));
        const staged = fs.readFileSync(qcc + '.checked', 'utf8').trim().split('\n');
        t.diagnostic(JSON.stringify({ staged, reports }));
        assert.ok(staged.includes(text.trim()));
        assert.deepEqual(reports.at(-1), [
            ['basilisk-lsp', "Field 'second' should be declared with [], e.g., 'scalar second[]'"],
            ['qcc', text.trim()]
        ]);
    });
}

for (const timing of ['before refresh', 'during global lookup', 'during scoped lookup']) {
    for (const saved of ['int original;\n', 'scalar original;\n']) for (const fail of [true, false]) {
        const outcome = fail ? 'failed' : 'successful';
        test(`save-only dirty edit ${timing}, ${outcome} scope, ${saved.trim()}`, { timeout: 10000 }, async t => {
            if (process.platform === 'win32') return t.skip('POSIX fixture');
            const f = fixture(t);
            const qcc = savedCompiler(f);
            const configuration = { diagnosticsOnType: false, diagnosticsOnSave: true };
            const client = makeClient(t, { ...process.env, BASILISK: '', BASILISK_QCC_TRUSTED_ROOTS: f.root,
                BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: '', TMPDIR: f.tmp }, { configuration });
            const uri = f.uri(f.document);
            const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
            const compiled = m => published(m) && m.params.diagnostics.some(d => d.source === 'qcc');
            const checked = () => fs.readFileSync(qcc + '.checked', 'utf8');
            const draft = '  scalar draft;\n';
            const edit = async () => {
                client.send({ method: 'textDocument/didChange', params: {
                    textDocument: { uri, version: 2 }, contentChanges: [{ text: draft }]
                } });
                client.send({ id: 10, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
                const tokens = await client.receive(m => m.id === 10 && !m.method);
                assert.deepEqual(tokens.result.data.slice(0, 2), [0, 2]);
            };
            client.send({ id: 1, method: 'initialize', params: {
                rootUri: f.uri(f.root), capabilities: { workspace: { configuration: true } }
            } });
            await client.receive(m => m.id === 1 && !m.method);
            client.send({ method: 'initialized', params: {} });
            fs.writeFileSync(f.document, saved);
            client.send({ method: 'textDocument/didOpen', params: {
                textDocument: { uri, version: 1, languageId: 'c', text: saved }
            } });
            const first = await client.receive(compiled);
            if (timing === 'before refresh') await edit();
            client.deferGlobal();
            client.deferScoped(true);
            const start = client.received.length;
            client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri, type: 2 }] } });
            const lookup = scope => client.receive((m, i) => i >= start && m.method === 'workspace/configuration' &&
                m.params.items[0].scopeUri === scope);
            const global = await lookup(undefined);
            if (timing === 'during global lookup') await edit();
            client.send({ id: global.id, result: [configuration] });
            const scoped = await lookup(uri);
            if (timing === 'during scoped lookup') await edit();
            const offset = client.received.length;
            assert.equal(checked(), saved);
            if (fail) client.send({ id: scoped.id, error: { code: -32603, message: 'unavailable scope' } });
            else client.send({ id: scoped.id, result: [configuration] });
            await client.receive((m, i) => i >= offset && (fail ? published(m) : compiled(m)));
            client.send({ id: 12, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
            await client.receive(m => m.id === 12 && !m.method);
            client.send({ id: 11, method: 'shutdown', params: null });
            await client.receive(m => m.id === 11 && !m.method);
            const stopped = once(client.proc, 'exit');
            client.send({ method: 'exit', params: null });
            const exit = await stopped;
            const entries = m => m.params.diagnostics.map(d => [d.source, d.message, d.range.start.line, d.range.start.character]);
            const reports = (from, to) => client.received.slice(from, to).filter(published).map(entries);
            const initial = reports(0, start), pending = reports(start, offset), after = reports(offset);
            assert.deepEqual(exit, [0, null]);
            assert.equal(fs.readFileSync(f.document, 'utf8'), saved);
            assert.equal(checked(), fail ? saved : saved + saved);
            const { quickValidate } = require('../lsp/diagnostics');
            const local = text => entries({ params: { diagnostics: quickValidate(text) } });
            const compiler = [['qcc', saved.trim(), 0, 0]];
            const original = [...local(saved), ...compiler];
            assert.deepEqual(entries(first), original);
            const wanted = fail ? local(saved) : [...local(draft), ...compiler];
            // A clear may precede the new report. Check every non-empty report and the final state.
            for (const report of [...initial, ...pending]) if (report.length) assert.deepEqual(report, original);
            for (const report of after) if (report.length) assert.deepEqual(report, wanted);
            assert.deepEqual(after.at(-1), wanted);
        });
    }
}

async function checkGlobalPreferences(t, scenario, configuration = {}, scopedFirst = false) {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const qcc = path.join(f.tmp, 'qcc');
    const clangd = path.join(f.tmp, 'clangd');
    const trace = path.join(f.tmp, 'events');
    fs.writeFileSync(trace, '');
    // An unsuccessful probe selects proxy mode. The fixture can still check a document.
    fs.writeFileSync(qcc, [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo probe >> "$TRACE"; exit 1; fi',
        'for input in "$@"; do :; done',
        'read line < "$input"',
        'echo "compile $line" >> "$TRACE"',
        'echo "$input:1:1: warning: compiled" >&2', ''
    ].join('\n'), { mode: 0o700 });
    fs.writeFileSync(clangd, '#!/bin/sh\necho clangd >> "$TRACE"\nexit 0\n', { mode: 0o700 });
    const uri = f.uri(f.document);
    const text = 'scalar field;\n';
    fs.writeFileSync(f.document, text);
    const capable = scenario !== 'push only';
    const disabled = scenario === 'known disable';
    const client = makeClient(t, { ...process.env, BASILISK: '', TRACE: trace, TMPDIR: f.tmp,
        BASILISK_QCC_TRUSTED_ROOTS: f.root, BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: clangd
    }, { deferGlobalConfiguration: true, deferScopedConfiguration: true, configuration });
    const config = (scopeUri, offset = 0) => client.receive((m, i) => i >= offset &&
        m.method === 'workspace/configuration' && m.params.items[0].scopeUri === scopeUri);
    const error = { code: -32603, message: 'preferences unavailable' };
    const events = () => fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean);
    const phase = async (offset, start) => {
        const report = await client.receive((m, i) => i >= offset &&
            m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri &&
            m.params.diagnostics.some(d => d.source === 'basilisk-lsp'));
        if (!disabled && events().slice(start).includes('probe')) {
            await client.receive((m, i) => i >= offset && m.params?.message?.includes('clangd exited'));
        }
        return { events: events().slice(start), sources: report.params.diagnostics.map(d => d.source) };
    };
    client.send({ id: 1, method: 'initialize', params: {
        rootUri: f.uri(f.root), capabilities: capable ? { workspace: { configuration: true } } : {}
    } });
    await client.receive(m => m.id === 1 && !m.method);
    client.send({ method: 'initialized', params: {} });
    client.send({ method: 'textDocument/didOpen', params: {
        textDocument: { uri, version: 1, languageId: 'c', text }
    } });
    if (capable) {
        const global = { id: (await config()).id, ...(disabled ?
            { result: [{ enableDiagnostics: false, clangd: { enabled: false } }] } : { error }) };
        const scoped = { id: (await config(uri)).id, result: [configuration] };
        client.send(scopedFirst ? scoped : global);
        client.send({ id: 2, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
        await client.receive(m => m.id === 2 && !m.method);
        client.send(scopedFirst ? global : scoped);
    }
    const initial = await phase(0, 0);
    let refresh;
    if (capable) {
        const offset = client.received.length;
        client.deferScoped(false);
        client.send({ method: 'workspace/didChangeConfiguration', params: { settings: {} } });
        client.send({ id: (await config(undefined, offset)).id, ...(disabled ? { error } : { result: [{}] }) });
        await config(uri, offset);
        refresh = await phase(offset, initial.events.length);
    }
    client.send({ id: 3, method: 'shutdown', params: null });
    await client.receive(m => m.id === 3 && !m.method);
    const done = once(client.proc, 'exit');
    client.send({ method: 'exit', params: null });
    const exit = await done;
    const staging = fs.readdirSync(f.tmp).filter(name => name.startsWith('basilisk-qcc-'));
    assert.deepEqual(exit, [0, null]);
    assert.deepEqual(staging, []);
    assert.deepEqual(events(), [...initial.events, ...(refresh?.events ?? [])]);
    const active = { events: ['clangd', 'compile scalar field;', 'probe'], sources: ['basilisk-lsp', 'qcc'] };
    const local = { events: [], sources: ['basilisk-lsp'] };
    if (disabled) {
        // A previously received disable suppresses compilation and proxy startup.
        for (const step of [initial, refresh]) {
            assert.deepEqual(step.sources, local.sources);
            assert.deepEqual(step.events.filter(e => e !== 'probe'), []);
        }
    } else {
        const enabled = capable ? refresh : initial;
        assert.deepEqual({ ...enabled, events: enabled.events.slice().sort() }, active);
        if (capable) assert.deepEqual(initial, local);
        else assert.equal(client.received.some(m => m.method === 'workspace/configuration'), false);
    }
}

for (const scopedFirst of [false, true]) {
    for (const [scope, configuration] of [
        ['empty', {}], ['enabled', { enableDiagnostics: true, clangd: { enabled: true } }]
    ]) {
        test('global preference failure blocks native tools until refresh, ' + scope + ' scope ' +
            (scopedFirst ? 'first' : 'last'), { timeout: 15000 },
            t => checkGlobalPreferences(t, 'first failure', configuration, scopedFirst));
    }
}

for (const scenario of ['known disable', 'push only']) {
    test('global preference control, ' + scenario, { timeout: 15000 }, t => checkGlobalPreferences(t, scenario));
}

for (const encoded of [false, true]) {
    test('remember scoped clangd choice on reopen: ' + (encoded ? 'equivalent URI' : 'same URI'),
        { timeout: 12000 }, async t => {
        const { f, client, open, edits } = await navigationClient(t, {
            deferScopedConfiguration: true, immediateHover: true, traceOpens: true
        });
        const file = path.join(f.root, 'drop(1)+x.c');
        const doc = open('int initial;\n', file);
        const peer = open('int peer;\n', path.join(f.root, 'peer.c'));
        const uri = encoded ? doc.uri.replace('(1)+', '%281%29%2B') : doc.uri;
        const result = {};
        const scope = (uri, start = 0) => client.receive((m, i) => i >= start &&
            m.method === 'workspace/configuration' && m.params.items[0].scopeUri === uri);
        const answer = ({ id }, enabled) => client.send({ id, result: [{ clangd: { enabled } }] });
        const reply = id => client.receive(m => m.id === id && !m.method);
        const hover = async (id, textDocument) => {
            client.send({ id, method: 'textDocument/hover', params: { textDocument, position: { line: 0, character: 4 } } });
            return JSON.stringify((await reply(id)).result).includes('native_only');
        };
        const search = async id => {
            const start = client.received.length;
            client.send({ id, method: 'workspace/symbol', params: { query: 'edited' } });
            const names = (await reply(id)).result.map(s => s.name);
            const native = client.received.slice(start).some(m => m.params?.message === 'native workspace symbols');
            return { names, native };
        };
        const text = 'event edited (t = 0) { }\n';
        try {
            assert.equal(uri !== doc.uri, encoded);
            assert.equal(require('node:url').fileURLToPath(uri), file);
            answer(await scope(doc.uri), false);
            answer(await scope(peer.uri), true);
            result.initial = [await hover(10, doc), await hover(11, peer)];
            assert.deepEqual(result.initial, [false, true]);
            const baseline = edits().length;
            const traffic = () => edits().slice(baseline).filter(m => m.params.textDocument.uri !== peer.uri);
            const start = client.received.length;
            client.send({ method: 'textDocument/didClose', params: { textDocument: doc } });
            const reopened = 'int reopened;\n';
            fs.writeFileSync(file, reopened);
            client.send({ method: 'textDocument/didOpen', params: {
                textDocument: { uri, languageId: 'c', version: 1, text: reopened }
            } });
            const pending = await scope(uri, start);
            client.send({ method: 'textDocument/didChange', params: {
                textDocument: { uri, version: 2 }, contentChanges: [{ text }]
            } });
            result.pendingSearch = await search(12);
            result.peerActive = await hover(13, peer);
            result.pendingTraffic = traffic();
            answer(pending, true);
            result.allowedHover = await hover(14, { uri });
            result.allowedSearch = await search(15);
            result.totalTraffic = traffic();
        } finally {
            client.send({ id: 16, method: 'shutdown', params: null });
            await reply(16);
            const exit = once(client.proc, 'exit');
            client.send({ method: 'exit', params: null });
            result.status = await exit;
        }
        assert.deepEqual(result.status, [0, null]);
        assert.equal(result.peerActive, true);
        assert.equal(result.allowedHover, true);
        assert.deepEqual(result.allowedSearch, { names: ['native_only'], native: true });
        const last = result.totalTraffic.at(-1).params;
        assert.equal(last.contentChanges?.[0]?.text ?? last.textDocument.text, text);
        assert.deepEqual([result.pendingTraffic, result.pendingSearch], [[], { names: ['edited'], native: false }]);
    });
}

test('a sibling removal and switch to save-only retain the report confirmed before save', { timeout: 12000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const f = fixture(t);
    const configuration = { diagnosticsOnType: true, diagnosticsOnSave: false };
    const { client, open, edits } = await navigationClient(t, {
        f, roots: [f.root, f.sibling], configuration, traceOpens: true,
        gatedReports: [['confirmed v1', 1], ['confirmed v2', 2], ['fresh v2', 2]]
    });
    const textDocument = open('event init (t = 0) { }\n'), text = 'int saved_v2;\n';
    const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === textDocument.uri;
    const native = m => m.params.diagnostics.filter(d => d.source === 'clangd').map(d => d.message);
    const confirm = async message => {
        const file = path.join(f.tmp, 'release-' + message);
        fs.writeFileSync(file, '');
        await client.receive(m => published(m) && native(m).includes(message));
        fs.unlinkSync(file);
    };
    await client.receive(m => m.params?.message === 'native diagnostics sent');
    await confirm('confirmed v1');
    client.send({ method: 'textDocument/didChange', params: {
        textDocument: { ...textDocument, version: 2 }, contentChanges: [{ text }]
    } });
    await client.receive(m => m.params?.message === 'navigation edit');
    await confirm('confirmed v2');
    const start = client.received.length;
    fs.writeFileSync(f.document, text);
    client.send({ method: 'textDocument/didSave', params: { textDocument } });
    await client.receive(m => m.params?.message === 'released on save');
    const gate = path.join(f.tmp, 'clangd.cjs.hold');
    const next = match => client.receive((m, i) => i >= start && match(m));
    const sent = edits().length;
    Object.assign(configuration, { diagnosticsOnType: false, diagnosticsOnSave: true });
    fs.writeFileSync(gate, '');
    try {
        client.send({ method: 'workspace/didChangeWorkspaceFolders', params: { event: {
            added: [], removed: [{ name: path.basename(f.sibling), uri: f.uri(f.sibling) }]
        } } });
        await next(m => m.method === 'workspace/configuration' && m.params.items[0].scopeUri === textDocument.uri);
        await next(m => m.params?.message?.startsWith('native folders '));
        client.send({ id: 10, method: 'textDocument/semanticTokens/full', params: { textDocument } });
        await next(m => m.id === 10 && !m.method);
        assert.equal(edits().length, sent);
    } finally { fs.unlinkSync(gate); }
    const pending = client.received.slice(start).filter(published).map(native);
    await next(m => m.params?.message === 'native diagnostics sent');
    await confirm('fresh v2');
    assert.deepEqual(edits().slice(sent).map(m => [m.method, m.params.textDocument.version, m.params.textDocument.text]),
        [['textDocument/didOpen', 2, text]]);
    assert.deepEqual(native(client.received.filter(published).at(-1)), ['fresh v2']);
    for (const report of pending) assert.deepEqual(report, ['confirmed v2']);
});

for (const refresh of ['settings', 'watched', 'none']) {
    for (const order of refresh === 'none' ? ['original'] : ['fresh first', 'old first']) {
        for (const state of refresh === 'none' ? ['pending'] : ['pending', 'save disabled', 'v3 confirmed']) {
            test(`pending explicit v2 save, ${refresh}, ${order}, ${state}`, { timeout: 10000 }, async t => {
                if (process.platform === 'win32') return t.skip('POSIX fixture');
                const f = fixture(t);
                const qcc = savedCompiler(f);
                const staging = fs.mkdtempSync(path.join(f.tmp, 'checks-'));
                const configuration = { diagnosticsOnType: true, diagnosticsOnSave: true };
                const client = makeClient(t, { ...process.env, TMPDIR: staging, BASILISK: '',
                    BASILISK_QCC_TRUSTED_ROOTS: f.root, BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: ''
                }, { deferScopedConfiguration: true, configuration });
                const uri = f.uri(f.document);
                const scoped = m => m.method === 'workspace/configuration' && m.params.items[0].scopeUri === uri;
                const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
                const inputs = () => fs.existsSync(qcc + '.checked')
                    ? fs.readFileSync(qcc + '.checked', 'utf8').trim().split('\n') : [];
                const drain = async id => {
                    client.send({ id, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
                    await client.receive(m => m.id === id && !m.method && !fs.readdirSync(staging).length);
                };
                client.send({ id: 1, method: 'initialize', params: {
                    rootUri: f.uri(f.root), capabilities: { workspace: { configuration: true } }
                } });
                await client.receive(m => m.id === 1 && !m.method);
                client.send({ method: 'initialized', params: {} });
                await client.receive(m => m.params?.message?.includes('initialized with qcc support'));
                client.send({ method: 'textDocument/didOpen', params: {
                    textDocument: { uri, version: 1, languageId: 'c', text: fs.readFileSync(f.document, 'utf8') }
                } });
                const old = await client.receive(scoped);
                const saved = 'scalar saved_v2;\n', live = 'scalar live_v3;\n';
                const edit = (version, text) => client.send({ method: 'textDocument/didChange', params: {
                    textDocument: { uri, version }, contentChanges: [{ text }]
                } });
                edit(2, saved);
                fs.writeFileSync(f.document, saved);
                client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
                edit(3, live);
                await drain(10);
                if (state === 'v3 confirmed') fs.writeFileSync(f.document, live);
                if (refresh === 'settings') client.send({ method: 'workspace/didChangeConfiguration', params: { settings: {} } });
                if (refresh === 'watched') client.send({ method: 'workspace/didChangeWatchedFiles', params: {
                    changes: [{ uri: f.uri(path.join(f.root, 'settings.h')), type: 2 }]
                } });
                const fresh = refresh === 'none' ? old : await client.receive(m => scoped(m) && m !== old);
                assert.deepEqual(inputs(), []);
                const replies = order === 'original' ? [old] : order === 'old first' ? [old, fresh] : [fresh, old];
                const trace = [];
                for (const request of replies) {
                    const diagnosticsOnSave = request !== fresh || state !== 'save disabled';
                    client.send({ id: request.id, result: [{ ...configuration, diagnosticsOnSave }] });
                    if (request === fresh) await client.receive(m => published(m) &&
                        m.params.diagnostics.some(d => d.source === 'qcc' && d.message === live.trim()));
                    await drain(11 + trace.length);
                    trace.push({ reply: request.id, diagnosticsOnSave, staged: inputs() });
                }
                client.send({ id: 20, method: 'shutdown', params: null });
                await client.receive(m => m.id === 20 && !m.method);
                const stopped = once(client.proc, 'exit');
                client.send({ method: 'exit', params: null });
                const exit = await stopped;
                const reports = client.received.filter(published).map(m => m.params.diagnostics.map(d => [d.source, d.message]));
                const disk = fs.readFileSync(f.document, 'utf8');
                assert.deepEqual(exit, [0, null]);
                assert.equal(disk, state === 'v3 confirmed' ? live : saved);
                assert.equal(client.received.filter(scoped).length, replies.length);
                assert.ok(!reports.flat().some(([, msg]) => msg.includes('saved_v2')));
                assert.deepEqual(reports.at(-1).filter(([source]) => source === 'qcc'), [['qcc', live.trim()]]);
                const expected = state === 'pending' ? [live.trim(), saved.trim()] : [live.trim()];
                assert.deepEqual(trace[0].staged.slice().sort(), order === 'old first' ? [] : expected);
                assert.deepEqual(inputs().sort(), expected);
            });
        }
    }
}

for (const kind of ['watched', 'folder']) {
    test(`a failed ${kind} refresh keeps only the confirmed local hint without trusted roots`, { timeout: 10000 }, async t => {
        const f = fixture(t);
        const uri = f.uri(f.document);
        const text = fs.readFileSync(f.document, 'utf8');
        const { BASILISK_QCC_TRUSTED_ROOTS: ignored, BASILISK: ignoredInstall, ...env } = process.env;
        const configuration = { diagnosticsOnType: true };
        const client = makeClient(t, env, { globalConfiguration: {}, configuration });
        const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
        const report = start => client.receive((m, i) => i >= start && published(m));
        const edit = (version, text) => client.send({ method: 'textDocument/didChange', params: {
            textDocument: { uri, version }, contentChanges: [{ text }]
        } });
        const refresh = trigger => {
            const start = client.received.length;
            if (trigger === 'folder') {
                client.send({ method: 'workspace/didChangeWorkspaceFolders', params: { event: {
                    removed: [], added: [{ name: 'sibling', uri: f.uri(f.sibling) }]
                } } });
            } else {
                client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri, type: 2 }] } });
            }
            return client.receive((m, i) => i >= start && m.method === 'workspace/configuration' &&
                m.params.items[0].scopeUri === uri);
        };
        client.send({ id: 1, method: 'initialize', params: {
            rootUri: f.uri(f.root), capabilities: { workspace: { configuration: true, workspaceFolders: true } }
        } });
        await client.receive(m => m.id === 1 && !m.method);
        client.send({ method: 'initialized', params: {} });
        client.send({ method: 'textDocument/didOpen', params: {
            textDocument: { uri, version: 1, languageId: 'c', text }
        } });
        await report(0);
        const start = client.received.length;
        edit(2, 'scalar confirmed;\n');
        const confirmed = (await report(start)).params.diagnostics;
        assert.ok(confirmed.some(d => d.source === 'basilisk-lsp' && d.message.includes("Field 'confirmed'")));

        client.deferScoped(true);
        const pending = client.received.length;
        const failed = await refresh(kind);
        const reply = client.received.length;
        client.send({ id: failed.id, error: { code: -32603, message: 'scope unavailable' } });
        const retained = (await report(reply)).params.diagnostics;
        const changed = client.received.length;
        edit(3, 'scalar replacement;\n');
        // Only an outstanding hint needs a clear. Keep the next scope pending until the edit is observed.
        if (retained.length) await report(changed);
        const recovery = await refresh('watched');
        const resumed = client.received.length;
        client.send({ id: recovery.id, result: [configuration] });
        const restored = (await report(resumed)).params.diagnostics;
        client.send({ id: 12, method: 'shutdown', params: null });
        await client.receive(m => m.id === 12 && !m.method);
        const stopped = once(client.proc, 'exit');
        client.send({ method: 'exit', params: null });
        assert.deepEqual(await stopped, [0, null]);
        assert.equal(fs.readFileSync(f.document, 'utf8'), text);
        assert.ok(restored.some(d => d.source === 'basilisk-lsp' && d.message.includes("Field 'replacement'")));
        assert.deepEqual(client.received.slice(changed, resumed).filter(published).flatMap(m => m.params.diagnostics), []);
        assert.deepEqual(retained, confirmed);
        for (const m of client.received.slice(pending, changed).filter(published)) {
            assert.deepEqual(m.params.diagnostics, confirmed);
        }
    });
}

for (const source of ['opened', 'local only', 'saved after typing']) {
    for (const timing of ['before', 'after']) {
        test(`a clean saved hint survives an edit ${timing} a failed scoped refresh, ${source}`, { timeout: 10000 }, async t => {
            if (process.platform === 'win32') return t.skip('POSIX fixture');
            const { client, file, uri, text, scoped, first } = await openNewDocument(t, {
                existing: true, trusted: source !== 'local only',
                globalConfiguration: { diagnosticsOnType: false, diagnosticsOnSave: true }
            });
            const published = m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri;
            const typed = source === 'saved after typing';
            client.send({ id: first.id, result: [{ diagnosticsOnType: true, diagnosticsOnSave: !typed }] });
            let saved = (await client.receive(published)).params.diagnostics;
            assert.match(saved[0].message, /Field 'field'/);
            let version = 1;
            let contents = text;
            if (typed) {
                // Saving this revision updates the snapshot without another on-type check.
                contents = 'scalar updated;\n';
                const start = client.received.length;
                client.send({ method: 'textDocument/didChange', params: {
                    textDocument: { uri, version: ++version }, contentChanges: [{ text: contents }]
                } });
                saved = (await client.receive((m, i) => i >= start && published(m))).params.diagnostics;
                assert.match(saved[0].message, /Field 'updated'/);
                fs.writeFileSync(file, contents);
                client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
            }
            if (source === 'opened') {
                client.send({ method: 'workspace/didChangeConfiguration', params: { settings: {} } });
            } else {
                client.send({ method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri, type: 2 }] } });
            }
            const refresh = await client.receive(m => scoped(m) && m !== first);
            const edit = async () => {
                client.send({ method: 'textDocument/didChange', params: {
                    textDocument: { uri, version: ++version }, contentChanges: [{ text: '  scalar draft;\n' }]
                } });
                // The token position confirms the server has applied the edit.
                client.send({ id: 10, method: 'textDocument/semanticTokens/full', params: { textDocument: { uri } } });
                const reply = await client.receive(m => m.id === 10 && !m.method);
                assert.deepEqual(reply.result.data.slice(0, 2), [0, 2]);
            };
            if (timing === 'before') await edit();
            const offset = client.received.length;
            client.send({ id: refresh.id, error: { code: -32603, message: 'scope unavailable' } });
            await client.receive((m, i) => i >= offset && published(m));
            if (timing === 'after') await edit();
            client.send({ id: 11, method: 'shutdown', params: null });
            assert.equal((await client.receive(m => m.id === 11 && !m.method)).result, null);
            const stopped = once(client.proc, 'exit');
            client.send({ method: 'exit', params: null });
            assert.deepEqual(await stopped, [0, null]);
            assert.equal(fs.readFileSync(file, 'utf8'), contents);
            assert.equal(client.received.filter(scoped).length, 2);
            for (const m of client.received.slice(offset).filter(published)) assert.deepEqual(m.params.diagnostics, saved);
        });
    }
}

test('a scoped clangd opt-out survives an earlier alias reply during refresh', { timeout: 12000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
    const { f, client, open, edits } = await navigationClient(t, {
        deferScopedConfiguration: true, immediateHover: true, traceOpens: true
    });
    const a = open('int initial;\n', path.join(f.root, 'drop(1)+x.c')).uri;
    const b = a.replace('(1)+', '%281%29%2B');
    assert.notEqual(a, b);
    client.send({ method: 'textDocument/didOpen', params: {
        textDocument: { uri: b, languageId: 'c', version: 1, text: 'int initial;\n' }
    } });
    const peer = open('int peer;\n', path.join(f.root, 'peer.c')).uri;
    const answer = ({ id }, enabled) => client.send({ id, result: [{ clangd: { enabled } }] });
    const settings = async refresh => {
        const start = refresh ? client.received.length : 0;
        if (refresh) client.send({ method: 'workspace/didChangeConfiguration', params: { settings: {} } });
        const [first, second, other] = await Promise.all([a, b, peer].map(uri => client.receive((m, i) =>
            i >= start && m.method === 'workspace/configuration' && m.params.items[0].scopeUri === uri)));
        answer(other, true);
        answer(first, true);
        return second;
    };
    let id = 100;
    const reply = () => client.receive(m => m.id === id && !m.method);
    const hover = async uri => {
        client.send({ id: ++id, method: 'textDocument/hover', params: {
            textDocument: { uri }, position: { line: 0, character: 4 }
        } });
        return JSON.stringify((await reply()).result).includes('native_only');
    };
    const check = async (version, offset) => {
        const text = 'event edited (t = 0) { } // v' + version + '\n';
        client.send({ method: 'textDocument/didChange', params: {
            textDocument: { uri: b, version }, contentChanges: [{ text }]
        } });
        const start = client.received.length;
        client.send({ id: ++id, method: 'workspace/symbol', params: { query: 'edited' } });
        const names = (await reply()).result.map(s => s.name);
        // Drain the native stream without asking for B's settings.
        assert.equal(await hover(peer), true);
        const native = client.received.slice(start).some(m => m.params?.message === 'native workspace symbols');
        const sent = edits().slice(offset).filter(m => m.params.textDocument.uri !== peer);
        const forwarded = sent.some(m => (m.params.contentChanges?.[0]?.text ?? m.params.textDocument.text) === text);
        return { names, native, forwarded, count: sent.length };
    };
    let pending, denied, allowed;
    try {
        answer(await settings(false), false);
        assert.equal(await hover(b), false);
        assert.equal(await hover(peer), true);
        const start = edits().length;
        const held = await settings(true);
        assert.equal(await hover(peer), true);
        pending = await check(2, start);
        answer(held, false);
        assert.equal(await hover(b), false);
        assert.equal(await hover(peer), true);
        denied = await check(3, edits().length);
        answer(await settings(true), true);
        assert.equal(await hover(peer), true);
        allowed = await check(4, edits().length);
    } finally {
        client.send({ id: ++id, method: 'shutdown', params: null });
        await reply();
        const exit = once(client.proc, 'exit');
        client.send({ method: 'exit', params: null });
        assert.deepEqual(await exit, [0, null]);
    }
    const local = { names: ['edited'], native: false, forwarded: false, count: 0 };
    assert.deepEqual(denied, local);
    assert.deepEqual([allowed.names, allowed.native, allowed.forwarded], [['native_only'], true, true]);
    assert.deepEqual(pending, local);
});
