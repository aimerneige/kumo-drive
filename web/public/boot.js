// Runs before first paint: reapplies the last theme so the page never flashes.
try {
  var r = document.documentElement
  var mode = localStorage.getItem('kumo.theme')
  var dark = mode === 'dark' || (mode !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches)
  r.dataset.theme = dark ? 'dark' : 'light'
  var css = JSON.parse(localStorage.getItem('kumo.palette') || '{}')[r.dataset.theme]
  if (css) r.style.cssText = css
} catch (e) {}
