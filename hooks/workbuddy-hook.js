#!/usr/bin/env node
'use strict';

const path = require('path');

try {
  require(path.join(__dirname, 'session-start-hook.js')).runSessionStartHook({
    platform: 'workbuddy',
  });
} catch (_) {
  process.stdout.write(JSON.stringify({ continue: true }));
}
