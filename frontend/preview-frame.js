/* preview-frame.js — draws the template HTML the app hands to preview-frame.html. */
(function () {
  'use strict';

  window.addEventListener('message', function (event) {
    // Only the app that framed this page, served from the same place as this page.
    if (event.source !== window.parent || event.origin !== window.location.origin) return;
    var data = event.data;
    if (!data || data.type !== 'archta-preview' || typeof data.html !== 'string') return;

    var doc = new DOMParser().parseFromString(data.html, 'text/html');
    Array.prototype.forEach.call(doc.querySelectorAll('script, meta[http-equiv], base, iframe, object, embed'),
      function (node) { node.remove(); });

    // Defaults for a bare header or footer fragment. First in <head>, so a template's own styles win.
    var base = doc.createElement('style');
    base.textContent = 'body{margin:12px;font:12.5px/1.5 system-ui,sans-serif;color:#1d1b17;background:#fff;overflow-wrap:anywhere}img{max-width:100%}';
    doc.head.insertBefore(base, doc.head.firstChild);

    document.replaceChild(document.adoptNode(doc.documentElement), document.documentElement);
  });
})();
