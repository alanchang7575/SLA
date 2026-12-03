'use strict';
const { createService } = require('./tickets');
const { HOUR } = require('./sla');

// Fictional sample data. It is only ever written to data/demo.db.
function seedDemo(db, config) {
  if (db.prepare('SELECT COUNT(*) AS n FROM tickets').get().n > 0) return;
  let now = Date.now();
  const real = now;
  const service = createService(db, config, () => now);
  const user = (name) => db.prepare('SELECT id, name, role FROM users WHERE username = ?').get(name);

  // [subject, vessel, priority, source, coordinator, received h ago, response after h, resolved after h, closed]
  const rows = [
    ['Gyro compass failure - attendance at anchorage', 'MV Sample Aurora', 'P1', 'email', 'coord1', 5.5, 0.5, null],
    ['X-band radar magnetron fault', 'MV Sample Borealis', 'P1', 'zendesk', 'coord2', 3.4, 0.3, null],
    ['ECDIS will not boot before departure', 'MV Sample Cygnus', 'P1', 'zendesk', 'coord3', 1, null, null],
    ['VDR annual performance test', 'MV Sample Draco', 'P2', 'd365', 'coord1', 20, 2, null],
    ['AIS transponder inspection', 'MV Sample Eridanus', 'P2', 'email', 'coord2', 6, null, null],
    ['Echo sounder transducer quotation', 'MV Sample Fornax', 'P3', 'd365', 'coord3', 51, 6, null],
    ['GMDSS shore-based maintenance renewal', 'MV Sample Gemini', 'P3', 'email', 'coord1', 10, null, null],
    ['Speed log calibration', 'MV Sample Hydra', 'P4', 'd365', 'coord2', 58, 20, null],
    ['BNWAS spare parts quotation', 'MV Sample Indus', 'P4', 'email', 'coord3', 8, null, null],
    ['Autopilot fault diagnosis', 'MV Sample Lyra', 'P1', 'zendesk', 'coord1', 30, 0.4, 3, true],
    ['S-band radar annual service', 'MV Sample Mensa', 'P2', 'd365', 'coord1', 100, 3, 18, true],
    ['EPIRB battery replacement', 'MV Sample Norma', 'P3', 'email', 'coord1', 150, 5, 30, false],
    ['VHF radio repair', 'MV Sample Orion', 'P2', 'zendesk', 'coord2', 90, 12, 31, true],
    ['LRIT conformance test', 'MV Sample Pavo', 'P3', 'd365', 'coord2', 200, 8, 40, true],
    ['NAVTEX receiver replacement', 'MV Sample Pyxis', 'P4', 'email', 'coord2', 170, 24, 60, true],
    ['SART replacement quotation', 'MV Sample Sagitta', 'P1', 'email', 'coord3', 75, 2, 7, true],
    ['Anemometer sensor replacement', 'MV Sample Taurus', 'P4', 'd365', 'coord3', 240, 40, 88, true],
    ['GPS antenna replacement', 'MV Sample Vela', 'P3', 'zendesk', 'coord3', 120, 4, 22, false],
  ];

  // Create oldest first so ticket numbers follow arrival order.
  rows.sort((a, b) => b[5] - a[5]);
  rows.forEach(([subject, vessel, priority, source, who, ago, respond, resolve, closed], i) => {
    const received = real - ago * HOUR;
    const agent = user(who);
    now = received;
    const { ticket } = service.create({
      source, externalId: `DEMO-${i + 1}`, subject, vessel, priority,
      customer: `Demo Shipping ${'ABC'[i % 3]}`, assigneeUsername: who, receivedAt: received,
    }, { name: source === 'email' ? 'Email intake (demo)' : `${source} (demo)` });
    if (respond != null) {
      now = received + respond * HOUR;
      service.changeStatus(ticket.id, 'In Progress', '', agent);
    }
    if (resolve != null) {
      now = received + resolve * HOUR;
      service.changeStatus(ticket.id, 'Resolved', 'Quotation sent to customer', agent);
      if (closed) {
        now += 0.5 * HOUR;
        service.changeStatus(ticket.id, 'Closed', '', agent);
      }
    }
  });
}

module.exports = { seedDemo };
