#!/usr/bin/env node
// Shortcut for `torch-app mock`.
process.argv.splice(2, 0, 'mock');
await import('./torch-app.js');
