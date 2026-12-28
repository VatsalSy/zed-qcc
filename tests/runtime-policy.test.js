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

test('local executable overrides must be absolute', () => {
    const policy = createPolicy({ BASILISK_QCC_PATH: 'bin/qcc', BASILISK_CLANGD_PATH: './clangd' });
    assert.equal(policy.qccPath, '');
    assert.equal(policy.clangdPath, '');
});

function makeClient(t, env) {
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
            if (message.method === 'workspace/configuration') {
                const result = message.params.items.map(() => ({ clangd: { enabled: true, mode: 'augment' } }));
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
    return { proc, send, receive };
}

test('stdio server retains local features without starting a native tool', { timeout: 10000 }, async t => {
    const f = fixture(t);
    const { BASILISK_QCC_TRUSTED_ROOTS: ignored, BASILISK: ignoredBasilisk, ...env } = process.env;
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
});

test('diagnostics stage only a private source copy and remove all scratch files', t => {
    // No native compiler: run the diagnostic function with a benign local fixture.
    if (process.platform === 'win32') return t.skip('POSIX permissions');
    const f = fixture(t);
    const command = path.join(f.tmp, 'compiler-fixture');
    const stamp = path.join(f.tmp, 'record.json');
    const script = path.join(f.tmp, 'compiler fixture.js');
    const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
    fs.writeFileSync(command, `#!/bin/sh
exec ${quote(process.execPath)} ${quote(script)} "$@"
`, { mode: 0o700 });
    fs.writeFileSync(script, `const fs = require('node:fs');
const path = require('node:path');
const root = process.cwd();
const doc = process.argv.at(-1);
fs.writeFileSync('compiler-scratch.c', 'int temp;');
fs.writeFileSync(${JSON.stringify(stamp)}, JSON.stringify({
    root, mode: fs.statSync(root).mode & 0o777,
    fileMode: fs.statSync(path.join(root, doc)).mode & 0o777
}));
console.error(path.join(root, 'headers', doc) + ':1:1: warning: unrelated header');
console.error(doc + ':1:1: warning: controlled fixture');
`);
    const diagnostics = require('../lsp/diagnostics');
    return diagnostics.runDiagnostics(
        f.uri(f.document), 'int main(void) { return 0; }\n',
        { ...diagnostics.defaultSettings, qccPath: command }
    ).then(result => {
        assert.deepEqual(result.map(entry => entry.message), ['controlled fixture']);
        const record = JSON.parse(fs.readFileSync(stamp, 'utf8'));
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
    fs.writeFileSync(qcc, `#!/bin/sh
if [ "$1" = "--version" ]; then exit 0; fi
read saved < input.c
if [ "$saved" = "saved" ]; then
    touch "$FIXTURE_DIR/started"
    for i in 1 2 3 4 5 6 7 8 9 10; do
        [ -f "$FIXTURE_DIR/resume" ] && break
        sleep 0.05
    done
fi
printf 'input.c:1:1: warning: %s\\n' "$saved" >&2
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

test('clangd can coalesce a save and edit without losing its visible result', () => {
    const { DiagnosticCache } = require('../lsp/local-policy');
    const cache = new DiagnosticCache();
    const settings = { diagnosticsOnSave: true, diagnosticsOnType: false };
    cache.refresh(1);
    assert.equal(cache.receive(1, ['original'], settings), true);
    cache.refresh(2);
    assert.deepEqual(cache.visible, ['original']);
    assert.equal(cache.receive(3, ['updated'], settings), true);
    assert.deepEqual(cache.visible, ['updated']);
    assert.equal(cache.receive(4, [], settings), false);
    assert.deepEqual(cache.visible, ['updated']);
    cache.refresh(4);
    assert.deepEqual(cache.visible, []);
    assert.equal(cache.receive(4, ['current'], settings), true);
    assert.equal(cache.receive(5, [], { ...settings, diagnosticsOnType: true }), true);
    assert.deepEqual(cache.visible, []);
});

test('a save displays the newest known diagnostics while clangd catches up', () => {
    const { DiagnosticCache } = require('../lsp/local-policy');
    const cache = new DiagnosticCache();
    const settings = { diagnosticsOnSave: true, diagnosticsOnType: false };
    cache.refresh(1);
    cache.receive(1, ['old'], settings);
    assert.equal(cache.receive(2, [], settings), false);
    cache.refresh(3);
    assert.deepEqual(cache.visible, []);
    assert.equal(cache.receive(4, ['new'], settings), true);
    assert.deepEqual(cache.visible, ['new']);
});

test('an unversioned empty close does not consume a pending open', () => {
    const { DiagnosticCache } = require('../lsp/local-policy');
    const cache = new DiagnosticCache();
    const settings = { diagnosticsOnSave: true, diagnosticsOnType: false };
    cache.refresh(1);
    cache.receive(1, [], settings, false);
    assert.equal(cache.receive(2, ['current'], settings), true);
    assert.deepEqual(cache.visible, ['current']);
});

test('first save opens a new file in clangd and loads local includes', { timeout: 15000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX fixture');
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
for (const name of ['didOpen', 'didChange', 'didSave', 'didClose']) {
    server.onNotification('textDocument/' + name, params => {
        const line = JSON.stringify({ name, params });
        require('node:fs').appendFileSync(${JSON.stringify(opened)}, line + '\\n');
        server.sendNotification('window/logMessage', { type: 3, message: 'fixture ' + name });
    });
}
for (const name of ['textDocument/definition', 'textDocument/references',
    'textDocument/documentSymbol', 'workspace/symbol']) {
    server.onRequest(name, () => []);
}
server.onRequest('shutdown', () => null);
server.onNotification('exit', () => process.exit(0));
server.listen();
`);
    fs.writeFileSync(qcc, `#!/bin/sh
if [ "$1" = "--version" ]; then exit 0; fi
for arg in "$@"; do
    case "$arg" in */project-headers) echo 'input.c:1:1: warning: includes loaded' >&2;; esac
done
`, { mode: 0o700 });
    const client = makeClient(t, { ...process.env, BASILISK_QCC_TRUSTED_ROOTS: f.root,
        BASILISK_QCC_PATH: qcc, BASILISK_CLANGD_PATH: clangd });
    client.send({ id: 1, method: 'initialize', params: {
        rootUri: f.uri(f.root), capabilities: { workspace: { configuration: true } }
    } });
    await client.receive(m => m.id === 1);
    client.send({ method: 'initialized', params: {} });
    await client.receive(m => m.params?.message?.includes('clangd initialized (fixture)'));
    const textDocument = { uri, languageId: 'c', version: 1, text: 'event init (t = 0) {\n}\n' };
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
    }
    client.send({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
    await reported('didSave');
    const change = (version, text) => client.send({ method: 'textDocument/didChange', params: {
        textDocument: { uri, version }, contentChanges: [{ text }]
    } });
    change(2, 'int next;\n');
    await reported('didChange');
    fs.unlinkSync(file);
    change(3, 'int no_longer_allowed;\n');
    await reported('didClose');
    client.send({ id: 14, method: 'shutdown', params: null });
    await client.receive(m => m.id === 14 && !m.method);
    client.send({ method: 'exit', params: null });
    assert.deepEqual(await once(client.proc, 'exit'), [0, null]);
    const entries = fs.readFileSync(opened, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(entries.map(e => e.name), ['didOpen', 'didSave', 'didChange', 'didClose']);
    assert.deepEqual(entries[0].params.textDocument, textDocument);
    assert.deepEqual(entries[2].params.contentChanges, [{ text: 'int next;\n' }]);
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
    fs.writeFileSync(compiler, `#!/bin/sh
if [ "$1" = "--version" ]; then exit 0; fi
{ echo "$$"; pwd -P; } > "$STAMP.tmp"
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
    const [pidText, active] = fs.readFileSync(started, 'utf8').trim().split('\n');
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
    assert.equal(fs.readFileSync(path.join(active, 'input.c'), 'utf8'), 'int sample;\n');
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
