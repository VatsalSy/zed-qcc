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
const toolPolicy = createPolicy(process.env, observeFile);
// Create connection and document manager
const connection = (0, node_1.createConnection)(node_1.ProposedFeatures.all);
const documents = new node_1.TextDocuments(vscode_languageserver_textdocument_1.TextDocument);
// Symbol index for workspace navigation
const symbolIndex = new symbols_1.SymbolIndex();
// Settings
let globalSettings = diagnostics_1.defaultSettings;
// Keep the raw client preferences separate from paths resolved for a specific root.
// A client that advertises configuration must answer successfully
// before any native tool can start. An empty successful reply is valid.
let clientSettings;
let globalSettingsReady = Promise.resolve();
const documentSettings = new Map();
// Workspace info
let workspaceFolders = [];
let workspaceGeneration = 0;
// A refresh can still be starting native tools after local checks finish.
let activeRefresh;
let clangdRequest = 0;
const completionContexts = new Map();
let nextCompletionId = 0;
// clangd integration
let clangdClient = null;
let clangdRoots = new Map();
const clangdDocuments = new Map();
// The same native process can receive several opens for one editor URI.
const nativeVersions = new Map();
// Keep the client's veto across tab closes until a current reply for
// an identifiable file replaces it.
const scopedOptOuts = new Set();
let clangdGeneration = -1;
const restartReports = new Map();
const projectAccess = new Map();
let clangdConfigKey = null;
const clangdDiagnostics = new Map();
// Saved text belongs to the open document, independently of clangd's lifetime.
const savedDocuments = new WeakMap();
// A removed binding cannot supply compiler input. Its version can still
// identify the most recent save for hints already waiting for settings.
const savedVersions = new WeakMap();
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
    // A live folder list, even an empty one, supersedes the legacy root.
    // Keep a single membership list when legacy clients later send changes.
    workspaceFolders = params.workspaceFolders ?? (params.rootUri
        ? [{ uri: params.rootUri, name: path.basename(localFilePath(params.rootUri) || '') }] : []);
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
            const removed = new Set(event.removed.map(folderKey));
            workspaceFolders = workspaceFolders.filter(folder => !removed.has(folderKey(folder))).concat(event.added);
            void runRefresh(refreshWorkspace).catch(error => {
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
    // Observe changes even if qcc is the only tool and no edit follows.
    for (const doc of documents.all()) refreshSavedSnapshot(doc);
    documentSettings.clear();
    projectAccess.clear();
    pendingDiagnostics.clear();
    completionContexts.clear();
    const generation = ++workspaceGeneration;
    globalSettingsReady = refreshGlobalSettings(generation);
    return generation;
}

// The native refresh and each local check finish independently. A newer
// generation owns a separate set, so older completions cannot clear it.
async function runRefresh(run) {
    const state = { starting: true, checks: new WeakMap() };
    activeRefresh = state;
    for (const doc of documents.all()) state.checks.set(doc, { selecting: true });
    try {
        await run(invalidateSettings());
    } finally {
        state.starting = false;
    }
}

async function revalidateDocument(document) {
    const { checks } = activeRefresh;
    const check = { selecting: true };
    checks.set(document, check);
    try {
        await validateTextDocument(document, 'open', check);
    } finally {
        if (checks.get(document) === check) checks.delete(document);
    }
}

// A client without workspace/configuration pushes settings instead. File and
// folder notifications refresh paths, but do not replace those preferences.
connection.onDidChangeConfiguration(async (change) => {
    if (!hasConfigurationCapability) {
        clientSettings = change.settings?.basilisk ?? {};
    }
    await runRefresh(generation => refreshTools(generation, true));
});
connection.onDidChangeWatchedFiles(async () => {
    await runRefresh(generation => refreshTools(generation, false));
});

async function refreshTools(generation, reloadDocs, revalidate = true) {
    // Installation docs do not depend on the workspace settings generation.
    if (reloadDocs) void refreshBasiliskDocumentation();
    await globalSettingsReady;
    if (generation !== workspaceGeneration) return;
    const qccAvailable = await checkQccAndLog(globalSettings);
    if (generation !== workspaceGeneration) return;
    // The prior generation's checks were cancelled. Start their replacements
    // even if a new clangd never answers its initialise request.
    if (revalidate) {
        for (const document of documents.all()) void revalidateDocument(document);
    }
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
}
/**
 * Get document settings
 */
function getDocumentSettings(resource, onSave = false) {
    // The same URI can now point at a different project within the same
    // workspace. A lookup belongs to the location where it started.
    const location = toolPolicy.documentLocation(resource, nativeRoots());
    const cached = documentSettings.get(resource);
    if (cached && !(onSave && cached.failed) && sameScope(cached.location, location)) return cached.result;
    // A document may open before the global preferences arrive. Request
    // both concurrently, then apply only explicit document overrides.
    const scoped = hasConfigurationCapability
        ? connection.workspace.getConfiguration({ scopeUri: resource, section: 'basilisk' }) : null;
    const entry = { location, failed: false };
    const current = () => {
        if (documentSettings.get(resource) !== entry) return false;
        if (sameScope(location, toolPolicy.documentLocation(resource, nativeRoots()))) return true;
        // Never relabel an old response if the file changed before didSave.
        documentSettings.delete(resource);
        return false;
    };
    const unavailable = () => {
        if (!current()) return null;
        // Keep lightweight diagnostics on failure. An explicit save or
        // settings refresh can retry once without a background retry loop.
        entry.failed = true;
        entry.settings = mergeSettings(globalSettings, { enableDiagnostics: false, clangd: { enabled: false } });
        applyScopedPreference(resource, { enabled: false }, location);
        return entry.settings;
    };
    entry.result = Promise.all([globalSettingsReady, scoped]).then(([, config]) => {
        if (!clientPreferencesReady()) return unavailable();
        if (!current()) return null;
        const project = applyProjectConfig(diagnostics_1.defaultSettings, location?.directory);
        // Project headers take precedence. An explicit scoped include list
        // replaces the global list, including when the scoped list is empty.
        const inherited = Array.isArray(config?.qcc?.includePaths)
            ? { ...clientSettings, qcc: {} } : clientSettings;
        const merged = mergeSettings(mergeSettings(project, inherited), config);
        if (!project.clangd.enabled) merged.clangd.enabled = false;
        const base = location?.root || getWorkspaceRootPath() || path.dirname(vscode_uri_1.URI.parse(resource).fsPath);
        entry.settings = resolveQccIncludePaths(merged, base);
        applyScopedPreference(resource, config?.clangd, location);
        return entry.settings;
    }, unavailable);
    documentSettings.set(resource, entry);
    return entry.result;
}
// The preference follows the decoded editor path across closes. Keep
// setting requests, physical admission and version ownership separate.
function preferenceKey(uri) {
    return localFilePath(uri) ?? uri;
}

function applyScopedPreference(uri, preference, location) {
    const document = documents.get(uri);
    if (!document) return;
    const key = preferenceKey(uri);
    const entry = documentSettings.get(uri);
    entry.veto = preference?.enabled === false || preference?.mode === 'disabled';
    if (entry.veto) {
        scopedOptOuts.add(key);
        for (const doc of documents.all()) {
            if (preferenceKey(doc.uri) === key && (clangdDocuments.has(doc.uri) || restartReports.has(doc.uri))) {
                forwardDidClose(doc);
            }
        }
    } else if (scopedOptOuts.has(key)) {
        // A refresh clears the settings cache. One alias cannot release a
        // veto while another open alias still awaits a current reply.
        const aliases = documents.all().filter(doc => preferenceKey(doc.uri) === key);
        if (aliases.some(doc => {
            const other = documentSettings.get(doc.uri);
            return other?.veto !== false || !sameScope(other.location, location);
        })) return;
        // A wholly external header affects workspace search but never
        // enters the native client. A missing project file must still wait.
        if (!location && !toolPolicy.externalLocation(uri, nativeRoots())) return;
        scopedOptOuts.delete(key);
        if (location) {
            for (const doc of aliases) forwardDocument(doc, 'refresh');
        }
    }
}

// An editor can replace or restore a file without changing its text version.
function currentSettings(uri, request) {
    const entry = documentSettings.get(uri);
    return entry?.result === request && sameScope(entry.location, toolPolicy.documentLocation(uri, nativeRoots()));
}

// Opening, saving and native reports can all wait on the same obsolete
// settings. Reuse any fresh lookup for a document that remains open.
async function diagnosticSettings(uri, relevant, onSave = false) {
    let request = getDocumentSettings(uri, onSave);
    let settings = await request;
    // The file can disappear and return while both lookups are in flight.
    // Follow those two transitions only. A failed RPC waits for a save.
    for (let i = 0; i < 2 && relevant() && !currentSettings(uri, request); i++) {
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

// TextDocuments emits a content event on open too. Capture the initial saved
// version first, then send and validate each revision only once.
documents.onDidOpen(({ document }) => rememberSaved(document));
documents.onDidChangeContent(({ document }) => {
    const trigger = savedDocuments.get(document)?.version === document.version ? 'open' : 'change';
    const check = activeRefresh?.checks.get(document);
    const reloaded = trigger === 'change' && (activeRefresh?.starting || check) &&
        refreshSavedSnapshot(document);
    symbolIndex.indexDocument(document);
    forwardDocument(document, trigger);
    // A check waiting for preferences will pick up the new saved revision.
    // Replace a check that already selected its input, even during startup.
    if (reloaded && !check?.selecting) void revalidateDocument(document);
    else void validateTextDocument(document, trigger);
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
    rememberSaved(event.document, workspaceGeneration);
    forwardDocument(event.document, 'save');
    void validateTextDocument(event.document, 'save');
});

// Quick hints can also belong to a purely local buffer with no native path.
function liveHint(check, document) {
    return check?.live && !check.retargeted && check.version === document.version;
}

async function refreshWorkspace(generation) {
    const stopping = stopClangd(true);
    const roots = selectedClangdRoots();
    for (const document of documents.all()) {
        const { uri } = document;
        // Clear withdrawn files immediately. An unchanged sibling keeps its
        // last view until its replacement reports for the saved revision.
        const previous = restartReports.get(uri);
        const retained = sameLocation(previous?.location, clangdLocation(uri, roots));
        if (retained) {
            // Keep the confirmed display but request fresh diagnostics from
            // the new native client, even if the saved revision is unchanged.
            keepSavedView(previous, previous.location, document);
            previous.saved = null;
        } else restartReports.delete(uri);
        const local = localDiagnostics.get(uri);
        const sameProject = local && sameScope(local.location, toolPolicy.documentLocation(uri, nativeRoots()));
        if (!sameProject) localDiagnostics.delete(uri);
        const keepLocal = sameProject && (local.compiler.length || liveHint(local, document));
        if (!retained && (previous || !keepLocal)) {
            connection.sendDiagnostics({ uri, diagnostics: [] });
        }
    }
    await stopping;
    if (generation !== workspaceGeneration) return;
    await globalSettingsReady;
    if (generation !== workspaceGeneration) return;
    for (const doc of documents.all()) void revalidateDocument(doc);
    const available = await checkQccAndLog(globalSettings);
    if (generation === workspaceGeneration) await ensureClangd(globalSettings, available);
}
async function validateTextDocument(document, trigger, refresh) {
    const generation = workspaceGeneration;
    const { uri } = document;
    // Keep the exact input for an explicit save. A refresh can also receive
    // a newer verified disk revision while waiting for scoped settings.
    let version = document.version;
    let text = document.getText();
    let saved = trigger === 'open' ? savedSnapshot(document) : savedDocuments.get(document);
    // Capture this before the wait. The refresh may finish while this
    // save is still waiting on its own settings response.
    const savedDuringRefresh = trigger === 'save' && activeRefresh?.checks.has(document);
    const order = ++nextValidation;
    const stillOpen = () => generation === workspaceGeneration && documents.get(uri) === document;
    if (trigger !== 'change') diagnosticsFor(document).refresh(savedDocuments.get(document)?.version);
    const { request, settings } = await diagnosticSettings(uri, stillOpen, trigger === 'save');
    if (refresh) refresh.selecting = false;
    const pending = pendingDiagnostics.get(uri);
    if (!settings || !stillOpen() || !currentSettings(uri, request) ||
        (pending?.order ?? 0) > order) return;
    const scope = documentSettings.get(uri);
    const checkedLocation = scope.location;
    // A lookup may have revoked or superseded our original snapshot.
    // This read must not close a restored native document.
    const current = savedDocuments.get(document);
    const prior = localDiagnostics.get(uri);
    if (refresh) {
        if (!scope.failed) {
            // An on-type edit already schedules a check for its own revision.
            if (settings.diagnosticsOnType && version !== document.version) return;
            // Syntax hints follow the editor. The compiler can still be
            // checking a preceding, confirmed save.
            version = document.version;
            text = document.getText();
        } else if (liveHint(prior, document) && sameScope(prior.location, checkedLocation)) {
            // Reuse only hints already confirmed on type for this document.
            // A failed lookup cannot initiate a new check of a draft.
            localDiagnostics.set(uri, { order, generation, settings, version: prior.version, location: checkedLocation,
                quick: prior.quick, compiler: [], live: true, fallback: true, checkedSave: prior.version === current?.version });
            publishDiagnostics(uri, settings, false);
            return;
        } else if (current?.text != null) {
            // A draft can predate the refresh as well as arrive during it.
            version = current.version;
            text = current.text;
        } else if (version !== savedVersions.get(document)) {
            // No eligible saved text remains for a local hint.
            localDiagnostics.delete(uri);
            publishDiagnostics(uri, settings, false);
            return;
        }
        saved = current;
    }
    // A dirty edit alone leaves the saved hint eligible. A later save
    // supersedes that hint even if its file disappears before the reply.
    const superseded = savedVersions.get(document) !== version;
    if (trigger === 'open' && !refresh && !current && superseded) return;
    if (trigger === 'save') {
        if (current && current === saved) delete current.pendingSaveGeneration;
        if (!settings.diagnosticsOnSave || superseded) return;
        // A refresh selects its own live hints if the file disappears.
        // A waiting save cannot override them after losing its binding.
        if (current !== saved && (current || savedDuringRefresh)) return;
    }
    const matches = check => check?.generation === generation && check.version === version && !check.retargeted &&
        (!checkedLocation || sameLocation(check.location, checkedLocation));
    if (trigger === 'change' && (scope.failed || !settings.diagnosticsOnType)) {
        // A change can be the first observation of a restored or retargeted
        // file. In save-only mode neither tool necessarily sends a new report.
        const stale = scope.failed && prior && !currentDisplay(prior, document);
        if (stale) localDiagnostics.delete(uri);
        if (stale || (prior?.compiler.length && (prior.retargeted || (prior.interrupted && checkedLocation)))) {
            publishDiagnostics(uri, settings, !scope.failed);
        }
        return;
    }
    if (scope.failed) {
        // A failed response cannot choose the edit policy or start a check.
        // A retry for the same saved input may still have a result in flight.
        const fallback = { order, generation, version, location: checkedLocation };
        if (!matches(pending)) pendingDiagnostics.set(uri, fallback);
        if (!matches(prior)) {
            localDiagnostics.set(uri, { ...fallback, settings, fallback: true, checkedSave: version === saved?.version,
                quick: (0, diagnostics_1.quickValidate)(text), compiler: [] });
        } else if (trigger === 'save') {
            // A dirty refresh may already have checked this exact revision.
            prior.checkedSave = true;
            if (saved?.text != null && sameLocation(prior.location, checkedLocation) && sameFile(saved.location, checkedLocation)) {
                prior.interrupted = false;
            }
        }
        publishDiagnostics(uri, settings, false);
        return;
    }
    const savedText = saved === current && sameFile(saved?.location, checkedLocation) ? saved.text : null;
    // A first save can receive settings before the open or edit. If its
    // binding was lost, only on-type mode can check the current editor text.
    const live = settings.diagnosticsOnType && (trigger !== 'save' || savedText === null);
    if (live && version !== document.version) return;
    if (live && trigger !== 'change' && pending?.live && pending.version === version &&
        pending.settings === settings && sameLocation(pending.location, checkedLocation)) return;
    const compilerText = live ? text : savedText;
    // A new generation must use fresh settings for any outstanding save.
    // A current live check covers the save too unless the editor has moved on.
    if (saved === current && current?.pendingSaveGeneration !== undefined &&
        current.pendingSaveGeneration !== generation) {
        delete current.pendingSaveGeneration;
        if (settings.diagnosticsOnSave && live && savedText !== null && current.version !== version &&
            toolPolicy.matchesDisk(checkedLocation, savedText)) {
            // Check the requested save once. Only the newer edit may publish.
            void compilerDiagnostics(uri, savedText, settings);
        }
    }
    // A repeated save can lose its file while waiting for preferences.
    // Hints alone must not replace a matching saved check or cancel it.
    if (trigger === 'save' && (compilerText === null || !checkedLocation)) {
        const retain = check => (check?.checkedSave || (live && check?.live)) &&
            matches(check) && currentDisplay(check, document);
        if (retain(prior)) {
            publishDiagnostics(uri, settings);
            return;
        }
        if (retain(pending)) return;
    }
    // Record the input of this check. A later save, or loss of the path,
    // must not hide the completed result while its replacement is pending.
    const checkedSave = savedText !== null && (!live || version === saved.version);
    const check = {
        order, generation, location: checkedLocation, settings, live, checkedSave,
        version: checkedSave ? saved.version : version
    };
    pendingDiagnostics.set(uri, check);
    const diagnostics = await collectLocalDiagnostics(uri, text, compilerText, settings);
    // The compiler read the captured buffer, even if its file has since
    // vanished. Keep that result until a newer eligible check takes over.
    // With on-type checks enabled, even a save result can be overtaken
    // by an edit while the editor is still resolving its new preferences.
    if (!stillOpen() || pendingDiagnostics.get(uri) !== check ||
        (settings.diagnosticsOnType && version !== document.version)) return;
    const location = toolPolicy.documentLocation(uri, nativeRoots());
    // A save-only refresh can compile an older revision than its quick checks.
    const checked = {
        ...check, ...diagnostics,
        // Compare a saved warning with the restored file. This value is
        // never staged or supplied to either native tool.
        displayText: checkedSave && !settings.diagnosticsOnType && diagnostics.compiler.length ? compilerText : null,
        interrupted: check.interrupted || !sameLocation(checkedLocation, location)
    };
    localDiagnostics.set(uri, checked);
    const latest = documentSettings.get(uri);
    if (latest?.settings && currentSettings(uri, latest.result)) {
        publishDiagnostics(uri, latest.settings);
    } else {
        // A hover during removal can leave a missing-path lookup cached or
        // pending. Keep the checked view only in its original project.
        publishDiagnostics(uri, settings, sameLocation(checkedLocation, location));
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
function folderKey(folder) {
    const file = localFilePath(folder.uri);
    return file ? path.resolve(file) : folder.uri;
}
function nativeRoots() {
    return Array.from(new Set(workspaceFolders.map(folder => folder.uri)));
}
function clientPreferencesReady() {
    return !hasConfigurationCapability || clientSettings !== undefined;
}
function nativeToolsAllowed() {
    return clientPreferencesReady() && toolPolicy.allowsWorkspace(nativeRoots());
}
// Only fixed messages enter this set. Never echo client values or project paths.
const policyNotices = new Set();
function explainOnce(message) {
    if (policyNotices.has(message)) return;
    policyNotices.add(message);
    connection.console.info(message);
}
function hasLaunchSettings(config) {
    return config.qccPath !== undefined || config.basiliskPath !== undefined ||
        ['path', 'args', 'compileCommandsDir', 'fallbackFlags'].some(key => config.clangd?.[key] !== undefined);
}
function mergeSettings(base, partial = {}) {
    partial = partial || {};
    if (hasLaunchSettings(partial)) {
        explainOnce('The server ignores client launch settings (qccPath, basiliskPath, clangd.path, clangd.args, ' +
            'clangd.compileCommandsDir and clangd.fallbackFlags). Use BASILISK_QCC_PATH, BASILISK_CLANGD_PATH ' +
            'and BASILISK in the editor environment for trusted paths.');
    }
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
    if (hasLaunchSettings(result.config)) {
        explainOnce('The server ignores launch settings in .comphy-basilisk. Use BASILISK_QCC_PATH, ' +
            'BASILISK_CLANGD_PATH and BASILISK in the editor environment. Projects can still specify ' +
            'include paths, select a diagnostics mode or disable clangd.');
    }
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
    if (!clientPreferencesReady()) {
        explainOnce('Client preferences unavailable. Using local features until settings refresh.');
        return false;
    }
    if (!nativeToolsAllowed()) {
        let reason = 'A workspace folder is unapproved or unavailable.';
        if (!process.env.BASILISK_QCC_TRUSTED_ROOTS) reason = 'No trusted roots configured.';
        else if (!toolPolicy.hasTrustedRoots) reason = 'No configured trusted root resolves to a directory.';
        else if (!workspaceFolders.length) reason = 'No workspace folder is open.';
        explainOnce(reason + ' Using local features only. BASILISK_QCC_TRUSTED_ROOTS must list every trusted workspace folder by absolute path.');
        return false;
    }
    if (!toolPolicy.clangdPath) explainOnce('clangd is disabled. BASILISK_CLANGD_PATH must be an absolute path.');
    if (!toolPolicy.qccPath) {
        explainOnce('Compiler checks are disabled. BASILISK_QCC_PATH must be an absolute path.');
        return false;
    }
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
    return workspaceFolders.length ? localFilePath(workspaceFolders[0].uri) : null;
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

// Two missing paths can share local settings, never native membership.
function sameScope(left, right) {
    return left === right || sameLocation(left, right);
}

function sameFile(left, right) {
    return left && right && left.target === right.target && left.directory === right.directory;
}

function sameLocation(left, right) {
    return sameFile(left, right) && left.root === right.root && left.targetRoot === right.targetRoot;
}

// Directory links follow the physical project. For a file link, both
// physical projects must be selected and each directory must allow forwarding.
function clangdLocation(uri, roots = clangdRoots) {
    if (scopedOptOuts.has(preferenceKey(uri))) return null;
    const location = toolPolicy.documentLocation(uri, nativeRoots());
    if (!location) return null;
    const selected = new Set(roots.values());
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
    const args = ['--enable-config=false'];
    if (basiliskRoot) args.push(`--compile-commands-dir=${basiliskRoot}`);
    const fallbackFlags = (0, clangdConfig_1.deriveBasiliskFallbackFlags)(basiliskRoot);
    const nextKey = JSON.stringify({ roots: Array.from(roots), clangdPath, args, fallbackFlags });
    if (clangdClient && clangdConfigKey === nextKey && clangdClient.isReady()) {
        clangdGeneration = generation;
        // The file can disappear or return without an editor notification.
        // Reconcile membership, keeping already-sent versions untouched.
        for (const doc of documents.all()) forwardDocument(doc, 'refresh');
        return;
    }
    await stopClangd(true);
    if (request !== clangdRequest || generation !== workspaceGeneration || !nativeToolsAllowed()) return;
    const client = new clangdClient_1.ClangdClient({
        path: clangdPath,
        args,
        rootUri,
        workspaceFolders: workspaceFolders.filter(folder => roots.has(folder.uri)),
        fallbackFlags
    }, connection.console);
    clangdClient = client;
    clangdRoots = roots;
    let warnedUnversioned = false;
    client.onDiagnostics((reportedUri, diagnostics, version) => {
        const doc = openDocument(documents, reportedUri);
        if (!doc || client !== clangdClient) return;
        const uri = doc.uri;
        const sent = clangdDocuments.get(uri);
        if (!sent || !sameLocation(sent.location, clangdLocation(uri))) return;
        // A versioned reply can still describe the last save after another
        // edit. Unversioned replies require a synchronised current buffer.
        const confirmed = Number.isInteger(version);
        const revision = !confirmed ? doc.version : version === sent.nativeVersion
            ? sent.version : version === sent.saved?.nativeVersion ? sent.saved.version : null;
        if (revision === null) return;
        const current = revision === doc.version && revision === sent.version;
        // A save can be waiting for settings even after its edit reached clangd.
        const snapshot = savedDocuments.get(doc);
        const saved = confirmed && snapshot?.text != null && revision === snapshot.version &&
            sameFile(snapshot.location, sent.location) &&
            (revision === sent.version || revision === sent.saved?.version);
        if (!current && !saved) return;
        const cache = diagnosticsFor(doc);
        const normalized = diagnostics.map((diagnostic) => ({
            ...diagnostic,
            source: diagnostic.source || 'clangd'
        }));
        // Cache both views against this revision before configuration can
        // change. clangd may never send another report for an unchanged file.
        const text = current ? doc.getText() : snapshot.text;
        const filtered = (0, basiliskDetect_1.filterClangdDiagnostics)(normalized, text);
        const report = cache.record(revision, normalized, filtered, doc.version, confirmed);
        const generation = workspaceGeneration;
        const relevant = () => generation === workspaceGeneration && client === clangdClient &&
            documents.get(uri) === doc && clangdDiagnostics.get(uri) === cache &&
            (cache.saved === report || (cache.latest === report && doc.version === revision));
        void diagnosticSettings(uri, relevant).then(({ request, settings }) => {
            if (!settings || !relevant() || !currentSettings(uri, request) || !syncedWithClangd(doc)) return;
            if (!report.confirmed && diagnostics.length && !warnedUnversioned && settings.diagnosticsOnSave &&
                !settings.diagnosticsOnType && settings.clangd.diagnosticsMode !== 'none') {
                warnedUnversioned = true;
                connection.console.warn('Save-only mode needs versioned diagnostics. Ignoring unversioned clangd reports.');
            }
            if (cache.match(settings, doc.version) === report) publishDiagnostics(uri, settings);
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
            return stopClangd(true);
        }
        clangdGeneration = generation;
        clangdConfigKey = nextKey;
        client.onDisconnect(() => {
            if (client === clangdClient) void stopClangd(clangdGeneration !== workspaceGeneration);
        });
        for (const doc of documents.all()) forwardDocument(doc, 'refresh');
    }
    catch (error) {
        if (client !== clangdClient) return;
        await stopClangd(generation !== workspaceGeneration);
        throw error;
    }
}
async function stopClangd(restarting = false) {
    const client = clangdClient;
    clangdClient = null;
    clangdGeneration = -1;
    if (restarting) {
        // Preserve both views when on-type and save-only reports differ.
        // An overlapping refresh may run before the next client is ready.
        for (const [uri, sent] of clangdDocuments) {
            const cache = clangdDiagnostics.get(uri);
            if (cache?.visible || cache?.saved || cache?.savedView) {
                const { visible, saved, savedView } = cache;
                restartReports.set(uri, { visible, saved, savedView, location: sent.location });
            }
        }
    } else {
        // A failed or disabled client cannot update its old warnings.
        // Withdraw only the native view, leaving local and qcc checks intact.
        for (const uri of new Set([...restartReports.keys(), ...clangdDocuments.keys()])) {
            const view = restartReports.get(uri) || clangdDiagnostics.get(uri);
            if (view?.visible || view?.savedView) {
                publishDiagnostics(uri, documentSettings.get(uri)?.settings || globalSettings, false);
            }
        }
        restartReports.clear();
    }
    clangdRoots.clear();
    clangdDocuments.clear();
    nativeVersions.clear();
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
        if (scopedOptOuts.has(preferenceKey(doc.uri))) return false;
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
async function collectLocalDiagnostics(uri, text, compilerText, settings) {
    // The caller already filtered edits and saves. Opening or refreshing a
    // file must recheck the selected input under either diagnostic mode.
    const quick = (0, diagnostics_1.quickValidate)(text);
    return { quick, compiler: await compilerDiagnostics(uri, compilerText, settings) };
}

async function compilerDiagnostics(uri, compilerText, settings) {
    const workspaceRoot = toolPolicy.rootForDocument(uri, nativeRoots());
    const runQcc = clientPreferencesReady() && compilerText !== null && toolPolicy.qccPath && workspaceRoot &&
        settings.enableDiagnostics && (settings.diagnosticsOnType || settings.diagnosticsOnSave);
    if (runQcc) {
        try {
            return await (0, diagnostics_1.runDiagnostics)(uri, compilerText,
                { ...mergeSettings(settings), workspaceRoot }, connection.console);
        }
        catch (error) {
            const message = error?.message || String(error);
            connection.console.warn(`qcc diagnostics failed: ${message}`);
        }
    }
    return [];
}
function diagnosticsFor(document) {
    const { uri } = document;
    if (!clangdDiagnostics.has(uri)) {
        const cache = new DiagnosticCache();
        cache.refresh(savedDocuments.get(document)?.version);
        clangdDiagnostics.set(uri, cache);
    }
    return clangdDiagnostics.get(uri);
}
function nativeReport(uri, settings) {
    if (shouldProxyToClangd(settings, uri)) {
        return clangdDiagnostics.get(uri)?.display(settings, documents.get(uri).version);
    }
    // A save can finish while a replacement client is still starting.
    // Displaying an earlier warning never grants permission to send a buffer.
    if (clangdReady() || !settings.clangd.enabled || settings.clangd.mode === 'disabled') return null;
    const parked = restartReports.get(uri);
    const view = parked || clangdDiagnostics.get(uri);
    const prior = parked || clangdDocuments.get(uri);
    if (!view || !prior || !sameLocation(prior.location, clangdLocation(uri, selectedClangdRoots()))) return null;
    if (settings.diagnosticsOnType) return view.visible;
    if (!settings.diagnosticsOnSave) return null;
    // A restart can coincide with enabling a previously hidden save-only
    // view. Use the matching report even if it was never shown before.
    keepSavedView(view, prior.location, documents.get(uri));
    view.visible = view.savedView;
    return view.savedView;
}

function keepSavedView(view, location, document) {
    const saved = savedDocuments.get(document);
    if (saved?.text != null && view.saved?.version === saved.version &&
        sameFile(saved.location, location)) view.savedView = view.saved;
}

function currentBuffer(checked, document) {
    return checked?.generation === workspaceGeneration && checked.version === document?.version;
}

function currentDisplay(checked, document) {
    if (!checked || checked.generation !== workspaceGeneration) return false;
    if (!checked.checkedSave || checked.settings.diagnosticsOnType) return currentBuffer(checked, document);
    // An edit can overtake a save-only result. Only another save replaces
    // that revision, even if the saved input is no longer safe to replay.
    const savedVersion = savedDocuments.get(document)?.version;
    if (savedVersion === undefined || checked.version === savedVersion) return true;
    // A failed hover can retire clangd before the new saved qcc check
    // completes. Keep the last result until that actual replacement arrives.
    const pending = pendingDiagnostics.get(document.uri);
    return pending?.checkedSave && pending.order > checked.order && pending.version === savedVersion &&
        sameLocation(pending.location, checked.location);
}

function compilerReportVisible(checked, document) {
    if (!document) return false;
    const location = toolPolicy.documentLocation(document.uri, nativeRoots());
    if (checked.retargeted) {
        checked.compiler = [];
        return false;
    }
    if (!location) return checked.generation === workspaceGeneration;
    if (!sameLocation(checked.location, location)) return false;

    // A folder refresh can leave the same document open in the same
    // project. On-type diagnostics can come from an edit or an explicit save.
    if (!checked.interrupted || currentBuffer(checked, document) ||
        (checked.settings.diagnosticsOnType && checked.version === document.version)) return true;

    // A newer draft cannot establish what returned at this path. Resolve
    // the interruption once to avoid reading the file on every edit.
    checked.interrupted = false;
    if (checked.displayText === null || checked.version !== savedVersions.get(document) ||
        !toolPolicy.matchesDisk(location, checked.displayText)) {
        checked.compiler = [];
        return false;
    }
    return true;
}

function publishDiagnostics(uri, settings, includeClangd = true) {
    const document = documents.get(uri);
    const scope = documentSettings.get(uri);
    let checked = localDiagnostics.get(uri);
    // A failed preference request cannot grant access. Keep only results
    // authorised for the relevant saved or live revision.
    if (scope?.failed && settings === scope.settings) {
        includeClangd = false;
        if (currentDisplay(checked, document)) settings = checked.settings;
        else checked = null;
    } else if (checked?.fallback && !currentDisplay(checked, document)) {
        checked = null;
    } else if (checked?.settings.diagnosticsOnType && checked.version !== document?.version) {
        // Turning off clangd does not change the document. A real edit does.
        checked = null;
    }
    const mode = settings.clangd.diagnosticsMode;
    const report = includeClangd && mode !== 'none' ? nativeReport(uri, settings) : null;
    const clangd = report ? (mode === 'filtered' ? report.filtered : report.all) : [];
    // Quick checks depend only on the captured text. A compiler result
    // belongs to the project that supplied its headers.
    const local = checked?.quick.slice() ?? [];
    if (checked?.compiler.length && settings.enableDiagnostics &&
        (settings.diagnosticsOnType || (settings.diagnosticsOnSave && checked.checkedSave)) &&
        compilerReportVisible(checked, document)) {
        local.push(...checked.compiler);
    }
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
// A workspace restart clears reports. It must not turn unsaved edits into
// the initial saved text. Never replay a snapshot at a different location.
function rememberSaved(document, pendingSaveGeneration) {
    const { uri, version } = document;
    const location = toolPolicy.savedLocation(uri);
    savedVersions.set(document, version);
    savedDocuments.set(document, { version, location, text: location ? document.getText() : null, pendingSaveGeneration });
}

// A lookup can be the only observation of a broken link or a missing
// file. Completed diagnostics may still describe the open editor buffer,
// but its saved text must never be staged or replayed at a later target.
function observeFile(uri, location) {
    const saved = savedDocuments.get(documents.get(uri));
    if (saved?.location && !sameFile(saved.location, location)) {
        saved.text = null;
        delete saved.pendingSaveGeneration;
    }
    // An out-of-project link and a missing file both have no admitted
    // location. Distinguish a temporary loss from an observed change of target.
    for (const check of [localDiagnostics.get(uri), pendingDiagnostics.get(uri)]) {
        if (!check?.location) continue;
        if (!location) check.interrupted = true;
        else if (!sameFile(check.location, location)) check.retargeted = true;
    }
}

// A reload can arrive as an ordinary edit, with no save notification.
// At refresh, adopt the live revision only if the same admitted file now
// contains that exact text. Later edits must not change this snapshot.
function refreshSavedSnapshot(document) {
    const saved = savedSnapshot(document);
    if (!saved?.location || saved.version === document.version) return;
    const { uri, version } = document;
    const location = toolPolicy.documentLocation(uri, nativeRoots());
    if (!sameFile(saved.location, location) || saved.text === null) return;
    const text = document.getText();
    if (text === saved.text || !toolPolicy.matchesDisk(location, text)) return;
    savedVersions.set(document, version);
    savedDocuments.set(document, { version, location, text });
    diagnosticsFor(document).refresh(version);
    const sent = clangdDocuments.get(uri);
    if (sent) sent.pendingSave = true;
    return true;
}

function savedSnapshot(document, location) {
    const saved = savedDocuments.get(document);
    // Temporary exclusion does not move the file. A missing file or a
    // changed link requires a new open or save, even at the same version.
    if (!saved) return;
    if (!saved.location) {
        // A new file can appear without didSave. Only the original, unchanged
        // revision may acquire its first binding, and only if the bytes match.
        if (saved.version !== document.version) return saved;
        const first = location || toolPolicy.documentLocation(document.uri, nativeRoots());
        if (!first) return saved;
        const text = document.getText();
        if (!toolPolicy.matchesDisk(first, text)) {
            savedDocuments.delete(document);
            return;
        }
        saved.location = first;
        saved.text = text;
        return saved;
    }
    if (saved.text !== null && sameFile(saved.location, location || toolPolicy.savedLocation(document.uri))) return saved;
    savedDocuments.delete(document);
    // A file can return before the settings response. Retire the native
    // copy too, so reopening the same version asks for fresh diagnostics.
    forwardDidClose(document, true);
}

// An editor may restart its version count on reopen. Keep native versions
// increasing per path until the client exits, including across didClose.
function nextNativeVersion(uri, version) {
    const file = localFilePath(uri);
    const previous = nativeVersions.get(file);
    const next = previous === undefined ? version : Math.max(previous + 1, version);
    nativeVersions.set(file, next);
    return next;
}

function forwardDocument(document, trigger) {
    const { uri, languageId, version } = document;
    if (trigger !== 'change') projectAccess.delete(uri);
    const ready = clangdReady();
    const location = ready ? clangdLocation(uri) : null;
    const snapshot = savedSnapshot(document, location);
    const prior = clangdDocuments.get(uri);
    if (!ready) {
        if (trigger === 'save' && prior) prior.pendingSave = true;
        return;
    }
    const previous = restartReports.get(uri);
    const membership = prior || previous;
    if (membership && !sameLocation(membership.location, location)) {
        const physical = toolPolicy.documentLocation(uri, nativeRoots());
        forwardDidClose(document, !sameLocation(membership.location, physical));
    }
    if (!location) return;
    restartReports.delete(uri);
    const saved = sameFile(snapshot?.location, location) ? snapshot : null;

    const update = (revision, text, options = {}) => {
        const nativeVersion = nextNativeVersion(uri, revision);
        clangdClient.notify('textDocument/didChange', {
            textDocument: { uri, version: nativeVersion },
            contentChanges: [{ text }],
            ...options
        });
        clangdDocuments.set(uri, { version: revision, nativeVersion, location, saved: clangdDocuments.get(uri).saved });
    };
    if (!clangdDocuments.has(uri)) {
        const cache = diagnosticsFor(document);
        if (sameLocation(previous?.location, location)) cache.restore(previous);
        // didOpen gets a report for its own revision. If no report survived
        // for the last save, open it first and then send the current edit.
        const first = saved && !cache.saved ? saved : { version, text: document.getText() };
        const nativeVersion = nextNativeVersion(uri, first.version);
        clangdClient.notify('textDocument/didOpen', {
            textDocument: { uri, languageId, version: nativeVersion, text: first.text }
        });
        const initial = first.version === snapshot?.version ? { version: first.version, nativeVersion } : null;
        clangdDocuments.set(uri, { version: first.version, nativeVersion, location, saved: initial });
    } else if (trigger === 'save' || (prior.pendingSave && saved)) {
        const check = saved || { version, text: document.getText() };
        const sent = clangdDocuments.get(uri);
        // clangd can skip identical text after an undo even if the earlier
        // report is still in flight. An actual save retries a missing result.
        const cache = diagnosticsFor(document);
        const request = { wantDiagnostics: true, forceRebuild: true };
        if (sent.version !== check.version) {
            update(check.version, check.text, request);
        } else if (!cache.hasReport(check.version)) {
            // Request the current revision without resending the edit.
            clangdClient.notify('textDocument/didChange', {
                textDocument: { uri, version: sent.nativeVersion }, contentChanges: [], ...request
            });
        }
        const active = clangdDocuments.get(uri);
        active.saved = { version: check.version, nativeVersion: active.nativeVersion };
        active.pendingSave = false;
        clangdClient.notify('textDocument/didSave', { textDocument: { uri } });
    }
    if (clangdDocuments.get(uri).version !== version) update(version, document.getText());
}
function forwardDidClose(document, fileChanged = false) {
    const { uri } = document;
    const view = restartReports.get(uri) || clangdDiagnostics.get(uri);
    restartReports.delete(uri);
    clangdDiagnostics.delete(uri);
    // Save-only edits do not schedule a new publication. Withdraw the old
    // native view now, without dropping the editor's quick syntax hints.
    const checked = localDiagnostics.get(uri);
    const recheck = fileChanged && checked?.compiler.length;
    if (recheck) checked.interrupted = true;
    // Until a new report arrives only withdraw a visible native view
    // or a result known to belong to another target.
    if (documents.get(uri) === document && (view?.visible || view?.savedView || (recheck && checked.retargeted))) {
        publishDiagnostics(uri, documentSettings.get(uri)?.settings || globalSettings, false);
    }
    if (!clangdDocuments.delete(uri)) return;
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
    if (!clangdReady() || (uri && !document)) return undefined;
    const waitingForScope = scopedOptOuts.has(preferenceKey(uri));
    if (uri && !waitingForScope && !clangdDocuments.has(uri)) return undefined;
    let sent = uri && clangdDocuments.get(uri);
    const requestedLocation = uri && toolPolicy.documentLocation(uri, nativeRoots());
    const config = uri ? getDocumentSettings(uri) : null;
    const settings = config ? await config : globalSettings;
    if (waitingForScope && !sent) sent = clangdDocuments.get(uri);
    const current = (paths) => {
        // A revoked or replaced client can fall back to the unchanged
        // document. Never look up an old position in a different edit.
        if ((uri && (documents.get(uri) !== document || document.version !== version)) ||
            (client === clangdClient && generation !== workspaceGeneration)) {
            throw new node_1.ResponseError(node_1.LSPErrorCodes.ContentModified, 'Language server context changed');
        }
        // A first save can replace the scoped settings without incrementing
        // the text version. Check the same promise on both sides of the RPC.
        if (uri && (clangdDocuments.get(uri) !== sent ||
            !sameLocation(requestedLocation, documentSettings.get(uri)?.location) ||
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
