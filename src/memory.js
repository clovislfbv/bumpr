// Mémoire des recettes de migration (~/.bumpr/memory.json), partagée entre projets :
// une migration validée une fois (ex. « axios 0.x -> 1.x ») aide les corrections suivantes.
import fs from 'node:fs';
import path from 'node:path';
import { majorOf } from './versions.js';

export class RecipeMemory {
  constructor(home) {
    this.file = path.join(home, 'memory.json');
    try {
      this.data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      this.data = { recipes: {} };
    }
  }

  static key(osv, pkg, from, to) {
    return `${osv}:${String(pkg).toLowerCase()}:${majorOf(from || '0')}->${majorOf(to || '0')}`;
  }

  recall(osv, pkg, from = null, to = null) {
    const prefix = `${osv}:${String(pkg).toLowerCase()}:`;
    const exact = from && to ? this.data.recipes[RecipeMemory.key(osv, pkg, from, to)] : null;
    if (exact) return exact.rules.map((r) => `${pkg} : ${r}`);
    return Object.entries(this.data.recipes)
      .filter(([k]) => k.startsWith(prefix))
      .flatMap(([, v]) => v.rules.map((r) => `${pkg} : ${r}`))
      .slice(0, 4);
  }

  learn(osv, upgrades, recipes) {
    let n = 0;
    for (const u of upgrades) {
      const rules = recipes[String(u.package).toLowerCase()];
      if (!rules?.length) continue;
      this.data.recipes[RecipeMemory.key(osv(u), u.package, u.from, u.to)] = { rules, learnedAt: new Date().toISOString(), from: u.from, to: u.to };
      n++;
    }
    if (n) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
    }
    return n;
  }
}
