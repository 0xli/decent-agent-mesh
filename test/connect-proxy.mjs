// Test helper: a tiny HTTP CONNECT proxy on 127.0.0.1:$PORT, run as its own process
// (so test/tcp-ports.mjs does not restrict it). ALLOW=host,host answers 403 for others.
//   PORT=18181 node test/connect-proxy.mjs &
import net from "node:net";
const ALLOW = process.env.ALLOW ? process.env.ALLOW.split(",") : null;
net.createServer((c) => {
  c.on("error", () => {});
  c.once("data", (d) => {
    const m = /^CONNECT ([^:\s]+):(\d+) /.exec(d.toString());
    if (!m) return c.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    if (ALLOW && !ALLOW.includes(m[1])) return c.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    const u = net.connect(Number(m[2]), m[1], () => { c.write("HTTP/1.1 200 Connection established\r\n\r\n"); u.pipe(c); c.pipe(u); });
    u.on("error", () => c.destroy());
  });
}).listen(Number(process.env.PORT), "127.0.0.1");
