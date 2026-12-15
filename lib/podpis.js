/* QR-Čtečka – podpis prstem nebo myší (Správa majetku, krok 6.2)
   ---------------------------------------------------------------------------
   Plátno s pevným rozlišením (600 × 200), na displeji se roztáhne podle CSS.
   Výstup je PNG jako data URL pro RPC loan_issue / loan_return. */
'use strict';

(function (global) {
  /** Bod na displeji → bod v plátně (plátno bývá na displeji jinak velké). */
  function toCanvasPoint(event, rect, width, height) {
    return {
      x: (event.clientX - rect.left) * (width / (rect.width || 1)),
      y: (event.clientY - rect.top) * (height / (rect.height || 1))
    };
  }

  function create(canvas) {
    var ctx = canvas.getContext('2d');
    var last = null;
    var length = 0; /* délka tahu – ťuknutí do plátna ještě není podpis */

    function point(event) {
      return toCanvasPoint(event, canvas.getBoundingClientRect(), canvas.width, canvas.height);
    }

    function clear() {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      last = null;
      length = 0;
    }

    canvas.addEventListener('pointerdown', function (event) {
      event.preventDefault();
      last = point(event);
      try { canvas.setPointerCapture(event.pointerId); } catch (error) { /* nevadí */ }
    });

    canvas.addEventListener('pointermove', function (event) {
      if (!last) return;
      event.preventDefault();
      var p = point(event);
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';
      ctx.strokeStyle = '#111827';
      ctx.beginPath();
      ctx.moveTo(last.x, last.y);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
      length += Math.hypot(p.x - last.x, p.y - last.y);
      last = p;
    });

    ['pointerup', 'pointercancel'].forEach(function (name) {
      canvas.addEventListener(name, function () { last = null; });
    });

    return {
      clear: clear,
      isEmpty: function () { return length < 40; },
      toDataUrl: function () { return length < 40 ? null : canvas.toDataURL('image/png'); }
    };
  }

  global.QrPodpis = { create: create, toCanvasPoint: toCanvasPoint };
})(typeof window !== 'undefined' ? window : globalThis);

if (typeof module !== 'undefined' && module.exports) {
  module.exports = (typeof window !== 'undefined' ? window : globalThis).QrPodpis;
}
