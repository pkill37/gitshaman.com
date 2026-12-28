import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DISCORD_URL,
  SOURCE_REPOSITORY_URL,
  formatCompactCount,
  parseDiscordInviteCode,
  parseSourceRepositoryIdentity,
} from '../src/lib/site';

test('source repository identity comes from the public URL', () => {
  const identity = parseSourceRepositoryIdentity();
  assert.ok(identity, 'source repository URL should be a GitHub repository URL');
  assert.equal(`https://github.com/${identity.owner}/${identity.repo}`, SOURCE_REPOSITORY_URL);
});

test('discord invite code comes from the public invite URL', () => {
  const inviteCode = parseDiscordInviteCode();
  assert.ok(inviteCode, 'discord URL should be an invite URL');
  assert.equal(`https://discord.gg/${inviteCode}`, DISCORD_URL);
});

test('header counts render in compact notation', () => {
  assert.equal(formatCompactCount(0), '0');
  assert.equal(formatCompactCount(42), '42');
  assert.equal(formatCompactCount(999), '999');
  assert.equal(formatCompactCount(1_200), '1.2K');
  assert.equal(formatCompactCount(15_000), '15K');
});
