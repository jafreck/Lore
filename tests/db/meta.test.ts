import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDb } from '../../src/db/schema.js';
import type { Database } from '../../src/db/schema.js';
import {
  setLoreMeta,
  getLoreMeta,
  deleteLoreMeta,
  getGeneration,
  assertWriterGeneration,
  claimWriterGeneration,
  getWriterGeneration,
  getBranchRevision,
  reserveBaselineGeneration,
  clearPendingBaselineGeneration,
  setBranchBaselineRevision,
  setBranchOverlayRevision,
  LORE_META_INDEX_CHECKPOINT,
  LORE_META_LAST_HEAD_SHA,
  LORE_META_GENERATION,
  LORE_META_GENERATION_PENDING,
  LORE_META_GENERATION_SEQUENCE,
  LORE_META_WRITER_GENERATION,
  LORE_META_OVERLAY_DIRTY_FILES,
  LORE_META_BASELINE_HEAD_SHA,
  LORE_META_OVERLAY_HEAD_SHA,
} from '../../src/db/meta.js';

describe('meta', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = openDb(':memory:');
  });

  afterEach(() => {
    db?.close();
  });

  describe('constants', () => {
    it('exports expected meta key constants', () => {
      expect(LORE_META_INDEX_CHECKPOINT).toBe('index_checkpoint');
      expect(LORE_META_LAST_HEAD_SHA).toBe('last_known_head_sha');
      expect(LORE_META_GENERATION).toBe('generation');
      expect(LORE_META_GENERATION_PENDING).toBe('generation_pending');
      expect(LORE_META_GENERATION_SEQUENCE).toBe('generation_sequence');
      expect(LORE_META_WRITER_GENERATION).toBe('writer_generation');
      expect(LORE_META_OVERLAY_DIRTY_FILES).toBe('overlay_dirty_files');
      expect(LORE_META_BASELINE_HEAD_SHA).toBe('baseline_head_sha');
      expect(LORE_META_OVERLAY_HEAD_SHA).toBe('overlay_head_sha');
    });
  });

  describe('setLoreMeta / getLoreMeta', () => {
    it('stores and retrieves a value', () => {
      setLoreMeta(db, 'foo', 'bar');
      expect(getLoreMeta(db, 'foo')).toBe('bar');
    });

    it('returns undefined for missing keys', () => {
      expect(getLoreMeta(db, 'nonexistent')).toBeUndefined();
    });

    it('overwrites existing values (INSERT OR REPLACE)', () => {
      setLoreMeta(db, 'key', 'v1');
      setLoreMeta(db, 'key', 'v2');
      expect(getLoreMeta(db, 'key')).toBe('v2');
    });

    it('handles empty string values', () => {
      setLoreMeta(db, 'empty', '');
      expect(getLoreMeta(db, 'empty')).toBe('');
    });

    it('handles special characters in keys and values', () => {
      setLoreMeta(db, "key'with\"quotes", "val'ue");
      expect(getLoreMeta(db, "key'with\"quotes")).toBe("val'ue");
    });

    it('handles long values', () => {
      const longVal = 'x'.repeat(10000);
      setLoreMeta(db, 'long', longVal);
      expect(getLoreMeta(db, 'long')).toBe(longVal);
    });
  });

  describe('deleteLoreMeta', () => {
    it('deletes an existing key', () => {
      setLoreMeta(db, 'todelete', 'value');
      deleteLoreMeta(db, 'todelete');
      expect(getLoreMeta(db, 'todelete')).toBeUndefined();
    });

    it('does not throw when deleting a non-existent key', () => {
      expect(() => deleteLoreMeta(db, 'nope')).not.toThrow();
    });

    it('does not affect other keys', () => {
      setLoreMeta(db, 'a', '1');
      setLoreMeta(db, 'b', '2');
      deleteLoreMeta(db, 'a');
      expect(getLoreMeta(db, 'a')).toBeUndefined();
      expect(getLoreMeta(db, 'b')).toBe('2');
    });
  });

  describe('getGeneration', () => {
    it('returns 0 when no generation is set', () => {
      expect(getGeneration(db)).toBe(0);
    });

    it('returns the stored generation value', () => {
      setLoreMeta(db, LORE_META_GENERATION, '42');
      expect(getGeneration(db)).toBe(42);
    });

    it('parses integer values correctly', () => {
      setLoreMeta(db, LORE_META_GENERATION, '999');
      expect(getGeneration(db)).toBe(999);
    });
  });

  describe('writer and baseline generation sequences', () => {
    it('fences every superseded database writer generation', () => {
      const first = claimWriterGeneration(db);
      const second = claimWriterGeneration(db);

      expect(first).toBe(1);
      expect(second).toBe(2);
      expect(getWriterGeneration(db)).toBe(second);
      expect(() => assertWriterGeneration(db, first)).toThrow(/fenced by generation 2/u);
      expect(() => assertWriterGeneration(db, second)).not.toThrow();
    });

    it('allocates baseline generations monotonically across branches', () => {
      const main = reserveBaselineGeneration(db, 'main');
      expect(getBranchRevision(db, 'main').pendingGeneration).toBe(main);
      db.prepare(
        'INSERT INTO baseline_generations (branch, generation) VALUES (?, ?)',
      ).run('main', main);
      clearPendingBaselineGeneration(db, 'main', main);
      const feature = reserveBaselineGeneration(db, 'feature');

      expect(main).toBe(1);
      expect(feature).toBe(2);
      expect(getBranchRevision(db, 'main').pendingGeneration).toBeNull();
      expect(getBranchRevision(db, 'feature').pendingGeneration).toBe(feature);
      expect(getLoreMeta(db, LORE_META_GENERATION_SEQUENCE)).toBe(String(feature));
    });

    it('isolates pending state and preserves global generation and embedding identity', () => {
      setLoreMeta(db, LORE_META_GENERATION_PENDING, '99');
      setLoreMeta(db, LORE_META_LAST_HEAD_SHA, 'other-sha');
      setLoreMeta(db, LORE_META_BASELINE_HEAD_SHA, 'global-baseline');
      setLoreMeta(db, LORE_META_OVERLAY_HEAD_SHA, 'global-overlay');
      setLoreMeta(db, 'embedding_model', 'global-model');
      setLoreMeta(db, 'embedding_dims', '4');
      setBranchBaselineRevision(db, 'main', 'main-sha');
      setBranchOverlayRevision(db, 'main', 'main-overlay');
      setBranchBaselineRevision(db, 'feature', 'feature-sha');
      const main = reserveBaselineGeneration(db, 'main');
      const feature = reserveBaselineGeneration(db, 'feature');

      expect(main).toBe(1);
      expect(feature).toBe(2);
      expect(getBranchRevision(db, 'main')).toEqual({
        branch: 'main', baselineHeadSha: 'main-sha', overlayHeadSha: 'main-overlay', pendingGeneration: main,
      });
      expect(getBranchRevision(db, 'feature')).toEqual({
        branch: 'feature', baselineHeadSha: 'feature-sha', overlayHeadSha: null, pendingGeneration: feature,
      });
      expect(getBranchRevision(db, 'unknown')).toEqual({
        branch: 'unknown', baselineHeadSha: null, overlayHeadSha: null, pendingGeneration: null,
      });
      clearPendingBaselineGeneration(db, 'main', feature);
      expect(getBranchRevision(db, 'main').pendingGeneration).toBe(main);
      clearPendingBaselineGeneration(db, 'feature', feature);
      expect(getBranchRevision(db, 'feature').pendingGeneration).toBeNull();
      expect(getBranchRevision(db, 'main').pendingGeneration).toBe(main);
      expect(getLoreMeta(db, LORE_META_GENERATION_PENDING)).toBe('99');
      expect(getLoreMeta(db, LORE_META_GENERATION_SEQUENCE)).toBe(String(feature));
      expect(getLoreMeta(db, 'embedding_model')).toBe('global-model');
      expect(getLoreMeta(db, 'embedding_dims')).toBe('4');
    });
  });

  describe('set/get/delete lifecycle', () => {
    it('full lifecycle: set, get, overwrite, delete, get', () => {
      setLoreMeta(db, 'lifecycle', 'first');
      expect(getLoreMeta(db, 'lifecycle')).toBe('first');

      setLoreMeta(db, 'lifecycle', 'second');
      expect(getLoreMeta(db, 'lifecycle')).toBe('second');

      deleteLoreMeta(db, 'lifecycle');
      expect(getLoreMeta(db, 'lifecycle')).toBeUndefined();
    });
  });
});
