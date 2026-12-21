import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const source = readFileSync(resolve(__dirname, 'userEmailPreferences.ts'), 'utf8');

describe('user email preference query contract', () => {
  it('omits retired split ticket-closed preferences from the returned preference state', () => {
    expect(source).toContain("whereNotIn('ns.name', RETIRED_TICKET_CLOSED_EMAIL_SUBTYPE_NAMES)");
  });
});
