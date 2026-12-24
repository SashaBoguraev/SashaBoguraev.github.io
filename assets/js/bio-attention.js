/* Resting on a word of the bio shades the earlier words that a language model
   attends to when it reads that word. Numbers: _scripts/language_model_data.py. */
(function () {
  var bio = document.querySelector(".intro-section");
  if (!bio || !window.fetch) return;
  var dataUrl = document.currentScript.src.replace("js/bio-attention.js", "data/bio-attention.json");
  var DELAY = 150; // ms, so that sweeping the mouse across the text does nothing

  var words = null, attention = null, timer = null, under = null, styled = [];

  function wrapWords() {
    var walker = document.createTreeWalker(bio, NodeFilter.SHOW_TEXT), nodes = [], spans = [];
    while (walker.nextNode()) {
      if (!walker.currentNode.parentElement.closest(".photo-net")) nodes.push(walker.currentNode);
    }
    nodes.forEach(function (node) {
      var pieces = document.createDocumentFragment();
      node.data.split(/(\s+)/).forEach(function (piece) {
        if (!piece.trim()) return pieces.append(piece);
        var span = document.createElement("span");
        span.textContent = piece;
        spans.push(span);
        pieces.append(span);
      });
      node.replaceWith(pieces);
    });
    return spans;
  }

  function load() {
    fetch(dataUrl).then(function (response) { return response.json(); }).then(function (data) {
      var spans = wrapWords();
      var same = spans.length === data.words.length && spans.every(function (span, i) {
        return span.textContent === data.words[i];
      });
      if (!same) return console.warn("bio-attention.json is out of date with the bio");
      words = spans;
      attention = data.attention;
    }).catch(function () {}); // the bio is fine without it
  }

  // Pale yellow for a little attention to orange for the most.
  var LOW = [255, 247, 196], HIGH = [255, 159, 64];
  function heat(share) {
    return "rgb(" + LOW.map(function (low, i) {
      return Math.round(low + (HIGH[i] - low) * share);
    }) + ")";
  }

  function shade(index) {
    // Only touch the few words that change: restyling them all is slow in Safari.
    styled.forEach(function (word) { word.removeAttribute("style"); });
    styled = [];
    if (index < 0) return;
    words[index].style.boxShadow = "0 0 0 1px #000";
    styled.push(words[index]);
    attention[index].forEach(function (pair) {
      var word = words[pair[0]];
      word.style.background = heat(pair[1] / 100);
      styled.push(word);
    });
  }

  function update() {
    if (words) shade(words.indexOf(under));
  }

  bio.addEventListener("pointerover", function (event) {
    if (event.target === under) return;
    under = event.target;
    clearTimeout(timer);
    timer = setTimeout(update, DELAY);
  });
  bio.addEventListener("pointerleave", function (event) {
    if (event.pointerType !== "mouse") return; // after a tap, leave the shading up
    under = null;
    clearTimeout(timer);
    update();
  });

  // Get ready before the first hover, but after the rest of the page.
  if (document.readyState === "complete") load();
  else window.addEventListener("load", load);
})();
