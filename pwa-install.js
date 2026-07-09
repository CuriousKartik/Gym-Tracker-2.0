/* ---------------------------------------------------------------------
   Shared "Install App" handling for all three pages (index/admin/member).
   - Android / Chrome / Edge / desktop: capture beforeinstallprompt and
     show a real Install button that triggers the native prompt.
   - iOS Safari: there is no install-prompt API at all, so we detect iOS
     and show a small "Add to Home Screen" instruction banner instead.
   - Already installed (standalone display mode): show nothing.
   Call renderInstallUI() once the page's own DOM is in place; it injects
   a fixed banner near the bottom of the screen when relevant.
--------------------------------------------------------------------- */
let deferredInstallPrompt = null;
let installUIState = { dismissed: false };

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  renderInstallUI();
});
window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  removeInstallUI();
});

function isStandalone(){
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}
function isIOS(){
  return /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); // iPadOS 13+ reports as Mac
}
function isSafari(){
  return /^((?!chrome|android|crios|fxios|edgios).)*safari/i.test(navigator.userAgent);
}

function removeInstallUI(){
  const el = document.getElementById('install-banner');
  if(el) el.remove();
}

function renderInstallUI(){
  if(isStandalone() || installUIState.dismissed) { removeInstallUI(); return; }
  removeInstallUI();

  let html = '';
  if(deferredInstallPrompt){
    html = `
      <span>Install this app on your device for quick, full-screen access.</span>
      <button id="install-app-btn" class="btn-ghost" style="width:auto; flex-shrink:0;">⤓ Install App</button>
      <button id="install-dismiss-btn" class="icon-btn" style="flex-shrink:0;" aria-label="Dismiss">✕</button>
    `;
  } else if(isIOS() && isSafari()){
    html = `
      <span>To install: tap <strong>Share</strong> ⬆ then <strong>“Add to Home Screen”</strong>.</span>
      <button id="install-dismiss-btn" class="icon-btn" style="flex-shrink:0;" aria-label="Dismiss">✕</button>
    `;
  } else {
    return; // Not installable here and no useful instructions to show (e.g. unsupported browser)
  }

  const banner = document.createElement('div');
  banner.id = 'install-banner';
  banner.className = 'install-banner';
  banner.innerHTML = html;
  document.body.appendChild(banner);

  const installBtn = document.getElementById('install-app-btn');
  if(installBtn){
    installBtn.addEventListener('click', async () => {
      if(!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      removeInstallUI();
    });
  }
  const dismissBtn = document.getElementById('install-dismiss-btn');
  if(dismissBtn){
    dismissBtn.addEventListener('click', () => {
      installUIState.dismissed = true;
      removeInstallUI();
    });
  }
}

// iOS never fires beforeinstallprompt, so show its instructions as soon
// as the page loads (once), instead of waiting for that event.
window.addEventListener('DOMContentLoaded', () => {
  if(!isStandalone() && isIOS() && isSafari()) renderInstallUI();
});
