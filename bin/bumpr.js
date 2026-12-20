#!/usr/bin/env node
// Point d'entrée de la commande « bumpr ». Tout le programme est dans src/.
import { main } from '../src/cli.js';

main(process.argv.slice(2)).then(
  (code) => process.exit(code ?? 0),
  (err) => {
    console.error(`\nbumpr : erreur inattendue : ${err?.stack || err}`);
    process.exit(1);
  },
);
