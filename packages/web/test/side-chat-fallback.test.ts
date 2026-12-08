import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../src/api';
import { shouldFallbackSideChatFork } from '../src/components/SideChat';

test('shouldFallbackSideChatFork falls back on non-forkable/agy fork errors and preserves real failures', () => {
  assert.equal(shouldFallbackSideChatFork(new ApiError('agy can only fork a whole conversation', {}, 400)), true);
  assert.equal(shouldFallbackSideChatFork(new ApiError('there is nothing to fork yet; send a message first', {}, 400)), true);
  assert.equal(shouldFallbackSideChatFork(new ApiError('there is no completed turn to fork yet', {}, 409)), true);
  assert.equal(shouldFallbackSideChatFork(new ApiError('could not fork the agy session: Antigravity conversation was not found', {}, 502)), true);
  assert.equal(shouldFallbackSideChatFork(new ApiError('thread not found', {}, 404)), false);
  assert.equal(shouldFallbackSideChatFork(new ApiError('unauthorized', {}, 401)), false);
  assert.equal(shouldFallbackSideChatFork(new ApiError('invalid model', {}, 400)), false);
  assert.equal(shouldFallbackSideChatFork(new Error('network down')), false);
});
