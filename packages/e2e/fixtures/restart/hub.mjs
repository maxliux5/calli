#!/usr/bin/env node
// A stand-in for a Calli hub in restart.sh tests: a tiny HTTP server speaking just enough for the
// curl fake. State files live in the directory given as the second argument, so every test runs
// against its own:
//   threads-active.json   served for /api/threads. A leading "+" plays a scripted sequence: the
//                         first line is this poll's answer, the rest becomes the file.
//   mode                  "active" (always serve threads-active.json) or "idle" (always "[]")
//   health.json           served for /api/health
import { createServer } from 'node:http';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const port = Number(process.argv[2]);
const stateDir = process.argv[3];

const scripted = (file) => {
  const path = join(stateDir, file);
  let text = readFileSync(path, 'utf8');
  if (text.startsWith('+')) {
    const newline = text.indexOf('\n');
    const now = newline === -1 ? text.slice(1) : text.slice(1, newline);
    const rest = newline === -1 ? '' : text.slice(newline + 1);
    writeFileSync(path, rest);
    text = now;
  }
  return text;
};

const active = () => scripted('threads-active.json');

const server = createServer((req, res) => {
  appendFileSync(join(stateDir, 'requests.log'), `${req.url}\n`);
  let status = 200;
  let body;
  if (req.url.includes('health')) {
    body = readFileSync(join(stateDir, 'health.json'), 'utf8');
  } else if (req.url === '/api/threads/running') {
    if (existsSync(join(stateDir, 'legacy-404'))) {
      status = 404;
      body = '{"error":"not found"}';
    } else if (existsSync(join(stateDir, 'threads-running.json'))) {
      body = scripted('threads-running.json');
    } else if (readFileSync(join(stateDir, 'mode'), 'utf8').trim() === 'idle') {
      body = '[]';
    } else {
      const parsed = JSON.parse(active());
      body = JSON.stringify(
        parsed.filter((t) => t.status === 'running').map(({ id, title, agent }) => ({ id, title, agent })),
      );
    }
  } else if (req.url.includes('archived')) {
    body = existsSync(join(stateDir, 'threads-archived.json')) ? scripted('threads-archived.json') : '[]';
  } else if (readFileSync(join(stateDir, 'mode'), 'utf8').trim() === 'idle') {
    body = '[]';
  } else {
    body = active();
  }
  res.writeHead(status, { 'Content-Length': Buffer.byteLength(body), Connection: 'close' });
  res.end(body);
});
server.on('error', (error) => {
  console.error(error.message);
  process.exit(1);
});
server.listen(port, '127.0.0.1');
