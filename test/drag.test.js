'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const appSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const attachDragSource = appSource.match(/^ {2}function attachDrag\([\s\S]*?^ {2}\}$/m)[0];

// Minimal element chain: each entry is 'tag' or 'tag.class', innermost first.
function fakeTarget(chain) {
  return {
    closest(selectors) {
      const wanted = selectors.split(',').map((s) => s.trim());
      return chain.find((el) => {
        const [tag, cls] = el.split('.');
        return wanted.includes(tag) || (cls && wanted.includes(`.${cls}`));
      }) || null;
    },
  };
}

function dragRight(chain) {
  const handlers = {};
  const performed = [];
  const attachDrag = vm.runInNewContext(
    `let busy = false; let dragging = null; const DRAG_THRESHOLD = 110;\n${attachDragSource}\nattachDrag;`,
    { animateAction: (action) => performed.push(action.id) }
  );
  const card = {
    style: {},
    querySelector: () => null,
    setPointerCapture() {},
    addEventListener: (type, fn) => { handlers[type] = fn; },
  };
  attachDrag(card, [{ id: 'keep', direction: 'right' }, { id: 'reject', direction: 'left' }]);
  handlers.pointerdown({ target: fakeTarget(chain), clientX: 0, clientY: 0, pointerId: 1 });
  handlers.pointermove({ clientX: 200, clientY: 0 });
  handlers.pointerup();
  return performed;
}

test('dragging on the preview image swipes the card', () => {
  assert.deepEqual(dragRight(['img', 'div.preview', 'div.card']), ['keep']);
});

test('dragging inside scrollable text does not swipe the card', () => {
  assert.deepEqual(dragRight(['pre.archive-listing', 'div.preview', 'div.card']), []);
  assert.deepEqual(dragRight(['p.doc-para', 'div.split-body', 'div.card']), []);
});
