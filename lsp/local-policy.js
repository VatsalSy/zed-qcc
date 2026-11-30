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
    function allowsWorkspace(uris) {
        return uris.length > 0 && uris.every(uri => {
            const root = localDirectory(filePath(uri));
            return root !== null && allowed.has(root);
        });
    }
    function allowsDocument(uri, roots) {
        if (!allowsWorkspace(roots)) return false;
        const file = filePath(uri);
        if (!file) return false;
        try {
            const real = fs.realpathSync(file);
            return roots.some(rootUri => contains(localDirectory(filePath(rootUri)), real));
        } catch {
            return false;
        }
    }
    return {
        allowsWorkspace,
        allowsDocument,
        installedBasilisk,
        qccPath: executable(env.BASILISK_QCC_PATH, 'qcc'),
        clangdPath: executable(env.BASILISK_CLANGD_PATH, 'clangd'),
    };
}

module.exports = { createPolicy };
