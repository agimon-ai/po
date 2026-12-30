// Compiler-free, so loading the isolate does not load rolldown before the first script runs.

/** Called at the top of every loop body and function body; throws once the run must stop. */
export const GUARD_NAME = '__po_g';
/** Every `import(x)` becomes a call to this host function, which loads another script body. */
export const IMPORT_NAME = '__po_import';
