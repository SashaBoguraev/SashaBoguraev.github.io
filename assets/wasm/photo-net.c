/* A small coordinate network, (x, y) -> sine layers -> (r, g, b), and the Adam
   training loop for it. Compiled to photo-net.wasm; photo-net-worker.js calls it.

   Build (zig bundles a C-to-WebAssembly compiler: pip install ziglang):
     python3 -m ziglang cc -target wasm32-freestanding -mcpu=generic+simd128 \
       -O3 -ffast-math -nostdlib -Wl,--no-entry -s \
       -o assets/wasm/photo-net.wasm assets/wasm/photo-net.c

   Activations are stored one neuron at a time, [neuron][sample], so every inner
   loop runs over samples and the compiler can vectorise it. */

#define HIDDEN 5        /* hidden layers */
#define WIDTH 32        /* neurons in each: a multiple of 4 */
#define BATCH 512
#define MAX_PIXELS 65536
#define LAYERS (HIDDEN + 1)

#define EXPORT(name) __attribute__((export_name(name)))

static const float omega_in = 30, omega_hidden = 12, output_scale = 6;

typedef struct {
  int in, out;
  float omega;
  /* Row j holds neuron j's incoming weights, then its bias at index `in`. */
  float p[WIDTH][WIDTH + 4], g[WIDTH][WIDTH + 4], m[WIDTH][WIDTH + 4], v[WIDTH][WIDTH + 4];
} Layer;

static Layer net[LAYERS];
static float act[LAYERS + 1][WIDTH][BATCH], slope[LAYERS][WIDTH][BATCH], delta[2][WIDTH][BATCH];
static float target[3][BATCH];
static unsigned char mask[HIDDEN * WIDTH];
static unsigned char photo[MAX_PIXELS * 4], picture[MAX_PIXELS * 4];
static float strengths[LAYERS * WIDTH * WIDTH];
static int photo_w, photo_h;
static float beta1_t, beta2_t;
static unsigned rng;

EXPORT("hidden") int get_hidden(void) { return HIDDEN; }
EXPORT("width") int get_width(void) { return WIDTH; }
EXPORT("photo") unsigned char *get_photo(void) { return photo; }
EXPORT("picture") unsigned char *get_picture(void) { return picture; }
EXPORT("mask") unsigned char *get_mask(void) { return mask; }

void *memset(void *d, int c, unsigned long n) {
  unsigned char *p = d;
  while (n--) { *p++ = c; __asm__ volatile(""); }
  return d;
}

static float uniform(void) { /* xorshift32, in [0, 1) */
  rng ^= rng << 13; rng ^= rng >> 17; rng ^= rng << 5;
  return (rng >> 8) * (1.0f / 16777216.0f);
}

/* sin and cos of z, by reducing to [-pi/2, pi/2] and using short polynomials. */
static inline void sincos_fast(float z, float *s, float *c) {
  float k = __builtin_floorf(z * 0.318309886f + 0.5f);
  float r = z - k * 3.14159265f, r2 = r * r;
  float sign = 1 - 2 * (k - 2 * __builtin_floorf(k * 0.5f));
  *s = sign * r * (1 + r2 * (-0.166666567f + r2 * (0.00833303f + r2 * (-0.000198089f + r2 * 2.6e-6f))));
  *c = sign * (1 + r2 * (-0.4999999f + r2 * (0.04166650f + r2 * (-0.00138860f + r2 * 2.44e-5f))));
}

EXPORT("start") void start(int w, int h, unsigned seed) {
  photo_w = w; photo_h = h;
  rng = seed | 1;
  beta1_t = beta2_t = 1;
  for (int l = 0; l < LAYERS; l++) {
    Layer *L = &net[l];
    L->in = l == 0 ? 2 : WIDTH;
    L->out = l == HIDDEN ? 3 : WIDTH;
    L->omega = l == 0 ? omega_in : l == HIDDEN ? 1 : omega_hidden;
    /* SIREN initialisation (Sitzmann et al., 2020), with a louder output layer
       so that the untrained picture is visible noise. */
    float bound = l == 0 ? 0.5f : __builtin_sqrtf(6.0f / WIDTH) / omega_hidden;
    if (l == HIDDEN) bound *= output_scale;
    for (int j = 0; j < WIDTH; j++)
      for (int i = 0; i < WIDTH + 4; i++) {
        L->p[j][i] = i <= L->in ? (uniform() * 2 - 1) * bound : 0;
        L->m[j][i] = L->v[j][i] = 0;
      }
    if (l == 0) for (int j = 0; j < WIDTH; j++) L->p[j][2] *= 2;
  }
}

static void forward(int n, int training) {
  for (int l = 0; l < LAYERS; l++) {
    Layer *L = &net[l];
    for (int j = 0; j < L->out; j++) {
      float *restrict y = act[l + 1][j], *w = L->p[j];
      if (!training && l < HIDDEN && !mask[l * WIDTH + j]) {
        for (int s = 0; s < n; s++) y[s] = 0;
        continue;
      }
      float bias = w[L->in];
      for (int s = 0; s < n; s++) y[s] = bias;
      int i = 0;
      for (; i + 4 <= L->in; i += 4) {
        const float *a = act[l][i], *b = act[l][i + 1], *c = act[l][i + 2], *d = act[l][i + 3];
        float wa = w[i], wb = w[i + 1], wc = w[i + 2], wd = w[i + 3];
        for (int s = 0; s < n; s++) y[s] += wa * a[s] + wb * b[s] + wc * c[s] + wd * d[s];
      }
      for (; i < L->in; i++) {
        const float *a = act[l][i];
        float wa = w[i];
        for (int s = 0; s < n; s++) y[s] += wa * a[s];
      }
      if (l < HIDDEN) {
        float *restrict k = slope[l][j], om = L->omega;
        for (int s = 0; s < n; s++) {
          float sn, cs;
          sincos_fast(y[s] * om, &sn, &cs);
          y[s] = sn;
          k[s] = cs * om;
        }
      }
    }
  }
}

static void backward(int n) {
  for (int l = LAYERS - 1; l >= 0; l--) {
    Layer *L = &net[l];
    float (*d)[BATCH] = delta[l & 1], (*back)[BATCH] = delta[(l + 1) & 1];
    for (int j = 0; j < L->out; j++) {
      float *restrict dj = d[j];
      if (l < HIDDEN) for (int s = 0; s < n; s++) dj[s] *= slope[l][j][s];
      float sum = 0;
      for (int s = 0; s < n; s++) sum += dj[s];
      L->g[j][L->in] = sum;
      for (int i = 0; i < L->in; i++) {
        const float *x = act[l][i];
        float dot = 0;
        for (int s = 0; s < n; s++) dot += dj[s] * x[s];
        L->g[j][i] = dot;
      }
    }
    if (l == 0) break;
    for (int i = 0; i < L->in; i++) {
      float *restrict b = back[i];
      for (int s = 0; s < n; s++) b[s] = 0;
      for (int j = 0; j < L->out; j++) {
        const float *dj = d[j];
        float w = L->p[j][i];
        for (int s = 0; s < n; s++) b[s] += w * dj[s];
      }
    }
  }
}

/* Half of each batch comes from around the face, so it gets its share of the network. */
static void sample_batch(void) {
  for (int s = 0; s < BATCH; s++) {
    float u = uniform(), v = uniform();
    if (s & 1) { u = 0.28f + 0.40f * u; v = 0.08f + 0.35f * v; }
    int x = u * photo_w, y = v * photo_h;
    const unsigned char *rgb = photo + 4 * (y * photo_w + x);
    act[0][0][s] = (x + 0.5f) / photo_w * 2 - 1;
    act[0][1][s] = (y + 0.5f) / photo_h * 2 - 1;
    for (int c = 0; c < 3; c++) target[c][s] = rgb[c] / 127.5f - 1;
  }
}

EXPORT("train") void train(float lr) {
  sample_batch();
  forward(BATCH, 1);
  float (*d)[BATCH] = delta[HIDDEN & 1];
  for (int c = 0; c < 3; c++)
    for (int s = 0; s < BATCH; s++) d[c][s] = (act[LAYERS][c][s] - target[c][s]) * (2.0f / BATCH);
  backward(BATCH);

  beta1_t *= 0.9f; beta2_t *= 0.99f;
  float c1 = lr / (1 - beta1_t), c2 = 1 / (1 - beta2_t);
  for (int l = 0; l < LAYERS; l++) {
    Layer *L = &net[l];
    for (int j = 0; j < L->out; j++) {
      float *restrict p = L->p[j], *restrict m = L->m[j], *restrict v = L->v[j];
      const float *g = L->g[j];
      for (int i = 0; i < WIDTH + 4; i++) {
        m[i] = 0.9f * m[i] + 0.1f * g[i];
        v[i] = 0.99f * v[i] + 0.01f * g[i] * g[i];
        p[i] -= c1 * m[i] / (__builtin_sqrtf(v[i] * c2) + 1e-8f);
      }
    }
  }
}

/* Draws the network's picture, at any size, with the masked neurons silenced. */
EXPORT("draw") void draw(int w, int h) {
  int total = w * h;
  for (int from = 0; from < total; from += BATCH) {
    int n = total - from < BATCH ? total - from : BATCH;
    for (int s = 0; s < n; s++) {
      act[0][0][s] = ((from + s) % w + 0.5f) / w * 2 - 1;
      act[0][1][s] = ((from + s) / w + 0.5f) / h * 2 - 1;
    }
    forward(n, 0);
    for (int s = 0; s < n; s++) {
      unsigned char *out = picture + 4 * (from + s);
      for (int c = 0; c < 3; c++) {
        float value = (act[LAYERS][c][s] + 1) * 127.5f + 0.5f;
        out[c] = value < 0 ? 0 : value > 255 ? 255 : (int)value;
      }
      out[3] = 255;
    }
  }
}

/* |weight| of every connection, [layer][to][from], as a share of its layer's largest. */
EXPORT("strengths") float *get_strengths(void) {
  for (int l = 0; l < LAYERS; l++) {
    float top = 1e-9f;
    for (int pass = 0; pass < 2; pass++)
      for (int j = 0; j < net[l].out; j++)
        for (int i = 0; i < net[l].in; i++) {
          float a = __builtin_fabsf(net[l].p[j][i]);
          if (pass) strengths[(l * WIDTH + j) * WIDTH + i] = a / top;
          else if (a > top) top = a;
        }
  }
  return strengths;
}
