/* Public demo changes to the screens. Appended to public/app.js in the same script by build-html.js. */
const fullShell = shell;
shell = (content) => {
  fullShell(content);
  const header = root.querySelector('header');
  // Replace the signed-in name, Password and Sign out with a role switcher.
  [...header.children].slice(-3).forEach((el) => el.remove());
  header.append(
    h('select', {
      class: 'view-as', 'aria-label': 'View as', value: String(state.me.user.id),
      onchange: (e) => { demoApi.viewAs(e.target.value); dialog.close(); start(); },
    }, demoApi.users.map((u) => h('option', { value: String(u.id) }, `View as ${u.name}`))),
    h('button', { onclick: () => { demoApi.reset(); start(); } }, 'Reset sample data'));
  root.querySelector('.banner').textContent = 'Public demo: fictional sample data. Anything you type stays in this browser only. Do not enter real customer details.';
};

downloadCsv = () => {
  const link = h('a', { href: URL.createObjectURL(new Blob([demoApi.csv()], { type: 'text/csv' })), download: 'sla-audit-log.csv' });
  link.click();
  URL.revokeObjectURL(link.href);
};
