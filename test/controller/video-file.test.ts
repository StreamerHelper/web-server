jest.mock('nanoid', () => ({
  nanoid: () => 'mock-merge-id',
}));

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import { VideoMergeService } from '../../src/service/video-merge.service';
import * as mediaProbe from '../../src/utils/media-probe';
import {
  downloadVideoSegment,
  uploadVideoFile,
} from '../../src/utils/video-file';

function captureUpload() {
  return jest.fn(
    async (key: string, source: Readable, _type: string, size: number) => {
      expect(source).toBeInstanceOf(Readable);
      let bytes = 0;
      for await (const chunk of source) bytes += chunk.length;
      expect(bytes).toBe(size);
      return key;
    }
  );
}

describe('Streaming video transfers', () => {
  afterEach(() => jest.restoreAllMocks());

  it('downloads in chronological order, uploads the merged MKV and removes temporary files', async () => {
    const service = new VideoMergeService();
    const uploadStream = captureUpload();
    const getObjectStream = jest.fn(async (key: string) => ({
      body: Readable.from([Buffer.from(key), Buffer.from('!')]),
      contentLength: key.length + 1,
    }));
    const keys = [
      'raw/job/video/segment_20261215_000010_000001.mkv',
      'raw/job/video/segment_20261215_000000_000000.mkv',
    ];
    let lastOutputPath = '';
    const mergeSpy = jest
      .spyOn(mediaProbe, 'mergeAndVerifyVideoSegments')
      .mockImplementation(async ({ segments, outputPath, durationsMs }) => {
        const parts = await Promise.all(
          segments.map(file => fs.readFile(file, 'utf8'))
        );
        expect(parts).toEqual([`${keys[1]}!`, `${keys[0]}!`]);
        expect(durationsMs).toEqual([2000, 3000]);
        lastOutputPath = outputPath;
        await fs.writeFile(outputPath, Buffer.alloc(200000));
        return {
          duration: 5000,
          fileSize: 200000,
          usedTranscodeFallback: false,
          quarantinedInputs: [],
          missingDurationMs: 0,
        };
      });

    Object.assign(service, {
      logger: { info: jest.fn(), warn: jest.fn() },
      storageService: { getObjectStream, uploadStream },
      jobService: {
        findById: async () => ({
          id: 'job',
          streamerName: 'streamer',
          metadata: {
            uploadedSegments: keys,
            segmentDurationsMs: {
              [keys[1]]: 2000,
              [keys[0]]: 3000,
            },
          },
        }),
      },
    });
    const result = await service.mergeJobVideos('job', [0, 1]);
    expect(getObjectStream.mock.calls).toEqual([[keys[1]], [keys[0]]]);
    expect(mergeSpy).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ duration: 5000, size: 200000 });
    expect(uploadStream).toHaveBeenCalledWith(
      result.s3Key,
      expect.any(Readable),
      'video/x-matroska',
      200000
    );
    await expect(fs.stat(lastOutputPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  describe('failed transfers', () => {
    let dir: string;
    beforeEach(async () => {
      dir = await fs.mkdtemp(path.join(os.tmpdir(), 'video-transfer-test-'));
    });
    afterEach(async () => {
      await fs.rm(dir, { recursive: true, force: true });
    });

    it.each([
      { bytes: 0, contentLength: undefined, error: 'Empty video segment' },
      { bytes: 2, contentLength: 3, error: 'Unexpected video segment size' },
    ])(
      'rejects an incomplete input of $bytes bytes',
      async ({ bytes, contentLength, error }) => {
        const body = Readable.from([Buffer.alloc(bytes)]);
        const storage = {
          getObjectStream: async () => ({ body, contentLength }),
        };
        await expect(
          downloadVideoSegment(storage, 'segment', path.join(dir, 'in'))
        ).rejects.toThrow(error);
        expect(body.destroyed).toBe(true);
      }
    );

    it('closes the remote stream if the target cannot be opened', async () => {
      const body = new Readable({ read() {} });
      const storage = { getObjectStream: async () => ({ body }) };
      await expect(
        downloadVideoSegment(
          storage,
          'segment',
          path.join(dir, 'missing', 'in')
        )
      ).rejects.toMatchObject({ code: 'ENOENT' });
      expect(body.destroyed).toBe(true);
    });

    it('rejects an interrupted transfer even when the size is unknown', async () => {
      const body = Readable.from(
        (async function* () {
          yield Buffer.from('partial');
          throw new Error('download interrupted');
        })()
      );
      await expect(
        downloadVideoSegment(
          { getObjectStream: async () => ({ body }) },
          'segment',
          path.join(dir, 'in')
        )
      ).rejects.toThrow('download interrupted');
      expect(body.destroyed).toBe(true);
    });

    it('rejects empty output and closes the file on an early storage rejection', async () => {
      const uploadStream = jest
        .fn()
        .mockRejectedValue(new Error('upload failed'));
      const file = path.join(dir, 'output.mp4');
      const upload = () =>
        uploadVideoFile({ uploadStream }, 'key', file, 'video/mp4');
      await fs.writeFile(file, '');
      await expect(upload()).rejects.toThrow('Empty video file');
      expect(uploadStream).not.toHaveBeenCalled();
      await fs.writeFile(file, 'output');
      await expect(upload()).rejects.toThrow('upload failed');
      expect(uploadStream.mock.calls[0][1].destroyed).toBe(true);
    });
  });
});
