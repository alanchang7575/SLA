'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const config = require('./config.json');
const { openDb } = require('./lib/db');
const { createApp } = require('./lib/app');
const { seedDemo } = require('./lib/demo');

const demo = process.argv.includes('--demo');
const dataDir = path.join(__dirname, 'data');
fs.mkdirSync(dataDir, { recursive: true });

const keyFile = path.join(dataDir, 'intake-key.txt');
if (!process.env.SLA_INTAKE_KEY && !fs.existsSync(keyFile)) {
  fs.writeFileSync(keyFile, crypto.randomBytes(24).toString('hex'));
}
const intakeKey = process.env.SLA_INTAKE_KEY || fs.readFileSync(keyFile, 'utf8').trim();

const db = openDb(path.join(dataDir, demo ? 'demo.db' : 'sla.db'), config);
if (demo) seedDemo(db, config);

const port = Number(process.env.PORT) || 3000;
const host = process.env.HOST || '127.0.0.1'; // set HOST=0.0.0.0 to share on the office network
createApp({ db, config, intakeKey, demo }).listen(port, host, () => {
  console.log(`SLA monitor${demo ? ' (DEMO data)' : ''} running at http://${['127.0.0.1', '0.0.0.0'].includes(host) ? 'localhost' : host}:${port}`);
  console.log('Sign-in names and the starting password are in config.json.');
});
