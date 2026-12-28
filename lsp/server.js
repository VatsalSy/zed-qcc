"use strict";
/**
 * Basilisk C Language Server
 *
 * A Language Server Protocol implementation for Basilisk C,
 * providing diagnostics, code completion, hover information,
 * go-to-definition, and more.
 */
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
const node_1 = require("vscode-languageserver/node");
const vscode_languageserver_textdocument_1 = require("vscode-languageserver-textdocument");
const vscode_uri_1 = require("vscode-uri");
const path = __importStar(require("path"));
const basiliskLanguage_1 = require("./basiliskLanguage");
const basiliskDocs_1 = require("./basiliskDocs");
const diagnostics_1 = require("./diagnostics");
const symbols_1 = require("./symbols");
const clangdClient_1 = require("./clangdClient");
const clangdConfig_1 = require("./clangdConfig");
const basiliskDetect_1 = require("./basiliskDetect");
const projectConfig_1 = require("./projectConfig");
const { resolveExecutableOnPath } = require("./pathUtils");
const { createPolicy, openDocument, DiagnosticCache } = require("./local-policy");
const toolPolicy = createPolicy(process.env);
// Create connection and document manager
const connection = (0, node_1.createConnection)(node_1.ProposedFeatures.all);
const documents = new node_1.TextDocuments(vscode_languageserver_textdocument_1.TextDocument);
// Symbol index for workspace navigation
const symbolIndex = new symbols_1.SymbolIndex();
// Settings
let globalSettings = diagnostics_1.defaultSettings;
const documentSettings = new Map();
// Workspace info
let workspaceRootUri = null;
let workspaceFolders = null;
let workspaceGeneration = 0;
let clangdRequest = 0;
const completionContexts = new Map();
let nextCompletionId = 0;
// clangd integration
let clangdClient = null;
const clangdDocuments = new Map();
let clangdConfigKey = null;
const clangdDiagnostics = new Map();
const localDiagnostics = new Map();
const clangdDiagnosticsGeneration = new Map();
const pendingDiagnostics = new Map();
// Initialize params cache
let initializeParams = null;
// Capability flags
let hasConfigurationCapability = false;
let hasWorkspaceFolderCapability = false;
// Cached completion items
let completionItems = null;
const projectConfigWarnings = new Set();
// Semantic token types and modifiers
const tokenTypes = [
    'keyword', // 0
    'type', // 1
    'function', // 2
    'variable', // 3
    'parameter', // 4
    'property', // 5
    'number', // 6
    'string', // 7
    'comment', // 8
    'operator', // 9
    'macro', // 10
    'namespace', // 11
    'event' // 12
];
const tokenModifiers = [
    'declaration',
    'definition',
    'readonly',
    'static',
    'deprecated',
    'modification',
    'documentation'
];
const legend = {
    tokenTypes,
    tokenModifiers
};
/**
 * Initialize the server
 */
connection.onInitialize((params) => {
    initializeParams = params;
    workspaceRootUri = params.rootUri ?? null;
    workspaceFolders = params.workspaceFolders ?? null;
    const capabilities = params.capabilities;
    hasConfigurationCapability = !!(capabilities.workspace && !!capabilities.workspace.configuration);
    hasWorkspaceFolderCapability = !!(capabilities.workspace && !!capabilities.workspace.workspaceFolders);
    // Capabilities are static, but native access can change with the workspace.
    // Keep the bundled providers available whenever clangd cannot handle a request.
    const result = {
        capabilities: {
            textDocumentSync: {
                openClose: true,
                change: node_1.TextDocumentSyncKind.Incremental,
                save: { includeText: false }
            },
            // Completion
            completionProvider: {
                resolveProvider: true,
                triggerCharacters: ['.', '#', '<', '"', '/']
            },
            // Hover
            hoverProvider: true,
            // Go to definition
            definitionProvider: true,
            // Find references
            referencesProvider: true,
            // Document symbols
            documentSymbolProvider: true,
            // Workspace symbols
            workspaceSymbolProvider: true,
            // Semantic tokens
            semanticTokensProvider: { legend, full: true }
        }
    };
    if (hasWorkspaceFolderCapability) {
        result.capabilities.workspace = {
            workspaceFolders: {
                supported: true
            }
        };
    }
    return result;
});
/**
 * Server initialized
 */
connection.onInitialized(async () => {
    if (hasWorkspaceFolderCapability) {
        connection.workspace.onDidChangeWorkspaceFolders(event => {
            const removed = new Set(event.removed.map(folder => folder.uri));
            workspaceFolders = [...(workspaceFolders || []).filter(folder => !removed.has(folder.uri)), ...event.added];
            if (removed.has(workspaceRootUri)) workspaceRootUri = null;
            const generation = ++workspaceGeneration;
            documentSettings.clear();
            pendingDiagnostics.clear();
            localDiagnostics.clear();
            completionContexts.clear();
            void refreshWorkspace(generation).catch(error => {
                connection.console.error(`Failed to refresh language tools: ${error.message}`);
            });
        });
    }

    if (hasConfigurationCapability) {
        connection.client.register(node_1.DidChangeConfigurationNotification.type, undefined);
    }
    await refreshGlobalSettings();
    await refreshBasiliskDocumentation();
    const qccAvailable = await checkQccAndLog(globalSettings);
    try {
        await ensureClangd(globalSettings, qccAvailable);
    }
    catch (error) {
        if (!qccAvailable) {
            const message = `clangd error: ${error.message}`;
            connection.console.error(message);
            void connection.window.showErrorMessage(message);
        }
    }
});
/**
 * Configuration change handler
 */
connection.onDidChangeConfiguration(async (change) => {
    if (hasConfigurationCapability) {
        documentSettings.clear();
        await refreshGlobalSettings();
    }
    else {
        const rootPath = getWorkspaceRootPath();
        const base = applyProjectConfig(diagnostics_1.defaultSettings, rootPath);
        const merged = mergeSettings(base, (change.settings?.basilisk || {}));
        globalSettings = resolveQccIncludePaths(merged, rootPath);
    }
    await refreshBasiliskDocumentation();
    const qccAvailable = await checkQccAndLog(globalSettings);
    try {
        await ensureClangd(globalSettings, qccAvailable);
    }
    catch (error) {
        if (!qccAvailable) {
            const message = `clangd error: ${error.message}`;
            connection.console.error(message);
            void connection.window.showErrorMessage(message);
        }
    }
    // Revalidate all open documents
    documents.all().forEach((document) => {
        void validateTextDocument(document, 'open');
    });
});
connection.onDidChangeWatchedFiles(async () => {
    documentSettings.clear();
    await refreshGlobalSettings();
    const qccAvailable = await checkQccAndLog(globalSettings);
    try {
        await ensureClangd(globalSettings, qccAvailable);
    }
    catch (error) {
        if (!qccAvailable) {
            const message = `clangd error: ${error.message}`;
            connection.console.error(message);
            void connection.window.showErrorMessage(message);
        }
    }
    documents.all().forEach((document) => {
        void validateTextDocument(document, 'open');
    });
});
/**
 * Get document settings
 */
function getDocumentSettings(resource) {
    if (!hasConfigurationCapability) {
        return Promise.resolve(globalSettings);
    }
    // An editor can open a file before it exists. Re-read project settings
    // when the first save makes the path eligible for native tools.
    const root = toolPolicy.rootForDocument(resource, nativeRoots());
    const cached = documentSettings.get(resource);
    if (cached && cached.root === root) return cached.result;
    const result = connection.workspace.getConfiguration({
        scopeUri: resource,
        section: 'basilisk'
    }).then((config) => {
        const filePath = vscode_uri_1.URI.parse(resource).fsPath;
        const base = applyProjectConfig(diagnostics_1.defaultSettings,
            root && toolPolicy.allowsDocument(resource, nativeRoots()) ? path.dirname(filePath) : null);
        const merged = mergeSettings(base, config);
        return resolveQccIncludePaths(merged, getWorkspaceRootPath() || path.dirname(filePath));
    });
    documentSettings.set(resource, { root, result });
    return result;
}
/**
 * Document opened
 */
documents.onDidOpen(event => {
    symbolIndex.indexDocument(event.document);
    forwardDocument(event.document, 'open');
    void validateTextDocument(event.document, 'open');
});
/**
 * Document content changed
 */
documents.onDidChangeContent(change => {
    symbolIndex.indexDocument(change.document);
    forwardDocument(change.document, 'change');
    void validateTextDocument(change.document, 'change');
});
/**
 * Document closed
 */
documents.onDidClose(event => {
    documentSettings.delete(event.document.uri);
    for (const [id, context] of completionContexts) {
        if (context.uri === event.document.uri) completionContexts.delete(id);
    }
    symbolIndex.removeDocument(event.document.uri);
    localDiagnostics.delete(event.document.uri);
    pendingDiagnostics.delete(event.document.uri);
    clangdDiagnostics.delete(event.document.uri);
    clangdDiagnosticsGeneration.delete(event.document.uri);
    connection.sendDiagnostics({ uri: event.document.uri, diagnostics: [] });
    forwardDidClose(event.document);
});
/**
 * Document saved - run full diagnostics
 */
documents.onDidSave(async (event) => {
    forwardDocument(event.document, 'save');
    void validateTextDocument(event.document, 'save');
});
async function refreshWorkspace(generation) {
    const stopping = stopClangd();
    // Clear results from the previous workspace even for unchanged documents.
    for (const doc of documents.all()) {
        connection.sendDiagnostics({ uri: doc.uri, diagnostics: [] });
    }
    await stopping;
    if (generation !== workspaceGeneration) return;
    await refreshGlobalSettings();
    if (generation !== workspaceGeneration) return;
    for (const doc of documents.all()) void validateTextDocument(doc, 'open');
    const available = await checkQccAndLog(globalSettings);
    if (generation === workspaceGeneration) await ensureClangd(globalSettings, available);
}
async function validateTextDocument(document, trigger) {
    const generation = workspaceGeneration;
    if (trigger !== 'change') diagnosticsFor(document.uri).refresh(document.version);
    const settings = await getDocumentSettings(document.uri);
    if (generation !== workspaceGeneration || documents.get(document.uri) !== document) return;
    if (trigger === 'change' && !settings.diagnosticsOnType) {
        return;
    }
    if (trigger === 'save' && !settings.diagnosticsOnSave) {
        return;
    }
    // An edit with on-type checking off does not supersede a saved result.
    const request = {};
    pendingDiagnostics.set(document.uri, request);
    const diagnostics = await collectLocalDiagnostics(document, settings, trigger);
    if (generation !== workspaceGeneration || pendingDiagnostics.get(document.uri) !== request ||
        documents.get(document.uri) !== document) {
        return;
    }
    localDiagnostics.set(document.uri, diagnostics);
    publishDiagnostics(document.uri, settings);
}
function mergeStringArrays(primary, secondary) {
    if (!secondary || secondary.length === 0) {
        return primary;
    }
    const seen = new Set();
    const merged = [];
    for (const entry of [...primary, ...secondary]) {
        if (!entry || seen.has(entry)) {
            continue;
        }
        seen.add(entry);
        merged.push(entry);
    }
    return merged;
}
function nativeRoots() {
    // Respect all workspace folders, including changes sent by the client.
    return Array.from(new Set([
        ...(workspaceRootUri ? [workspaceRootUri] : []),
        ...(workspaceFolders || []).map(folder => folder.uri)
    ]));
}
function nativeToolsAllowed() {
    return toolPolicy.allowsWorkspace(nativeRoots());
}
function mergeSettings(base, partial = {}) {
    partial = partial || {};
    const flags = partial.qcc?.includePaths;
    const includePaths = Array.isArray(flags) ? flags.filter(x => typeof x === 'string') : [];
    return {
        ...base,
        enableDiagnostics: typeof partial.enableDiagnostics === 'boolean' ? partial.enableDiagnostics : base.enableDiagnostics,
        diagnosticsOnSave: typeof partial.diagnosticsOnSave === 'boolean' ? partial.diagnosticsOnSave : base.diagnosticsOnSave,
        diagnosticsOnType: typeof partial.diagnosticsOnType === 'boolean' ? partial.diagnosticsOnType : base.diagnosticsOnType,
        maxNumberOfProblems: Number.isSafeInteger(partial.maxNumberOfProblems) && partial.maxNumberOfProblems >= 0
            ? partial.maxNumberOfProblems : base.maxNumberOfProblems,
        qccPath: toolPolicy.qccPath,
        basiliskPath: toolPolicy.installedBasilisk || '',
        qcc: { includePaths: mergeStringArrays(base.qcc.includePaths, includePaths) },
        clangd: {
            ...base.clangd,
            path: toolPolicy.clangdPath,
            enabled: typeof partial.clangd?.enabled === 'boolean' ? partial.clangd.enabled : base.clangd.enabled,
            mode: ['proxy', 'augment', 'disabled'].includes(partial.clangd?.mode)
                ? partial.clangd.mode : base.clangd.mode,
            diagnosticsMode: ['none', 'filtered', 'full'].includes(partial.clangd?.diagnosticsMode)
                ? partial.clangd.diagnosticsMode : base.clangd.diagnosticsMode,
        },
    };
}
function applyProjectConfig(base, startDir) {
    if (!startDir || !nativeToolsAllowed()) {
        return mergeSettings(base);
    }
    const root = toolPolicy.rootForPath(startDir, nativeRoots());
    if (!root) return mergeSettings(base);
    const result = (0, projectConfig_1.loadProjectConfig)(startDir, '.comphy-basilisk', root);
    if (result.error && result.path && !projectConfigWarnings.has(result.path)) {
        projectConfigWarnings.add(result.path);
        connection.console.warn(`Failed to parse ${result.path}: ${result.error}`);
    }
    if (!result.config) {
        return mergeSettings(base);
    }
    return mergeSettings(base, { qcc: { includePaths: result.config.qcc?.includePaths } });
}
function resolveQccIncludePaths(settings, baseDir) {
    const includePaths = settings.qcc?.includePaths ?? [];
    if (includePaths.length === 0) {
        return settings;
    }
    const resolved = includePaths.map((entry) => (0, clangdConfig_1.resolvePathSetting)(entry, baseDir));
    return {
        ...settings,
        qcc: {
            ...settings.qcc,
            includePaths: resolved
        }
    };
}
async function refreshGlobalSettings() {
    if (!hasConfigurationCapability) {
        globalSettings = mergeSettings(diagnostics_1.defaultSettings);
        return;
    }
    try {
        const config = await connection.workspace.getConfiguration({ section: 'basilisk' });
        const rootPath = getWorkspaceRootPath();
        const base = applyProjectConfig(diagnostics_1.defaultSettings, rootPath);
        const merged = mergeSettings(base, config);
        globalSettings = resolveQccIncludePaths(merged, rootPath);
    }
    catch {
        const rootPath = getWorkspaceRootPath();
        const base = applyProjectConfig(diagnostics_1.defaultSettings, rootPath);
        globalSettings = resolveQccIncludePaths(base, rootPath);
    }
}
async function refreshBasiliskDocumentation() {
    // Only scan a user-selected installation, not a path from LSP or the project.
    const docRoots = toolPolicy.installedBasilisk ? [toolPolicy.installedBasilisk] : [];
    try {
        await (0, basiliskDocs_1.ensureBasiliskDocs)([...docRoots]);
    }
    catch (error) {
        const message = `Basilisk docs indexing failed: ${error.message}`;
        connection.console.warn(message);
    }
}
async function checkQccAndLog(settings) {
    if (!nativeToolsAllowed() || !toolPolicy.qccPath) return false;
    settings = mergeSettings(settings);
    const resolvedQccPath = (0, diagnostics_1.resolveQccPath)(settings);
    const qccAvailable = resolvedQccPath ? await (0, diagnostics_1.checkQccAvailable)(resolvedQccPath) : false;
    if (!settings.enableDiagnostics) {
        return qccAvailable;
    }
    if (!qccAvailable) {
        connection.console.warn(`qcc compiler not found at '${settings.qccPath}'. ` +
            'Diagnostics will be limited. Set BASILISK_QCC_PATH in the Zed process environment.');
    }
    else {
        const label = resolvedQccPath || settings.qccPath;
        connection.console.log(`Basilisk LSP server initialized with qcc support (${label})`);
    }
    return qccAvailable;
}
function getWorkspaceRootPath() {
    if (workspaceRootUri) {
        return vscode_uri_1.URI.parse(workspaceRootUri).fsPath;
    }
    if (workspaceFolders && workspaceFolders.length > 0) {
        return vscode_uri_1.URI.parse(workspaceFolders[0].uri).fsPath;
    }
    return null;
}
function buildClangdConfigKey(settings, args, compileCommandsDir) {
    return JSON.stringify({
        path: settings.clangd.path,
        args,
        compileCommandsDir,
        fallbackFlags: settings.clangd.fallbackFlags
    });
}
async function ensureClangd(settings, qccAvailable) {
    const request = ++clangdRequest;
    const generation = workspaceGeneration;
    if (!nativeToolsAllowed() || !toolPolicy.clangdPath) {
        await stopClangd();
        return;
    }
    settings = mergeSettings(settings);
    const clangdSettings = settings.clangd;
    const clangdPath = resolveExecutableOnPath(clangdSettings.path);
    const mode = clangdSettings.mode;
    const shouldEnable = clangdPath && clangdSettings.enabled &&
        (mode === 'augment' || (mode === 'proxy' && !qccAvailable));
    if (!shouldEnable) {
        await stopClangd();
        return;
    }
    if (!initializeParams) {
        return;
    }
    const rootPath = getWorkspaceRootPath();
    const basiliskRoot = (0, clangdConfig_1.resolveBasiliskRoot)(settings, rootPath);
    const compileCommandsDir = (0, clangdConfig_1.resolvePathSetting)(clangdSettings.compileCommandsDir, rootPath) ||
        (basiliskRoot ? basiliskRoot : '');
    const args = ['--enable-config=false'];
    if (compileCommandsDir) {
        args.push(`--compile-commands-dir=${compileCommandsDir}`);
    }
    const derivedFallbackFlags = (0, clangdConfig_1.deriveBasiliskFallbackFlags)(basiliskRoot);
    const fallbackFlags = (0, clangdConfig_1.mergeFlags)(clangdSettings.fallbackFlags, derivedFallbackFlags);
    const nextKey = buildClangdConfigKey({
        ...settings,
        clangd: {
            ...settings.clangd,
            fallbackFlags
        }
    }, args, compileCommandsDir);
    if (clangdClient && clangdConfigKey === nextKey && clangdClient.isReady()) {
        return;
    }
    await stopClangd();
    if (request !== clangdRequest || generation !== workspaceGeneration || !nativeToolsAllowed()) return;
    const client = new clangdClient_1.ClangdClient({
        path: clangdPath,
        args,
        rootUri: workspaceRootUri,
        workspaceFolders,
        fallbackFlags
    }, connection.console);
    clangdClient = client;
    client.onDiagnostics((reportedUri, diagnostics, version) => {
        const doc = openDocument(documents, reportedUri);
        if (!doc || client !== clangdClient || !clangdDocuments.has(doc.uri)) return;
        const uri = doc.uri;
        const revision = doc.version;
        if (!toolPolicy.allowsDocument(uri, nativeRoots())) return;
        if (Number.isInteger(version) && version !== revision) return;
        const normalized = diagnostics.map((diagnostic) => ({
            ...diagnostic,
            source: diagnostic.source || 'clangd'
        }));
        const generation = {};
        clangdDiagnosticsGeneration.set(uri, generation);
        void (async () => {
            const settings = await getDocumentSettings(uri);
            if (client !== clangdClient || documents.get(uri) !== doc || doc.version !== revision ||
                !toolPolicy.allowsDocument(uri, nativeRoots()) ||
                clangdDiagnosticsGeneration.get(uri) !== generation) {
                return;
            }
            let nextDiagnostics = [];
            if (settings.clangd.diagnosticsMode === 'none') {
                nextDiagnostics = [];
            }
            else if (settings.clangd.diagnosticsMode === 'filtered') {
                nextDiagnostics = (0, basiliskDetect_1.filterClangdDiagnostics)(normalized, doc.getText());
            }
            else {
                nextDiagnostics = normalized;
            }
            if (diagnosticsFor(uri).receive(revision, nextDiagnostics, settings, Number.isInteger(version))) {
                publishDiagnostics(uri, settings);
            }
        })();
    });
    client.onLog((message) => {
        connection.console.log(message.trim());
    });
    try {
        await client.start(initializeParams);
        if (client !== clangdClient) return;
        if (!client.isReady()) throw new Error('clangd failed to initialize');
        if (!nativeToolsAllowed()) return stopClangd();
        clangdConfigKey = nextKey;
        for (const doc of documents.all()) {
            diagnosticsFor(doc.uri).refresh(doc.version);
            forwardDocument(doc, 'open');
        }
    }
    catch (error) {
        if (client !== clangdClient) return;
        await stopClangd();
        throw error;
    }
}
async function stopClangd() {
    const client = clangdClient;
    clangdClient = null;
    clangdDocuments.clear();
    completionContexts.clear();
    clangdConfigKey = null;
    clangdDiagnostics.clear();
    clangdDiagnosticsGeneration.clear();
    if (client) await client.stop();
}
function shouldProxyToClangd(settings, uri = null) {
    const mode = settings.clangd.mode;
    return (nativeToolsAllowed() && (!uri || (clangdDocuments.has(uri) && toolPolicy.allowsDocument(uri, nativeRoots()))) &&
        settings.clangd.enabled &&
        (mode === 'proxy' || mode === 'augment') &&
        clangdClient !== null &&
        clangdClient.isReady());
}
async function collectLocalDiagnostics(document, settings, trigger) {
    const diagnostics = [];
    const runOnType = settings.diagnosticsOnType;
    const runOnSave = settings.diagnosticsOnSave;
    const runQuick = trigger === 'open' ||
        (trigger === 'change' && runOnType) ||
        (trigger === 'save' && runOnSave);
    if (runQuick) {
        diagnostics.push(...(0, diagnostics_1.quickValidate)(document.getText()));
    }
    const workspaceRoot = toolPolicy.rootForDocument(document.uri, nativeRoots());
    const runQcc = Boolean(toolPolicy.qccPath) && workspaceRoot &&
        settings.enableDiagnostics &&
        ((trigger === 'change' && runOnType) ||
            (trigger === 'save' && runOnSave) ||
            (trigger === 'open' && runOnSave));
    if (runQcc) {
        try {
            const compilerDiagnostics = await (0, diagnostics_1.runDiagnostics)(document.uri, document.getText(), { ...mergeSettings(settings), workspaceRoot }, connection.console);
            diagnostics.push(...compilerDiagnostics);
        }
        catch (error) {
            const message = error?.message || String(error);
            connection.console.warn(`qcc diagnostics failed: ${message}`);
        }
    }
    return diagnostics;
}
function diagnosticsFor(uri) {
    if (!clangdDiagnostics.has(uri)) clangdDiagnostics.set(uri, new DiagnosticCache());
    return clangdDiagnostics.get(uri);
}
function publishDiagnostics(uri, settings) {
    const clangd = clangdClient?.isReady() ? (clangdDiagnostics.get(uri)?.visible ?? []) : [];
    const local = localDiagnostics.get(uri) || [];
    const merged = dedupeDiagnostics([...clangd, ...local]);
    const limited = merged.slice(0, settings.maxNumberOfProblems);
    connection.sendDiagnostics({ uri, diagnostics: limited });
}
function dedupeDiagnostics(diagnostics) {
    const seen = new Set();
    const result = [];
    for (const diagnostic of diagnostics) {
        const key = [
            diagnostic.range.start.line,
            diagnostic.range.start.character,
            diagnostic.range.end.line,
            diagnostic.range.end.character,
            diagnostic.severity ?? '',
            diagnostic.message,
            diagnostic.source ?? ''
        ].join(':');
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        result.push(diagnostic);
    }
    return result;
}
// A buffer may become eligible only after a save. The first notification
// for each URI on this client must contain its current full contents.
function forwardDocument(document, trigger) {
    if (!clangdClient?.isReady()) return;
    const { uri, languageId, version } = document;
    if (!toolPolicy.allowsDocument(uri, nativeRoots())) {
        forwardDidClose(document);
        return;
    }
    if (!clangdDocuments.has(uri)) {
        clangdClient.notify('textDocument/didOpen', {
            textDocument: { uri, languageId, version, text: document.getText() }
        });
    } else if (trigger === 'save') {
        clangdClient.notify('textDocument/didSave', { textDocument: { uri } });
    } else if (clangdDocuments.get(uri) !== version) {
        clangdClient.notify('textDocument/didChange', {
            textDocument: { uri, version },
            contentChanges: [{ text: document.getText() }]
        });
    }
    clangdDocuments.set(uri, version);
}
function forwardDidClose(document) {
    const { uri } = document;
    if (!clangdDocuments.delete(uri)) return;
    clangdDiagnostics.delete(uri);
    clangdDiagnosticsGeneration.delete(uri);
    if (clangdClient?.isReady()) {
        clangdClient.notify('textDocument/didClose', { textDocument: { uri } });
    }
}
function getBasiliskCompletionItems(document, params) {
    if (!completionItems) {
        completionItems = (0, basiliskLanguage_1.createCompletionItems)();
    }
    if (!document) {
        return completionItems;
    }
    const text = document.getText();
    const offset = document.offsetAt(params.position);
    const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
    const lineText = text.slice(lineStart, offset);
    if (/#include\s*["<]/.test(lineText)) {
        return completionItems.filter(item => item.label.endsWith('.h') || item.label.includes('/'));
    }
    if (/\w+\.$/.test(lineText)) {
        return [
            { label: 'x', kind: 5, detail: 'X component' },
            { label: 'y', kind: 5, detail: 'Y component' },
            { label: 'z', kind: 5, detail: 'Z component (3D)' }
        ];
    }
    return completionItems;
}
function normalizeCompletionResult(result) {
    if (!result) {
        return { isIncomplete: false, items: [] };
    }
    if (Array.isArray(result)) {
        return { isIncomplete: false, items: result };
    }
    return result;
}
function mergeCompletionResults(clangdResult, basiliskItems, uri) {
    const clangdList = normalizeCompletionResult(clangdResult);
    const taggedClangd = clangdList.items.map(item => {
        if (!clangdClient.supportsCompletionResolve) return item;
        const id = ++nextCompletionId;
        // Keep the origin and the original opaque clangd data server-side.
        completionContexts.set(id, { uri, item });
        if (completionContexts.size > 2048) completionContexts.delete(completionContexts.keys().next().value);
        return { ...item, data: { _basiliskCompletion: id } };
    });
    const seen = new Set();
    const merged = [];
    const pushItem = (item) => {
        const key = item.label;
        if (seen.has(key)) {
            return;
        }
        seen.add(key);
        merged.push(item);
    };
    taggedClangd.forEach(pushItem);
    basiliskItems.forEach(pushItem);
    return {
        isIncomplete: clangdList.isIncomplete ?? false,
        items: merged
    };
}
function buildBasiliskHover(document, params) {
    const symbolInfo = (0, symbols_1.findSymbolAtPosition)(document, params.position);
    if (!symbolInfo) {
        return null;
    }
    const { word } = symbolInfo;
    const doc = (0, basiliskLanguage_1.getHoverDocumentation)(word) ?? (0, basiliskDocs_1.getBasiliskDoc)(word)?.markdown;
    if (doc) {
        return {
            contents: {
                kind: 'markdown',
                value: doc
            }
        };
    }
    if ((0, basiliskLanguage_1.isBasiliskKeyword)(word)) {
        const category = (0, basiliskLanguage_1.getKeywordCategory)(word);
        return {
            contents: {
                kind: 'markdown',
                value: `**${word}** (Basilisk ${category})`
            }
        };
    }
    const symbol = symbolIndex.findDefinition(word);
    if (symbol) {
        const sections = [];
        if (symbol.documentation) {
            sections.push(symbol.documentation.trim());
        }
        if (symbol.detail) {
            sections.push(`\`\`\`c\n${symbol.detail}\n\`\`\``);
        }
        if (sections.length === 0) {
            sections.push(`**${symbol.name}**`);
        }
        return {
            contents: {
                kind: 'markdown',
                value: sections.join('\n\n')
            }
        };
    }
    return null;
}
function mergeHovers(primary, secondary) {
    if (!primary && !secondary) {
        return null;
    }
    if (primary && !secondary) {
        return primary;
    }
    if (!primary && secondary) {
        return secondary;
    }
    const primaryContents = primary?.contents;
    const secondaryContents = secondary?.contents;
    const combined = {
        contents: []
    };
    const pushContent = (content) => {
        if (!content) {
            return;
        }
        if (Array.isArray(content)) {
            combined.contents.push(...content);
            return;
        }
        combined.contents.push(content);
    };
    pushContent(primaryContents);
    if (secondaryContents) {
        const separator = { kind: node_1.MarkupKind.Markdown, value: '\n---\n' };
        pushContent(separator);
        pushContent(secondaryContents);
    }
    if (primary?.range) {
        combined.range = primary.range;
    }
    return combined;
}
/**
 * Completion handler
 */
connection.onCompletion(async (params) => {
    const document = documents.get(params.textDocument.uri);
    const basiliskItems = getBasiliskCompletionItems(document, params);
    const settings = await getDocumentSettings(params.textDocument.uri);
    if (!shouldProxyToClangd(settings, params.textDocument.uri)) {
        return basiliskItems;
    }
    try {
        const client = clangdClient;
        const uri = params.textDocument.uri;
        const clangdResult = await client.request('textDocument/completion', params);
        if (client !== clangdClient || !shouldProxyToClangd(settings, uri)) return basiliskItems;
        return mergeCompletionResults(clangdResult, basiliskItems, uri);
    }
    catch {
        return basiliskItems;
    }
});
/**
 * Completion item resolution
 */
connection.onCompletionResolve(async (item) => {
    let resolved = item;
    const context = completionContexts.get(item.data?._basiliskCompletion);
    const client = clangdClient;
    if (context && client?.isReady() && documents.get(context.uri) &&
        toolPolicy.allowsDocument(context.uri, nativeRoots())) {
        try {
            const clangdResolved = await client.request('completionItem/resolve', context.item);
            if (clangdResolved && client === clangdClient && toolPolicy.allowsDocument(context.uri, nativeRoots())) {
                resolved = clangdResolved;
            }
        }
        catch {
            // Fall back to existing item.
        }
    }
    const doc = (0, basiliskLanguage_1.getHoverDocumentation)(resolved.label) ?? (0, basiliskDocs_1.getBasiliskDoc)(resolved.label)?.markdown;
    if (doc && !resolved.documentation) {
        resolved.documentation = {
            kind: 'markdown',
            value: doc
        };
    }
    return resolved;
});
/**
 * Hover handler
 */
connection.onHover(async (params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) {
        return null;
    }
    const settings = await getDocumentSettings(params.textDocument.uri);
    const basiliskHover = buildBasiliskHover(document, params);
    let clangdHover = null;
    if (shouldProxyToClangd(settings, params.textDocument.uri)) {
        try {
            const result = await clangdClient?.request('textDocument/hover', params);
            clangdHover = result || null;
        }
        catch {
            clangdHover = null;
        }
    }
    return mergeHovers(clangdHover, basiliskHover);
});
/**
 * Go to definition handler
 */
connection.onDefinition(async (params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) {
        return null;
    }
    const settings = await getDocumentSettings(params.textDocument.uri);
    if (shouldProxyToClangd(settings, params.textDocument.uri)) {
        try {
            const result = await clangdClient?.request('textDocument/definition', params);
            if (Array.isArray(result) ? result.length > 0 : result) {
                return result;
            }
        }
        catch {
            // Fall back to Basilisk symbols.
        }
    }
    const symbolInfo = (0, symbols_1.findSymbolAtPosition)(document, params.position);
    if (!symbolInfo) {
        return null;
    }
    const { word } = symbolInfo;
    // Find in symbol index
    const symbol = symbolIndex.findDefinition(word);
    if (symbol) {
        return symbol.location;
    }
    // TODO: Search Basilisk headers for builtin definitions
    return null;
});
/**
 * Find references handler
 */
connection.onReferences(async (params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) {
        return [];
    }
    const settings = await getDocumentSettings(params.textDocument.uri);
    if (shouldProxyToClangd(settings, params.textDocument.uri)) {
        try {
            const result = await clangdClient?.request('textDocument/references', params);
            if (Array.isArray(result) && result.length > 0) {
                return result;
            }
        }
        catch {
            // Fall back to Basilisk references.
        }
    }
    const symbolInfo = (0, symbols_1.findSymbolAtPosition)(document, params.position);
    if (!symbolInfo) {
        return [];
    }
    const { word } = symbolInfo;
    const references = (0, symbols_1.findReferences)(document, word);
    return references.map(range => ({
        uri: params.textDocument.uri,
        range
    }));
});
/**
 * Document symbols handler
 */
connection.onDocumentSymbol(async (params) => {
    const settings = await getDocumentSettings(params.textDocument.uri);
    if (shouldProxyToClangd(settings, params.textDocument.uri)) {
        try {
            const result = await clangdClient?.request('textDocument/documentSymbol', params);
            if (Array.isArray(result) && result.length > 0) {
                return result;
            }
        }
        catch {
            // Fall back to Basilisk symbols.
        }
    }
    return symbolIndex.getDocumentSymbols(params.textDocument.uri);
});
/**
 * Workspace symbols handler
 */
connection.onWorkspaceSymbol(async (params) => {
    const settings = globalSettings;
    if (shouldProxyToClangd(settings)) {
        try {
            const result = await clangdClient?.request('workspace/symbol', params);
            if (Array.isArray(result) && result.length > 0) {
                return result;
            }
        }
        catch {
            // Fall back to Basilisk symbols.
        }
    }
    const symbols = symbolIndex.findSymbols(params.query);
    return symbols.map(s => ({
        name: s.name,
        kind: s.kind,
        location: s.location,
        containerName: s.containerName
    }));
});
/**
 * Semantic tokens handler
 */
connection.languages.semanticTokens.on((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) {
        return { data: [] };
    }
    const builder = new node_1.SemanticTokensBuilder();
    const text = document.getText();
    const lines = text.split('\n');
    for (let lineNum = 0; lineNum < lines.length; lineNum++) {
        const line = lines[lineNum];
        // Skip empty lines
        if (!line.trim()) {
            continue;
        }
        // Find tokens in line
        let match;
        // Match keywords
        const keywordRegex = /\b(foreach|foreach_face|foreach_vertex|foreach_boundary|foreach_dimension|foreach_neighbor|foreach_level|foreach_leaf|foreach_cell|foreach_child|foreach_block|event|reduction)\b/g;
        while ((match = keywordRegex.exec(line)) !== null) {
            builder.push(lineNum, match.index, match[0].length, 0, 0); // keyword
        }
        // Match types
        const typeRegex = /\b(scalar|vector|tensor|face|vertex|coord|point|symmetric)\b/g;
        while ((match = typeRegex.exec(line)) !== null) {
            builder.push(lineNum, match.index, match[0].length, 1, 0); // type
        }
        // Match functions (basic heuristic: word followed by opening paren)
        const funcRegex = /\b([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g;
        while ((match = funcRegex.exec(line)) !== null) {
            const funcName = match[1];
            if (basiliskLanguage_1.BUILTIN_FUNCTIONS.includes(funcName)) {
                builder.push(lineNum, match.index, funcName.length, 2, 0); // function
            }
        }
        // Match constants
        const constantRegex = /\b(PI|M_PI|HUGE|nodata|true|false|NULL|N|L0|X0|Y0|Z0|DT|TOLERANCE)\b/g;
        while ((match = constantRegex.exec(line)) !== null) {
            builder.push(lineNum, match.index, match[0].length, 3, 2); // variable + readonly
        }
        // Match loop variables (when inside foreach)
        const loopVarRegex = /\b(Delta|level|depth|point|child|neighbor|left|right|top|bottom|front|back)\b/g;
        while ((match = loopVarRegex.exec(line)) !== null) {
            builder.push(lineNum, match.index, match[0].length, 4, 0); // parameter
        }
        // Match MPI keywords
        const mpiRegex = /\b(MPI_\w+|mpi_\w+|pid|npe)\b/g;
        while ((match = mpiRegex.exec(line)) !== null) {
            builder.push(lineNum, match.index, match[0].length, 11, 0); // namespace
        }
        // Match preprocessor
        const preRegex = /^\s*(#\w+)/;
        match = preRegex.exec(line);
        if (match) {
            builder.push(lineNum, match.index + line.indexOf(match[1]), match[1].length, 10, 0); // macro
        }
    }
    return builder.build();
});
// Start listening
documents.listen(connection);
connection.listen();
connection.console.log('Basilisk C Language Server started');
//# sourceMappingURL=server.js.map
