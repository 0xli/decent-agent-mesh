// Test helper: restrict outgoing TCP like a locked-down host. Use with no-udp.mjs.
//   MESH_TEST_TCP=443only  only port 443 goes out; every other port is refused
//   MESH_TEST_TCP=no33445  every port except 33445 goes out (HTTPS works; relays only on 3389)
//   MESH_TEST_TCP=proxy    every port is refused, except 443 and 80, which reach a
//                          local "proxy" that answers any bytes with 400 Bad Request
//                          (like the Claude Code cloud sandbox, 2026-12-06)
//   MESH_TEST_TCP=connectproxy  every port is refused; only loopback works, where
//                          the test runs an HTTP CONNECT proxy (HTTPS_PROXY)
// Loopback connections are left alone.
//   node --import ./test/no-udp.mjs --import ./test/tcp-ports.mjs peerd.mjs
import net from "node:net";

const MODE = process.env.MESH_TEST_TCP;
const LOCAL = new Set(["127.0.0.1", "localhost", "::1"]);

let proxyPort = 0;
if (MODE === "proxy") {
  const srv = net.createServer((s) => {
    s.on("error", () => {});
    s.once("data", () => s.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n"));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  srv.unref();
  proxyPort = srv.address().port;
}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const o = Array.isArray(args[0]) ? args[0][0] : typeof args[0] === "object" ? args[0] : null;
  if (o && o.port !== undefined && !o.path && !LOCAL.has(o.host ?? "localhost")) {
    const port = Number(o.port);
    const allowed = MODE === "443only" ? port === 443 : MODE === "no33445" ? port !== 33445 : false;
    if (MODE === "proxy" && (port === 443 || port === 80)) { o.host = "127.0.0.1"; o.port = proxyPort; }
    else if (MODE && !allowed) { o.host = "127.0.0.1"; o.port = 9; } // discard port: nothing listens, so ECONNREFUSED
  }
  return connect.apply(this, args);
};
