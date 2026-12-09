// Location presentation only: no filesystem, Git or remote calls.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.GitDrillDownSubmoduleLocation = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function localPath(repositoryPath, relativePath) {
    if (!repositoryPath) return '';
    const separator = /^[a-z]:[\\/]|^\\\\/i.test(repositoryPath) ? '\\' : '/';
    return String(repositoryPath).replace(/[\\/]+$/, '').replace(/[\\/]/g, separator)
      + separator + String(relativePath || '').replace(/^[\\/]+|[\\/]+$/g, '').replace(/[\\/]/g, separator);
  }
  function remoteUrl(repo) {
    return repo?.clone_url || repo?.html_url || repo?.portable_url || '';
  }
  function render(container, value, label, copy) {
    if (!container) return;
    container.replaceChildren(); container.classList.add('submodule-location');
    container.hidden = !value;
    if (!value) return;
    const text = document.createElement('code'); text.textContent = value; text.title = `${label}: ${value}`;
    const button = document.createElement('button'); button.type = 'button';
    button.className = 'location-copy'; button.title = `Copy ${label.toLowerCase()}`;
    button.setAttribute('aria-label', button.title);
    button.innerHTML = '<svg class="ui-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M7 7h10v10H7zM3 13V3h10"/></svg>';
    button.addEventListener('click', event => { event.stopPropagation(); copy(value, `${label} copied`); });
    container.append(text, button);
  }
  return { localPath, remoteUrl, render };
});
