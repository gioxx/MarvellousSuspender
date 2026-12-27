import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const FIXTURES = new URL('../fixtures/', import.meta.url);
const PAGES = new Set(['page.html', 'other.html', 'loading.html', 'icon.html']);

// The icon of icon.html, 16x16 and red. Served over http and with no CORS header, as on most
// sites: the extension cannot read it from the tab, only from Chrome's favicon store.
const ICON = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGO4IydHEmIY1TCqYfhqAACaMxgQdGu1YAAAAABJRU5ErkJggg==', 'base64');

// Serves the fixture pages on 127.0.0.1, on a port the system picks.
export async function startFixtureServer() {
  const server = createServer((request, response) => {
    const name = new URL(request.url, 'http://127.0.0.1').pathname.slice(1);
    if (name === 'icon.png') {
      response.writeHead(200, { 'content-type': 'image/png' }).end(ICON);
      return;
    }
    if (name === 'slow.png') {
      // The loading fixture references this image without answering it. That keeps the
      // tab status at "loading" until a test closes the tab.
      return;
    }
    if (!PAGES.has(name)) {
      response.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      return;
    }
    // A page asked for with ?unanswered never gets its answer: until a test closes the tab,
    // it is one that is still opening.
    if (request.url.endsWith('?unanswered')) return;
    readFile(new URL(name, FIXTURES)).then(
      (body) => response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(body),
      () => response.writeHead(500, { 'content-type': 'text/plain' }).end('unreadable fixture'),
    );
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    url: (name) => `${origin}/${name}`,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    }),
  };
}
