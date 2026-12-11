import net from 'node:net';

/**
 * Every server a unit test starts listens on 127.0.0.1, even when it names no host. This is a vitest
 * setup file (vitest.config.mts), so it runs in every test worker before the test files.
 *
 * WHY. supertest starts a server for each request with `listen(0)`, which binds every interface, and
 * then sends the request to 127.0.0.1. Several test files keep stand-ins open on 127.0.0.1 (pre-send
 * hook, safe fetch, the fake SMTP server, webhooks, sockets), in other workers. macOS lets a listener
 * on every interface take a port that a 127.0.0.1 listener already holds, and hands one out once its
 * port counter wraps. The request then goes to the more specific listener, the stand-in, and the test
 * reads its answer: the stray 404s of 2026-12-11, in one full run out of two. In a 20,000-listen
 * trial, listeners on every interface got all 200 ports that another process held on 127.0.0.1, and
 * listeners on 127.0.0.1 got none of them: the OS never gives a 127.0.0.1 listener a port already
 * taken there. tests/unit/test-servers.test.ts pins this.
 *
 * HOW. With no host, `listen` ends in `Server#_listen2(address, port, addressType, backlog, fd, flags)`
 * with no address, and binds there and then. supertest relies on that, because it reads the port on
 * the next line. `listen(port, '127.0.0.1')` would look the host up first and bind a tick later, so
 * this passes 127.0.0.1 to `_listen2` instead. Node keeps that name for code that wraps it (lib/net.js,
 * `listenInCluster`). If it ever goes, this file throws, and no test runs with the old behaviour
 * unnoticed.
 */

type Listen2 = (
  this: net.Server,
  address: string | null | undefined,
  port: number,
  addressType: number,
  backlog?: number,
  fd?: number,
  flags?: number,
) => void;

const PATCHED = Symbol.for('tejotime.tests.loopbackServers');
const proto = net.Server.prototype as unknown as { _listen2?: Listen2; [PATCHED]?: true };

// A worker can run several test files in one process: wrap once.
if (!proto[PATCHED]) {
  const listen2 = proto._listen2;
  if (typeof listen2 !== 'function') {
    throw new Error('net.Server#_listen2 is gone: tests/setup/loopback-servers.ts can no longer keep test servers on 127.0.0.1');
  }
  proto._listen2 = function (this: net.Server, address, port, addressType, backlog, fd, flags) {
    // Only a new bind on "every interface": not a host the caller named, an inherited descriptor, or a
    // handle the caller passed in.
    const fresh = !(this as unknown as { _handle?: unknown })._handle;
    if (!address && typeof fd !== 'number' && fresh) return listen2.call(this, '127.0.0.1', port, 4, backlog, fd, flags);
    return listen2.call(this, address, port, addressType, backlog, fd, flags);
  };
  proto[PATCHED] = true;
}
