const burger = document.querySelector('#burger')
const links = document.querySelector('#nav-links')
const copyBtn = document.querySelector('#copy-btn')
const install = document.querySelector('#install')

document.querySelector('#year').textContent = new Date().getFullYear()

burger.addEventListener('click', () => {
  const open = links.classList.toggle('open')
  burger.setAttribute('aria-expanded', String(open))
  burger.setAttribute('aria-label', open ? 'Tutup menu' : 'Buka menu')
})

links.addEventListener('click', (e) => {
  if (e.target.closest('a')) {
    links.classList.remove('open')
    burger.setAttribute('aria-expanded', 'false')
  }
})

copyBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(install.textContent)
    copyBtn.textContent = 'Tersalin'
  } catch {
    copyBtn.textContent = 'Gagal'
  }
  setTimeout(() => (copyBtn.textContent = 'Salin'), 1600)
})
