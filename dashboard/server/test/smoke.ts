import { Warehouse } from '../src/warehouse.ts';
const w = new Warehouse();
const t0 = Date.now();
await w.load({ onProgress: s => console.log(((Date.now() - t0) / 1000).toFixed(0) + 's', s) });
const D = w.dates.length - 1;
console.log(w.dates[0], w.dates[D], 'cal', w.cal.length, 'n', w.concentration.n[D], 'top10', w.concentration.top10[D].toFixed(2), 'eqW', w.concentration.eqWeight[D].toFixed(2));
let lvl = 1; for (let t = 1; t <= D; t++) if (!isNaN(w.indexRet[t])) lvl *= 1 + w.indexRet[t];
console.log('index total', lvl.toFixed(3), 'mincov', Math.min(...[...w.indexCov].filter(x => !isNaN(x))).toFixed(3), 'changes', w.changes.length);
console.log([...w.sectorWeights].map(([s, a]) => s + ':' + a[D].toFixed(2)).join(' | '));
