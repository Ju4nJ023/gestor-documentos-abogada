#!/usr/bin/env node
/**
 * Crea el "kit" para la persona que entrega los documentos (la madre): una carpeta con ENTREGAR, RESULTADO y un LEEME.txt
 * con instrucciones muy simples. Se copia a un USB (o a una carpeta que se sincronice). NO contiene ningún programa:
 * solo carpetas y un texto, así que no hace falta instalar nada en su ordenador.
 *
 * Uso:  node scripts/crearKitMadre.cjs [carpeta_destino]
 *       (por defecto: C:\Users\<tú>\Kit_Madre)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ensureBuzonFolders } = require('../buzonService.cjs');

const target = path.resolve(process.argv[2] || path.join(os.homedir(), 'Kit_Madre'));
const { inbox, outbox } = ensureBuzonFolders(target);

console.log('Kit creado en:', target);
console.log('  ENTREGAR  ->', inbox);
console.log('  RESULTADO ->', outbox);
console.log('  LEEME.txt ->', path.join(target, 'LEEME.txt'));
console.log('\nCopia esta carpeta entera a un USB (idealmente cifrado) o a la carpeta que vayáis a sincronizar.');
console.log('Para la prueba: no metáis asuntos penales, de familia ni de menores, y que ella conserve siempre los originales.');
