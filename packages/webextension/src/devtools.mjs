const api = globalThis.browser ?? globalThis.chrome;
api.devtools.panels.create('Gitshaman', '', 'panel.html');
