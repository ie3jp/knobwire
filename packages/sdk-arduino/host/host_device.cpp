// Runs the Knobwire SDK core on a PC against a real Hub. Used by the integration tests
// (tests/sdk-host.test.ts) and for development without hardware.
//
// The app loop runs at 1 kHz on the main thread (like Arduino loop()); networking runs on
// its own thread (like the FreeRTOS task on ESP32). Every second it prints one JSON line with
// loop timing, so tests can check that the network never stalls the app loop.
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <termios.h>
#include <unistd.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif

#include <algorithm>
#include <atomic>
#include <chrono>
#include <fstream>
#include <map>
#include <random>
#include <thread>

#include "../src/knobwire/core.h"
#include "../src/knobwire/serial_link.h"
#include "ws_client.h"

using namespace knobwire;
using Clock = std::chrono::steady_clock;

static Clock::time_point g_start = Clock::now();
static char** g_argv;

class HostPlatform : public Platform {
 public:
  std::string file;
  std::map<std::string, double> kv;
  uint64_t micros() override { return (uint64_t)std::chrono::duration_cast<std::chrono::microseconds>(Clock::now() - g_start).count(); }
  uint32_t random32() override { static std::mt19937 r{std::random_device{}()}; return r(); }
  bool hasStorage() override { return !file.empty(); }
  bool load(const char* key, double* v) override {
    auto it = kv.find(key);
    if (it == kv.end()) return false;
    *v = it->second;
    return true;
  }
  bool save(const char* key, double v) override {
    kv[key] = v;
    std::ofstream f(file, std::ios::trunc);
    for (auto& e : kv) f << e.first << " " << e.second << "\n";
    return f.good();
  }
  bool canReboot() override { return true; }
  void reboot() override {
    fflush(stdout);
    // new process = new boot id, RAM params reset. /proc exists on Linux only; macOS asks dyld.
#ifdef __APPLE__
    char path[4096];
    uint32_t size = sizeof path;
    if (_NSGetExecutablePath(path, &size) == 0) execv(path, g_argv);
#else
    execv("/proc/self/exe", g_argv);
#endif
    perror("reboot: execv");
    _exit(1);
  }
  void loadFile() {
    std::ifstream f(file);
    std::string k;
    double v;
    while (f >> k >> v) kv[k] = v;
  }
};

class HostTransport : public Transport {
 public:
  knobwire_host::WsClient ws;
  bool send(const char* d, size_t n) override { return ws.sendText(d, n); }
  void close() override { ws.close(); }
};

// Serial mode: the device owns a pseudo-terminal and the Hub opens its slave side like a USB
// serial port (/dev/pts/N on Linux, /dev/ttysNNN on macOS).
class FdStream : public ByteStream {
 public:
  explicit FdStream(int fd) : fd_(fd) {}
  int read() override {
    if (pos_ >= n_) {
      ssize_t r = ::read(fd_, buf_, sizeof buf_);
      n_ = r > 0 ? (size_t)r : 0;  // EAGAIN, or EIO while no one has the port open
      pos_ = 0;
      if (!n_) return -1;
    }
    return buf_[pos_++];
  }
  size_t write(const uint8_t* d, size_t len) override {
    size_t done = 0;
    while (done < len) {
      ssize_t w = ::write(fd_, d + done, len - done);
      if (w > 0) {
        done += (size_t)w;
      } else if (w < 0 && errno == EAGAIN) {
        break;
      } else {
        break;
      }
    }
    return done;
  }
  size_t writable() override {
    struct pollfd p = {fd_, POLLOUT, 0};
    return ::poll(&p, 1, 0) > 0 && (p.revents & POLLOUT) ? 1024 : 0;
  }
  bool waitReadable(int ms) {
    if (pos_ < n_) return true;
    struct pollfd p = {fd_, POLLIN, 0};
    return ::poll(&p, 1, ms) > 0;
  }

 private:
  int fd_;
  uint8_t buf_[512];
  size_t n_ = 0, pos_ = 0;
};

static int openPty(std::string* slave) {
  int fd = posix_openpt(O_RDWR | O_NOCTTY);
  if (fd < 0 || grantpt(fd) != 0 || unlockpt(fd) != 0) return -1;
  struct termios t;
  if (tcgetattr(fd, &t) == 0) {
    cfmakeraw(&t);  // no echo, no line buffering until the Hub configures the port
    tcsetattr(fd, TCSANOW, &t);
  }
  fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
  *slave = ptsname(fd);
  return fd;
}

static bool flag(int argc, char** argv, const char* name) {
  for (int i = 1; i < argc; i++)
    if (!strcmp(argv[i], name)) return true;
  return false;
}

static const char* arg(int argc, char** argv, const char* name, const char* def) {
  for (int i = 1; i + 1 < argc; i++)
    if (!strcmp(argv[i], name)) return argv[i + 1];
  return def;
}

// App state (only touched on the main thread)
static float gain = 1.0f;
static float freq = 2.0f;
static int32_t mode = 0;
static bool enabled = true;
static int32_t counter = 0;
static float limit = 20.0f;
static int32_t blockMs = 0;

int main(int argc, char** argv) {
  g_argv = argv;
  signal(SIGPIPE, SIG_IGN);
  setvbuf(stdout, nullptr, _IOLBF, 0);
  std::string url = arg(argc, argv, "--url", "ws://127.0.0.1:7300/device/v1");
  const char* id = arg(argc, argv, "--id", "host-1");
  const char* secret = arg(argc, argv, "--secret", "");
  int hz = atoi(arg(argc, argv, "--hz", "1000"));
  int backoffMs = atoi(arg(argc, argv, "--backoff-ms", "1000"));

  HostPlatform plat;
  plat.file = arg(argc, argv, "--store", "");
  if (!plat.file.empty()) plat.loadFile();
  Core pl(plat);

  pl.param("gain", &gain).range(0, 10).step(0.01).persist().group("signal").name("Gain");
  pl.param("freq_hz", &freq).range(0.1, 100).unit("Hz").persist().group("signal");
  pl.param("mode", &mode, {"sine", "square"}).persist().group("signal");
  pl.param("enabled", &enabled);
  pl.param("counter", &counter).readonly();
  pl.param("motor.limit", &limit).range(0, 100).unit("%").confirm("drives a motor").maxStep(10);
  pl.param("debug.block_ms", &blockMs).range(0, 2000).desc("Test only: block loop() this long once");
  Metric& sig = pl.metric("sig").unit("V").rate(hz);
  Metric& up = pl.metric("uptime").unit("s").rate(1);
  pl.action("ping", [&](const Args&, Reply& r) { r.set("pong", true).set("t", (double)pl.now()); }).desc("Round trip");
  pl.action("add", [](const Args& a, Reply& r) { r.set("sum", a.num("a") + a.num("b")); })
      .arg("a", Type::F32, 0, -1000, 1000)
      .arg("b", Type::F32, 1, -1000, 1000);
  pl.action("fail", [](const Args&, Reply& r) { r.fail("precondition_failed", "never satisfied"); });
  pl.action("calibrate", [](const Args&, Reply& r) { r.set("calibrated", true); }).confirm().preconditions("device still");
  pl.state("phase", Type::Enum);

  Config c;
  c.deviceId = id;
  c.secret = secret;
  c.fw = "host-0.1.0";
  c.board = "host";
  if (!pl.begin(c)) {
    fprintf(stderr, "begin failed: %s\n", pl.error());
    return 2;
  }
  printf("{\"event\":\"boot\",\"boot\":\"%s\",\"schema\":\"%s\"}\n", pl.bootId().c_str(), pl.schemaHash().c_str());

  std::atomic<bool> stop{false};
  std::thread net;
  if (flag(argc, argv, "--serial-pty")) {
    std::string slave;
    int fd = openPty(&slave);
    if (fd < 0) {
      fprintf(stderr, "pty: %s\n", strerror(errno));
      return 2;
    }
    printf("{\"event\":\"pty\",\"path\":\"%s\"}\n", slave.c_str());
    net = std::thread([&, fd] {
      FdStream io(fd);
      SerialLinkOptions o;
      o.helloRetryMs = (uint32_t)atoi(arg(argc, argv, "--hello-retry-ms", "500"));
      SerialLink link(pl, io, o);
      bool wasReady = false;
      while (!stop) {
        io.waitReadable(2);
        link.poll();
        if (wasReady && !pl.ready()) printf("{\"event\":\"disconnected\",\"code\":%d}\n", link.lastCloseCode());
        wasReady = pl.ready();
      }
    });
  } else net = std::thread([&] {
    HostTransport tx;
    int delay = backoffMs;
    std::mt19937 r{std::random_device{}()};
    while (!stop) {
      if (!tx.ws.connect(url, 1000)) {
        int jitter = (int)(r() % (delay / 2 + 1));
        std::this_thread::sleep_for(std::chrono::milliseconds(delay + jitter));
        delay = std::min(delay * 2, std::max(backoffMs, 30000));
        continue;
      }
      pl.onOpen(tx);
      std::string text;
      while (!stop) {
        auto ev = tx.ws.poll(5, &text);
        if (ev == knobwire_host::WsClient::Ev::Closed) break;
        if (ev == knobwire_host::WsClient::Ev::Text) pl.onText(text.data(), text.size());
        pl.tick();
        if (pl.ready()) delay = backoffMs;
      }
      pl.onClose();
      tx.ws.close();
      printf("{\"event\":\"disconnected\",\"code\":%d}\n", tx.ws.closeCode());
    }
  });

  // App loop at `hz`, measuring how long each iteration's SDK calls take.
  const auto period = std::chrono::microseconds(1000000 / std::max(1, hz));
  auto next = Clock::now();
  std::vector<uint32_t> durs;
  durs.reserve(hz + 10);
  auto lastReport = Clock::now();
  uint64_t iters = 0;
  double phase = 0;
  for (;;) {
    auto t0 = Clock::now();
    double t = pl.now() / 1e6;
    phase += 2 * M_PI * freq / hz;
    float v = enabled ? gain * (mode == 0 ? (float)sin(phase) : (sin(phase) >= 0 ? 1.f : -1.f)) : 0.f;
    sig.push(v);
    if (iters % (uint64_t)std::max(1, hz) == 0) {
      up.push((float)t);
      counter++;
    }
    pl.update();
    auto t1 = Clock::now();
    durs.push_back((uint32_t)std::chrono::duration_cast<std::chrono::microseconds>(t1 - t0).count());
    if (blockMs > 0) {  // simulates a slow app (not part of the measured SDK time)
      std::this_thread::sleep_for(std::chrono::milliseconds(blockMs));
      blockMs = 0;
    }
    iters++;
    if (t1 - lastReport >= std::chrono::seconds(1)) {
      std::sort(durs.begin(), durs.end());
      Stats s = pl.stats();
      printf("{\"event\":\"loop\",\"iters\":%zu,\"p50_us\":%u,\"p99_us\":%u,\"max_us\":%u,\"ready\":%s,\"batches\":%u,\"dropped\":%u,\"send_failures\":%u}\n",
             durs.size(), durs[durs.size() / 2], durs[durs.size() * 99 / 100], durs.back(), s.ready ? "true" : "false", s.batches, s.droppedSamples, s.sendFailures);
      durs.clear();
      lastReport = t1;
    }
    next += period;
    auto now = Clock::now();
    if (next < now) next = now;  // don't try to catch up after a stall
    std::this_thread::sleep_until(next);
  }
}
