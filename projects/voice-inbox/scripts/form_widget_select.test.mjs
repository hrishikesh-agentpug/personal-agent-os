import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', 'public', 'app.js'), 'utf8');

function formBlock() {
  const start = src.indexOf("case 'form': {");
  assert.ok(start >= 0, "case 'form': { not found");
  const rest = src.slice(start + 10);
  const m = rest.match(/\n\s*case '[a-z_]+': \{/);
  return src.slice(start, m ? start + 10 + m.index : undefined);
}

test('form choice rows reflect the selected answer', () => {
  const block = formBlock();
  const rowStart = block.indexOf("class: 'option form-option'");
  assert.ok(rowStart >= 0, 'choice row not found');
  const row = block.slice(rowStart, rowStart + 400);
  assert.ok(!row.includes("'aria-checked': 'false'"), 'aria-checked still hard-coded false');
  assert.match(row, /'aria-checked':[^\n]*answers\[step\.id\]/);
});

test('form choice rows render the filled dot and register in optionEls', () => {
  const block = formBlock();
  assert.ok(block.includes('option-dot-fill'), 'no option-dot-fill');
  assert.match(block, /optionEls\[step\.id\]\s*=|optionEls\[step\.id\]\.push/);
});

test('form seeds answers from preselected and the draft', () => {
  const block = formBlock();
  assert.ok(block.includes('preselected'), 'preselected ignored');
  const after = block.slice(block.indexOf('readFormDraft(req.request_id)') + 30);
  assert.match(after, /\bdraft\b/, 'draft never used after read');
});
