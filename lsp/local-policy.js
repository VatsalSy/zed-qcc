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
    function inspectLocation(uri, uris) {
        const file = filePath(uri);
        const roots = approvedRoots(uris);
        if (!file || !roots) return null;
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
    function documentLocation(uri, roots) {
        const entry = inspectLocation(uri, roots);
        return entry?.root && entry.targetRoot ? entry : null;
    }
    // Only a known, wholly external file is outside the workspace search
    // obligation. Missing files and links crossing the boundary stay local.
    function externalLocation(uri, roots) {
        const entry = inspectLocation(uri, roots);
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
        externalLocation,
        rootForPath,
        rootForDocument,
        installedBasilisk,
        qccPath: executable(env.BASILISK_QCC_PATH, 'qcc'),
        clangdPath: executable(env.BASILISK_CLANGD_PATH, 'clangd'),
    };
}

// Keep the last displayed result while clangd rebuilds. It can combine a
// save and a later edit into one response for the newer document version.
class DiagnosticCache {
    visible = null;
    latest = null;
    requested = null;
    waiting = false;

    refresh(version) {
        this.requested = version;
        this.waiting = this.latest?.version !== version;
        this.visible = this.latest;
    }

    record(version, all, filtered, versioned = true) {
        this.latest = { version, all, filtered, versioned };
        return this.latest;
    }

    show(report, settings) {
        if (report !== this.latest) return false;
        if (!settings.diagnosticsOnType &&
            !(settings.diagnosticsOnSave && (this.waiting || this.requested === report.version))) return false;
        // An unversioned empty notification can belong to the previous tab.
        if (report.versioned || report.all.length) this.waiting = false;
        this.visible = report;
        return true;
    }
}

module.exports = { createPolicy, contains, filePath, openDocument, DiagnosticCache };
