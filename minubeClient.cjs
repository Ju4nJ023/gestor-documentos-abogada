const REQUEST_TIMEOUT_MS = 8000;

async function checkMiNubeConnection(baseUrl, syncToken, fetchImpl = globalThis.fetch) {
    const url = String(baseUrl || '').trim().replace(/\/+$/, '');
    const token = String(syncToken || '').trim();

    if (!url || !token) {
        return {
            configured: false,
            connected: false,
            message: 'Configura MINUBE_URL y MINUBE_SYNC_TOKEN en el archivo .env del servidor.'
        };
    }

    let parsedUrl;
    try {
        parsedUrl = new URL(url);
    } catch {
        throw new Error('MINUBE_URL no contiene una URL válida.');
    }

    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
        throw new Error('MINUBE_URL debe empezar por http:// o https://.');
    }

    let response;
    try {
        response = await fetchImpl(`${url}/api/sync/manifest`, {
            headers: {
                Authorization: `Bearer ${token}`,
                Accept: 'application/json'
            },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
    } catch (error) {
        if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
            throw new Error('MiNube tardó demasiado en responder. Comprueba que el servidor esté encendido.');
        }
        throw new Error('No se pudo conectar con MiNube. Comprueba MINUBE_URL y que el servidor esté encendido.');
    }

    if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
            throw new Error('MiNube rechazó el token. Genera uno nuevo y actualiza MINUBE_SYNC_TOKEN.');
        }
        throw new Error(`MiNube respondió con HTTP ${response.status}.`);
    }

    let manifest;
    try {
        manifest = await response.json();
    } catch {
        throw new Error('MiNube respondió con datos que no son JSON válido.');
    }

    if (!manifest.files || typeof manifest.files !== 'object') {
        throw new Error('La respuesta de MiNube no contiene un manifiesto de archivos válido.');
    }

    return {
        configured: true,
        connected: true,
        fileCount: Object.keys(manifest.files).length,
        folderCount: Array.isArray(manifest.folders) ? manifest.folders.length : 0
    };
}

module.exports = { checkMiNubeConnection };
