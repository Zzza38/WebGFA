// Runs in its own process so Next's runtime settings apply only to Messages.
const { createServer } = require('node:http');
const { createRequire } = require('node:module');
const path = require('node:path');
const localRequire = createRequire(path.join(process.cwd(), 'package.json'));
const app = localRequire('next')({ dev: false, dir: process.cwd(), hostname: '127.0.0.1' });
const handle = app.getRequestHandler();
process.on('disconnect', () => process.exit(0));
app.prepare().then(() => {
  const server = createServer((request, response) => {
    if (request.headers['x-webgfa-bridge'] !== process.env.WEBGFA_CHAT_SECRET) {
      response.writeHead(403).end();
      return;
    }
    void handle(request, response);
  });
  server.listen(0, '127.0.0.1', () => process.send(server.address().port));
}).catch(error => {
  console.error('Could not start WebGFA Messages', error);
  process.exit(1);
});
