'use strict';

// These values come from the server process environment, not LSP settings.
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

function localDirectory(value) {
    if (typeof value !== 'string' || !path.isAbsolute(value)) return null;
    try {
        const real = fs.realpathSync(value);
        return fs.statSync(real).isDirectory() ? real : null;
    } catch {
        return null;
    }
}

function filePath(uri) {
    try {
        return fileURLToPath(uri);
    } catch {
        return null;
    }
}

// clangd and the editor need not use the same percent-encoding.
function openDocument(documents, uri) {
    const exact = documents.get(uri);
    if (exact) return exact;
    const target = filePath(uri);
    if (!target) return null;
    const matches = documents.all().filter(doc => filePath(doc.uri) === target);
    return matches.length === 1 ? matches[0] : null;
}

function contains(root, candidate) {
    const relative = path.relative(root, candidate);
    return relative !== '..' &&
        !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function createPolicy(env) {
    const allowed = new Set(
        (env.BASILISK_QCC_TRUSTED_ROOTS || '').split(path.delimiter)
            .map(localDirectory).filter(Boolean)
    );
    const installedBasilisk = localDirectory(env.BASILISK);
    // Do not fall back to a project-relative configured path.
    const executable = (value, fallback) =>
        value === undefined ? fallback : path.isAbsolute(value) ? value : '';
    function approvedRoots(uris) {
        if (!uris.length) return null;
        const roots = uris.map(uri => localDirectory(filePath(uri)));
        return roots.every(root => root && allowed.has(root)) ? roots : null;
    }
    function ownerOf(real, roots) {
        return roots.filter(root => contains(root, real))
            .sort((a, b) => b.length - a.length)[0] || null;
    }
    function rootForPath(candidate, uris) {
        const roots = approvedRoots(uris);
        if (!roots || !candidate) return null;
        try {
            return ownerOf(fs.realpathSync(candidate), roots);
        } catch {
            return null;
        }
    }
    function inspectLocation(uri, roots) {
        const file = filePath(uri);
        if (!file || !roots?.length) return null;
        try {
            // Resolve the parent separately: qcc includes this directory
            // even when the final component is a link to another project.
            const directory = fs.realpathSync(path.dirname(file));
            const target = fs.realpathSync(file);
            const root = ownerOf(directory, roots);
            const targetRoot = ownerOf(target, roots);
            if (!fs.statSync(target).isFile()) return null;
            return { directory, target, root, targetRoot };
        } catch {
            return null;
        }
    }
    function documentLocation(uri, uris) {
        const entry = inspectLocation(uri, approvedRoots(uris));
        return entry?.root && entry.targetRoot ? entry : null;
    }
    // Identity for the local saved-text cache only. Folder membership and
    // clangd permissions are checked separately at the point of use.
    const configured = Array.from(allowed);
    function savedLocation(uri) {
        const entry = inspectLocation(uri, configured);
        if (!entry?.root || !entry.targetRoot) return null;
        return { directory: entry.directory, target: entry.target };
    }
    // Only a known, wholly external file is outside the workspace search
    // obligation. Missing files and links crossing the boundary stay local.
    function externalLocation(uri, uris) {
        const entry = inspectLocation(uri, approvedRoots(uris));
        return entry && !entry.root && !entry.targetRoot ? entry : null;
    }
    function rootForDocument(uri, roots) {
        return documentLocation(uri, roots)?.root ?? null;
    }
    return {
        allowsWorkspace: uris => approvedRoots(uris) !== null,
        allowsDocument: (uri, roots) => rootForDocument(uri, roots) !== null,
        approvedRoots,
        documentLocation,
        savedLocation,
        externalLocation,
        rootForPath,
        rootForDocument,
        installedBasilisk,
        qccPath: executable(env.BASILISK_QCC_PATH, 'qcc'),
        clangdPath: executable(env.BASILISK_CLANGD_PATH, 'clangd'),
    };
}

// A saved report and a newer edit can arrive in either order. Keep both
// until the editor selects a diagnostic view or saves another revision.
class DiagnosticCache {
    visible = null;
    reportedText = null;
    latest = null;
    saved = null;
    requested = null;

    refresh(version) {
        if (this.requested === version) return;
        this.requested = version;
        this.saved = this.latest?.version === version ? this.latest : null;
    }

    restore(previous) {
        this.visible = previous.visible;
        if (previous.saved?.version === this.requested) this.saved = previous.saved;
    }

    record(version, all, filtered, currentVersion) {
        const report = { version, all, filtered };
        if (version === currentVersion) this.latest = report;
        if (version === this.requested) this.saved = report;
        return report;
    }

    match(settings, version) {
        if (settings.diagnosticsOnType) return this.latest?.version === version ? this.latest : null;
        return settings.diagnosticsOnSave ? this.saved : null;
    }

    display(settings, version) {
        if (!settings.diagnosticsOnType && !settings.diagnosticsOnSave) return null;
        this.visible = this.match(settings, version) || this.visible;
        return this.visible;
    }
}

module.exports = { createPolicy, contains, filePath, openDocument, DiagnosticCache };
