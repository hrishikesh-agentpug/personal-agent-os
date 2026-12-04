// Node 22 treats `node --test <dir>/` as "run that directory as a module",
// which resolves to this file. It loads every test file of the suite.
'use strict';

Promise.all([
  import('./receiver.test.mjs'),
  import('./forwarder.e2e.test.mjs'),
  import('./hardening.test.mjs'),
]).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
