#!/usr/bin/env node
// Regenerates docs/voice-inbox-task-states.md from the BUILT ledger spec
// (request-status wave 1). Run from projects/voice-inbox after `npm run build`.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { renderTaskStateChart, TASK_CHART_DOC_PATH } = await import('../dist/task-chart.js');
const repoRoot = join(here, '..', '..', '..');
writeFileSync(join(repoRoot, TASK_CHART_DOC_PATH), renderTaskStateChart(), 'utf8');
console.log(`wrote ${TASK_CHART_DOC_PATH}`);
