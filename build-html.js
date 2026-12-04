'use strict';
// Builds docs/index.html: a single-file public demo that runs entirely in the browser.
const fs = require('node:fs');
const path = require('node:path');

const read = (file) => fs.readFileSync(path.join(__dirname, file), 'utf8');

function build() {
  // Only the SLA settings are taken from config.json. Users and passwords must never reach the public page.
  const { slaTargetHours, priorityLabels, atRiskFraction } = JSON.parse(read('config.json'));
  const sla = read('lib/sla.js').replace("'use strict';", '').replace(/^module\.exports.*$/m, '');
  const api = [
    `const SLA_CONFIG = ${JSON.stringify({ slaTargetHours, priorityLabels, atRiskFraction })};`,
    `const slaState = (() => {${sla}\nreturn slaState; })();`,
    read('static/browser-api.js').replace("'use strict';", ''),
  ].join('\n');
  const ui = `${read('public/app.js')}\n${read('static/demo-ui.js')}`;
  const css = `${read('public/styles.css')}\nheader select.view-as { width: auto; }`;

  // Replacement functions, so "$" in the sources is copied literally.
  return read('public/index.html')
    .replace('<title>RFQ SLA Monitor</title>', () => '<title>RFQ SLA Monitor (demo)</title>')
    .replace('<link rel="stylesheet" href="/styles.css">', () => `<style>\n${css}</style>`)
    .replace('<script src="/app.js"></script>', () => `<script>\n(() => {\n'use strict';\n${api}\n})();\n</script>\n  <script>\n${ui}</script>`);
}

if (require.main === module) {
  fs.mkdirSync(path.join(__dirname, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, 'docs', 'index.html'), build());
  console.log('Wrote docs/index.html');
}

module.exports = { build };
