/** Files of the small "Taskboard" web app that the scripted demo agents write (see demo-provider.ts). */

export const scaffold: Record<string, string> = {
  "package.json": JSON.stringify(
    { name: "taskboard", version: "1.0.0", private: true, type: "module", scripts: { dev: "vite --host 127.0.0.1", build: "vite build", test: "node --test", "test:e2e": "node --test e2e/page.js" }, devDependencies: { vite: "^7.0.0" } },
    null,
    2,
  ),
  ".gitignore": "node_modules/\ndist/\n",
  "index.html": `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Taskboard</title>
    <link rel="icon" href="data:," />
    <link rel="stylesheet" href="/src/style.css" />
  </head>
  <body>
    <div id="app">Taskboard</div>
    <script type="module" src="/src/main.js"></script>
  </body>
</html>
`,
  // Not named *.test.js, so `npm test` does not run it with the unit tests.
  "e2e/page.js": `import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

test('the dev server delivers the page and its script', async () => {
  const server = await createServer({ server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' });
  await server.listen();
  try {
    const base = 'http://127.0.0.1:' + server.httpServer.address().port;
    assert.match(await (await fetch(base + '/')).text(), /<title>Taskboard/);
    assert.equal((await fetch(base + '/src/main.js')).status, 200);
  } finally {
    await server.close();
  }
});
`,
  "src/main.js": "// The user interface is added by the board-ui task.\n",
  "src/style.css": "body { font-family: system-ui, sans-serif; margin: 0; }\n",
  "test/smoke.test.js": "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\n\ntest('page has a title', () => assert.match(readFileSync('index.html', 'utf8'), /<title>Taskboard/));\n",
};

export const board: Record<string, string> = {
  "src/board.js": `export const COLUMNS = ['To do', 'In progress', 'Done'];

export function moveCard(cards, id, column) {
  if (!COLUMNS.includes(column)) throw new Error('unknown column: ' + column);
  return cards.map((c) => (c.id === id ? { ...c, column } : c));
}

export const byColumn = (cards, column) => cards.filter((c) => c.column === column);
`,
  "test/board.test.js": `import test from 'node:test';
import assert from 'node:assert/strict';
import { byColumn, moveCard } from '../src/board.js';

const cards = [{ id: 1, title: 'Plan', column: 'To do' }];

test('moves a card', () => assert.equal(byColumn(moveCard(cards, 1, 'Done'), 'Done').length, 1));
test('rejects an unknown column', () => assert.throws(() => moveCard(cards, 1, 'Nowhere')));
`,
};

export const filters: Record<string, string> = {
  "src/filters.js": `export function filterCards(cards, { text = '', label = null } = {}) {
  const q = text.trim().toLowerCase();
  return cards.filter((c) => c.title.toLowerCase().includes(q) && (!label || c.label === label));
}
`,
  "test/filters.test.js": `import test from 'node:test';
import assert from 'node:assert/strict';
import { filterCards } from '../src/filters.js';

const cards = [{ title: 'Write docs', label: 'docs' }, { title: 'Fix login', label: 'bug' }];

test('filters by text', () => assert.equal(filterCards(cards, { text: 'LOGIN' }).length, 1));
test('filters by label', () => assert.equal(filterCards(cards, { label: 'docs' })[0].title, 'Write docs'));
`,
};

/** First version: a session never expires. The reviewer finds it and the repair adds the expiry. */
export const session: Record<string, string> = {
  "src/session.js": `export const createSession = (user) => ({ user });

export const isValid = (session) => Boolean(session?.user);
`,
  "test/session.test.js": `import test from 'node:test';
import assert from 'node:assert/strict';
import { createSession, isValid } from '../src/session.js';

test('a new session is valid', () => assert.equal(isValid(createSession('sam')), true));
test('no session is not valid', () => assert.equal(isValid(null), false));
`,
};

export const sessionFixed: Record<string, string> = {
  "src/session.js": `const DAY = 24 * 60 * 60 * 1000;

export const createSession = (user, now = Date.now()) => ({ user, expiresAt: now + DAY });

export const isValid = (session, now = Date.now()) => Boolean(session?.user) && session.expiresAt > now;
`,
  "test/session.test.js": `${session["test/session.test.js"]}test('a session expires after a day', () => assert.equal(isValid(createSession('sam', 0), 25 * 3600 * 1000), false));
`,
};

const MOBILE_FIX = "\n@media (max-width: 900px) {\n  .columns { grid-template-columns: 1fr; }\n  header { flex-wrap: wrap; }\n  header input { flex: 1 1 100%; order: 3; }\n}\n";

/** First version: three fixed columns, wider than a phone. Visual QA finds it in the mobile screenshot. */
export const ui: Record<string, string> = {
  "src/style.css": `:root { color-scheme: light; }
* { box-sizing: border-box; }
body { margin: 0; font: 15px/1.5 system-ui, sans-serif; background: #f3f4f8; color: #1d2433; }
header { display: flex; align-items: center; gap: 16px; padding: 16px 28px; background: #fff; border-bottom: 1px solid #e3e6ee; }
h1 { font-size: 20px; margin: 0; }
header input { flex: 1; max-width: 340px; margin-left: auto; padding: 9px 14px; border: 1px solid #d5d9e4; border-radius: 9px; font: inherit; }
.user { width: 34px; height: 34px; border-radius: 50%; background: #4f46e5; color: #fff; display: grid; place-items: center; font-weight: 600; }
.columns { display: grid; grid-template-columns: repeat(3, minmax(260px, 1fr)); gap: 20px; padding: 28px; }
.column { background: #e9ebf2; border-radius: 14px; padding: 14px; }
h2 { font-size: 14px; margin: 2px 4px 12px; display: flex; justify-content: space-between; color: #4a5268; }
.card { background: #fff; border-radius: 10px; padding: 14px; margin-bottom: 10px; box-shadow: 0 1px 3px rgb(20 30 60 / 12%); }
.card p { margin: 0 0 10px; font-weight: 550; }
.label { font-size: 12px; padding: 2px 9px; border-radius: 99px; background: #e0e7ff; color: #3730a3; }
.label.bug { background: #fee2e2; color: #991b1b; }
.label.docs { background: #dcfce7; color: #166534; }
`,
  "src/main.js": `import { COLUMNS, byColumn, moveCard } from './board.js';
import { filterCards } from './filters.js';
import { createSession, isValid } from './session.js';

const session = createSession('Sam');
let cards = JSON.parse(localStorage.getItem('cards') ?? 'null') ?? [
  { id: 1, title: 'Draw the first wireframes', label: 'design', column: 'Done' },
  { id: 2, title: 'Sign-in page', label: 'feature', column: 'Done' },
  { id: 3, title: 'Drag cards between columns', label: 'feature', column: 'In progress' },
  { id: 4, title: 'Search forgets its text on reload', label: 'bug', column: 'In progress' },
  { id: 5, title: 'Write the getting-started guide', label: 'docs', column: 'To do' },
  { id: 6, title: 'Dark mode', label: 'design', column: 'To do' },
  { id: 7, title: 'Invite people to a project', label: 'feature', column: 'To do' },
];
let text = '';

const app = document.querySelector('#app');
app.innerHTML = '<header><h1>Taskboard</h1><input type="search" aria-label="Filter cards" placeholder="Filter cards"><span class="user"></span></header><main class="columns"></main>';
app.querySelector('.user').textContent = isValid(session) ? session.user[0] : '?';
app.querySelector('input').addEventListener('input', (e) => { text = e.target.value; render(); });

function render() {
  const main = app.querySelector('main');
  main.replaceChildren(...COLUMNS.map((name) => {
    const shown = byColumn(filterCards(cards, { text }), name);
    const col = document.createElement('section');
    col.className = 'column';
    col.innerHTML = '<h2><span></span><span></span></h2>';
    col.querySelector('h2').children[0].textContent = name;
    col.querySelector('h2').children[1].textContent = shown.length;
    col.addEventListener('dragover', (e) => e.preventDefault());
    col.addEventListener('drop', (e) => {
      cards = moveCard(cards, Number(e.dataTransfer.getData('id')), name);
      localStorage.setItem('cards', JSON.stringify(cards));
      render();
    });
    for (const c of shown) {
      const el = document.createElement('article');
      el.className = 'card';
      el.draggable = true;
      el.innerHTML = '<p></p><span class="label"></span>';
      el.querySelector('p').textContent = c.title;
      el.querySelector('span').textContent = c.label;
      el.querySelector('span').classList.add(c.label);
      el.addEventListener('dragstart', (e) => e.dataTransfer.setData('id', c.id));
      col.append(el);
    }
    return col;
  }));
}
render();
`,
};

export const uiFixed: Record<string, string> = { "src/style.css": ui["src/style.css"] + MOBILE_FIX };

export const docs: Record<string, string> = {
  "README.md": `# Taskboard

A small task board with sign-in sessions, three columns, drag and drop, filtering and storage in the browser.

## Install

Run \`npm install\`.

## Usage

Run \`npm run dev\` and open the printed address. Drag cards between columns and type in the search field to filter them.

## Test

Run \`npm test\` (uses the built-in node:test runner).

## Project structure

- src/board.js, src/filters.js, src/session.js - logic
- src/main.js, src/style.css - user interface
- test/ - unit tests
`,
};
