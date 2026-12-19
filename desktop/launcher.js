const call = (operation, ...args) => window.__TAURI__.core.invoke('desktop_call', { operation, args });
const api = {
  recent: () => call('recent'), open: kind => call('open', kind),
  openRecent: index => call('open-recent', index), create: values => call('create', values),
  installDependencies: () => call('dependencies'), update: () => call('update'),
  installUpdate: () => call('install-update'),
  diagnose: operation => call('diagnose', operation),
};
const status = document.querySelector('#status');
const message = document.querySelector('#message');
const deps = document.querySelector('#deps');
let busy = false;
function activity(text) { status.hidden = false; message.textContent = text; }
async function run(action) {
  if (busy) return;
  busy = true;
  deps.hidden = true;
  document.querySelectorAll('button').forEach(button => button.disabled = true);
  activity('Working…');
  try { const result = await action(); if (typeof result === 'string') activity(result); else status.hidden = true; }
  catch (error) { activity(typeof error === 'string' ? error : error.message || 'Operation failed.'); deps.hidden = !navigator.userAgent.includes('Linux'); }
  finally { busy = false; document.querySelectorAll('button').forEach(button => button.disabled = false); }
}
setInterval(() => {
  if (busy) void call('status').then(state => { if (state.progress) activity(state.progress); }).catch(() => {});
}, 750);
document.querySelector('#open').onclick = () => run(() => api.open('project'));
document.querySelector('#instance').onclick = () => run(() => api.open('instance'));
document.querySelector('#diagnose').onclick = () => run(() => api.diagnose(document.querySelector('#diagnostic').value));
document.querySelector('#create').onsubmit = event => {
  event.preventDefault(); const form = new FormData(event.currentTarget);
  void run(() => api.create({ project: form.get('project'), url: form.get('url'), starter: form.has('starter') }));
};
deps.onclick = () => run(() => api.installDependencies());
const update = document.querySelector('#update');
function showUpdate(info) {
  document.querySelector('#update-status').textContent = info?.version ? `UMB ${info.version} is available.` : info?.message || 'No update available.';
  update.hidden = !info?.version;
}
update.onclick = () => run(() => api.installUpdate());
api.update().then(showUpdate).catch(() => showUpdate({ message: 'Could not check for updates.' }));
api.recent().then(items => {
  const list = document.querySelector('#recent');
  for (const [index, item] of items.entries()) {
    const button = document.createElement('button');
    button.textContent = `${item.kind === 'instance' ? 'Instance' : 'Project'} · ${item.path}`;
    button.onclick = () => run(() => api.openRecent(index)); list.append(button);
  }
});
