import { S3Client } from '@aws-sdk/client-s3';
import type { Context } from '@midwayjs/koa';
import { once } from 'events';
import * as http from 'http';
import * as Koa from 'koa';
import { AddressInfo } from 'net';
import { StorageService } from '../../src/service/storage.service';
import { streamOriginalVideo } from '../../src/utils/video-response';

async function listen(server: http.Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}

function closed(stream: http.IncomingMessage | http.ServerResponse) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Stream still open')),
      1500
    );
    stream.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

// Use the real SDK and Koa sockets. The mock S3 endpoint sends only the bytes
// requested by the test, so a cancelled transfer cannot finish on its own.
describe('Original video connection lifetime', () => {
  const origin = http.createServer();
  const storage = new StorageService();
  const app = new Koa();
  app.silent = true;
  app.use(async ctx => {
    await streamOriginalVideo(ctx as Context, storage, 'example.mp4');
  });
  const server = http.createServer(app.callback());
  let s3: S3Client;
  let url: string;

  beforeAll(async () => {
    s3 = new S3Client({
      endpoint: await listen(origin),
      forcePathStyle: true,
      region: 'us-east-1',
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      maxAttempts: 1,
    });
    Object.assign(storage, { client: s3, s3Config: { bucket: 'test' } });
    url = await listen(server);
  });

  afterAll(() => {
    s3.destroy();
    for (const listener of [origin, server]) {
      listener.close();
      listener.closeAllConnections?.();
    }
  });

  async function start() {
    const incoming = once(origin, 'request');
    const client = http.get(url, {
      agent: false,
      headers: { range: 'bytes=0-', 'sec-fetch-dest': 'video' },
    });
    // A deliberate disconnect before response headers causes ECONNRESET.
    client.on('error', () => {});
    const [request, upstream] = await incoming;
    expect(request.headers.range).toBe('bytes=0-4194303');
    return { client, upstream: upstream as http.ServerResponse };
  }

  async function startBody() {
    const { client, upstream } = await start();
    upstream.writeHead(206, {
      'Content-Range': 'bytes 0-7/8',
      'Content-Length': '8',
    });
    upstream.write('part');
    const [downstream] = await once(client, 'response');
    expect(downstream.statusCode).toBe(206);
    downstream.on('error', () => {});
    await once(downstream, 'data');
    return { upstream, downstream: downstream as http.IncomingMessage };
  }

  it('cancels a pending storage request before response headers', async () => {
    const { client, upstream } = await start();
    const ended = closed(upstream);
    client.destroy();
    await ended;
    expect(upstream.writableFinished).toBe(false);
  });

  it('stops the storage transfer when the player drops the connection', async () => {
    const { downstream, upstream } = await startBody();
    const ended = closed(upstream);
    downstream.destroy();
    await ended;
    expect(upstream.writableFinished).toBe(false);
  });

  it('releases the player if the storage stream breaks after the first bytes', async () => {
    const { downstream, upstream } = await startBody();
    const ended = closed(downstream);
    upstream.destroy();
    await ended;
    expect(downstream.complete).toBe(false);
  });

  it('delivers the entire range when neither side cancels', async () => {
    const { downstream, upstream } = await startBody();
    const ended = closed(downstream);
    upstream.end('more');
    await ended;
    expect(downstream.complete).toBe(true);
  });
});
