import { describe, expect, it } from 'vitest';
import {
  isRetiredTicketClosedEmailSubtype,
  isRetiredTicketClosedEmailTemplate,
  RETIRED_TICKET_CLOSED_EMAIL_SUBTYPE_NAMES,
  RETIRED_TICKET_CLOSED_EMAIL_TEMPLATE_NAMES,
} from './retiredTicketClosedEmailTemplates';

describe('retired ticket-closed email entries', () => {
  it('identifies only the retired split email templates and preference subtypes', () => {
    expect(RETIRED_TICKET_CLOSED_EMAIL_TEMPLATE_NAMES).toEqual([
      'ticket-closed-client',
      'ticket-closed-internal',
    ]);
    expect(RETIRED_TICKET_CLOSED_EMAIL_SUBTYPE_NAMES).toEqual([
      'Ticket Closed Client',
      'Ticket Closed Internal',
    ]);
    expect(isRetiredTicketClosedEmailTemplate('ticket-closed-client')).toBe(true);
    expect(isRetiredTicketClosedEmailTemplate('ticket-closed-internal')).toBe(true);
    expect(isRetiredTicketClosedEmailTemplate('ticket-closed')).toBe(false);
    expect(isRetiredTicketClosedEmailSubtype('Ticket Closed Client')).toBe(true);
    expect(isRetiredTicketClosedEmailSubtype('Ticket Closed Internal')).toBe(true);
    expect(isRetiredTicketClosedEmailSubtype('Ticket Closed')).toBe(false);
  });
});
