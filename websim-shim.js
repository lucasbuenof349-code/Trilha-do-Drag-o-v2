// Substitui o WebsimSocket: conecta ao servidor WebSocket deste mesmo site.
(function () {
  function joinRoom() {
    return new Promise(function (resolve) {
      var url = (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws";
      var ws = null, queue = [], resolved = false, wasOpen = false, retry = 1000;
      var api = {
        onmessage: null, onclose: null, onreconnect: null,
        send: function (obj) {
          var msg = JSON.stringify(obj);
          if (ws && ws.readyState === 1) ws.send(msg); else queue.push(msg);
        }
      };
      function open() {
        ws = new WebSocket(url);
        ws.onopen = function () {
          retry = 1000;
          var reconnected = wasOpen; wasOpen = true;
          if (!resolved) { resolved = true; resolve(api); }
          if (reconnected && api.onreconnect) api.onreconnect();
          while (queue.length) ws.send(queue.shift());
        };
        ws.onmessage = function (e) { if (api.onmessage) api.onmessage({ data: e.data }); };
        ws.onclose = function () {
          if (wasOpen && api.onclose) api.onclose({ reason: "Conexão perdida. Reconectando…" });
          setTimeout(open, retry);
          retry = Math.min(retry * 2, 8000);
        };
        ws.onerror = function () { try { ws.close(); } catch (e) {} };
      }
      open();
    });
  }
  window.WebsimSocket = { joinRoom: joinRoom };
})();
