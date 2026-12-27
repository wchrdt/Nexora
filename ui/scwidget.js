/* Управление виджетом SoundCloud тем же протоколом postMessage, что и https://w.soundcloud.com/player/api.js.
   Чужой скрипт в окне острова не выполняется: из этого окна доступны команды с правами администратора.
   Реализовано только то, чем пользуется остров. */
'use strict';
(function () {
  const HOST = 'https://w.soundcloud.com';
  const Events = { READY: 'ready', PLAY: 'play', PAUSE: 'pause', FINISH: 'finish', PLAY_PROGRESS: 'playProgress' };

  function Widget(frame) {
    let ready = false, played = false, onReady = null, waiting = {};
    const listeners = {};
    const send = (method, value) => {
      if (!ready || !frame.contentWindow) return;
      frame.contentWindow.postMessage(JSON.stringify({ method, value: value === undefined ? null : value }), HOST);
    };
    const fire = (name, value) => (listeners[name] || []).forEach(fn => fn(value));

    window.addEventListener('message', ev => {
      if (ev.origin !== HOST || ev.source !== frame.contentWindow) return;
      let d;
      try { d = typeof ev.data === 'string' ? JSON.parse(ev.data) : ev.data; } catch (e) { return; }
      if (!d || !d.method) return;
      if (d.method === Events.READY) {
        ready = true; played = false;
        Object.keys(listeners).forEach(n => { if (n !== Events.READY) send('addEventListener', n); });
        Object.keys(waiting).forEach(m => send(m));
        if (onReady) { const cb = onReady; onReady = null; cb(); }
      }
      if (waiting[d.method] && d.value !== undefined) { const q = waiting[d.method]; delete waiting[d.method]; q.forEach(fn => fn(d.value)); }
      if (d.method === Events.PLAY) played = true;
      if (d.method === Events.PLAY_PROGRESS && !played) { played = true; fire(Events.PLAY, d.value); }
      fire(d.method, d.value);
    });

    const get = method => cb => { (waiting[method] = waiting[method] || []).push(cb); send(method); };
    return {
      bind(name, fn) {
        (listeners[name] = listeners[name] || []).push(fn);
        if (ready) { if (name === Events.READY) setTimeout(fn, 1); else send('addEventListener', name); }
      },
      load(url, options) {
        const q = ['url=' + encodeURIComponent(url)];
        Object.keys(options || {}).forEach(k => { if (k !== 'callback') q.push(k + '=' + encodeURIComponent(options[k])); });
        ready = false; waiting = {}; onReady = (options && options.callback) || null;
        frame.src = HOST + '/player/?' + q.join('&');
      },
      play: () => send('play'),
      pause: () => send('pause'),
      toggle: () => send('toggle'),
      next: () => send('next'),
      prev: () => send('prev'),
      seekTo: ms => send('seekTo', ms),
      setVolume: v => send('setVolume', v),
      getCurrentSound: get('getCurrentSound'),
      getDuration: get('getDuration'),
    };
  }
  Widget.Events = Events;
  window.SC = { Widget };
})();
