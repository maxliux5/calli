import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Api } from '../src/api';

test('project lesson API client uses cwd, settings and tombstone routes', async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    const payload = method === 'DELETE'
      ? { deleted: true, id: 'lesson-1', projectKey: 'a'.repeat(24) }
      : method === 'PUT'
        ? { enabled: false }
        : { enabled: true, lessons: [], projects: [] };
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  try {
    const api = new Api('secret', 'http://hub.test');
    await api.projectLessons('/tmp/a project');
    await api.projectLessonsSettings();
    await api.saveProjectLessonsSettings(false);
    await api.deleteProjectLesson('lesson/1', 'a'.repeat(24));

    assert.equal(calls[0]!.method, 'GET');
    assert.equal(calls[0]!.url, 'http://hub.test/api/project-lessons?cwd=%2Ftmp%2Fa%20project');
    assert.equal(calls[1]!.url, 'http://hub.test/api/project-lessons/settings');
    assert.equal(calls[2]!.method, 'PUT');
    assert.deepEqual(calls[2]!.body, { enabled: false });
    assert.equal(calls[3]!.method, 'DELETE');
    assert.equal(
      calls[3]!.url,
      `http://hub.test/api/project-lessons/lesson%2F1?project=${'a'.repeat(24)}`,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
