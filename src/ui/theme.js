(() => {
  let theme = 'light';
  try {
    const stored = window.localStorage.getItem('proofrail.theme');
    if (stored === 'light' || stored === 'dark') {
      theme = stored;
    } else if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
      theme = 'dark';
    }
  } catch {
    theme = 'light';
  }
  document.documentElement.dataset.theme = theme;
})();
