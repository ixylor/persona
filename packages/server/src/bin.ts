#!/usr/bin/env node
import { processIo } from './cli/io';
import { main } from './cli/main';

void main(process.argv.slice(2), processIo).then((code) => {
  process.exitCode = code;
});
