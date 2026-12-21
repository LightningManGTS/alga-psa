export const RETIRED_TICKET_CLOSED_EMAIL_TEMPLATE_NAMES = [
  'ticket-closed-client',
  'ticket-closed-internal',
] as const;

export const RETIRED_TICKET_CLOSED_EMAIL_SUBTYPE_NAMES = [
  'Ticket Closed Client',
  'Ticket Closed Internal',
] as const;

export function isRetiredTicketClosedEmailTemplate(name: string): boolean {
  return (RETIRED_TICKET_CLOSED_EMAIL_TEMPLATE_NAMES as readonly string[]).includes(name);
}

export function isRetiredTicketClosedEmailSubtype(name: string): boolean {
  return (RETIRED_TICKET_CLOSED_EMAIL_SUBTYPE_NAMES as readonly string[]).includes(name);
}
