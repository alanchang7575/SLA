'use strict';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * SLA state of a ticket at time `now`. The clock runs on calendar time (24/7)
 * from when the RFQ was received until the ticket is marked Resolved.
 *   open work : on_track | at_risk | breached
 *   finished  : met | missed
 */
function slaState(ticket, atRiskFraction, now) {
  if (ticket.resolved_at != null) {
    return {
      state: ticket.resolved_at <= ticket.due_at ? 'met' : 'missed',
      remainingMs: ticket.due_at - ticket.resolved_at,
    };
  }
  const remainingMs = ticket.due_at - now;
  let state = 'on_track';
  if (remainingMs < 0) state = 'breached';
  else if (remainingMs <= ticket.target_minutes * MINUTE * atRiskFraction) state = 'at_risk';
  return { state, remainingMs };
}

module.exports = { slaState, MINUTE, HOUR };
