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
    fs.writeFileSync(command, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const root = process.cwd();
const doc = process.argv.at(-1);
fs.writeFileSync('compiler-scratch.c', 'int temp;');
fs.writeFileSync(${JSON.stringify(stamp)}, JSON.stringify({
    root, mode: fs.statSync(root).mode & 0o777,
    fileMode: fs.statSync(path.join(root, doc)).mode & 0o777
}));
console.error(doc + ':1:1: warning: controlled fixture');
`, { mode: 0o700 });
    const diagnostics = require('../lsp/diagnostics');
    return diagnostics.runDiagnostics(
        f.uri(f.document), 'int main(void) { return 0; }\n',
        { ...diagnostics.defaultSettings, qccPath: command }
    ).then(result => {
        assert.equal(result[0].message, 'controlled fixture');
        const record = JSON.parse(fs.readFileSync(stamp, 'utf8'));
        assert.equal(record.mode, 0o700);
        assert.equal(record.fileMode, 0o600);
        assert.equal(fs.existsSync(record.root), false);
    });
});
