import { repositoryTarget } from './signals';

const api = globalThis.browser ?? globalThis.chrome;
const input = document.querySelector('#repository');
const status = document.querySelector('#status');

async function activeTab() {
  try {
    const tabs = await api.tabs.query({ active: true, currentWindow: true });
    if (tabs[0]?.url && repositoryTarget(tabs[0].url)) input.value = tabs[0].url;
  } catch {
    status.textContent = 'Paste a public GitHub URL to begin.';
  }
}
void activeTab();

document.querySelector('#open-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const url = repositoryTarget(input.value.trim());
  if (!url) {
    status.textContent = 'Enter a public HTTPS GitHub repository, tree, or file URL.';
    return;
  }
  try {
    await api.tabs.create({ url });
    window.close();
  } catch {
    status.textContent = 'Could not open a tab. Please try again.';
  }
});
