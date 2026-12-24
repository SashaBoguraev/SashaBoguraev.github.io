/* Runs the network in ../wasm/photo-net.c, off the main thread.

   In:  {type: "start", width, height, rgba}   learn this photo from scratch
        {type: "mask", mask}                   hidden neurons that are on (1) or off (0)
   Out: {type: "frame", step, steps, width, height, rgba, strengths}
        {type: "error"}

   Switching neurons off changes the picture drawn, not the training. */

var STEPS = 5000, LEARNING_RATE = 0.004;
var FRAME_MS = 40;

var net = null, photo = null, step = 0, frames = 0;

function bytes(pointer, length) {
  return new Uint8Array(net.memory.buffer, pointer, length);
}

function sendFrame() {
  // Half size while learning, to leave time for learning. The network is a
  // function of position, so it can be drawn at any size.
  var done = step >= STEPS;
  var w = done ? photo.width : photo.width >> 1, h = done ? photo.height : photo.height >> 1;
  net.draw(w, h);
  var rgba = new Uint8ClampedArray(bytes(net.picture(), w * h * 4));
  var count = (net.hidden() + 1) * net.width() * net.width();
  var strengths = new Float32Array(net.memory.buffer, net.strengths(), count).slice();
  self.postMessage(
    { type: "frame", step: step, steps: STEPS, width: w, height: h, rgba: rgba, strengths: strengths },
    [rgba.buffer, strengths.buffer]
  );
}

function learn() {
  // One step in the first frame, two in the second, and so on: most of the
  // visible change happens early, so show that part slowly.
  var limit = ++frames, start = performance.now();
  for (var i = 0; i < limit && step < STEPS && performance.now() - start < FRAME_MS; i++) {
    net.train(LEARNING_RATE * Math.pow(0.02, step / STEPS));
    step++;
  }
  sendFrame();
  if (step < STEPS) setTimeout(learn, 0);
}

function start(msg) {
  photo = { width: msg.width, height: msg.height };
  bytes(net.photo(), msg.rgba.length).set(msg.rgba);
  bytes(net.mask(), net.hidden() * net.width()).fill(1);
  net.start(msg.width, msg.height, Math.floor(Math.random() * 4294967296));
  sendFrame();
  setTimeout(learn, 400); // leave the noise up for a moment
}

var loaded = fetch("../wasm/photo-net.wasm" + self.location.search)
  .then(function (response) {
    if (!response.ok) throw new Error("photo-net.wasm: " + response.status);
    return response.arrayBuffer();
  })
  .then(function (code) { return WebAssembly.instantiate(code); })
  .then(function (result) { net = result.instance.exports; });

self.onmessage = function (event) {
  var msg = event.data;
  loaded.then(function () {
    if (msg.type === "start") {
      start(msg);
    } else {
      bytes(net.mask(), msg.mask.length).set(msg.mask);
      if (step >= STEPS) sendFrame(); // otherwise the next frame picks it up
    }
  }).catch(function () { self.postMessage({ type: "error" }); });
};
