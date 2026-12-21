// Explore's filter settings are exact (platform, creator, topic, format, show's content
// kinds); only the free-text terms are fuzzy. Regression for the "VibeShare native
// platform" case: choosing VibeShare must never let YouTube/external entries through,
// while a plain text search still finds them by title.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Registry } from '../../src/algorithm/registry.js';
import type { Preferences } from '../../src/shared/protocol.js';

const nativeId = `vs1${'a'.repeat(52)}`;

function registry(): Registry {
  const reg = new Registry(null, null);
  reg.upsertCreator({ id: 'creator:native', name: 'Native Creator', kind: 'person', accounts: [] });
  reg.upsertCreator({ id: 'creator:yt', name: 'YouTube Creator', kind: 'person', accounts: [{ platform: 'yt', handle: 'UC1' }] });
  reg.upsert({ id: nativeId, status: 'listed', title: 'VibeShare native clip', format: 'video', rating: 'all', topics: ['Science'], creatorId: 'creator:native' });
  reg.upsert({ id: 'yt:abc', status: 'listed', title: 'YouTube native clip', format: 'video', rating: 'all', topics: ['Science'], creatorId: 'creator:yt' });
  reg.upsert({ id: 'url:https%3A%2F%2Fexample.com%2Fclip', status: 'listed', title: 'A web native clip', format: 'music', rating: 'all', topics: ['Music'], creatorId: 'creator:yt' });
  return reg;
}

const prefs = (input: Partial<Preferences>): Preferences => ({ maxRating: 'nsfw', ...input });

describe('Explore exact filters', () => {
  it('treats the platform pick as an exact hard filter, including for native suggestions', () => {
    const reg = registry();
    const ids = (input: Partial<Preferences>) => reg.visible(prefs(input), 'nsfw').map((entry) => entry.id);
    assert.deepEqual(ids({ preferredPlatforms: ['vibeshare'], platformLevel: 'only' }), [nativeId]);
    assert.deepEqual(ids({ preferredPlatforms: ['youtube'], platformLevel: 'only' }), ['yt:abc']);
    assert.deepEqual(ids({ preferredPlatforms: ['vibeshare'], platformLevel: 'only', blockedTopics: ['Music'] }), [nativeId]);
    assert.deepEqual(ids({ preferredPlatforms: ['vibeshare'], platformLevel: 'only', blockedPlatforms: ['vibeshare'] }), []);
    assert.deepEqual(ids({ preferredPlatforms: ['vibeshare'], platformLevel: 'strongly' }).sort(), [nativeId, 'url:https%3A%2F%2Fexample.com%2Fclip', 'yt:abc'].sort(), 'a weaker hint does not hide other platforms');
  });

  it('keeps format, topic and creator filters exact', () => {
    const reg = registry();
    const ids = (input: Partial<Preferences>) => reg.visible(prefs(input), 'nsfw').map((entry) => entry.id);
    assert.deepEqual(ids({ formats: ['video'] }), [nativeId, 'yt:abc']);
    assert.deepEqual(ids({ formats: ['music'] }), ['url:https%3A%2F%2Fexample.com%2Fclip']);
    assert.deepEqual(ids({ topics: ['science'], onlyTopics: true }), [nativeId, 'yt:abc']);
    assert.deepEqual(ids({ topics: ['music'], onlyTopics: true }), ['url:https%3A%2F%2Fexample.com%2Fclip']);
    assert.deepEqual(ids({ creatorIds: ['creator:yt'], onlyCreators: true }), ['yt:abc', 'url:https%3A%2F%2Fexample.com%2Fclip']);
  });

  it('keeps free-text search fuzzy while @creator tokens are exact', () => {
    const reg = registry();
    const entries = [...reg.all()];
    const titles = (query: string) => reg.search(entries, query, 'relevance').map((result) => result.entry.title);
    assert.deepEqual(titles('native clip').sort(), ['A web native clip', 'VibeShare native clip', 'YouTube native clip'].sort());
    assert.deepEqual(titles('@Native').sort(), ['VibeShare native clip']);
    assert.deepEqual(titles('@Native Creator').sort(), ['VibeShare native clip']);
    assert.deepEqual(titles('@Nati'), [], 'a partial @creator token must not fuzzy-match');
  });

  it('supports exact token filters for format and topic while leaving other words fuzzy', () => {
    const reg = registry();
    const entries = [...reg.all()];
    const titles = (query: string) => reg.search(entries, query, 'relevance').map((result) => result.entry.title);
    assert.deepEqual(titles('format:video').sort(), ['VibeShare native clip', 'YouTube native clip'].sort());
    assert.deepEqual(titles('#music'), ['A web native clip']);
    assert.deepEqual(titles('format:video native').sort(), ['VibeShare native clip', 'YouTube native clip'].sort());
  });
});
