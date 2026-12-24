/* Home page photo: a small neural network, starting from noise, learns to redraw
   it from pixel positions alone. The diagram underneath is that network, inputs
   at the bottom; its neurons can be switched off. See photo-net-worker.js. */
(function () {
  var HIDDEN = 5, WIDTH = 32;             // must match photo-net.c
  var PHOTO_WIDTH = 200;                  // pixels the network learns from
  var INPUTS = ["x", "y"], OUTPUTS = ["r", "g", "b"];

  var img = document.querySelector("img.avatar");
  if (!img || !window.Worker || !window.WebAssembly) return;
  var workerUrl = document.currentScript.src.replace("photo-net.js", "photo-net-worker.js");

  function make(tag, className) {
    var el = document.createElement(tag);
    if (className) el.className = className;
    return el;
  }

  function makeButton(text, onclick) {
    var button = make("button");
    button.type = "button";
    button.textContent = text;
    button.onclick = onclick;
    return button;
  }

  var box = make("div", "photo-net");
  var frame = make("div", "photo-net-frame");
  var picture = make("canvas", "photo-net-picture");
  var diagram = make("canvas", "photo-net-diagram");
  var status = make("div", "photo-net-line");
  var controls = make("div", "photo-net-line");

  img.replaceWith(box);
  frame.append(img, picture);
  box.append(frame, diagram, status, controls);
  frame.onclick = start;
  picture.setAttribute("role", "img");
  picture.setAttribute("aria-label", "The photo as drawn by the network");
  diagram.tabIndex = 0;
  diagram.setAttribute("role", "application");
  diagram.setAttribute("aria-label",
    "Diagram of the network. Arrow keys choose a neuron, Enter switches it on or off.");

  var worker = null, strengths = null;
  var mask = new Uint8Array(HIDDEN * WIDTH).fill(1);
  var chosen = null; // {layer, index} under the pointer or keyboard

  function showControls() {
    controls.replaceChildren();
    var buttons = worker
      ? [makeButton("Retrain", start), makeButton("Photo", reset)]
      : [makeButton("Interpret Me", start)];
    if (worker && mask.includes(0)) buttons.unshift(makeButton("Restore", restore));
    controls.append(worker ? "[ " : "Fig 1: The Author. [ ");
    buttons.forEach(function (button, i) { controls.append(i ? " | " : "", button); });
    controls.append(" ]");
  }

  function showStatus(step, steps) {
    var learning = step < steps;
    var text = learning ? "Learning: step " + step + " / " + steps
      : "Click a neuron to switch it off";
    // Screen readers shouldn't announce every step.
    status.setAttribute("aria-live", learning ? "off" : "polite");
    if (status.textContent !== text) status.textContent = text;
  }

  function reset() {
    if (worker) worker.terminate();
    worker = null;
    picture.hidden = diagram.hidden = status.hidden = true;
    showControls();
  }

  function start() {
    if (!img.naturalWidth) return; // not loaded yet
    if (worker) worker.terminate();
    mask.fill(1);
    chosen = null;

    var w = PHOTO_WIDTH, h = Math.round(w * img.naturalHeight / img.naturalWidth);
    var small = make("canvas");
    small.width = w;
    small.height = h;
    var context = small.getContext("2d");
    context.imageSmoothingQuality = "high";
    context.drawImage(img, 0, 0, w, h);

    worker = new Worker(workerUrl);
    worker.onerror = fail;
    worker.onmessage = function (event) {
      if (event.target !== worker) return; // left over from an earlier run
      if (event.data.type === "error") return fail();
      showFrame(event.data);
    };
    worker.postMessage({
      type: "start", width: w, height: h, rgba: context.getImageData(0, 0, w, h).data
    });
    showControls();
  }

  function fail() {
    reset();
    controls.textContent = "This browser can't run the network.";
  }

  function showFrame(data) {
    picture.width = data.width;
    picture.height = data.height;
    picture.getContext("2d").putImageData(new ImageData(data.rgba, data.width, data.height), 0, 0);
    strengths = data.strengths;
    picture.hidden = diagram.hidden = status.hidden = false;
    showStatus(data.step, data.steps);
    drawDiagram();
  }

  /* The diagram. Row 0 is the inputs, rows 1 to HIDDEN the hidden layers,
     and row HIDDEN + 1 the outputs, drawn from the bottom up. */

  function rowSize(row) {
    return row === 0 ? INPUTS.length : row > HIDDEN ? OUTPUTS.length : WIDTH;
  }

  function position(row, i) {
    var w = diagram.clientWidth, h = diagram.clientHeight, n = rowSize(row);
    var spacing = n === WIDTH ? w / WIDTH : 26;
    return {
      x: w / 2 + (i - (n - 1) / 2) * spacing,
      y: h - 8 - row * (h - 16) / (HIDDEN + 1)
    };
  }

  function isOn(row, i) {
    return row === 0 || row > HIDDEN || mask[(row - 1) * WIDTH + i] === 1;
  }

  function isChosen(row, i) {
    return chosen && chosen.layer === row - 1 && chosen.index === i;
  }

  function drawDiagram() {
    var ratio = window.devicePixelRatio || 1;
    diagram.width = diagram.clientWidth * ratio;
    diagram.height = diagram.clientHeight * ratio;
    var ctx = diagram.getContext("2d");
    ctx.scale(ratio, ratio);

    // Connections, darker for larger weights. Grouped by shade to keep this quick.
    var shades = [[], [], [], []], highlighted = [];
    for (var row = 1; row <= HIDDEN + 1; row++) {
      for (var to = 0; to < rowSize(row); to++) {
        for (var from = 0; from < rowSize(row - 1); from++) {
          if (!isOn(row, to) || !isOn(row - 1, from)) continue;
          var strength = strengths[((row - 1) * WIDTH + to) * WIDTH + from];
          var line = [position(row - 1, from), position(row, to)];
          if (strength > 0.15 && (isChosen(row, to) || isChosen(row - 1, from))) highlighted.push(line);
          else if (strength > 0.3) shades[Math.min(3, Math.floor((strength - 0.3) / 0.175))].push(line);
        }
      }
    }
    function stroke(lines, color, width) {
      ctx.beginPath();
      lines.forEach(function (line) {
        ctx.moveTo(line[0].x, line[0].y);
        ctx.lineTo(line[1].x, line[1].y);
      });
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.stroke();
    }
    shades.forEach(function (lines, i) {
      stroke(lines, "rgba(0, 0, 0, " + [0.06, 0.14, 0.28, 0.5][i] + ")", 0.5);
    });
    stroke(highlighted, "rgba(0, 0, 238, 0.45)", 0.6);

    ctx.lineWidth = 0.8;
    for (row = 1; row <= HIDDEN; row++) {
      for (var i = 0; i < WIDTH; i++) {
        var p = position(row, i), on = isOn(row, i), color = isChosen(row, i) ? "#0000ee" : "#000";
        ctx.beginPath();
        ctx.arc(p.x, p.y, isChosen(row, i) ? 3 : 2.1, 0, 2 * Math.PI);
        ctx.fillStyle = on ? color : "#fff";
        ctx.strokeStyle = color;
        ctx.fill();
        ctx.stroke();
      }
    }

    ctx.font = "italic 13px Times, 'Times New Roman', serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    [[0, INPUTS], [HIDDEN + 1, OUTPUTS]].forEach(function (end) {
      end[1].forEach(function (label, i) {
        var p = position(end[0], i);
        ctx.fillStyle = "#fff";
        ctx.fillRect(p.x - 6, p.y - 7, 12, 14);
        ctx.fillStyle = "#000";
        ctx.fillText(label, p.x, p.y);
      });
    });
  }

  function choose(layer, index) {
    if (chosen && chosen.layer === layer && chosen.index === index) return;
    chosen = { layer: layer, index: index };
    drawDiagram();
  }

  function clamp(value, max) {
    return Math.max(0, Math.min(max, value));
  }

  function chooseNearest(event) {
    var bounds = diagram.getBoundingClientRect();
    var x = event.clientX - bounds.left, y = event.clientY - bounds.top;
    var gap = position(0, 0).y - position(1, 0).y;
    choose(clamp(Math.round((position(1, 0).y - y) / gap), HIDDEN - 1),
      clamp(Math.floor(x / bounds.width * WIDTH), WIDTH - 1));
  }

  function toggleChosen() {
    var i = chosen.layer * WIDTH + chosen.index;
    mask[i] = 1 - mask[i];
    maskChanged();
  }

  function restore() {
    mask.fill(1);
    maskChanged();
  }

  function maskChanged() {
    worker.postMessage({ type: "mask", mask: mask });
    showControls();
    drawDiagram();
  }

  diagram.onpointermove = chooseNearest;
  diagram.onpointerleave = function () {
    chosen = null;
    if (worker) drawDiagram();
  };
  diagram.onclick = function (event) {
    chooseNearest(event);
    toggleChosen();
  };
  diagram.onkeydown = function (event) {
    var moves = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [1, 0], ArrowDown: [-1, 0] };
    var move = moves[event.key], at = chosen || { layer: 0, index: 0 };
    if (move) {
      choose(clamp(at.layer + move[0], HIDDEN - 1), clamp(at.index + move[1], WIDTH - 1));
    } else if (event.key === "Enter" || event.key === " ") {
      choose(at.layer, at.index);
      toggleChosen();
    } else {
      return;
    }
    event.preventDefault();
    status.textContent = "Layer " + (chosen.layer + 1) + ", neuron " + (chosen.index + 1) +
      (isOn(chosen.layer + 1, chosen.index) ? "" : ": off");
  };

  reset();
})();
