(function () {
  var opts = function () {
    return window.SDK_OPTIONS || {};
  };
  var fire = function (name, message, status) {
    try {
      var o = opts();
      if (typeof o.onEvent === 'function') o.onEvent({ name: name, message: message || '', status: status || 'success' });
    } catch (e) {}
  };
  var call = function (key, arg) {
    try {
      var f = opts()[key];
      if (typeof f === 'function') f(arg);
    } catch (e) {}
  };
  var sdk = {
    videoAdInstance: { requestAttempts: 0, cancel: function () {} },
    showBanner: function () {
      setTimeout(function () {
        sdk.onResumeGame('No advertisement.', 'success');
      }, 0);
    },
    onResumeGame: function (m, s) {
      call('resumeGame');
      fire('SDK_GAME_START', m, s);
    },
    onPauseGame: function (m, s) {
      call('pauseGame');
      fire('SDK_GAME_PAUSE', m, s);
    },
    openConsole: function () {},
  };
  sdk.readyPromise = new Promise(function (resolve) {
    var ready = function () {
      setTimeout(function () {
        fire('SDK_READY', 'Everything is ready.', 'success');
        call('onInit', 'Everything is ready.');
        resolve();
      }, 0);
    };
    if (document.readyState === 'complete') ready();
    else window.addEventListener('load', ready);
  });
  window.sdk = sdk;
  window.gdApi = sdk;
})();
