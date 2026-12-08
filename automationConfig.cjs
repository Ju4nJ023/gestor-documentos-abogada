/**
 * La vigilancia automática (escaneo inicial + fs.watch sobre Descargas, Escritorio y Documentos) MUEVE archivos
 * de esas carpetas a la carpeta de casos. Por seguridad está APAGADA por defecto: si alguien extrae documentos
 * de un cliente en Descargas, LexVault no los toca por su cuenta.
 *
 * Para activarla hay que pedirlo expresamente con LEXVAULT_AUTOMATION=true.
 * LEXVAULT_SKIP_AUTOMATION=true la desactiva siempre (lo usan las pruebas).
 */
function isAutomationEnabled(env = process.env) {
    return env.LEXVAULT_AUTOMATION === 'true' && env.LEXVAULT_SKIP_AUTOMATION !== 'true';
}

module.exports = { isAutomationEnabled };
