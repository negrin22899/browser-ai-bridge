// Apply the saved theme before React mounts; kept external for a strict script CSP.
try {
  document.documentElement.classList.add(localStorage.getItem('theme') || 'dark');
} catch {
  document.documentElement.classList.add('dark');
}
