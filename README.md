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

## Organización automática selectiva

El robot vigila las carpetas estándar de Descargas, Escritorio y Documentos. Los PDF y documentos Word solo se mueven si el filtro los identifica como jurídicos. Las fotos y los vídeos solo se archivan si el nombre del archivo o el análisis visual los asocia a un expediente existente; si no hay una asociación clara, permanecen en su carpeta original. El audio requiere que el nombre del archivo coincida con un expediente.

Para ensayar cambios del robot sin escanear ni vigilar carpetas personales, inicia los servicios con `LEXVAULT_SKIP_AUTOMATION=true`.

## Uso local sin cuenta

LexVault no pide usuario ni contraseña. Al abrir la interfaz en este ordenador, el servidor crea una sesión local temporal y mantiene la protección CSRF de las operaciones. Tanto el servidor como Vite escuchan solo en `127.0.0.1`; otros ordenadores de la red no pueden acceder.

Para una prueba técnica sin iniciar la IA ni escanear carpetas, ejecuta desde PowerShell:

```powershell
$env:LEXVAULT_SKIP_AUTOMATION = 'true'
npm run full
```

Este modo es solo para el ordenador que ejecuta LexVault. No cambies el servidor para escuchar en la red local sin volver a implantar autenticación y HTTPS. El SQL de Supabase mantiene las tablas y el bucket privados y bloquea el acceso anónimo; la sincronización actual con clave anon no funcionará hasta configurar autenticación privada. No introduzcas una clave `service_role` en la aplicación.
