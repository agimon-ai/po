const which = process.argv[2];
const m = await import(
  which === 'head' ? './.tmp-head-src/schemas/builtinApiContracts.ts' : './src/schemas/builtinApiContracts.ts'
);
const a = await import('./src/exports/apiContracts.ts');
const c = a.parseApiContract(m.builtinApiContract);
process.stdout.write(`${a.canonicalContractJson(c)}\n`);
