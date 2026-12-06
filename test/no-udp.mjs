// Test helper: make every outgoing UDP datagram fail with ENETUNREACH and drop
// every incoming one, like a
// cloud host or sandbox with no UDP egress (feedback #79). DNS is unaffected
// (Node resolves through c-ares, not dgram), and TCP/HTTPS work as usual.
//   node --import ./test/no-udp.mjs peerd.mjs
import dgram from "node:dgram";

dgram.Socket.prototype.send = function send(...args) {
  const cb = typeof args[args.length - 1] === "function" ? args[args.length - 1] : null;
  const err = Object.assign(new Error("send ENETUNREACH (test/no-udp.mjs)"), { code: "ENETUNREACH", syscall: "send" });
  process.nextTick(() => (cb ? cb(err) : this.emit("error", err)));
};

// Inbound: a host without UDP egress usually gets no UDP in either; drop it all.
const emit = dgram.Socket.prototype.emit;
dgram.Socket.prototype.emit = function (event, ...args) {
  if (event === "message") return false;
  return emit.call(this, event, ...args);
};
