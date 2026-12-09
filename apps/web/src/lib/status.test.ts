import { describe, expect, it } from 'vitest';

import { resultsEmail } from './status';

describe('resultsEmail (UI-002)', () => {
  it('shows results for the searched email while the field still holds it', () => {
    expect(resultsEmail('alice@example.com', 'alice@example.com')).toBe('alice@example.com');
    expect(resultsEmail('  Alice@Example.com ', 'alice@example.com')).toBe('alice@example.com');
  });

  it('hides results once the field holds a different or invalid address', () => {
    expect(resultsEmail('bob@example.com', 'alice@example.com')).toBeNull();
    expect(resultsEmail('alice@example.co', 'alice@example.com')).toBeNull();
    expect(resultsEmail('', 'alice@example.com')).toBeNull();
  });

  it('shows nothing before a search', () => {
    expect(resultsEmail('alice@example.com', null)).toBeNull();
  });
});
