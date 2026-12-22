// Browsers keep old copies of files for a while. The ?v= in index.html changes with
// each file's contents, so a new page never runs with an old stylesheet or script.
const test = require('node:test');
const assert = require('node:assert');
const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { join } = require('node:path');

const read = name => readFileSync(join(__dirname, '..', name), 'utf8').replace(/\r\n/g, '\n');

for (const name of ['style.css', 'layout.js', 'faces.js', 'app.js']) {
  test(`index.html has the current version of ${name}`, () => {
    const wanted = `${name}?v=${createHash('sha256').update(read(name)).digest('hex').slice(0, 8)}`;
    assert.ok(read('index.html').includes(`"${wanted}"`), `use "${wanted}" in index.html`);
  });
}
