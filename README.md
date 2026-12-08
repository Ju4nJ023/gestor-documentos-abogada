# React + TypeScript + Vite

This template provides a minimal setup to get React working in Vite with HMR and some Oxlint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the Oxlint configuration

If you are developing a production application, we recommend enabling type-aware lint rules by installing `oxlint-tsgolint` and editing `.oxlintrc.json`:

```json
{
  "$schema": "./node_modules/oxlint/configuration_schema.json",
  "plugins": ["react", "typescript", "oxc"],
  "options": {
    "typeAware": true
  },
  "rules": {
    "react/rules-of-hooks": "error",
    "react/only-export-components": ["warn", { "allowConstantExport": true }]
  }
}
```

See the [Oxlint rules documentation](https://oxc.rs/docs/guide/usage/linter/rules) for the full list of rules and categories.

## Conexión de prueba con MiNube

La aplicación puede consultar el manifiesto de MiNube desde el servidor Node local. Esta comprobación es de solo lectura y muestra cantidades; no sube ni descarga documentos.

1. En MiNube, genera un token de sincronización desde la configuración.
2. Añade `MINUBE_URL` y `MINUBE_SYNC_TOKEN` al `.env` local de este proyecto.
3. Reinicia el servidor Node y pulsa **Comprobar** en la ventana de configuración de nube.

El token debe permanecer en `.env` del backend. No lo guardes en `VITE_*`, `localStorage` ni en el código del navegador, y no lo compartas en chats ni repositorios.

Para comprobar solo la conexión sin iniciar la IA ni escanear/vigilar carpetas, abre PowerShell en la carpeta del proyecto y ejecuta:

```powershell
$env:LEXVAULT_SKIP_AUTOMATION = 'true'
node robot.cjs
```

Este modo temporal mantiene disponibles los endpoints de la API, pero omite el procesamiento automático de archivos. Cierra el servidor con `Ctrl+C` cuando termines.

## Vigilancia automática (apagada por defecto)

La vigilancia de las carpetas de Descargas, Escritorio y Documentos **MUEVE** los archivos que clasifica, por eso **está apagada por defecto**: LexVault no toca nada por su cuenta. Para activarla hay que pedirlo expresamente con `LEXVAULT_AUTOMATION=true`. En ese modo, los PDF y documentos Word solo se mueven si el filtro los identifica como jurídicos; las fotos y los vídeos solo se archivan si se asocian a un expediente existente.

`LEXVAULT_SKIP_AUTOMATION=true` desactiva siempre la vigilancia y la comprobación de la IA (lo usan las pruebas).

## Clasificación de documentos

Cada documento acaba en uno de tres estados, y nunca se descarta en silencio:

- **Jurídico**: se archiva en `Cliente / Asunto / Categoría`. Solo se aprueba solo con juzgado y número de autos en el texto, o con la IA y las reglas de acuerdo.
- **Personal**: no se archiva, solo si las reglas y la IA coinciden.
- **Dudoso** (escaneado sin leer, IA y reglas en desacuerdo, IA no disponible): va al cliente **Por Revisar**, marcado para revisión manual. LexVault no tiene OCR, así que los PDF escaneados quedan aquí.

Cada documento guarda cómo se decidió (quién, por qué, qué frase del texto), visible en su ficha y en el resultado de cada subida.

## Buzón de entrega y devolución

Para documentos que llegan de otra persona (por USB, carpeta compartida o sincronización): carpeta `Buzon_LexVault` en tu carpeta de usuario, con `ENTREGAR` y `RESULTADO`.

1. La persona deja **copias** en `ENTREGAR`. LexVault nunca escribe, mueve ni borra nada ahí.
2. En la interfaz, **Buzón de entrega y devolución → Procesar buzón** (manual: no hay vigilancia continua).
3. El lote ordenado queda en `RESULTADO/<lote>`: `Cliente / Asunto / Categoría`, una carpeta `No archivados`, un `indice.csv` (Excel) y, al final, `LISTO.txt`.
4. **Purgar lote** borra del equipo lo que el buzón creó para ese lote y comprueba que no queda nada. No toca `ENTREGAR`.

Es idempotente (huella SHA-256 de cada archivo) y espera a que los archivos terminen de copiarse. `node scripts/crearKitMadre.cjs` crea una carpeta lista para copiar a un USB, sin programas. Variables: `BUZON_DIR` (carpeta del buzón). Los registros se guardan en la carpeta de casos, fuera de OneDrive.

**Guarda contra cambios masivos**: si muchos archivos ya entregados cambian de contenido de golpe (5 o más y al menos el 30 % de ENTREGAR), o aparecen archivos con extensiones típicas de cifrado malicioso (`.locked`, `.encrypted`, `.crypt`...), el lote se **pausa** antes de procesar nada y se pide confirmación. Es una red de seguridad, **no una defensa completa**: un cifrado lento (pocos archivos por tanda) o que renombre los archivos no la dispara, y puede dar falsos avisos con nombres genéricos repetidos. No sustituye a tener un equipo actualizado, antivirus y copias de seguridad aparte.

**Antes de usar documentos reales de clientes**: acuerdo escrito de la abogada responsable, equipo con Windows actualizado, disco cifrado o USB cifrado, y un ensayo previo con documentos inventados que incluya la purga.

## Uso local sin cuenta

LexVault no pide usuario ni contraseña. Al abrir la interfaz en este ordenador, el servidor crea una sesión local temporal y mantiene la protección CSRF de las operaciones. Tanto el servidor como Vite escuchan solo en `127.0.0.1`; otros ordenadores de la red no pueden acceder.

Para una prueba técnica sin iniciar la IA ni escanear carpetas, ejecuta desde PowerShell:

```powershell
$env:LEXVAULT_SKIP_AUTOMATION = 'true'
npm run full
```

Este modo es solo para el ordenador que ejecuta LexVault. No cambies el servidor para escuchar en la red local sin volver a implantar autenticación y HTTPS. El SQL de Supabase mantiene las tablas y el bucket privados y bloquea el acceso anónimo; la sincronización actual con clave anon no funcionará hasta configurar autenticación privada. No introduzcas una clave `service_role` en la aplicación.
