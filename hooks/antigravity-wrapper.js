#!/usr/bin/env node
'use strict';

const path = require('path');

try {
  require(path.join(__dirname, 'session-start-hook.js')).runSessionStartHook({
    platform: 'antigravity',
  });
} catch (_) {
  process.stdout.write(JSON.stringify({ injectSteps: [] }));
}
