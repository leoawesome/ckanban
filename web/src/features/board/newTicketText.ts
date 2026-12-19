export function ticketBody(details: string, attachments: string) {
  const separator = details && attachments && !details.endsWith("\n") ? "\n" : "";
  return details + separator + attachments;
}
