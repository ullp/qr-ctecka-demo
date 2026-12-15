/* QR-Čtečka – písmo s českou diakritikou pro PDF (Správa majetku, krok 6.2)
   ---------------------------------------------------------------------------
   Standardní fonty PDF (Helvetica) neumí „ř“, „ě“, „ů“… Proto se do protokolů
   vkládá písmo DejaVu Sans (svobodná licence) – načte se z CDN až při tvorbě
   PDF a do souboru jde jen podmnožina použitých znaků.

   Když CDN není dostupné, vrátí se Helvetica a text se převede do ASCII:
   protokol bez háčků je lepší než žádný protokol. */
'use strict';

(function (global) {
  var FONTKIT_CDN = 'https://cdn.jsdelivr.net/npm/@pdf-lib/fontkit@1.1.1/dist/fontkit.umd.min.js';
  var FONT_CDN = 'https://cdn.jsdelivr.net/npm/dejavu-fonts-ttf@2.37.3/ttf/';

  var assets = null; /* Promise s knihovnou a soubory písma – stahují se jednou */

  function loadFontkit() {
    return new Promise(function (resolve, reject) {
      if (global.fontkit) return resolve(global.fontkit);
      var script = document.createElement('script');
      script.src = FONTKIT_CDN;
      script.onload = function () {
        if (global.fontkit) resolve(global.fontkit);
        else reject(new Error('Knihovna písem se nenačetla.'));
      };
      script.onerror = function () { reject(new Error('Knihovna písem není dostupná.')); };
      document.head.appendChild(script);
    });
  }

  async function fetchFont(name) {
    var res = await fetch(FONT_CDN + name);
    if (!res.ok) throw new Error('Písmo ' + name + ' není dostupné.');
    return res.arrayBuffer();
  }

  function loadAssets() {
    if (!assets) {
      assets = Promise.all([loadFontkit(), fetchFont('DejaVuSans.ttf'), fetchFont('DejaVuSans-Bold.ttf')]);
      assets.catch(function () { assets = null; }); /* příště to zkusíme znovu */
    }
    return assets;
  }

  /**
   * Vloží písmo do dokumentu. Vrací { font, bold, t }, kde t(text) připraví
   * text pro kreslení (s diakritikou beze změny, v nouzi převod do ASCII).
   */
  async function embed(doc, pdf, ascii) {
    try {
      var loaded = await loadAssets();
      doc.registerFontkit(loaded[0]);
      return {
        font: await doc.embedFont(loaded[1], { subset: true }),
        bold: await doc.embedFont(loaded[2], { subset: true }),
        t: function (value) { return String(value == null ? '' : value).replace(/\s/g, ' '); }
      };
    } catch (error) {
      if (global.console) console.warn('PDF bez diakritiky: ' + error.message);
      return {
        font: await doc.embedFont(pdf.StandardFonts.Helvetica),
        bold: await doc.embedFont(pdf.StandardFonts.HelveticaBold),
        t: function (value) { return ascii(String(value == null ? '' : value).replace(/\s/g, ' ')); }
      };
    }
  }

  global.QrPdfFont = { embed: embed };
})(typeof window !== 'undefined' ? window : globalThis);
