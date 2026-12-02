(function () {
  var listeners = {};
  var fire = function (name, data) {
    (listeners[name] || []).slice().forEach(function (cb) {
      try {
        cb(data || {});
      } catch (e) {}
    });
  };
  var later = function (fn) {
    setTimeout(fn, 0);
  };
  var instance = {
    hasAdblock: false,
    gameLink: null,
    init: function () {
      later(function () {
        fire('adblockDetectionExecuted', { hasAdblock: false });
      });
      return Promise.resolve();
    },
    addEventListener: function (name, cb) {
      (listeners[name] = listeners[name] || []).push(cb);
    },
    removeEventListener: function (name, cb) {
      listeners[name] = (listeners[name] || []).filter(function (f) {
        return f !== cb;
      });
    },
    requestAd: function () {
      later(function () {
        fire('adStarted');
        fire('adFinished');
      });
      return Promise.resolve();
    },
    requestBanner: function (banners) {
      later(function () {
        [].concat(banners || []).forEach(function (b) {
          fire('bannerRendered', { containerId: b && b.containerId });
        });
      });
      return Promise.resolve();
    },
    requestResponsiveBanner: function (ids) {
      later(function () {
        [].concat(ids || []).forEach(function (id) {
          fire('bannerRendered', { containerId: id });
        });
      });
      return Promise.resolve();
    },
    clearBanner: function () {},
    clearAllBanners: function () {},
    gameplayStart: function () {},
    gameplayStop: function () {},
    happytime: function () {},
    sdkGameLoadingStart: function () {},
    sdkGameLoadingStop: function () {},
    inviteLink: function () {
      return window.location.href;
    },
  };
  window.CrazyGames = {
    CrazySDK: {
      getInstance: function () {
        return instance;
      },
    },
    CrazyAdType: { midgame: 'midgame', rewarded: 'rewarded' },
    CrazyEventType: { adStarted: 'adStarted', adFinished: 'adFinished', adError: 'adError', adblockDetectionExecuted: 'adblockDetectionExecuted', bannerRendered: 'bannerRendered', bannerError: 'bannerError' },
  };
})();
