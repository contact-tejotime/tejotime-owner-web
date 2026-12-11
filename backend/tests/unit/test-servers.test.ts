import http from 'node:http';
import net from 'node:net';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * Pins tests/setup/loopback-servers.ts: every server a unit test starts listens on 127.0.0.1.
 *
 * supertest's `listen(0)` used to bind every interface. macOS gives such a listener a port that a
 * 127.0.0.1 listener already holds, once its port counter wraps, and a request to 127.0.0.1 then
 * reaches the 127.0.0.1 listener: another test file's stand-in, which answered 404 (2026-12-11, one
 * full run in two). Both tests below failed on this Mac before the setup file. On Linux the second
 * passes either way, because Linux refuses that bind on its own.
 */
describe('test servers listen on 127.0.0.1', () => {
  const open: net.Server[] = [];

  afterEach(async () => {
    await Promise.all(open.splice(0).map((s) => new Promise<void>((done) => s.close(() => done()))));
  });

  it('a listen with no host, as supertest does, binds 127.0.0.1 and knows its port at once', () => {
    const server = http.createServer().listen(0);
    open.push(server);
    // supertest reads the port on the line after listen(0), so the bind must not wait a tick.
    expect(server.address()).toMatchObject({ address: '127.0.0.1', family: 'IPv4' });
  });

  it('so it is refused a port a 127.0.0.1 stand-in holds, instead of sharing it', async () => {
    const standIn = net.createServer();
    await new Promise<void>((done) => standIn.listen(0, '127.0.0.1', done));
    open.push(standIn);
    const { port } = standIn.address() as net.AddressInfo;

    const late = http.createServer();
    const err = await new Promise<NodeJS.ErrnoException | null>((settle) => {
      late.once('error', settle);
      late.once('listening', () => {
        open.push(late);
        settle(null);
      });
      late.listen(port);
    });
    expect(err?.code).toBe('EADDRINUSE');
  });

  it("supertest's requests still reach their own app", async () => {
    const app = express().get('/who', (_req, res) => void res.json({ me: 'the app' }));
    const res = await request(app).get('/who');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ me: 'the app' });
  });
});
