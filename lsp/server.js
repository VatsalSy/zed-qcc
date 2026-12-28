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
const { createPolicy, filePath: localFilePath, openDocument, DiagnosticCache } = require("./local-policy");
const toolPolicy = createPolicy(process.env);
// Create connection and document manager
const connection = (0, node_1.createConnection)(node_1.ProposedFeatures.all);
const documents = new node_1.TextDocuments(vscode_languageserver_textdocument_1.TextDocument);
// Symbol index for workspace navigation
const symbolIndex = new symbols_1.SymbolIndex();
// Settings
let globalSettings = diagnostics_1.defaultSettings;
// Keep the raw client preferences separate from paths resolved for a specific root.
let clientSettings = {};
let globalSettingsReady = Promise.resolve();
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
let clangdRoots = new Map();
const clangdDocuments = new Map();
let clangdGeneration = -1;
const deferredSaves = new Map();
const projectAccess = new Map();
let clangdConfigKey = null;
const clangdDiagnostics = new Map();
const localDiagnostics = new Map();
const pendingDiagnostics = new Map();
let nextValidation = 0;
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
            const generation = invalidateSettings();
            localDiagnostics.clear();
            void refreshWorkspace(generation).catch(error => {
                connection.console.error(`Failed to refresh language tools: ${error.message}`);
            });
        });
    }

    if (hasConfigurationCapability) {
        connection.client.register(node_1.DidChangeConfigurationNotification.type, undefined);
    }
    await refreshTools(invalidateSettings(), true, false);
});

function invalidateSettings() {
    documentSettings.clear();
    projectAccess.clear();
    pendingDiagnostics.clear();
    completionContexts.clear();
    const generation = ++workspaceGeneration;
    globalSettingsReady = refreshGlobalSettings(generation);
    return generation;
}

// A client without workspace/configuration pushes settings instead. File and
// folder notifications refresh paths, but do not replace those preferences.
connection.onDidChangeConfiguration(async (change) => {
    if (!hasConfigurationCapability) {
        clientSettings = change.settings?.basilisk ?? {};
    }
    await refreshTools(invalidateSettings(), true);
});
connection.onDidChangeWatchedFiles(async () => {
    await refreshTools(invalidateSettings(), false);
});

async function refreshTools(generation, reloadDocs, revalidate = true) {
    // Installation docs do not depend on the workspace settings generation.
    if (reloadDocs) void refreshBasiliskDocumentation();
    await globalSettingsReady;
    if (generation !== workspaceGeneration) return;
    const qccAvailable = await checkQccAndLog(globalSettings);
    if (generation !== workspaceGeneration) return;
    try {
        await ensureClangd(globalSettings, qccAvailable);
    }
    catch (error) {
        if (!qccAvailable && generation === workspaceGeneration) {
            const message = `clangd error: ${error.message}`;
            connection.console.error(message);
            void connection.window.showErrorMessage(message);
        }
    }
    if (!revalidate || generation !== workspaceGeneration) return;
    for (const document of documents.all()) void validateTextDocument(document, 'open');
}
/**
 * Get document settings
 */
function getDocumentSettings(resource, onSave = false) {
    // Resolve project and client paths per document even when settings
    // arrive by notification. A different folder can have different headers.
    // An editor can open a file before it exists. Re-read project settings
    // when the first save makes the path eligible for native tools.
    const currentRoot = toolPolicy.rootForDocument(resource, nativeRoots());
    const cached = documentSettings.get(resource);
    // A pending URI lookup binds its project at reply time. Share it
    // across restoration, except when an explicit save needs a fresh scope.
    const restoring = !onSave && currentRoot && cached?.root === null && !cached.settings;
    if (cached && !(onSave && cached.failed) && (cached.root === currentRoot || restoring)) {
        return cached.result;
    }
    // A document may open before the global preferences arrive. Request
    // both concurrently, then apply only explicit document overrides.
    const scoped = hasConfigurationCapability
        ? connection.workspace.getConfiguration({ scopeUri: resource, section: 'basilisk' }) : null;
    const entry = { root: currentRoot, failed: false };
    entry.result = Promise.all([globalSettingsReady, scoped]).then(([, config]) => {
        if (documentSettings.get(resource) !== entry) return null;
        // The RPC is scoped to a URI. Bind project settings to the folder
        // that actually contains the file when the reply arrives.
        const root = toolPolicy.rootForDocument(resource, nativeRoots());
        entry.root = root;
        const filePath = vscode_uri_1.URI.parse(resource).fsPath;
        const project = applyProjectConfig(diagnostics_1.defaultSettings, root ? path.dirname(filePath) : null);
        // Project headers take precedence. An explicit scoped include list
        // replaces the global list, including when the scoped list is empty.
        const inherited = Array.isArray(config?.qcc?.includePaths)
            ? { ...clientSettings, qcc: {} } : clientSettings;
        const merged = mergeSettings(mergeSettings(project, inherited), config);
        if (!project.clangd.enabled) merged.clangd.enabled = false;
        entry.settings = resolveQccIncludePaths(merged, root || getWorkspaceRootPath() || path.dirname(filePath));
        return entry.settings;
    }, () => {
        if (documentSettings.get(resource) !== entry) return null;
        // Keep lightweight diagnostics on failure. An explicit save or
        // settings refresh can retry once without a background retry loop.
        entry.root = toolPolicy.rootForDocument(resource, nativeRoots());
        entry.failed = true;
        entry.settings = mergeSettings(globalSettings, { enableDiagnostics: false, clangd: { enabled: false } });
        return entry.settings;
    });
    documentSettings.set(resource, entry);
    return entry.result;
}
// An editor can replace or restore a file without changing its text version.
function currentSettings(uri, request) {
    const entry = documentSettings.get(uri);
    return entry?.result === request && entry.root === toolPolicy.rootForDocument(uri, nativeRoots());
}

// Opening, saving and native reports can all wait on the same obsolete
// settings. Share one fresh lookup if the document is still relevant.
async function diagnosticSettings(uri, relevant, onSave = false) {
    let request = getDocumentSettings(uri, onSave);
    let settings = await request;
    if (relevant() && !currentSettings(uri, request)) {
        request = getDocumentSettings(uri);
        settings = await request;
    }
    // A save can supersede the replacement even with save checks off.
    // Join its existing response once. Do not issue another request.
    if (!settings && relevant()) {
        const active = documentSettings.get(uri);
        if (active && active.result !== request) {
            request = active.result;
            settings = await request;
        }
    }
    return { request, settings };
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
    projectAccess.delete(event.document.uri);
    for (const [id, context] of completionContexts) {
        if (context.uri === event.document.uri) completionContexts.delete(id);
    }
    symbolIndex.removeDocument(event.document.uri);
    localDiagnostics.delete(event.document.uri);
    pendingDiagnostics.delete(event.document.uri);
    clangdDiagnostics.delete(event.document.uri);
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
    await globalSettingsReady;
    if (generation !== workspaceGeneration) return;
    for (const doc of documents.all()) void validateTextDocument(doc, 'open');
    const available = await checkQccAndLog(globalSettings);
    if (generation === workspaceGeneration) await ensureClangd(globalSettings, available);
}
async function validateTextDocument(document, trigger) {
    const generation = workspaceGeneration;
    const { uri, version } = document;
    // TextDocuments updates the same object in place. A delayed save must
    // validate the saved contents, not the next edit.
    const text = document.getText();
    const order = ++nextValidation;
    const stillOpen = () => generation === workspaceGeneration && documents.get(uri) === document;
    if (trigger !== 'change') diagnosticsFor(uri).refresh(version);
    const { request, settings } = await diagnosticSettings(uri, stillOpen, trigger === 'save');
    if (!settings || !stillOpen() || !currentSettings(uri, request) ||
        (pendingDiagnostics.get(uri) ?? 0) > order) return;
    const checkedRoot = documentSettings.get(uri).root;
    if (trigger === 'change' && (!settings.diagnosticsOnType || version !== document.version)) return;
    if (trigger === 'save' && !settings.diagnosticsOnSave) return;
    // Only eligible checks can supersede a saved result.
    pendingDiagnostics.set(uri, order);
    const diagnostics = await collectLocalDiagnostics(uri, text, settings, trigger);
    // The compiler read the captured buffer, even if its file has since
    // vanished. Keep that result until a newer eligible check takes over.
    if (!stillOpen() || pendingDiagnostics.get(uri) !== order) return;
    localDiagnostics.set(uri, diagnostics);
    const latest = documentSettings.get(uri);
    if (latest?.settings && currentSettings(uri, latest.result)) {
        publishDiagnostics(uri, latest.settings);
    } else {
        // A hover during removal can leave a missing-path lookup cached or
        // pending. Keep the checked view only in its original project.
        const restored = checkedRoot !== null && checkedRoot === toolPolicy.rootForDocument(uri, nativeRoots());
        publishDiagnostics(uri, settings, restored);
    }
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
            diagnosticsMode: ['none', 'filtered', 'all', 'full'].includes(partial.clangd?.diagnosticsMode)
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
    if (!result.config) {
        if (!result.path) return mergeSettings(base);
        // Do not turn an opt-out into a launch during a partial write.
        if (!projectConfigWarnings.has(result.path)) {
            projectConfigWarnings.add(result.path);
            connection.console.warn(`Cannot load ${result.path}: ${result.error || 'empty file'}. Disabling clangd.`);
        }
        return mergeSettings(base, { clangd: { enabled: false } });
    }
    // Projects can opt out and select a diagnostic view. They never choose
    // a binary, enable native access, or supply invocation flags.
    const clangd = result.config.clangd;
    const disabled = clangd?.enabled === false || clangd?.mode === 'disabled';
    return mergeSettings(base, {
        qcc: { includePaths: result.config.qcc?.includePaths },
        clangd: {
            enabled: disabled ? false : undefined,
            diagnosticsMode: clangd?.diagnosticsMode
        }
    });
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
async function refreshGlobalSettings(generation) {
    if (hasConfigurationCapability) {
        try {
            const config = await connection.workspace.getConfiguration({ section: 'basilisk' });
            if (generation !== workspaceGeneration) return;
            clientSettings = config ?? {};
        }
        catch {
            if (generation !== workspaceGeneration) return;
            // A failed refresh does not grant permission to re-enable tools.
        }
    }
    // Shared process defaults come from the client. Project preferences
    // belong to the corresponding folder, independently of folder order.
    globalSettings = mergeSettings(diagnostics_1.defaultSettings, clientSettings);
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
function selectedClangdRoots() {
    const roots = nativeRoots();
    const selected = new Map();
    const approved = toolPolicy.approvedRoots(roots);
    if (!approved) return selected;
    for (const [index, uri] of roots.entries()) {
        const root = approved[index];
        const project = applyProjectConfig(diagnostics_1.defaultSettings, root);
        // Client-wide enablement cannot override a folder's opt-out.
        if (project.clangd.enabled) selected.set(uri, root);
    }
    return selected;
}

function sameLocation(left, right) {
    return left && right && left.target === right.target && left.directory === right.directory &&
        left.root === right.root && left.targetRoot === right.targetRoot;
}

// Directory links follow the physical project. For a file link, both
// physical projects must be selected and each directory must allow forwarding.
function clangdLocation(uri) {
    const location = toolPolicy.documentLocation(uri, nativeRoots());
    if (!location) return null;
    const selected = new Set(clangdRoots.values());
    if (!selected.has(location.root) || !selected.has(location.targetRoot)) return null;
    const cached = projectAccess.get(uri);
    if (sameLocation(cached?.location, location)) return cached.enabled ? location : null;
    const dirs = new Set([location.directory, path.dirname(location.target)]);
    const enabled = Array.from(dirs).every(dir =>
        applyProjectConfig(diagnostics_1.defaultSettings, dir).clangd.enabled);
    projectAccess.set(uri, { location, enabled });
    return enabled ? location : null;
}

function syncedWithClangd(doc) {
    const sent = clangdDocuments.get(doc.uri);
    return sent && sent.version === doc.version && sameLocation(sent.location, clangdLocation(doc.uri));
}

function buildClangdConfigKey(settings, args, compileCommandsDir, roots) {
    return JSON.stringify({
        roots: Array.from(roots),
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
    const roots = selectedClangdRoots();
    if (!roots.size) {
        await stopClangd();
        return;
    }
    const [rootUri, rootPath] = roots.entries().next().value;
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
    }, args, compileCommandsDir, roots);
    if (clangdClient && clangdConfigKey === nextKey && clangdClient.isReady()) {
        clangdGeneration = generation;
        // The file can disappear or return without an editor notification.
        // Reconcile membership, keeping already-sent versions untouched.
        for (const doc of documents.all()) forwardDocument(doc, 'refresh');
        return;
    }
    await stopClangd();
    if (request !== clangdRequest || generation !== workspaceGeneration || !nativeToolsAllowed()) return;
    const client = new clangdClient_1.ClangdClient({
        path: clangdPath,
        args,
        rootUri,
        workspaceFolders: workspaceFolders?.filter(folder => roots.has(folder.uri)),
        fallbackFlags
    }, connection.console);
    clangdClient = client;
    clangdRoots = roots;
    client.onDiagnostics((reportedUri, diagnostics, version) => {
        const doc = openDocument(documents, reportedUri);
        // A refresh can suspend forwarding while the editor keeps changing.
        // An unversioned report cannot describe text we have not sent.
        if (!doc || client !== clangdClient || !syncedWithClangd(doc)) return;
        const uri = doc.uri;
        const revision = doc.version;
        if (Number.isInteger(version) && version !== revision) return;
        const normalized = diagnostics.map((diagnostic) => ({
            ...diagnostic,
            source: diagnostic.source || 'clangd'
        }));
        // Cache both views against this revision before configuration can
        // change. clangd may never send another report for an unchanged file.
        const cache = diagnosticsFor(uri);
        const filtered = (0, basiliskDetect_1.filterClangdDiagnostics)(normalized, doc.getText());
        const report = cache.record(revision, normalized, filtered, Number.isInteger(version));
        const generation = workspaceGeneration;
        const relevant = () => generation === workspaceGeneration && client === clangdClient &&
            documents.get(uri) === doc && doc.version === revision &&
            clangdDiagnostics.get(uri) === cache && cache.latest === report;
        void diagnosticSettings(uri, relevant).then(({ request, settings }) => {
            if (!settings || !relevant() || !currentSettings(uri, request) || !syncedWithClangd(doc)) return;
            if (cache.show(report, settings)) publishDiagnostics(uri, settings);
        });
    });
    client.onLog((message) => {
        connection.console.log(message.trim());
    });
    try {
        await client.start(initializeParams);
        if (client !== clangdClient) return;
        if (!client.isReady()) throw new Error('clangd failed to initialize');
        if (generation !== workspaceGeneration || request !== clangdRequest || !nativeToolsAllowed()) {
            return stopClangd();
        }
        clangdGeneration = generation;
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
    clangdGeneration = -1;
    deferredSaves.clear();
    clangdRoots.clear();
    clangdDocuments.clear();
    completionContexts.clear();
    clangdConfigKey = null;
    clangdDiagnostics.clear();
    if (client) await client.stop();
}
// A settings notification invalidates the current permission immediately.
// Only a completed refresh can authorise replay, requests or further edits.
function clangdReady() {
    return clangdGeneration === workspaceGeneration && clangdClient?.isReady();
}
function coversWorkspace(external) {
    const roots = nativeRoots();
    if (!roots.every(root => clangdRoots.has(root))) return false;
    // A system header opened outside the project need not be sent to
    // clangd. An unsaved or excluded project buffer needs the local index.
    for (const doc of documents.all()) {
        if (syncedWithClangd(doc)) continue;
        const location = toolPolicy.externalLocation(doc.uri, roots);
        if (!location) return false;
        if (external) {
            // clangd can resolve the directory but keep the file link name.
            // Use only the three paths known from this open header.
            const file = localFilePath(doc.uri);
            const { directory, target } = location;
            external.set(file, target);
            external.set(path.join(directory, path.basename(file)), target);
            external.set(target, target);
        }
    }
    return true;
}

function shouldProxyToClangd(settings, uri = null, external) {
    const mode = settings.clangd.mode;
    if (!clangdReady() || !nativeToolsAllowed() || !settings.clangd.enabled ||
        (mode !== 'proxy' && mode !== 'augment')) return false;
    if (!uri) return coversWorkspace(external);
    const doc = documents.get(uri);
    return doc && syncedWithClangd(doc);
}
async function collectLocalDiagnostics(uri, text, settings, trigger) {
    const diagnostics = [];
    const runOnType = settings.diagnosticsOnType;
    const runOnSave = settings.diagnosticsOnSave;
    const runQuick = trigger === 'open' ||
        (trigger === 'change' && runOnType) ||
        (trigger === 'save' && runOnSave);
    if (runQuick) {
        diagnostics.push(...(0, diagnostics_1.quickValidate)(text));
    }
    const workspaceRoot = toolPolicy.rootForDocument(uri, nativeRoots());
    const runQcc = Boolean(toolPolicy.qccPath) && workspaceRoot &&
        settings.enableDiagnostics &&
        ((trigger === 'change' && runOnType) ||
            (trigger === 'save' && runOnSave) ||
            (trigger === 'open' && runOnSave));
    if (runQcc) {
        try {
            const compilerDiagnostics = await (0, diagnostics_1.runDiagnostics)(uri, text, { ...mergeSettings(settings), workspaceRoot }, connection.console);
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
function publishDiagnostics(uri, settings, includeClangd = true) {
    const mode = settings.clangd.diagnosticsMode;
    const report = clangdDiagnostics.get(uri)?.visible;
    const clangd = includeClangd && report && mode !== 'none' && shouldProxyToClangd(settings, uri)
        ? (mode === 'filtered' ? report.filtered : report.all) : [];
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
    const { uri, languageId, version } = document;
    if (trigger !== 'change') projectAccess.delete(uri);
    if (!clangdReady()) {
        // Keep just the latest actual save for an existing native buffer.
        // A new process gets the current text through didOpen instead.
        if (trigger === 'save' && clangdDocuments.has(uri)) {
            const location = clangdLocation(uri);
            if (location) deferredSaves.set(uri, { version, text: document.getText(), location });
            else deferredSaves.delete(uri);
        }
        return;
    }
    const saved = deferredSaves.get(uri);
    deferredSaves.delete(uri);
    const location = clangdLocation(uri);
    const prior = clangdDocuments.get(uri);
    if (prior && !sameLocation(prior.location, location)) forwardDidClose(document);
    if (!location) return;
    if (!clangdDocuments.has(uri)) {
        clangdClient.notify('textDocument/didOpen', {
            textDocument: { uri, languageId, version, text: document.getText() }
        });
        clangdDocuments.set(uri, { version, location });
        return;
    }
    const update = (revision, text) => {
        clangdClient.notify('textDocument/didChange', {
            textDocument: { uri, version: revision },
            contentChanges: [{ text }]
        });
        clangdDocuments.set(uri, { version: revision, location });
    };
    const save = () => clangdClient.notify('textDocument/didSave', { textDocument: { uri } });
    // Replay the saved revision before any later unsaved text. Never replay
    // it into another file if the link or workspace changed during refresh.
    if (saved && sameLocation(saved.location, location)) {
        if (clangdDocuments.get(uri).version !== saved.version) update(saved.version, saved.text);
        save();
    }
    if (clangdDocuments.get(uri).version !== version) update(version, document.getText());
    if (trigger === 'save') save();
}
function forwardDidClose(document) {
    const { uri } = document;
    deferredSaves.delete(uri);
    if (!clangdDocuments.delete(uri)) return;
    clangdDiagnostics.delete(uri);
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
    const document = documents.get(uri);
    const origin = { uri, document, version: document?.version, client: clangdClient,
        sent: clangdDocuments.get(uri), scope: documentSettings.get(uri) };
    const taggedClangd = clangdList.items.map(item => {
        if (!origin.client?.supportsCompletionResolve) return item;
        const id = ++nextCompletionId;
        // Keep the origin and the original opaque clangd data server-side.
        completionContexts.set(id, { ...origin, item });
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
async function requestClangd(method, params, external) {
    const uri = params.textDocument?.uri;
    const client = clangdClient;
    const generation = workspaceGeneration;
    const document = uri && documents.get(uri);
    const version = document?.version;
    // Undefined means no native answer. A successful null or empty list
    // can instead mean that clangd found no matching location.
    if (!clangdReady() || (uri && (!document || !clangdDocuments.has(uri)))) return undefined;
    const sent = uri && clangdDocuments.get(uri);
    const requestedRoot = uri && toolPolicy.rootForDocument(uri, nativeRoots());
    const config = uri ? getDocumentSettings(uri) : null;
    const settings = config ? await config : globalSettings;
    const current = (paths) => {
        // A revoked or replaced client can fall back to the unchanged
        // document. Never look up an old position in a different edit.
        if ((uri && (documents.get(uri) !== document || document.version !== version)) ||
            (client === clangdClient && generation !== workspaceGeneration)) {
            throw new node_1.ResponseError(node_1.LSPErrorCodes.ContentModified, 'Language server context changed');
        }
        // A first save can replace the scoped settings without incrementing
        // the text version. Check the same promise on both sides of the RPC.
        if (uri && (!requestedRoot || clangdDocuments.get(uri) !== sent || documentSettings.get(uri)?.root !== requestedRoot ||
            !currentSettings(uri, config))) return false;
        return client === clangdClient && shouldProxyToClangd(settings, uri, paths);
    };
    if (!current()) return undefined;
    let result;
    try {
        result = await client.request(method, params);
    }
    catch {
        result = undefined;
    }
    return current(external) ? result : undefined;
}

connection.onCompletion(async (params) => {
    const uri = params.textDocument.uri;
    const document = documents.get(uri);
    const basiliskItems = getBasiliskCompletionItems(document, params);
    const result = await requestClangd('textDocument/completion', params);
    return result ? mergeCompletionResults(result, basiliskItems, uri) : basiliskItems;
});
/**
 * Completion item resolution
 */
connection.onCompletionResolve(async (item) => {
    let resolved = item;
    const id = item.data?._basiliskCompletion;
    const context = completionContexts.get(id);
    const client = clangdClient;
    const current = () => {
        if (!context || completionContexts.get(id) !== context || !context.scope?.settings) return false;
        const { uri, document, version, sent, scope } = context;
        return client === context.client && client === clangdClient &&
            document && documents.get(uri) === document && document.version === version &&
            clangdDocuments.get(uri) === sent && documentSettings.get(uri) === scope &&
            currentSettings(uri, scope.result) && shouldProxyToClangd(scope.settings, uri);
    };
    if (current()) {
        try {
            const clangdResolved = await client.request('completionItem/resolve', context.item);
            if (clangdResolved && current()) {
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
    const basiliskHover = buildBasiliskHover(document, params);
    const clangdHover = await requestClangd('textDocument/hover', params);
    return mergeHovers(clangdHover, basiliskHover);
});
// Only an event name at its declaration is a positive Basilisk match.
// Common names such as init occur in unrelated simulations.
function eventAtCursor(uri, symbolInfo) {
    const { line, character } = symbolInfo.range.start;
    const event = symbolIndex.getDocumentSymbols(uri).find(symbol =>
        symbol.kind === node_1.SymbolKind.Event && symbol.name === symbolInfo.word &&
        symbol.selectionRange.start.line === line && symbol.selectionRange.start.character === character);
    return event ? { uri, range: event.selectionRange } : null;
}

/**
 * Go to definition handler
 */
connection.onDefinition(async (params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) {
        return null;
    }
    const result = await requestClangd('textDocument/definition', params);
    if (Array.isArray(result) ? result.length : result) return result;
    const symbolInfo = (0, symbols_1.findSymbolAtPosition)(document, params.position);
    if (!symbolInfo) {
        return null;
    }
    const event = eventAtCursor(document.uri, symbolInfo);
    if (event || result !== undefined) return event ?? result;
    const symbol = symbolIndex.findDefinition(symbolInfo.word);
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
    const result = await requestClangd('textDocument/references', params);
    if (Array.isArray(result) && result.length) return result;
    const symbolInfo = (0, symbols_1.findSymbolAtPosition)(document, params.position);
    if (!symbolInfo) return [];
    if (result !== undefined) {
        const event = params.context?.includeDeclaration && eventAtCursor(document.uri, symbolInfo);
        return event ? [event] : [];
    }
    const references = (0, symbols_1.findReferences)(document, symbolInfo.word);
    return references.map(range => ({
        uri: params.textDocument.uri,
        range
    }));
});
/**
 * Document symbols handler
 */
connection.onDocumentSymbol(async (params) => {
    const result = await requestClangd('textDocument/documentSymbol', params);
    if (Array.isArray(result) && result.length) return result;
    return symbolIndex.getDocumentSymbols(params.textDocument.uri);
});
/**
 * Workspace symbols handler
 */
connection.onWorkspaceSymbol(async (params) => {
    const external = new Map();
    const result = await requestClangd('workspace/symbol', params, external);
    const native = Array.isArray(result) ? result : [];
    if (native.length && !external.size) return native;
    // Decode equivalent URIs locally. Only files already classified as open
    // and external can supplement the native list.
    const key = symbol => {
        const target = external.get(localFilePath(symbol.location?.uri));
        return target && JSON.stringify([symbol.name, target, symbol.location?.range?.start?.line]);
    };
    const seen = new Set(native.map(key));
    const matches = symbolIndex.findSymbols(params.query).filter(symbol => {
        if (!native.length) return true;
        const identity = key(symbol);
        if (!identity || seen.has(identity)) return false;
        seen.add(identity);
        return true;
    });
    return native.concat(matches.map(s => ({
        name: s.name,
        kind: s.kind,
        location: s.location,
        containerName: s.containerName
    })));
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
